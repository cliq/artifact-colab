// @vitest-environment node
//
// Cookie-based auth needs Node's native fetch (see test/server/auth.test.ts).

/**
 * "Anyone with the link" (visibility 'anyone'): visitors without a session
 * read the current version of such an artifact, and only that; every other
 * anonymous request gets the exact sign-in redirect it always got. Signed-in
 * users treat 'anyone' like 'public'. Nothing is indexable.
 */

import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, test } from 'vitest';

import { describeTextAnchor } from '../../src/anchoring/text.js';
import { createApp, ROBOTS_HEADER, ROBOTS_TXT } from '../../src/server/app.js';
import { createSession, createToken, getOrCreateUser } from '../../src/server/auth.js';
import type { Config } from '../../src/server/config.js';
import type { AppEnv } from '../../src/server/context.js';
import { assets, documents, openDb, teamMembers, versions, watches, type DB } from '../../src/server/db/index.js';
import { resolveAnonymousAccess } from '../../src/server/services/access.js';
import { indexVersionHtml } from '../../src/server/services/anchorStates.js';
import { setDocumentVisibility, type DocumentVisibility } from '../../src/server/services/documents.js';
import { baseTestConfig, seedTeamWithDomain } from './teamTestUtils.js';

const QUOTE = 'The launch plan is ready for review.';
const V1_HTML = `<body><p>First draft.</p><p>${QUOTE}</p><img src="shots/old.png"></body>`;
const V2_HTML = `<body><p>Second draft.</p><p>${QUOTE}</p><img src="shots/chart.png"></body>`;
const CSRF = 'test-csrf-token';

