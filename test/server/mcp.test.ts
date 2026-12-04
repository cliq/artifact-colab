// @vitest-environment node

/**
 * Integration tests for the MCP endpoint, speaking JSON-RPC over the
 * Streamable HTTP transport through app.request() with a real PAT — the same
 * path an MCP client takes.
 */

import { Hono } from 'hono';
import { beforeAll, describe, expect, test } from 'vitest';

import { createApp } from '../../src/server/app.js';
import { createToken, getOrCreateUser } from '../../src/server/auth.js';
import type { Config } from '../../src/server/config.js';
import type { AppEnv } from '../../src/server/context.js';
import { assets, comments, documentCollaborators, documents, openDb, tokens, versions, type DB } from '../../src/server/db/index.js';
import { indexVersionHtml } from '../../src/server/services/anchorStates.js';
import { baseTestConfig, seedTeamWithDomain } from './teamTestUtils.js';
import { inlineAssets } from '../../src/server/services/assets.js';
import { describeTextAnchor } from '../../src/anchoring/text.js';
import { eq } from 'drizzle-orm';

const V1_HTML = `<!DOCTYPE html><html><body>
<h1>Quarterly Report</h1>
<p>Revenue grew steadily across all segments this quarter.</p>
<p>The churn number needs a second look before we publish.</p>
</body></html>`;

// v2 keeps the revenue sentence, drops the churn sentence entirely.
const V2_HTML = `<!DOCTYPE html><html><body>
<h1>Quarterly Report</h1>
<p>Revenue grew steadily across all segments this quarter.</p>
<p>Churn was restated after the data pipeline fix.</p>
</body></html>`;

