/**
 * Viewer page route (/d/:slug) and the client bundle (/static/viewer.js).
 * The raw artifact HTML is served separately by routes/frame.ts with its own
 * sandbox headers.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { asc, count, eq, isNull, and } from 'drizzle-orm';
import type { Context } from 'hono';
import { Hono } from 'hono';

import type { AppEnv } from '../context.js';
import { comments, users, versions, type Document } from '../db/schema.js';
import { csrfTokenFor } from '../middleware.js';
import { DocumentDeletePage, DocumentPage } from '../pages/document.js';
import { safeLocalPath } from '../safeRedirect.js';
import { ANONYMOUS_LINKS_DISABLED_MESSAGE, deleteDocumentCascade, INVALID_VISIBILITY_MESSAGE, isDocumentVisibility, setDocumentVisibility } from '../services/documents.js';
import { resolveDocumentAccess } from '../services/access.js';
import { getProjectForUser } from '../services/projects.js';
import { isWatching, setWatching } from '../services/watches.js';
import { findDocumentForUser, findDocumentForViewer } from './api.js';

let viewerJsCache: string | null = null;
let projectsJsCache: string | null = null;

function getViewerJs(): string {
  if (viewerJsCache !== null) return viewerJsCache;
  try {
    viewerJsCache = readFileSync(join(process.cwd(), 'dist', 'viewer.js'), 'utf8');
  } catch {
    console.warn('dist/viewer.js not found — run npm run build:client');
    viewerJsCache = '';
  }
  return viewerJsCache;
}

/** Test hook: force a re-read of the viewer bundle. */
export function resetViewerCache(): void {
  viewerJsCache = null;
}

export const documentRoutes = new Hono<AppEnv>();

/** Private deletion is owner-only; broader artifacts retain team-admin deletion. */
export function canDeleteDocument(c: Context<AppEnv>, doc: Document): boolean {
  const user = c.get('user');
  return resolveDocumentAccess(c.get('db'), doc.id, user.id)?.canDelete ?? false;
}

/** The document, if the requester may delete it, or null → the caller must 404 (matching the admin surfaces). */
function deletableDocument(c: Context<AppEnv>, slug: string): Document | null {
  const doc = findDocumentForUser(c.get('db'), slug, c.get('user').id);
  if (!doc || !canDeleteDocument(c, doc)) return null;
  return doc;
}

documentRoutes.get('/static/viewer.js', (c) =>
  c.body(getViewerJs(), 200, {
    'Content-Type': 'text/javascript; charset=utf-8',
    'Cache-Control': 'no-cache',
  }),
);