describe('anyone with the link', () => {
  let db: DB;
  let config: Config;
  let app: Hono<AppEnv>;
  let ownerId: string;
  let ownerCookie: string;
  let outsiderId: string;
  let outsiderCookie: string;

  function seedDocument(id: string, visibility: DocumentVisibility): void {
    const now = new Date();
    db.insert(documents).values({ id, title: `Doc ${id}`, teamId: 'team-example', createdBy: ownerId, createdAt: now, visibility }).run();
    db.insert(versions).values({ id: `${id}-v1`, documentId: id, number: 1, html: V1_HTML, publishedAt: now, publishedBy: ownerId }).run();
    db.insert(versions).values({ id: `${id}-v2`, documentId: id, number: 2, html: V2_HTML, publishedAt: now, publishedBy: ownerId }).run();
    db.update(documents).set({ currentVersionId: `${id}-v2` }).where(eq(documents.id, id)).run();
  }

  function build(overrides: Partial<Config> = {}): void {
    config = baseTestConfig(overrides);
    app = createApp({ db, config });
  }

  beforeEach(() => {
    db = openDb(':memory:').db;
    seedTeamWithDomain(db, 'team-example', 'example.com');
    const now = new Date();
    const owner = getOrCreateUser(db, 'owner@example.com', now);
    const outsider = getOrCreateUser(db, 'guest@elsewhere.org', now);
    ownerId = owner.id;
    outsiderId = outsider.id;
    ownerCookie = `session=${createSession(db, owner.id, now).token}; csrf=${CSRF}`;
    outsiderCookie = `session=${createSession(db, outsider.id, now).token}; csrf=${CSRF}`;
    for (const visibility of ['private', 'team', 'public', 'anyone'] as const) seedDocument(visibility, visibility);
    db.insert(assets).values({ id: 'asset-1', documentId: 'anyone', name: 'shots/chart.png', mime: 'image/png', data: Buffer.from('png'), createdAt: now }).run();
    db.insert(assets).values({ id: 'asset-old', documentId: 'anyone', name: 'shots/old.png', mime: 'image/png', data: Buffer.from('old'), createdAt: now }).run();
    db.insert(assets).values({ id: 'asset-2', documentId: 'team', name: 'shots/chart.png', mime: 'image/png', data: Buffer.from('png'), createdAt: now }).run();
    build();
  });

  const anonymous = (path: string, init: RequestInit = {}) => app.request(path, init);

  function postJson(cookie: string, path: string, body: unknown) {
    return app.request(path, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': CSRF },
      body: JSON.stringify(body),
    });
  }

  function anchorFor(sentence: string) {
    const text = indexVersionHtml(V2_HTML);
    const start = text.indexOf(sentence);
    return describeTextAnchor(text, start, start + sentence.length);
  }

  /** The response every unauthorized anonymous request must be indistinguishable from. */
  async function expectSignInRedirect(path: string, init: RequestInit = {}) {
    const res = await anonymous(path, init);
    expect(res.status, path).toBe(302);
    expect(res.headers.get('location'), path).toBe(`/signin?next=${encodeURIComponent(path)}`);
    expect(await res.text(), path).toBe('');
  }

  describe('resolveAnonymousAccess', () => {
    test('only an anyone artifact with an active owner resolves, and only while enabled', () => {
      for (const visibility of ['private', 'team', 'public'] as const) {
        expect(resolveAnonymousAccess(db, visibility, true), visibility).toBeUndefined();
      }
      expect(resolveAnonymousAccess(db, 'anyone', true)?.document.id).toBe('anyone');
      expect(resolveAnonymousAccess(db, 'anyone', false)).toBeUndefined();
      expect(resolveAnonymousAccess(db, 'missing', true)).toBeUndefined();
    });

    test('suspends when the owner leaves the owning team', () => {
      db.delete(teamMembers).where(eq(teamMembers.userId, ownerId)).run();
      expect(resolveAnonymousAccess(db, 'anyone', true)).toBeUndefined();
    });
  });

  describe('anonymous visitors', () => {
    test('read the current version of an anyone artifact without comments, history or emails', async () => {
      await postJson(ownerCookie, '/api/docs/anyone/comments', { body: 'internal team note', quotedText: QUOTE, anchor: anchorFor(QUOTE), versionId: 'anyone-v2' });

      const res = await anonymous('/d/anyone');
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(res.headers.get('referrer-policy')).toBe('same-origin');
      const html = await res.text();
      expect(html).toContain('Doc anyone');
      expect(html).toContain('<meta name="robots" content="noindex, nofollow, noarchive"/>');
      expect(html).toContain('<meta property="og:title" content="Doc anyone"/>');
      expect(html).toContain('"anonymous":true');
      expect(html).toContain('Viewing as a guest');
      expect(html).toContain('Sign in to comment');
      expect(html).not.toContain('Sign up to comment');
      expect(html).not.toContain('owner@example.com');
      expect(html).not.toContain('internal team note');
      // Elements, not class names (the shared viewer CSS mentions those).
      expect(html).not.toContain('id="version-picker"');
      expect(html).not.toContain('class="settings-menu share-menu"');
      expect(html).not.toContain('class="watch-form"');
      expect(html).not.toContain('id="comments-sidebar"');
      expect(html).not.toContain('/export.');
      expect(html).toContain('data-src="/d/anyone/frame"');
    });

    test('get sign-up wording when self sign-up is on', async () => {
      build({ selfSignup: true });
      const html = await (await anonymous('/d/anyone')).text();
      expect(html).toContain('Sign up to comment');
      expect(html).toContain('Sign in or create an account to comment');
    });

    test('load the current frame (annotator included) and the artifact assets', async () => {
      for (const path of ['/d/anyone/frame']) {
        const res = await anonymous(path);
        expect(res.status, path).toBe(200);
        const body = await res.text();
        expect(body, path).toContain('Second draft.');
        expect(res.headers.get('content-security-policy'), path).toContain('sandbox allow-scripts');
        expect(res.headers.get('referrer-policy'), path).toBe('same-origin');
      }
      const asset = await anonymous('/d/anyone/shots/chart.png');
      expect(asset.status).toBe(200);
      expect(asset.headers.get('content-type')).toBe('image/png');
      expect(asset.headers.get('content-security-policy')).toContain('sandbox');
    });

    test('get the identical sign-in redirect for everything else', async () => {
      const paths = [
        '/d/missing', '/d/private', '/d/team', '/d/public',
        '/d/missing/frame', '/d/team/frame', '/d/public/frame', '/d/team/shots/chart.png',
        '/d/anyone?version=1', '/d/anyone?version=2', '/d/anyone?compare=1', '/d/anyone/frame?version=1', '/d/anyone/frame?version=2',
        '/d/anyone/delete', '/d/anyone/missing.png', '/d/anyone/',
        // Stored, but referenced only by version 1.
        '/d/anyone/shots/old.png',
      ];
      for (const path of paths) await expectSignInRedirect(path);
      for (const action of ['watch', 'share', 'delete']) {
        await expectSignInRedirect(`/d/anyone/${action}`, {
          method: 'POST',
          headers: { cookie: `csrf=${CSRF}`, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ _csrf: CSRF, visibility: 'team', watching: 'true' }).toString(),
        });
      }
      expect((await db.select().from(documents).where(eq(documents.id, 'anyone')).get())?.visibility).toBe('anyone');
    });

    test('never get an asset in place of a named route', async () => {
      db.insert(assets).values({ id: 'asset-delete', documentId: 'anyone', name: 'delete', mime: 'image/png', data: Buffer.from('x'), createdAt: new Date() }).run();
      db.update(versions).set({ html: `${V2_HTML}<img src="delete">` }).where(eq(versions.id, 'anyone-v2')).run();
      await expectSignInRedirect('/d/anyone/delete');
    });

    test('cannot use the API', async () => {
      for (const path of ['/api/docs/anyone', '/api/docs/anyone/comments', '/api/docs/anyone/export.json', '/api/docs/anyone/export.zip']) {
        expect((await anonymous(path)).status, path).toBe(401);
      }
    });

    test('lose access when the artifact narrows, the owner leaves, or the instance switch is off', async () => {
      setDocumentVisibility(db, db.select().from(documents).where(eq(documents.id, 'anyone')).get()!, 'public');
      await expectSignInRedirect('/d/anyone');
      setDocumentVisibility(db, db.select().from(documents).where(eq(documents.id, 'anyone')).get()!, 'anyone');
      expect((await anonymous('/d/anyone')).status).toBe(200);

      build({ anonymousLinks: false });
      await expectSignInRedirect('/d/anyone');
      await expectSignInRedirect('/d/anyone/frame');
      build();

      db.delete(teamMembers).where(eq(teamMembers.userId, ownerId)).run();
      await expectSignInRedirect('/d/anyone');
    });
  });

  describe('signed-in users', () => {
    test('a non-member reads, comments on and watches an anyone artifact like a public one', async () => {
      const page = await app.request('/d/anyone', { headers: { cookie: outsiderCookie } });
      expect(page.status).toBe(200);
      expect(await page.text()).not.toContain('"anonymous":true');
      expect((await app.request('/d/anyone?version=1', { headers: { cookie: outsiderCookie } })).status).toBe(200);

      const comment = await postJson(outsiderCookie, '/api/docs/anyone/comments', { body: 'from outside', quotedText: QUOTE, anchor: anchorFor(QUOTE), versionId: 'anyone-v2' });
      expect(comment.status).toBe(201);
      expect(db.select().from(watches).where(eq(watches.userId, outsiderId)).all().map((w) => w.documentId)).toEqual(['anyone']);

      const home = await (await app.request('/', { headers: { cookie: outsiderCookie } })).text();
      expect(home).toContain('Shared with you');
      expect(home).toContain('Doc anyone');
    });

    test('narrowing to team prunes outsider watches and 404s them', async () => {
      await postJson(outsiderCookie, '/api/docs/anyone/comments', { body: 'from outside', quotedText: QUOTE, anchor: anchorFor(QUOTE), versionId: 'anyone-v2' });
      const res = await app.request('/d/anyone/share', {
        method: 'POST',
        headers: { cookie: ownerCookie, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ _csrf: CSRF, visibility: 'team' }).toString(),
      });
      expect(res.status).toBe(302);
      expect(db.select().from(watches).where(eq(watches.userId, outsiderId)).all()).toEqual([]);
      expect((await app.request('/d/anyone', { headers: { cookie: outsiderCookie } })).status).toBe(404);
      await expectSignInRedirect('/d/anyone');
    });

    test('the share menu offers anyone with the link only while the instance allows it', async () => {
      const share = (visibility: string) =>
        app.request('/d/team/share', {
          method: 'POST',
          headers: { cookie: ownerCookie, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ _csrf: CSRF, visibility }).toString(),
        });
      expect(await (await app.request('/d/team', { headers: { cookie: ownerCookie } })).text()).toContain('value="anyone"');
      expect((await share('anyone')).status).toBe(302);
      expect(db.select().from(documents).where(eq(documents.id, 'team')).get()?.visibility).toBe('anyone');

      build({ anonymousLinks: false });
      const page = await (await app.request('/d/team', { headers: { cookie: ownerCookie } })).text();
      expect(page).not.toContain('value="anyone"');
      // Shown as what it behaves like.
      expect(page).toMatch(/value="public"[\s\S]*?aria-checked="true"/);
      expect((await share('anyone')).status).toBe(400);
      // Lists don't advertise access the instance no longer grants.
      const home = await (await app.request('/', { headers: { cookie: ownerCookie } })).text();
      expect(home).not.toContain('share-badge-anyone');
      expect(home).toContain('share-badge-public');
      expect((await share('team')).status).toBe(302);
    });
  });

  describe('publishing', () => {
    test('/api/publish accepts anyone, and refuses it when the switch is off', async () => {
      const token = createToken(db, ownerId, 'team-example', 'test', new Date()).plaintext;
      const publish = (visibility: string) => {
        const form = new FormData();
        form.set('title', 'Published');
        form.set('html', '<p>hello</p>');
        form.set('visibility', visibility);
        return app.request('/api/publish', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form });
      };
      const ok = await publish('anyone');
      expect(ok.status).toBe(200);
      const { url } = (await ok.json()) as { url: string };
      const slug = url.split('/d/')[1]!;
      expect(db.select().from(documents).where(eq(documents.id, slug)).get()?.visibility).toBe('anyone');
      expect((await anonymous(`/d/${slug}`)).status).toBe(200);

      build({ anonymousLinks: false });
      const refused = await publish('anyone');
      expect(refused.status).toBe(400);
      expect(await refused.text()).toContain('anonymous links are disabled');
    });
  });

  describe('indexing', () => {
    test('every response says noindex, including redirects and the frame', async () => {
      for (const res of [
        await anonymous('/d/anyone'),
        await anonymous('/d/anyone/frame'),
        await anonymous('/d/anyone/shots/chart.png'),
        await anonymous('/d/team'),
        await anonymous('/signin'),
        await app.request('/d/team', { headers: { cookie: ownerCookie } }),
      ]) {
        expect(res.headers.get('x-robots-tag')).toBe(ROBOTS_HEADER);
      }
    });

    test('early rejections carry it too', async () => {
      const res = await app.request('/api/publish', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x'.repeat(41 * 1024 * 1024) });
      expect(res.status).toBe(413);
      expect(res.headers.get('x-robots-tag')).toBe(ROBOTS_HEADER);
    });

    test('robots.txt lets crawlers see the noindex on /d/ and keeps them out elsewhere', async () => {
      const res = await anonymous('/robots.txt');
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toBe(ROBOTS_TXT);
      expect(body).toContain('Allow: /d/');
      expect(body).toContain('User-agent: GPTBot');
    });
  });
});