describe('mcp', () => {
  let db: DB;
  let app: Hono<AppEnv>;
  let pat: string;
  let patId: string;
  let rpcId = 0;

  beforeAll(() => {
    const opened = openDb(':memory:');
    db = opened.db;
    const config: Config = baseTestConfig({ baseUrl: 'http://colab.example.com' });
    seedTeamWithDomain(db, 'team-example', 'example.com');
    seedTeamWithDomain(db, 'team-evil', 'evil.com');
    app = createApp({ db, config });
    const user = getOrCreateUser(db, 'alice@example.com', new Date());
    const created = createToken(db, user.id, 'team-example', 'Claude Code', new Date());
    pat = created.plaintext;
    patId = created.id;
  });

  async function rpc(method: string, params: unknown, token = pat): Promise<Response> {
    return app.request('/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    });
  }

  /** Extract the JSON-RPC result from a JSON or SSE response. */
  async function rpcResult(res: Response): Promise<any> {
    expect(res.status).toBe(200);
    const text = await res.text();
    const contentType = res.headers.get('content-type') ?? '';
    let payload: any;
    if (contentType.includes('text/event-stream')) {
      const dataLines = text.split('\n').filter((l) => l.startsWith('data:'));
      payload = JSON.parse(dataLines[dataLines.length - 1]!.slice(5));
    } else {
      payload = JSON.parse(text);
    }
    expect(payload.error, JSON.stringify(payload.error)).toBeUndefined();
    return payload.result;
  }

  async function callTool(name: string, args: unknown, token = pat): Promise<any> {
    const res = await rpc('tools/call', { name, arguments: args }, token);
    return rpcResult(res);
  }

  test('rejects missing/bad bearer token with bare WWW-Authenticate', async () => {
    const noAuth = await app.request('/mcp', { method: 'POST', body: '{}' });
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get('www-authenticate')).toBe('Bearer');

    const badAuth = await rpc('tools/list', {}, 'acp_definitelywrong');
    expect(badAuth.status).toBe(401);
    expect(badAuth.headers.get('www-authenticate')).toBe('Bearer');
  });

  test('only tool calls record token use, not the connect handshake', async () => {
    const lastUsed = () => db.select({ at: tokens.lastUsedAt }).from(tokens).where(eq(tokens.id, patId)).get()?.at ?? null;
    expect(lastUsed()).toBeNull();

    await rpcResult(await rpc('tools/list', {}));
    expect(lastUsed()).toBeNull();

    await callTool('get_artifact', { document_id: 'nope' });
    expect(lastUsed()).not.toBeNull();
  });

  test('lists the fourteen tools', async () => {
    const result = await rpcResult(await rpc('tools/list', {}));
    const names = result.tools.map((t: any) => t.name).sort();
    expect(names).toEqual([
      'add_comment',
      'delete_artifact',
      'delete_comment',
      'edit_artifact',
      'edit_comment',
      'get_artifact',
      'get_comment_image',
      'get_comments',
      'list_artifacts',
      'list_projects',
      'move_artifact',
      'prepare_asset_upload',
      'publish_artifact',
      'resolve_comment',
    ]);
  });

  test('publish_artifact steers large assets to prepare_asset_upload in the same publish', async () => {
    const result = await rpcResult(await rpc('tools/list', {}));
    const publish = result.tools.find((t: any) => t.name === 'publish_artifact');
    expect(publish.description).toContain('under about 200 KB');
    expect(publish.description).toContain('call prepare_asset_upload first');
    expect(publish.description).toContain('every publish creates a new version');
  });

  let documentId: string;

  test('publish_artifact creates a document and returns its URL', async () => {
    const result = await callTool('publish_artifact', { title: 'Quarterly Report', html: V1_HTML });
    expect(result.isError).toBeFalsy();
    const text = result.content[0].text as string;
    expect(text).toContain('http://colab.example.com/d/');
    documentId = text.match(/document_id: (\w+)/)![1]!;
    expect(documentId).toHaveLength(10);
    expect(text).toContain('project: Unfiled');
    expect(text).toContain('project_created: false');
  });

  test('publishes into Projects, lists them, and moves without creating a version', async () => {
    const published = await callTool('publish_artifact', {
      title: 'Launch brief',
      html: '<h1>Launch</h1>',
      project: '  Website   launch ',
    });
    expect(published.isError, published.content[0].text).toBeFalsy();
    const publishText = published.content[0].text as string;
    expect(publishText).toContain('project: Website launch');
    expect(publishText).toContain('project_created: true');
    const projectDocId = publishText.match(/document_id: (\w+)/)![1]!;

    const listed = await callTool('list_projects', {});
    const payload = JSON.parse(listed.content[0].text);
    expect(payload.projects).toEqual([
      expect.objectContaining({
        name: 'Website launch',
        url: expect.stringMatching(/^http:\/\/colab\.example\.com\/p\//),
        artifact_count: 1,
        open_comment_count: 0,
      }),
    ]);

    const fetched = await callTool('get_artifact', { document_id: projectDocId });
    expect(fetched.content[0].text).toContain('Project: Website launch (http://colab.example.com/p/');

    const cleared = await callTool('move_artifact', { document_id: projectDocId, project: null });
    expect(cleared.isError, cleared.content[0].text).toBeFalsy();
    expect(cleared.content[0].text).toContain('Unfiled');
    expect((await callTool('get_artifact', { document_id: projectDocId })).content[0].text).toContain('Project: Unfiled');

    const restored = await callTool('move_artifact', { document_id: projectDocId, project: 'website LAUNCH' });
    expect(restored.isError, restored.content[0].text).toBeFalsy();
    expect(restored.content[0].text).toContain('Website launch');
    const versionsAfterMoves = db.select().from(versions).where(eq(versions.documentId, projectDocId)).all();
    expect(versionsAfterMoves).toHaveLength(1);

    const unknown = await callTool('move_artifact', { document_id: projectDocId, project: 'Unknown Project' });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toContain('Project not found');

    const mallory = getOrCreateUser(db, 'mallory@evil.com', new Date());
    const malloryPat = createToken(db, mallory.id, 'team-evil', 'evil', new Date()).plaintext;
    expect(JSON.parse((await callTool('list_projects', {}, malloryPat)).content[0].text).projects).toEqual([]);
    const crossTeamMove = await callTool('move_artifact', { document_id: projectDocId, project: null }, malloryPat);
    expect(crossTeamMove.isError).toBe(true);
    expect(crossTeamMove.content[0].text).toContain('Artifact not found');
  });

  test('move_artifact rejects a private Viewer even when the Project is visible', async () => {
    const published = await callTool('publish_artifact', {
      title: 'Private brief',
      html: '<p>private</p>',
      visibility: 'private',
      project: 'Private work',
    });
    const privateDocId = (published.content[0].text as string).match(/document_id: (\w+)/)![1]!;
    const alice = getOrCreateUser(db, 'alice@example.com', new Date());
    const bob = getOrCreateUser(db, 'bob@example.com', new Date());
    db.insert(documentCollaborators)
      .values({
        documentId: privateDocId,
        userId: bob.id,
        role: 'viewer',
        grantedBy: alice.id,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .run();
    const bobPat = createToken(db, bob.id, 'team-example', 'viewer', new Date()).plaintext;
    const visible = JSON.parse((await callTool('list_projects', {}, bobPat)).content[0].text).projects;
    expect(visible.map((project: any) => project.name)).toContain('Private work');

    const refused = await callTool('move_artifact', { document_id: privateDocId, project: null }, bobPat);
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('cannot move');
  });

  test('list_artifacts lists readable artifacts by Project, Unfiled, or the whole team', async () => {
    const titles = async (args: unknown, token = pat) => {
      const result = await callTool('list_artifacts', args, token);
      expect(result.isError, result.content[0].text).toBeFalsy();
      return JSON.parse(result.content[0].text).artifacts.map((a: any) => a.title).sort();
    };

    expect(await titles({})).toEqual(['Launch brief', 'Private brief', 'Quarterly Report']);
    expect(await titles({ project: null })).toEqual(['Quarterly Report']);

    const inProject = JSON.parse((await callTool('list_artifacts', { project: 'website LAUNCH' })).content[0].text).artifacts;
    expect(inProject).toEqual([
      expect.objectContaining({
        document_id: expect.any(String),
        title: 'Launch brief',
        url: expect.stringMatching(/^http:\/\/colab\.example\.com\/d\//),
        project: 'Website launch',
        visibility: 'team',
        owner: 'alice@example.com',
        role: 'owner',
        version_count: 1,
        open_comment_count: 0,
      }),
    ]);

    const unknown = await callTool('list_artifacts', { project: 'Unknown Project' });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toContain('Project not found');

    // A private artifact shows only to its owner and collaborators.
    const bob = getOrCreateUser(db, 'bob@example.com', new Date());
    const bobPat = createToken(db, bob.id, 'team-example', 'bob lister', new Date()).plaintext;
    const bobPrivate = JSON.parse((await callTool('list_artifacts', { project: 'Private work' }, bobPat)).content[0].text).artifacts;
    expect(bobPrivate).toEqual([expect.objectContaining({ title: 'Private brief', role: 'viewer' })]);
    const carol = getOrCreateUser(db, 'carol@example.com', new Date());
    const carolPat = createToken(db, carol.id, 'team-example', 'carol lister', new Date()).plaintext;
    expect(await titles({}, carolPat)).toEqual(['Launch brief', 'Quarterly Report']);

    const mallory = getOrCreateUser(db, 'mallory@evil.com', new Date());
    const malloryPat = createToken(db, mallory.id, 'team-evil', 'evil lister', new Date()).plaintext;
    expect(await titles({}, malloryPat)).toEqual([]);
    const crossTeam = await callTool('list_artifacts', { project: 'Website launch' }, malloryPat);
    expect(crossTeam.isError).toBe(true);
    expect(crossTeam.content[0].text).toContain('Project not found');
  });

  test('publish_artifact rejects oversized html', async () => {
    const result = await callTool('publish_artifact', { title: 'Big', html: 'x'.repeat(5 * 1024 * 1024 + 1) });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('5 MB');
  });

  test('publish_artifact with unknown document_id errors', async () => {
    const result = await callTool('publish_artifact', { title: 'X', html: '<p>x</p>', document_id: 'nope123456' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('unknown document_id');
  });

  test('cross-team publish is rejected as unknown document', async () => {
    const mallory = getOrCreateUser(db, 'mallory@evil.com', new Date());
    const malloryPat = createToken(db, mallory.id, 'team-evil', 'evil', new Date()).plaintext;
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${malloryPat}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: ++rpcId,
        method: 'tools/call',
        params: { name: 'publish_artifact', arguments: { title: 'Takeover', html: '<p>x</p>', document_id: documentId } },
      }),
    });
    const result = await rpcResult(res);
    expect(result.isError).toBe(true);
  });

  let commentId: string;

  test('get_comments returns threads with anchor state', async () => {
    // Comment via direct insert, anchored to the churn sentence of v1.
    const version = db.select().from(versions).where(eq(versions.documentId, documentId)).get()!;
    const text = indexVersionHtml(V1_HTML);
    const quote = 'The churn number needs a second look';
    const start = text.indexOf(quote);
    expect(start).toBeGreaterThan(-1);
    const anchor = describeTextAnchor(text, start, start + quote.length);
    const author = getOrCreateUser(db, 'bob@example.com', new Date());
    commentId = 'c0ffee0000000001';
    db.insert(comments)
      .values({
        id: commentId,
        documentId,
        parentId: null,
        authorId: author.id,
        body: 'Double-check this against finance numbers.',
        quotedText: quote,
        anchor: JSON.stringify(anchor),
        status: 'open',
        createdVersionId: version.id,
        createdAt: new Date(),
      })
      .run();

    const result = await callTool('get_comments', { document_id: documentId });
    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(result.content[0].text);
    expect(payload.comments).toHaveLength(1);
    expect(payload.comments[0].quotedText).toBe(quote);
    expect(payload.comments[0].author.email).toBe('bob@example.com');
    // Typed in the UI (well, inserted directly): no token attribution.
    expect(payload.comments[0].author.viaToken).toBeNull();
  });

  let agentCommentId: string;

  test('add_comment opens a thread anchored on the quoted passage, attributed to the token', async () => {
    // Sloppy whitespace and a curly apostrophe-free quote: normalization makes it match.
    const result = await callTool('add_comment', {
      document_id: documentId,
      quoted_text: 'Revenue grew   steadily across\nall segments',
      body: 'Which segments specifically? A breakdown would help.',
    });
    expect(result.isError, result.content[0].text).toBeFalsy();
    const text = result.content[0].text as string;
    expect(text).toContain('version 1');
    expect(text).toContain('via token "Claude Code"');
    agentCommentId = text.match(/Comment (\w+) added/)![1]!;

    const payload = JSON.parse((await callTool('get_comments', { document_id: documentId })).content[0].text);
    const thread = payload.comments.find((c: any) => c.id === agentCommentId);
    expect(thread).toBeDefined();
    expect(thread.quotedText).toBe('Revenue grew steadily across all segments');
    expect(thread.anchorState.state).toBe('anchored');
    expect(thread.author.email).toBe('alice@example.com');
    expect(thread.author.viaToken).toEqual({ id: patId, label: 'Claude Code' });

    const row = db.select().from(comments).where(eq(comments.id, agentCommentId)).get()!;
    expect(row.viaTokenId).toBe(patId);
    expect(row.viaTokenLabel).toBe('Claude Code');
  });

  test('add_comment rejects quotes that are missing, ambiguous, or mixed with a reply target', async () => {
    const missing = await callTool('add_comment', { document_id: documentId, quoted_text: 'not in the document', body: 'x' });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain('was not found in version 1');

    const ambiguous = await callTool('add_comment', { document_id: documentId, quoted_text: 'e', body: 'x' });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.content[0].text).toContain('occurs');
    expect(ambiguous.content[0].text).toContain('exactly once');

    const empty = await callTool('add_comment', { document_id: documentId, quoted_text: '   ', body: 'x' });
    expect(empty.isError).toBe(true);
    expect(empty.content[0].text).toContain('empty');

    const neither = await callTool('add_comment', { document_id: documentId, body: 'x' });
    expect(neither.isError).toBe(true);
    expect(neither.content[0].text).toContain('comment_id');

    const both = await callTool('add_comment', { document_id: documentId, quoted_text: 'Revenue', comment_id: commentId, body: 'x' });
    expect(both.isError).toBe(true);
    expect(both.content[0].text).toContain('not both');

    const unknownDoc = await callTool('add_comment', { document_id: 'nope123456', quoted_text: 'Revenue', body: 'x' });
    expect(unknownDoc.isError).toBe(true);
    expect(unknownDoc.content[0].text).toContain('unknown document_id');
  });

  test('add_comment with comment_id replies to the thread, even when given a reply id', async () => {
    const first = await callTool('add_comment', { comment_id: commentId, body: 'Checked with finance: the number holds.' });
    expect(first.isError, first.content[0].text).toBeFalsy();
    const replyId = (first.content[0].text as string).match(/Reply (\w+) added to thread/)![1]!;
    expect(first.content[0].text).toContain(`thread ${commentId}`);

    const second = await callTool('add_comment', { comment_id: replyId, body: 'Adding the source link below.' });
    expect(second.isError, second.content[0].text).toBeFalsy();
    expect(second.content[0].text).toContain(`thread ${commentId}`);

    const payload = JSON.parse((await callTool('get_comments', { document_id: documentId })).content[0].text);
    const thread = payload.comments.find((c: any) => c.id === commentId);
    expect(thread.replies.map((r: any) => r.body)).toEqual(['Checked with finance: the number holds.', 'Adding the source link below.']);
    expect(thread.replies[0].author.email).toBe('alice@example.com');
    expect(thread.replies[0].author.viaToken).toEqual({ id: patId, label: 'Claude Code' });

    const unknown = await callTool('add_comment', { comment_id: 'doesnotexist', body: 'x' });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toContain('unknown comment_id');

    const mismatch = await callTool('add_comment', { comment_id: commentId, document_id: 'other12345', body: 'x' });
    expect(mismatch.isError).toBe(true);
    expect(mismatch.content[0].text).toContain('belongs to document');
  });

  test("add_comment can't reach another team's threads", async () => {
    const mallory = getOrCreateUser(db, 'mallory@evil.com', new Date());
    const malloryPat = createToken(db, mallory.id, 'team-evil', 'evil', new Date()).plaintext;
    const reply = await rpcResult(
      await rpc('tools/call', { name: 'add_comment', arguments: { comment_id: commentId, body: 'hi' } }, malloryPat),
    );
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain('unknown comment_id');

    const thread = await rpcResult(
      await rpc('tools/call', { name: 'add_comment', arguments: { document_id: documentId, quoted_text: 'Revenue', body: 'hi' } }, malloryPat),
    );
    expect(thread.isError).toBe(true);
    expect(thread.content[0].text).toContain('unknown document_id');
  });

  test('edit_comment rewrites a comment the agent posted and marks it edited', async () => {
    const result = await callTool('edit_comment', { comment_id: agentCommentId, body: 'Which **segments**?\n\n- EMEA\n- APAC' });
    expect(result.isError, result.content[0].text).toBeFalsy();
    expect(result.content[0].text).toContain(`Comment ${agentCommentId}`);

    const row = db.select().from(comments).where(eq(comments.id, agentCommentId)).get()!;
    expect(row.body).toBe('Which **segments**?\n\n- EMEA\n- APAC');
    expect(row.editedAt).not.toBeNull();
    expect(row.viaTokenLabel).toBe('Claude Code');
  });

  test("edit_comment refuses other people's comments, the owner's own typed comments, and other teams", async () => {
    const someoneElse = await callTool('edit_comment', { comment_id: commentId, body: 'x' });
    expect(someoneElse.isError).toBe(true);
    expect(someoneElse.content[0].text).toContain('only its author');

    const alice = getOrCreateUser(db, 'alice@example.com', new Date());
    const typed = db.select().from(comments).where(eq(comments.id, commentId)).get()!;
    db.insert(comments).values({ ...typed, id: 'typedbyalice0001', authorId: alice.id, body: 'I typed this.' }).run();
    const typedByOwner = await callTool('edit_comment', { comment_id: 'typedbyalice0001', body: 'x' });
    expect(typedByOwner.isError).toBe(true);
    expect(typedByOwner.content[0].text).toContain('web UI');
    expect(db.select().from(comments).where(eq(comments.id, 'typedbyalice0001')).get()!.body).toBe('I typed this.');
    db.delete(comments).where(eq(comments.id, 'typedbyalice0001')).run();

    const unknown = await callTool('edit_comment', { comment_id: 'doesnotexist', body: 'x' });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toContain('unknown comment_id');

    const mallory = getOrCreateUser(db, 'mallory@evil.com', new Date());
    const malloryPat = createToken(db, mallory.id, 'team-evil', 'evil', new Date()).plaintext;
    const crossTeam = await callTool('edit_comment', { comment_id: agentCommentId, body: 'x' }, malloryPat);
    expect(crossTeam.isError).toBe(true);
    expect(crossTeam.content[0].text).toContain('unknown comment_id');
  });

  test('republish reports the orphaned comment and updates anchor states', async () => {
    const result = await callTool('publish_artifact', {
      title: 'Quarterly Report',
      html: V2_HTML,
      document_id: documentId,
    });
    expect(result.isError).toBeFalsy();
    const text = result.content[0].text as string;
    expect(text).toContain('version 2');
    expect(text).toContain('1 previously-anchored comment no longer match');

    const after = await callTool('get_comments', { document_id: documentId });
    const payload = JSON.parse(after.content[0].text);
    expect(payload.comments.find((c: any) => c.id === commentId).anchorState.state).toBe('orphaned');
    expect(payload.comments.find((c: any) => c.id === agentCommentId).anchorState.state).toBe('anchored');
  });

  test('get_artifact returns small artifacts inline, latest version by default', async () => {
    const result = await callTool('get_artifact', { document_id: documentId });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('version 2');
    expect(result.content[1].text).toBe(V2_HTML);
  });

  test('get_artifact fetches an older version by number', async () => {
    const result = await callTool('get_artifact', { document_id: documentId, version: 1 });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('version 1');
    expect(result.content[1].text).toBe(V1_HTML);
  });

  test('get_artifact errors on unknown document or version', async () => {
    const unknownDoc = await callTool('get_artifact', { document_id: 'nope123456' });
    expect(unknownDoc.isError).toBe(true);
    expect(unknownDoc.content[0].text).toContain('unknown document_id');

    const unknownVersion = await callTool('get_artifact', { document_id: documentId, version: 99 });
    expect(unknownVersion.isError).toBe(true);
    expect(unknownVersion.content[0].text).toContain('no version 99');
  });

  test('get_artifact returns a curl command instead of inlining large artifacts', async () => {
    const bigHtml = `<body>${'x'.repeat(60 * 1024)}</body>`;
    const published = await callTool('publish_artifact', { title: 'Big one', html: bigHtml });
    const bigDocId = (published.content[0].text as string).match(/document_id: (\w+)/)![1]!;

    const result = await callTool('get_artifact', { document_id: bigDocId });
    expect(result.isError).toBeFalsy();
    expect(result.content).toHaveLength(1);
    const text = result.content[0].text as string;
    expect(text).toContain('too large to return inline');
    expect(text).toContain(`curl -H "Authorization: Bearer $TOKEN" "http://colab.example.com/api/docs/${bigDocId}/raw?version=1"`);
    expect(text).not.toContain('xxxx');
  });

  test('resolve_comment resolves and get_comments status filter works', async () => {
    const result = await callTool('resolve_comment', { comment_id: commentId });
    expect(result.isError).toBeFalsy();

    const open = await callTool('get_comments', { document_id: documentId, status: 'open' });
    expect(JSON.parse(open.content[0].text).comments.map((c: any) => c.id)).toEqual([agentCommentId]);
    const resolved = await callTool('get_comments', { document_id: documentId, status: 'resolved' });
    expect(JSON.parse(resolved.content[0].text).comments.map((c: any) => c.id)).toEqual([commentId]);
  });

  test('resolve_comment on unknown/reply id errors', async () => {
    const result = await callTool('resolve_comment', { comment_id: 'doesnotexist' });
    expect(result.isError).toBe(true);
  });

  test('delete_artifact on unknown id errors', async () => {
    const result = await callTool('delete_artifact', { document_id: 'nope123456' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('unknown document_id');
  });

  test("delete_artifact refuses another user's document", async () => {
    const bob = getOrCreateUser(db, 'bob@example.com', new Date());
    const bobPat = createToken(db, bob.id, 'team-example', 'bob', new Date()).plaintext;
    const published = await rpcResult(
      await rpc('tools/call', { name: 'publish_artifact', arguments: { title: "Bob's doc", html: '<p>bob</p>' } }, bobPat),
    );
    const bobDocId = (published.content[0].text as string).match(/document_id: (\w+)/)![1]!;

    // Alice's token, Bob's document: same team, different creator.
    const refused = await callTool('delete_artifact', { document_id: bobDocId });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('created by another user');

    const stillThere = await callTool('get_artifact', { document_id: bobDocId });
    expect(stillThere.isError).toBeFalsy();
  });

  test('delete_artifact removes the document and everything attached to it', async () => {
    const result = await callTool('delete_artifact', { document_id: documentId });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('Deleted "Quarterly Report"');

    const gone = await callTool('get_artifact', { document_id: documentId });
    expect(gone.isError).toBe(true);
    expect(gone.content[0].text).toContain('unknown document_id');

    expect(db.select().from(versions).where(eq(versions.documentId, documentId)).all()).toHaveLength(0);
    expect(db.select().from(comments).where(eq(comments.documentId, documentId)).all()).toHaveLength(0);
  });
  describe('edit_artifact', () => {
    const publish = async (args: Record<string, unknown>, token = pat) => {
      const result = await callTool('publish_artifact', args, token);
      expect(result.isError, result.content[0].text).toBeFalsy();
      return (result.content[0].text as string).match(/document_id: (\w+)/)![1]!;
    };
    const versionCount = (docId: string) => db.select().from(versions).where(eq(versions.documentId, docId)).all().length;
    const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const source = async (docId: string) => (await callTool('get_artifact', { document_id: docId })).content[1].text as string;

    test('applies ordered edits to the current HTML and publishes a new version', async () => {
      const docId = await publish({ title: 'Release notes', html: '<h1>Release 1.0</h1><p>Fixes: none.</p><p>Owner: TBD</p>' });
      const result = await callTool('edit_artifact', {
        document_id: docId,
        expected_version: 1,
        edits: [
          { old_str: 'Release 1.0', new_str: 'Release 1.1' },
          { old_str: 'Fixes: none.', new_str: 'Fixes: library crash.' },
          { old_str: 'Release 1.1</h1>', new_str: 'Release 1.1 (beta)</h1>' },
        ],
      });
      expect(result.isError, result.content[0].text).toBeFalsy();
      const text = result.content[0].text as string;
      expect(text).toContain('Applied 3 edits to version 1 and published version 2');
      expect(text).toContain(`document_id: ${docId}`);
      expect(await source(docId)).toBe('<h1>Release 1.1 (beta)</h1><p>Fixes: library crash.</p><p>Owner: TBD</p>');
      const header = (await callTool('get_artifact', { document_id: docId })).content[0].text as string;
      expect(header).toContain('"Release notes"');
    });

    test('replace_all replaces every occurrence and title renames', async () => {
      const docId = await publish({ title: 'Draft', html: '<p>foo</p><p>foo</p>' });
      const ambiguous = await callTool('edit_artifact', { document_id: docId, edits: [{ old_str: 'foo', new_str: 'bar' }] });
      expect(ambiguous.isError).toBe(true);
      expect(ambiguous.content[0].text).toContain('edit 1 (old_str "foo") occurs 2 times');

      const result = await callTool('edit_artifact', {
        document_id: docId,
        title: 'Final',
        edits: [{ old_str: 'foo', new_str: 'bar', replace_all: true }],
      });
      expect(result.isError, result.content[0].text).toBeFalsy();
      expect(await source(docId)).toBe('<p>bar</p><p>bar</p>');
      expect((await callTool('get_artifact', { document_id: docId })).content[0].text).toContain('"Final"');
    });

    test('edits Markdown-published artifacts as Markdown', async () => {
      const docId = await publish({ title: 'Notes', markdown: '# Notes\n\n- alpha\n- beta\n' });
      const result = await callTool('edit_artifact', { document_id: docId, edits: [{ old_str: '- beta\n', new_str: '- beta\n- gamma\n' }] });
      expect(result.isError, result.content[0].text).toBeFalsy();
      const fetched = await callTool('get_artifact', { document_id: docId });
      expect(fetched.content[0].text).toContain('version 2');
      expect(fetched.content[0].text).toContain('published as Markdown');
      expect(fetched.content[1].text).toBe('# Notes\n\n- alpha\n- beta\n- gamma\n');
      const latest = db.select().from(versions).where(eq(versions.documentId, docId)).all().find((v) => v.number === 2)!;
      expect(latest.html).toContain('gamma');
    });

    test('a miss anywhere publishes nothing and names the edit', async () => {
      const docId = await publish({ title: 'Atomic', html: '<p>one</p><p>two</p>' });
      const missing = await callTool('edit_artifact', {
        document_id: docId,
        edits: [
          { old_str: 'one', new_str: 'uno' },
          { old_str: 'three', new_str: 'tres' },
        ],
      });
      expect(missing.isError).toBe(true);
      const message = missing.content[0].text as string;
      expect(message).toContain('edit 2 (old_str "three") was not found');
      expect(message).toContain("version 1's HTML");
      expect(message).toContain('Nothing was published');

      // Later edits see the text the earlier ones left behind.
      const chained = await callTool('edit_artifact', {
        document_id: docId,
        edits: [
          { old_str: 'one', new_str: 'uno' },
          { old_str: 'one', new_str: 'eins' },
        ],
      });
      expect(chained.isError).toBe(true);
      expect(chained.content[0].text).toContain('after applying the edits before it');

      const noop = await callTool('edit_artifact', { document_id: docId, edits: [{ old_str: 'one', new_str: 'one' }] });
      expect(noop.isError).toBe(true);
      expect(noop.content[0].text).toContain('unchanged');
      expect(versionCount(docId)).toBe(1);
    });

    test('refuses edits that would grow the source past the cap before building it', async () => {
      const docId = await publish({ title: 'Bomb', html: '<p>x</p>' });
      const wide = 'x'.repeat(4096);
      const result = await callTool('edit_artifact', {
        document_id: docId,
        edits: [
          { old_str: 'x', new_str: wide, replace_all: true },
          { old_str: 'x', new_str: wide, replace_all: true },
          { old_str: 'x', new_str: wide, replace_all: true },
        ],
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('edit 2 would grow the source past the 5 MB cap');
      expect(versionCount(docId)).toBe(1);
    });

    test('expected_version refuses edits written against a stale version', async () => {
      const docId = await publish({ title: 'Raced', html: '<p>status: draft</p>' });
      await callTool('edit_artifact', { document_id: docId, edits: [{ old_str: 'draft', new_str: 'review' }] });
      const stale = await callTool('edit_artifact', {
        document_id: docId,
        expected_version: 1,
        edits: [{ old_str: 'status', new_str: 'state' }],
      });
      expect(stale.isError).toBe(true);
      expect(stale.content[0].text).toContain('version 2 is current, not 1');
      expect(versionCount(docId)).toBe(2);
    });

    test('keeps assets and anchored comments', async () => {
      const docId = await publish({
        title: 'With image',
        html: '<p>Revenue grew steadily across all segments.</p><img src="shots/chart.png"><p>Draft footer</p>',
        assets: [{ name: 'shots/chart.png', mime_type: 'image/png', data_base64: PNG_B64 }],
      });
      const comment = await callTool('add_comment', { document_id: docId, quoted_text: 'Revenue grew steadily', body: 'Source?' });
      expect(comment.isError, comment.content[0].text).toBeFalsy();

      const result = await callTool('edit_artifact', { document_id: docId, edits: [{ old_str: 'Draft footer', new_str: 'Final footer' }] });
      expect(result.isError, result.content[0].text).toBeFalsy();
      expect(result.content[0].text).not.toContain('orphaned');
      expect((await callTool('get_artifact', { document_id: docId })).content[0].text).toContain('shots/chart.png');
      const threads = JSON.parse((await callTool('get_comments', { document_id: docId })).content[0].text).comments;
      expect(threads[0].anchorState.state).toBe('anchored');
    });

    test('refuses viewers and other teams before matching any text', async () => {
      const docId = await publish({ title: 'Locked', html: '<p>secret plan</p>', visibility: 'private' });
      const owner = getOrCreateUser(db, 'alice@example.com', new Date());
      const dave = getOrCreateUser(db, 'dave@example.com', new Date());
      db.insert(documentCollaborators)
        .values({ documentId: docId, userId: dave.id, role: 'viewer', grantedBy: owner.id, createdAt: new Date(), updatedAt: new Date() })
        .run();
      const davePat = createToken(db, dave.id, 'team-example', 'dave', new Date()).plaintext;
      const viewer = await callTool('edit_artifact', { document_id: docId, edits: [{ old_str: 'nonexistent', new_str: 'x' }] }, davePat);
      expect(viewer.isError).toBe(true);
      expect(viewer.content[0].text).toBe('editor permission required');

      const mallory = getOrCreateUser(db, 'mallory@evil.com', new Date());
      const malloryPat = createToken(db, mallory.id, 'team-evil', 'evil editor', new Date()).plaintext;
      const crossTeam = await callTool('edit_artifact', { document_id: docId, edits: [{ old_str: 'secret', new_str: 'x' }] }, malloryPat);
      expect(crossTeam.isError).toBe(true);
      expect(crossTeam.content[0].text).toBe(`unknown document_id: ${docId}`);
      expect(versionCount(docId)).toBe(1);
    });
  });

  test("publish_artifact shares with anyone with the link, and republishing without visibility keeps it", async () => {
    const created = await callTool('publish_artifact', { title: 'Client preview', html: '<p>preview</p>', visibility: 'anyone' });
    expect(created.isError, created.content[0].text).toBeFalsy();
    expect(created.content[0].text).toContain('without signing in');
    const docId = (created.content[0].text as string).match(/document_id: (\w+)/)![1]!;
    expect(db.select().from(documents).where(eq(documents.id, docId)).get()?.visibility).toBe('anyone');

    const republished = await callTool('publish_artifact', { title: 'Client preview', html: '<p>preview 2</p>', document_id: docId });
    expect(republished.isError, republished.content[0].text).toBeFalsy();
    expect(db.select().from(documents).where(eq(documents.id, docId)).get()?.visibility).toBe('anyone');

    const header = (await callTool('get_artifact', { document_id: docId })).content[0].text as string;
    expect(header).toContain('Visibility: anyone');
  });
});

describe('mcp assets', () => {
  let db: DB;
  let app: Hono<AppEnv>;
  let pat: string;
  let rpcId = 100;
  // 1x1 transparent PNG
  const PNG_B64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

  beforeAll(() => {
    const opened = openDb(':memory:');
    db = opened.db;
    const config: Config = baseTestConfig({ baseUrl: 'http://colab.example.com' });
    seedTeamWithDomain(db, 'team-example', 'example.com');
    app = createApp({ db, config });
    const user = getOrCreateUser(db, 'carol@example.com', new Date());
    pat = createToken(db, user.id, 'team-example', 'assets-test', new Date()).plaintext;
  });

  async function callTool(name: string, args: unknown): Promise<any> {
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${pat}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    const contentType = res.headers.get('content-type') ?? '';
    const payload = contentType.includes('text/event-stream')
      ? JSON.parse(text.split('\n').filter((l) => l.startsWith('data:')).pop()!.slice(5))
      : JSON.parse(text);
    expect(payload.error, JSON.stringify(payload.error)).toBeUndefined();
    return payload.result;
  }

  test('publishes with assets and inlines them into the served frame', async () => {
    const result = await callTool('publish_artifact', {
      title: 'With screenshot',
      html: '<body><h1>Report</h1><img src="shots/one.png" alt="screenshot"><p>Analysis text.</p></body>',
      assets: [{ name: 'shots/one.png', mime_type: 'image/png', data_base64: PNG_B64 }],
    });
    expect(result.isError).toBeFalsy();
    const docId = (result.content[0].text as string).match(/document_id: (\w+)/)![1]!;

    const stored = db.select().from(assets).where(eq(assets.documentId, docId)).all();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.name).toBe('shots/one.png');

    const html = db.select().from(versions).where(eq(versions.documentId, docId)).get()!.html;
    const inlined = inlineAssets(html, stored);
    expect(inlined).toContain(`src="data:image/png;base64,${PNG_B64}"`);
    expect(inlined).not.toContain('src="shots/one.png"');
  });

  test('re-uploading the same name replaces the asset', async () => {
    const first = await callTool('publish_artifact', {
      title: 'Doc',
      html: '<body><img src="a.png"></body>',
      assets: [{ name: 'a.png', mime_type: 'image/png', data_base64: PNG_B64 }],
    });
    const docId = (first.content[0].text as string).match(/document_id: (\w+)/)![1]!;
    const jpeg = Buffer.from('not really a jpeg').toString('base64');
    await callTool('publish_artifact', {
      title: 'Doc',
      html: '<body><img src="a.png"> v2</body>',
      document_id: docId,
      assets: [{ name: 'a.png', mime_type: 'image/jpeg', data_base64: jpeg }],
    });
    const stored = db.select().from(assets).where(eq(assets.documentId, docId)).all();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.mime).toBe('image/jpeg');
  });

  test('rejects bad names and oversized assets', async () => {
    const bad = await callTool('publish_artifact', {
      title: 'X',
      html: '<p>x</p>',
      assets: [{ name: '../escape.png', mime_type: 'image/png', data_base64: PNG_B64 }],
    });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain('invalid asset name');

    const before = db.select().from(versions).all().length;
    const big = Buffer.alloc(1024 * 1024 + 1).toString('base64');
    const oversized = await callTool('publish_artifact', {
      title: 'X',
      html: '<p>x</p>',
      assets: [{ name: 'shots/big.png', mime_type: 'image/png', data_base64: big }],
    });
    expect(oversized.isError).toBe(true);
    const message = oversized.content[0].text as string;
    expect(message).toContain('over the 1 MB cap');
    expect(message).toContain('Nothing was published');
    expect(message).toContain('Call prepare_asset_upload with files [{"name":"shots/big.png","mime_type":"image/png"}]');
    expect(db.select().from(versions).all()).toHaveLength(before);
  });

  test('inline assets just under the cap still publish', async () => {
    const result = await callTool('publish_artifact', {
      title: 'Near cap',
      html: '<img src="a.png">',
      assets: [{ name: 'a.png', mime_type: 'image/png', data_base64: Buffer.alloc(1024 * 1024).toString('base64') }],
    });
    expect(result.isError).toBeFalsy();
  });

});