documentRoutes.get('/static/projects.js', (c) => {
  if (projectsJsCache === null) {
    try { projectsJsCache = readFileSync(join(process.cwd(), 'dist', 'projects.js'), 'utf8'); }
    catch { return c.text('Projects client bundle not built', 503); }
  }
  return c.body(projectsJsCache, 200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
});

documentRoutes.get('/d/:slug', (c) => {
  const user = c.get('user');
  const db = c.get('db');
  const config = c.get('config');
  const slug = c.req.param('slug');

  const access = findDocumentForViewer(db, slug, user.id);
  if (!access) return c.notFound();
  const doc = access.document;
  c.header('Cache-Control', 'private, no-store');
  // The slug is the link secret: never send it on in a Referer.
  c.header('Referrer-Policy', 'same-origin');
  const project = access.isMember && doc.projectId ? getProjectForUser(db, doc.projectId, user.id) : undefined;

  const versionRows = db
    .select({
      id: versions.id,
      number: versions.number,
      publishedAt: versions.publishedAt,
      publisherName: users.name,
      publisherEmail: users.email,
    })
    .from(versions)
    .leftJoin(users, eq(users.id, versions.publishedBy))
    .where(eq(versions.documentId, doc.id))
    .orderBy(asc(versions.number))
    .all();
  if (versionRows.length === 0) return c.notFound();

  const versionParam = c.req.query('version');
  let shown = versionRows.find((v) => v.id === doc.currentVersionId) ?? versionRows[versionRows.length - 1]!;
  if (versionParam !== undefined) {
    const number = Number.parseInt(versionParam, 10);
    const requested = versionRows.find((v) => v.number === number);
    if (!requested) return c.notFound();
    shown = requested;
  }

  // ?compare=N shows version N beside the shown one with their text
  // differences painted. The older of the two is always the base ("before"),
  // whichever parameter it arrived in; comparing a version with itself is
  // just the plain view.
  const compareParam = c.req.query('compare');
  let compareVersion = null;
  if (compareParam !== undefined) {
    const number = Number.parseInt(compareParam, 10);
    const requested = versionRows.find((v) => v.number === number);
    if (!requested) return c.notFound();
    if (requested.number > shown.number) {
      compareVersion = shown;
      shown = requested;
    } else if (requested.id !== shown.id) {
      compareVersion = requested;
    }
  }

  const csrfToken = csrfTokenFor(c);
  return c.html(
    <DocumentPage
      user={user}
      csrfToken={csrfToken}
      document={doc}
      versions={versionRows}
      shownVersion={shown}
      compareVersion={compareVersion}
      watching={isWatching(db, doc.id, user.id)}
      canDelete={access.canDelete}
      access={access}
      isMember={access.isMember}
      project={access.isMember ? (project ? { id: project.id, name: project.name } : null) : undefined}
      canMoveProject={access.isMember && access.canPublish}
      shareUrl={`${config.baseUrl}/d/${doc.id}`}
      anonymousLinks={config.anonymousLinks}
    />,
  );
});

// Team members retain team/public visibility controls; private transitions are owner-only.
documentRoutes.post('/d/:slug/share', async (c) => {
  const user = c.get('user');
  const db = c.get('db');

  // Body first, membership second: the DB is synchronous, so checking after
  // the last await keeps check-and-act atomic — a member removed while the
  // form body streams in can't resume and expose team content.
  const body = await c.req.parseBody();

  const access = resolveDocumentAccess(db, c.req.param('slug'), user.id);
  if (!access) return c.notFound();
  if (!access.canChangeVisibility) return c.text('only the owner can change private access', 403);
  const doc = access.document;

  const visibility = body['visibility'];
  if (!isDocumentVisibility(visibility)) return c.text(INVALID_VISIBILITY_MESSAGE, 400);
  if (visibility === 'anyone' && !c.get('config').anonymousLinks) return c.text(ANONYMOUS_LINKS_DISABLED_MESSAGE, 400);
  if (visibility === 'private' && doc.createdBy !== user.id) {
    return c.text('only the creator of a document can make it private', 403);
  }
  setDocumentVisibility(db, doc, visibility);

  const requested = typeof body['next'] === 'string' ? body['next'] : undefined;
  return c.redirect(safeLocalPath(requested) ?? `/d/${doc.id}`, 302);
});

documentRoutes.get('/d/:slug/delete', (c) => {
  const doc = deletableDocument(c, c.req.param('slug'));
  if (!doc) return resolveDocumentAccess(c.get('db'), c.req.param('slug'), c.get('user').id) ? c.text('deletion not permitted', 403) : c.notFound();
  const db = c.get('db');

  const counts = {
    versions: db.select({ value: count() }).from(versions).where(eq(versions.documentId, doc.id)).all()[0]!.value,
    comments: db
      .select({ value: count() })
      .from(comments)
      .where(and(eq(comments.documentId, doc.id), isNull(comments.parentId)))
      .all()[0]!.value,
  };
  return c.html(<DocumentDeletePage user={c.get('user')} csrfToken={csrfTokenFor(c)} document={doc} counts={counts} />);
});

documentRoutes.post('/d/:slug/delete', async (c) => {
  await c.req.parseBody();
  const doc = deletableDocument(c, c.req.param('slug'));
  if (!doc) return resolveDocumentAccess(c.get('db'), c.req.param('slug'), c.get('user').id) ? c.text('deletion not permitted', 403) : c.notFound();

  deleteDocumentCascade(c.get('db'), doc.id);
  return c.redirect('/', 302);
});

documentRoutes.post('/d/:slug/watch', async (c) => {
  const user = c.get('user');
  const db = c.get('db');
  const slug = c.req.param('slug');

  // Body first, access second — same revocation-race guard as the share route.
  const body = await c.req.parseBody();

  const doc = findDocumentForViewer(db, slug, user.id)?.document;
  if (!doc) return c.notFound();

  setWatching(db, doc.id, user.id, body['watching'] === 'true', new Date());

  const requested = typeof body['next'] === 'string' ? body['next'] : undefined;
  return c.redirect(safeLocalPath(requested) ?? `/d/${doc.id}`, 302);
});
