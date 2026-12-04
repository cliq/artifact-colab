/**
 * "Anyone with the link" access: the gate in front of every `/d/*` route.
 *
 * A request with a valid session continues to the ordinary (signed-in) routes
 * untouched. A request without one is served only when it is a read of an
 * artifact shared as `anyone`: the viewer page for its current version, that
 * version's frame, or an asset that version references. Everything else, including missing
 * slugs, team-only and private artifacts, older versions, comparisons and
 * every mutation, gets the exact sign-in redirect it got before, so anonymous
 * probing reveals nothing about which slugs exist.
 */

import { eq } from 'drizzle-orm';
import type { Context, MiddlewareHandler } from 'hono';

import type { AppEnv } from '../context.js';
import { versions, type Document } from '../db/schema.js';
import { csrfTokenFor, sessionUserFor, signInRedirect } from '../middleware.js';
import { AnonymousDocumentPage } from '../pages/document.js';
import { resolveAnonymousAccess } from '../services/access.js';
import { isAssetReferenced } from '../services/assets.js';
import { assetResponse } from './assetFiles.js';
import { frameResponse } from './frame.js';

const DOCUMENT_PATH = /^\/d\/([^/]+)(?:\/(.+))?$/;

export function documentGate(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const user = sessionUserFor(c);
    if (user) {
      c.set('user', user);
      await next();
      return;
    }
    if (c.req.method === 'GET' || c.req.method === 'HEAD') {
      const response = await anonymousDocumentResponse(c);
      if (response) return response;
    }
    return signInRedirect(c);
  };
}

function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

/**
 * Named GET routes under /d/:slug/ that win over assets for signed-in users;
 * a guest must get the sign-in redirect there, never an asset of that name.
 */
const RESERVED_SEGMENTS = new Set(['frame', 'delete']);

/** The anonymous response for this request, or undefined → the caller sends the sign-in redirect. */
function anonymousDocumentResponse(c: Context<AppEnv>): Response | Promise<Response> | undefined {
  const match = DOCUMENT_PATH.exec(new URL(c.req.url).pathname);
  if (!match) return undefined;
  const slug = decodeSegment(match[1]!);
  if (slug === undefined) return undefined;

  const db = c.get('db');
  const document = resolveAnonymousAccess(db, slug, c.get('config').anonymousLinks)?.document;
  if (!document?.currentVersionId) return undefined;
  const current = db.select().from(versions).where(eq(versions.id, document.currentVersionId)).get();
  if (!current) return undefined;

  // Guests address only "the current version", never a numbered one, so no
  // response reveals which version number is current.
  if (c.req.query('version') !== undefined || c.req.query('compare') !== undefined) return undefined;
  const rest = match[2];
  if (rest === undefined) return anonymousPage(c, document);
  if (rest === 'frame') return frameResponse(c, document, current);
  // Only what the current version uses: older versions' assets stay private.
  const name = decodeSegment(rest);
  if (name === undefined || RESERVED_SEGMENTS.has(name) || !isAssetReferenced(current.html, name)) return undefined;
  return assetResponse(c, document, name);
}

function anonymousPage(c: Context<AppEnv>, document: Document): Response | Promise<Response> {
  const config = c.get('config');
  c.header('Cache-Control', 'private, no-store');
  c.header('Referrer-Policy', 'same-origin');
  return c.html(
    <AnonymousDocumentPage
      document={document}
      csrfToken={csrfTokenFor(c)}
      selfSignup={config.selfSignup}
      signInHref={`/signin?next=${encodeURIComponent(`/d/${document.id}`)}`}
    />,
  );
}
