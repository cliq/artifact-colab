/**
 * App factory: wires up dependency injection (db/config), CSRF protection,
 * and all routes. The MCP endpoint is mounted separately (see mcp.ts) because
 * it is Bearer-authed and skips CSRF.
 */

import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';

import type { Config } from './config.js';
import type { AppEnv } from './context.js';
import type { DB } from './db/index.js';
import { mcpRoutes } from './mcp.js';
import { csrfProtect, sessionAuth } from './middleware.js';
import { documentGate } from './routes/anonymous.js';
import { adminRoutes } from './routes/admin.js';
import { assetFileRoutes } from './routes/assetFiles.js';
import { apiRoutes } from './routes/api.js';
import { authRoutes } from './routes/auth.js';
import { collaborationRoutes } from './routes/collaboration.js';
import { documentRoutes } from './routes/document.js';
import { frameRoutes } from './routes/frame.js';
import { pageRoutes } from './routes/pages.js';
import { publishRoutes } from './routes/publish.js';
import { projectRoutes } from './routes/projects.js';
import { tokensRoutes } from './routes/tokens.js';
import { MAX_ASSET_BYTES } from './services/assets.js';
import { checkUploadTarget } from './services/assetUploads.js';
import { BackupManager } from './services/backups.js';

// Publishing legitimately carries multi-megabyte bodies (5 MB html + 20 MB of
// assets, base64-inflated over MCP); every other endpoint takes small forms
// or JSON. Enforced before anything reads a body — csrfProtect buffers form
// bodies before any auth runs, so without a cap an anonymous POST could hold
// an arbitrarily large body in memory.
const PUBLISH_MAX_BODY_BYTES = 40 * 1024 * 1024;
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const PUBLISH_BODY_PATHS = new Set(['/api/publish', '/mcp']);
// New comments and replies may carry up to four 5 MB images as multipart.
const COMMENT_MAX_BODY_BYTES = 24 * 1024 * 1024;
const COMMENT_UPLOAD_PATH = /^\/api\/(docs\/[^/]+\/comments|comments\/[^/]+\/replies)$/;
// A staged asset upload is one raw file, capped like any single asset. The
// URL is checked before the limiter runs, since the limiter buffers chunked
// bodies: without a live upload id, nobody gets to send one.
const ASSET_UPLOAD_PATH = /^\/api\/uploads\/([^/]+)$/;

export const ROBOTS_HEADER = 'noindex, nofollow, noarchive, nosnippet, noimageindex';

/**
 * /d/ stays crawlable on purpose: a crawler that may not fetch a page never
 * sees its noindex header, and a URL linked from elsewhere can then be indexed
 * bare, publishing the slug. Everything else is off limits, and AI training
 * crawlers (which noindex doesn't bind) are turned away entirely.
 */
export const ROBOTS_TXT = `User-agent: *
Allow: /d/
Disallow: /

User-agent: GPTBot
User-agent: ClaudeBot
User-agent: anthropic-ai
User-agent: CCBot
User-agent: Google-Extended
User-agent: PerplexityBot
User-agent: Bytespider
User-agent: Applebot-Extended
Disallow: /
`;

export function createApp(deps: { db: DB; config: Config; backups?: BackupManager }): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const backups = deps.backups ?? new BackupManager(deps.config.backupDir, deps.db.$client);

  // Nothing this server returns belongs in a search index: artifacts shared
  // as "Anyone with the link" are reachable without signing in, and a header
  // (unlike a meta tag) also covers publisher HTML in the frame and assets.
  // First, so early rejections (body limits, upload checks) carry it too.
  app.use('*', async (c, next) => {
    await next();
    c.res.headers.set('X-Robots-Tag', ROBOTS_HEADER);
  });

  app.use('*', async (c, next) => {
    c.set('db', deps.db);
    c.set('config', deps.config);
    c.set('backups', backups);
    await next();
  });

  const publishBodyLimit = bodyLimit({ maxSize: PUBLISH_MAX_BODY_BYTES });
  const commentBodyLimit = bodyLimit({ maxSize: COMMENT_MAX_BODY_BYTES });
  const defaultBodyLimit = bodyLimit({ maxSize: DEFAULT_MAX_BODY_BYTES });
  const assetUploadBodyLimit = bodyLimit({
    maxSize: MAX_ASSET_BYTES,
    onError: (c) => c.json({ error: 'file exceeds the 4 MB per-asset cap' }, 413),
  });
  app.use('*', async (c, next) => {
    const path = new URL(c.req.url).pathname;
    if (PUBLISH_BODY_PATHS.has(path) || /^\/api\/docs\/[^/]+\/versions$/.test(path)) return publishBodyLimit(c, next);
    const upload = ASSET_UPLOAD_PATH.exec(path);
    if (upload) {
      const target = checkUploadTarget(deps.db, upload[1]!, new Date());
      if (!target.ok) return c.json({ error: target.error }, target.status);
      return assetUploadBodyLimit(c, next);
    }
    return (COMMENT_UPLOAD_PATH.test(path) ? commentBodyLimit : defaultBodyLimit)(c, next);
  });

  app.use('*', csrfProtect());

  app.get('/healthz', (c) => c.json({ ok: true }));
  app.get('/robots.txt', (c) => c.text(ROBOTS_TXT, 200, { 'Cache-Control': 'public, max-age=3600' }));

  // MCP endpoint (Bearer PAT auth; csrfProtect skips /mcp)
  app.route('/', mcpRoutes(deps));

  // Multipart publish endpoint (Bearer PAT auth; csrfProtect skips it, and it
  // must be mounted before the session-authed /api/* middleware below)
  app.route('/', publishRoutes);

  app.route('/', authRoutes);

  // JSON token API (session-authed, 401 on failure)
  app.use('/tokens/*', sessionAuth({ redirect: false }));
  app.use('/tokens', sessionAuth({ redirect: false }));
  app.route('/', tokensRoutes);

  // REST API for the viewer sidebar
  app.use('/api/*', sessionAuth({ redirect: false }));
  app.route('/', apiRoutes);
  app.route('/', collaborationRoutes);
  app.route('/', projectRoutes);

  // Viewer page + sandboxed artifact frame. Signed-in requests continue as
  // before; without a session only reads of "Anyone with the link" artifacts
  // are served, and everything else redirects to sign-in.
  app.use('/d/*', documentGate());
  app.route('/', frameRoutes);
  app.route('/', documentRoutes);
  // Last among /d/* so a named document route always wins over an asset path.
  app.route('/', assetFileRoutes);

  // Admin area (/admin) + team settings (/teams/:id/settings) — session-authed
  // inside, 404s for anyone not authorized to see them.
  app.route('/', adminRoutes);

  // Server-rendered pages (sign-in, document list, token settings) — these
  // apply sessionAuth per-route themselves.
  app.route('/', pageRoutes);

  return app;
}
