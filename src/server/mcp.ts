/**
 * MCP endpoint (Streamable HTTP, stateless) exposing publish_artifact,
 * edit_artifact, get_artifact, staged asset uploads, Project and artifact discovery, moves, comments
 * (with their images), and deletion. Auth is
 * a personal access token via `Authorization:
 * Bearer` — the bearerAuth middleware resolves the user and token, and both
 * ride into the per-request McpServer instance through `authInfo.extra`
 * (createMcpHandler calls the factory once per request). Comments posted
 * here are attributed to the token, so the UI can tell agents apart.
 */

import { createMcpHandler, type AuthInfo, type CallToolResult, McpServer } from '@modelcontextprotocol/server';
import { Hono } from 'hono';
import { z } from 'zod';

import { touchToken } from './auth.js';
import type { Config } from './config.js';
import type { AppEnv } from './context.js';
import type { DB } from './db/index.js';
import type { Token, User } from './db/schema.js';
import { commentImages, comments, tokens, teamMembers } from './db/schema.js';
import { bearerAuth } from './middleware.js';
import {
  buildThread,
  exportContext,
  findDocumentInTeam,
  findOwnedTopLevelComment,
  findVersion,
  sortTopLevel,
  topLevelCommentsFor,
} from './routes/api.js';
import { resolveDocumentAccess } from './services/access.js';
import { assetsForDocument, MAX_ASSET_BYTES, MAX_ASSETS_TOTAL_BYTES } from './services/assets.js';
import type { IncomingAsset } from './services/assets.js';
import { assetUploadUrl, MAX_UPLOADS_PER_PREPARE, prepareUploads, UPLOAD_TTL_MS } from './services/assetUploads.js';
import { indexVersionHtml } from './services/anchorStates.js';
import { MAX_COMMENT_IMAGE_BYTES, MAX_COMMENT_IMAGES, validateCommentImages } from './services/commentImages.js';
import { createReply, createThreadComment, deleteComment, editComment, locateQuote, type CommentVia } from './services/comments.js';
import { deleteDocumentCascade } from './services/documents.js';
import { editArtifact, MAX_EDITS_PER_CALL, publishArtifact } from './services/publish.js';
import { documentRowsForTeam } from './services/documentLists.js';
import { findVisibleProjectByName, getProjectForUser, moveArtifact, ProjectError, visibleProjectsForTeam } from './services/projects.js';

import { and, eq } from 'drizzle-orm';

/**
 * Decoded-size cap on base64 `assets` in one publish_artifact call. Far below
 * the 20 MB publish cap: agents can't reliably emit megabytes of base64 in a
 * tool call, so larger sets go through prepare_asset_upload instead.
 */
export const MAX_INLINE_ASSETS_BYTES = 1024 * 1024;

function toolError(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function buildMcpServer(deps: { db: DB; config: Config }, user: User, token: Token): McpServer {
  const { db, config } = deps;
  const teamId = token.teamId;
  const via: CommentVia = { tokenId: token.id, tokenLabel: token.label };
  const server = new McpServer({ name: 'artifact-colab', version: '1.0.0' });
  /** Only tool calls count as token use — the connect handshake (initialize, tools/list) does not. */
  const used = () => {
    const live = db.select().from(tokens).where(and(eq(tokens.id, token.id), eq(tokens.userId, user.id), eq(tokens.teamId, teamId))).get();
    const member = db.select().from(teamMembers).where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, user.id))).get();
    if (!live || !member) return false;
    touchToken(db, token.id, new Date());
    return true;
  };

  server.registerTool(
    'publish_artifact',
    {
      title: 'Publish artifact',
      description:
        'Publish a self-contained HTML artifact. Prefer HTML for new artifacts — a designed page is what the team expects to review. ' +
        'Alternatively, pass `markdown` instead of `html` when that fits the workflow better: the content already lives in Markdown, ' +
        'you want to spend fewer tokens, or a cleanly typeset document is all that is needed — the server renders it to a clean HTML page ' +
        'and hands your Markdown source back from get_artifact when you revise. ' +
        'Without document_id, creates a new document and returns its shareable URL. ' +
        'With document_id, appends a new version to that document; existing comments re-anchor onto the new version where their quoted text still exists. ' +
        'For targeted changes to an existing artifact, use edit_artifact instead of resending the whole source. ' +
        'Pass project by name to assign the artifact, creating that Project if the name is unused; pass null for Unfiled. ' +
        'Omitting project leaves a revision in its current Project. Project names are current: after a rename, the old unused name creates a new Project. ' +
        'Binary files (screenshots, images) are uploaded as assets instead of being inlined in the HTML: reference each one by its exact name ' +
        '(e.g. <img src="shots/bar.png">, or ![alt](shots/bar.png) in Markdown) and the server substitutes it when rendering. ' +
        'Pass files in `assets` (base64) only when they total under about 200 KB. For anything larger, call prepare_asset_upload first, ' +
        'PUT each file to the URL it returns (plain curl, no token needed), then pass the returned ids here in `upload_ids` along with the HTML. ' +
        '`assets` and `upload_ids` can be combined; both land in this one version. ' +
        'Never publish images and HTML in separate calls (e.g. images through /api/publish, then the HTML here): every publish creates a new version. ' +
        'When the HTML or Markdown itself is too large for a tool call, publish from disk instead — POST multipart/form-data to ' +
        `${config.baseUrl}/api/publish with the same bearer token: curl -X POST ${config.baseUrl}/api/publish ` +
        '-H "Authorization: Bearer $TOKEN" -F title="..." -F html=@page.html -F "assets=@bar.png;filename=shots/bar.png" ' +
        '(pass -F markdown=@page.md instead of the html part to publish Markdown; document_id, visibility, and project are optional form fields; ' +
        'each asset filename is its reference name; $TOKEN is the same token ' +
        'this MCP server is configured with, e.g. in the Authorization header of its entry in your MCP config).',
      inputSchema: z.object({
        title: z.string().min(1).max(300).describe('Human-readable document title'),
        html: z.string().min(1).optional().describe('Complete HTML for the artifact (max 5 MB); exactly one of html/markdown'),
        markdown: z.string().min(1).optional().describe('Markdown (GFM) source (max 5 MB); exactly one of html/markdown'),
        document_id: z.string().optional().describe('Existing document ID to publish a new version of'),
        visibility: z
          .enum(['team', 'public', 'anyone', 'private'])
          .optional()
          .describe(
            "Who can open the URL: 'team' (members only, the default for new documents), 'public' (anyone signed in on the instance who has the link), " +
              "'anyone' (anyone with the link can view the current version without an account; signing in is required to comment), " +
              "or 'private' (the owner and accepted collaborators; only the owner manages private access). Omitted on a republish keeps the document's current setting",
          ),
        project: z
          .string()
          .nullable()
          .optional()
          .describe('Project name to resolve or create; null means Unfiled; omitted preserves the current assignment when revising'),
        assets: z
          .array(
            z.object({
              name: z.string().describe('Reference name used in src attributes, e.g. "shots/bar.png"'),
              mime_type: z.string().describe('e.g. "image/png"'),
              data_base64: z.string().describe('Base64-encoded file contents (1 MB total across all inline assets)'),
            }),
          )
          .optional()
          .describe('Files referenced by the HTML; re-uploading a name replaces it for the whole document'),
        upload_ids: z
          .array(z.string())
          .max(MAX_UPLOADS_PER_PREPARE * 2)
          .optional()
          .describe('Ids from prepare_asset_upload whose files were PUT; each becomes an asset under the name it was prepared with'),
      }),
    },
    async ({ title, html, markdown, document_id, visibility, project, assets: incomingAssets, upload_ids }) => {
      if (!used()) return toolError('token is no longer authorized');
      const decodedAssets: IncomingAsset[] = [];
      for (const a of incomingAssets ?? []) {
        const data = Buffer.from(a.data_base64, 'base64');
        if (data.length === 0) return toolError(`asset ${a.name} is empty or not valid base64`);
        decodedAssets.push({ name: a.name, mime: a.mime_type, data });
      }
      const inlineBytes = decodedAssets.reduce((sum, a) => sum + a.data.length, 0);
      if (inlineBytes > MAX_INLINE_ASSETS_BYTES) {
        const files = JSON.stringify(decodedAssets.map((a) => ({ name: a.name, mime_type: a.mime })));
        return toolError(
          `inline assets total ${(inlineBytes / (1024 * 1024)).toFixed(1)} MB, over the 1 MB cap for base64 in a tool call. ` +
            `Nothing was published. Call prepare_asset_upload with files ${files}, PUT each file to its upload URL, ` +
            'then call publish_artifact again with the same HTML, `upload_ids` set to the returned ids, and no `assets`.',
        );
      }

      const outcome = publishArtifact(db, config, user, teamId, {
        title,
        html,
        markdown,
        documentId: document_id,
        visibility,
        project,
        assets: decodedAssets,
        uploads: upload_ids && upload_ids.length > 0 ? { tokenId: token.id, ids: upload_ids } : undefined,
      });
      if (!outcome.ok) return toolError(outcome.error);

      const lines = [
        `Published "${title}" as version ${outcome.versionNumber}: ${outcome.url}`,
        `document_id: ${outcome.documentId}`,
        `project: ${outcome.project ?? 'Unfiled'}`,
        `project_created: ${outcome.projectCreated}`,
      ];
      if (visibility === 'public') {
        lines.push('The URL is shareable with anyone signed in on this instance.');
      }
      if (visibility === 'anyone') {
        lines.push('Anyone on the internet who has the URL can now view the current version without signing in (search engines are told not to index it).');
      }
      if (visibility === 'private') {
        lines.push('The document is private: only its active owner and accepted collaborators can open it.');
      }
      if (outcome.orphaned > 0) {
        const n = outcome.orphaned;
        lines.push(`${n} previously-anchored comment${n === 1 ? '' : 's'} no longer match and ${n === 1 ? 'is' : 'are'} orphaned.`);
      }
      return {
        content: [{ type: 'text', text: lines.join('\n') }],
      };
    },
  );

  server.registerTool(
    'edit_artifact',
    {
      title: 'Edit artifact',
      description:
        'Revise an existing artifact by exact find-and-replace on its current version, without downloading or resending the whole source — ' +
        'the server applies the edits and publishes the result as a new version (assets carry over; comments re-anchor as with publish_artifact). ' +
        'Prefer this over publish_artifact for targeted changes, and whenever you have no local copy of a large artifact. ' +
        'Edits apply in order, each to the text left by the ones before it, against the stored source: the HTML, or the Markdown for ' +
        'artifacts published as Markdown. Each old_str must match that source exactly, whitespace included, and occur exactly once ' +
        '(include surrounding text to disambiguate, or set replace_all). All or nothing: if any edit misses, nothing is published and the ' +
        'error names the edit. Pass expected_version (the version you read with get_artifact) so the edit is refused if someone published since. ' +
        'To see the source first, call get_artifact; for a large artifact it returns a curl command to download it.',
      inputSchema: z.object({
        document_id: z.string().describe('Existing document ID'),
        edits: z
          .array(
            z.object({
              old_str: z.string().min(1).describe('Exact text in the current source to replace'),
              new_str: z.string().describe('Replacement text; empty deletes old_str'),
              replace_all: z.boolean().optional().describe('Replace every occurrence instead of requiring exactly one'),
            }),
          )
          .min(1)
          .max(MAX_EDITS_PER_CALL)
          .describe(`Up to ${MAX_EDITS_PER_CALL} replacements, applied in order`),
        expected_version: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Version number the edits were written against; refused if another version is current'),
        title: z.string().min(1).max(300).optional().describe('New title; omit to keep the current one'),
      }),
    },
    async ({ document_id, edits, expected_version, title }) => {
      if (!used()) return toolError('token is no longer authorized');
      const outcome = editArtifact(db, config, user, teamId, {
        documentId: document_id,
        edits: edits.map((e) => ({ oldStr: e.old_str, newStr: e.new_str, replaceAll: e.replace_all })),
        expectedVersion: expected_version,
        title,
      });
      if (!outcome.ok) return toolError(outcome.error);
      const n = edits.length;
      const lines = [
        `Applied ${n} edit${n === 1 ? '' : 's'} to version ${outcome.baseVersion} and published version ${outcome.versionNumber}: ${outcome.url}`,
        `document_id: ${outcome.documentId}`,
        `project: ${outcome.project ?? 'Unfiled'}`,
      ];
      if (outcome.orphaned > 0) {
        const o = outcome.orphaned;
        lines.push(`${o} previously-anchored comment${o === 1 ? '' : 's'} no longer match and ${o === 1 ? 'is' : 'are'} orphaned.`);
      }
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    },
  );

  // Above this size the source is not returned inline; the tool hands back a
  // curl command against /api/docs/:slug/raw instead — the server decides,
  // so the client never has to guess whether an artifact is "too big".
  const INLINE_HTML_LIMIT = 50 * 1024;

  server.registerTool(
    'prepare_asset_upload',
    {
      title: 'Prepare asset upload',
      description:
        'Get one-time upload URLs for asset files (screenshots, images) too large to pass as base64 in publish_artifact ' +
        '(anything over about 200 KB in total). For each file, PUT its raw bytes to the returned URL — ' +
        'e.g. curl -fsS -T shots/bar.png "<upload_url>" — no Authorization header needed: the URL itself is the credential. ' +
        'Then call publish_artifact with the HTML and `upload_ids` set to the returned ids; each file becomes an asset under the name given here, ' +
        'which is what the HTML references (<img src="shots/bar.png">). ' +
        `Each URL takes one file (${MAX_ASSET_BYTES / (1024 * 1024)} MB max; ${MAX_ASSETS_TOTAL_BYTES / (1024 * 1024)} MB total per publish) ` +
        `and expires after ${UPLOAD_TTL_MS / (60 * 1000)} minutes; ids can only be published through this same token.`,
      inputSchema: z.object({
        files: z
          .array(
            z.object({
              name: z.string().describe('Reference name the HTML will use, e.g. "shots/bar.png"'),
              mime_type: z.string().describe('e.g. "image/png"; the PUT request\'s Content-Type is ignored'),
            }),
          )
          .min(1)
          .max(MAX_UPLOADS_PER_PREPARE)
          .describe(`Up to ${MAX_UPLOADS_PER_PREPARE} files to stage for one publish`),
      }),
    },
    async ({ files }) => {
      if (!used()) return toolError('token is no longer authorized');
      const prepared = prepareUploads(db, token, files.map((f) => ({ name: f.name, mime: f.mime_type })), new Date());
      if (!prepared.ok) return toolError(prepared.error);
      const lines = prepared.uploads.map(
        (u) => `- ${u.name}: upload_id ${u.uploadId}\n  curl -fsS -T '<path to ${u.name}>' '${assetUploadUrl(config.baseUrl, u.uploadId)}'`,
      );
      return {
        content: [
          {
            type: 'text',
            text:
              `Staged ${prepared.uploads.length} upload${prepared.uploads.length === 1 ? '' : 's'}, expiring ${prepared.uploads[0]!.expiresAt.toISOString()}. ` +
              'PUT each file to its URL:\n' +
              lines.join('\n') +
              `\nThen call publish_artifact with upload_ids: ${JSON.stringify(prepared.uploads.map((u) => u.uploadId))}.`,
          },
        ],
      };
    },
  );

  server.registerTool(
    'list_projects',
    {
      title: 'List projects',
      description:
        "List the Projects visible to this token's user in its team, ordered by name. Counts include only artifacts that user can read. " +
        'Use list_artifacts to see the artifacts in one.',
      inputSchema: z.object({}),
    },
    async () => {
      if (!used()) return toolError('token is no longer authorized');
      const projectRows = visibleProjectsForTeam(db, teamId, user.id).map((project) => ({
        name: project.name,
        url: `${config.baseUrl}/p/${project.id}`,
        artifact_count: project.artifactCount,
        open_comment_count: project.openCommentCount,
        last_published_at: project.lastPublishedAt?.toISOString() ?? null,
      }));
      return { content: [{ type: 'text', text: JSON.stringify({ projects: projectRows }, null, 2) }] };
    },
  );

  server.registerTool(
    'list_artifacts',
    {
      title: 'List artifacts',
      description:
        "List the artifacts this token's user can read in its team, newest first: in one Project by its current name, " +
        'in Unfiled with null, or across the whole team when project is omitted. ' +
        'Each document_id works with get_artifact, get_comments, publish_artifact (to revise) and move_artifact. ' +
        'Use list_projects to discover Project names.',
      inputSchema: z.object({
        project: z
          .string()
          .nullable()
          .optional()
          .describe('Existing Project name; null for Unfiled; omit for every readable artifact in the team'),
      }),
    },
    async ({ project }) => {
      if (!used()) return toolError('token is no longer authorized');
      try {
        const visible = visibleProjectsForTeam(db, teamId, user.id);
        const projectId = project === undefined ? undefined : project === null ? null : findVisibleProjectByName(db, teamId, user.id, project).id;
        const artifacts = documentRowsForTeam(db, teamId, user.id, visible, projectId).map((row) => ({
          document_id: row.id,
          title: row.title,
          url: `${config.baseUrl}/d/${row.id}`,
          project: row.project?.name ?? null,
          visibility: row.visibility,
          owner: row.ownerEmail,
          role: row.effectiveRole ?? null,
          version_count: row.versionCount,
          open_comment_count: row.openCommentCount,
          last_published_at: row.lastPublishedAt?.toISOString() ?? null,
        }));
        return { content: [{ type: 'text', text: JSON.stringify({ artifacts }, null, 2) }] };
      } catch (error) {
        if (error instanceof ProjectError) return toolError(error.message);
        throw error;
      }
    },
  );

  server.registerTool(
    'move_artifact',
    {
      title: 'Move artifact',
      description:
        'Move an existing editable artifact to an existing visible Project by its current name, or pass null for Unfiled. ' +
        'This changes only its current organization; it does not publish a version. Use list_projects to discover current names.',
      inputSchema: z.object({
        document_id: z.string().describe('Artifact document ID'),
        project: z.string().nullable().describe('Existing Project name, or null for Unfiled'),
      }),
    },
    async ({ document_id, project }) => {
      if (!used()) return toolError('token is no longer authorized');
      try {
        const saved = moveArtifact(db, document_id, teamId, user.id, project);
        const destination = saved ? `"${saved.name}" (${config.baseUrl}/p/${saved.id})` : 'Unfiled';
        return { content: [{ type: 'text', text: `Moved artifact ${document_id} to ${destination}.` }] };
      } catch (error) {
        if (error instanceof ProjectError) return toolError(error.message);
        throw error;
      }
    },
  );

  server.registerTool(
    'get_artifact',
    {
      title: 'Get artifact',
      description:
        'Fetch the published source of a document, exactly as it was published — HTML, or Markdown for versions published via `markdown` ' +
        '(latest version unless a version number is given). ' +
        'Small artifacts are returned inline; for larger ones the result is a ready-to-run curl command that downloads the ' +
        'source to disk instead — run it as given. ' +
        'To change an artifact, you do not need the whole source in hand: call edit_artifact with exact old_str/new_str replacements.',
      inputSchema: z.object({
        document_id: z.string(),
        version: z.number().int().positive().optional().describe('Version number to fetch; omit for the current version'),
      }),
    },
    async ({ document_id, version }) => {
      if (!used()) return toolError('token is no longer authorized');
      const doc = findDocumentInTeam(db, document_id, teamId, user.id);
      if (!doc) return toolError(`unknown document_id: ${document_id}`);

      const row = findVersion(db, doc, version);
      if (!row) {
        return toolError(
          version !== undefined ? `document ${doc.id} has no version ${version}` : `document ${doc.id} has no published version`,
        );
      }

      const isMarkdown = row.sourceMarkdown !== null;
      const source = row.sourceMarkdown ?? row.html;
      const assetNames = assetsForDocument(db, doc.id).map((a) => a.name);
      const headerLines = [`"${doc.title}" — version ${row.number} of ${doc.id}${isMarkdown ? ' (published as Markdown)' : ''}`];
      const project = doc.projectId === null ? undefined : getProjectForUser(db, doc.projectId, user.id);
      headerLines.push(project ? `Project: ${project.name} (${config.baseUrl}/p/${project.id})` : 'Project: Unfiled');
      if (doc.visibility === 'public') {
        headerLines.push('Visibility: public (anyone signed in on the instance can open the URL).');
      }
      if (doc.visibility === 'anyone') {
        headerLines.push(
          config.anonymousLinks
            ? 'Visibility: anyone (anyone with the URL can view the current version without an account; signing in is required to comment).'
            : 'Visibility: anyone (anonymous links are disabled on this instance, so it behaves like public: anyone signed in can open the URL).',
        );
      }
      if (doc.visibility === 'private') {
        headerLines.push('Visibility: private (the active owner and accepted collaborators can open it).');
      }
      if (assetNames.length > 0) {
        headerLines.push(`Referenced assets (stored separately, substituted when rendering): ${assetNames.join(', ')}`);
      }

      const bytes = Buffer.byteLength(source, 'utf8');
      if (bytes <= INLINE_HTML_LIMIT) {
        return {
          content: [
            { type: 'text', text: headerLines.join('\n') },
            { type: 'text', text: source },
          ],
        };
      }

      const rawUrl = `${config.baseUrl}/api/docs/${doc.id}/raw?version=${row.number}`;
      headerLines.push(
        `The ${isMarkdown ? 'Markdown' : 'HTML'} is ${Math.round(bytes / 1024)} KB — too large to return inline. Download it with:`,
        `curl -H "Authorization: Bearer $TOKEN" "${rawUrl}" -o artifact.${isMarkdown ? 'md' : 'html'}`,
        '($TOKEN is the same token this MCP server is configured with, e.g. in the Authorization header of its entry in your MCP config.)',
      );
      return { content: [{ type: 'text', text: headerLines.join('\n') }] };
    },
  );

  server.registerTool(
    'get_comments',
    {
      title: 'Get comments',
      description:
        'Fetch comment threads on a document as structured JSON: quoted text, anchor context, author, replies, resolution status, ' +
        "and each comment's anchor state on the current version (anchored / ambiguous / orphaned). Bodies are Markdown. " +
        'A thread whose first comment its author deleted has `deleted: true` and an empty body; its replies still count. ' +
        'Images attached to a comment or reply are listed in its `images` array (id, mime, size) — their `url` needs a browser session, ' +
        'so view them with get_comment_image instead; they are often screenshots that explain the comment.',
      inputSchema: z.object({
        document_id: z.string(),
        status: z.enum(['open', 'resolved']).optional().describe('Filter by thread status; omit for all'),
      }),
    },
    async ({ document_id, status }) => {
      if (!used()) return toolError('token is no longer authorized');
      const doc = findDocumentInTeam(db, document_id, teamId, user.id);
      if (!doc) return toolError(`unknown document_id: ${document_id}`);
      let topLevel = sortTopLevel(topLevelCommentsFor(db, doc.id));
      if (status) topLevel = topLevel.filter((c) => c.status === status);
      const threads = topLevel.map((c) => buildThread(db, c, doc.currentVersionId ?? undefined, doc));
      const ctx = exportContext(db, config.baseUrl, doc);
      const payload = {
        document: {
          id: doc.id,
          title: doc.title,
          url: ctx.url,
          version: ctx.versionNumber,
          versionUrl: ctx.versionUrl,
        },
        comments: threads,
      };
      return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
    },
  );

  server.registerTool(
    'add_comment',
    {
      title: 'Add comment',
      description:
        "Post a comment on an artifact as the user this token belongs to. The web UI shows it under that user's name with an " +
        `"Agent" badge naming this token ("${token.label}"), so readers already know an agent wrote it on that user's behalf — ` +
        'don\'t add a "written by Claude" / "on behalf of" note to the body. ' +
        'The body is rendered as Markdown (GFM: **bold**, `code`, lists, code blocks, quotes, tables, links; single line breaks are kept), ' +
        'so format longer comments for readability. Raw HTML is shown as literal text and images appear as links. ' +
        'Two modes. (1) New thread: pass document_id and quoted_text — the passage of the current version the comment is about, ' +
        'quoted exactly as it reads in the rendered page (read it with get_artifact first). Markup is ignored and whitespace/curly quotes ' +
        'are normalized, but the quote must occur exactly once; if it appears several times, extend it with surrounding words. ' +
        '(2) Reply: pass comment_id of an existing thread (from get_comments); passing a reply id lands the reply on its thread. ' +
        'To tag a teammate, write their email with a leading @ in the body (e.g. "@bob@example.com please review"): they are ' +
        'subscribed to the artifact and receive the comment by email. ' +
        `Attach up to ${MAX_COMMENT_IMAGES} images (PNG, JPEG, GIF or WebP, ${MAX_COMMENT_IMAGE_BYTES / (1024 * 1024)} MB each) in \`images\`, ` +
        'e.g. a screenshot of what the comment is about; they show as thumbnails under the body. The body may be empty when images are attached. ' +
        'Images are fixed once posted: edit_comment changes only the text.',
      inputSchema: z.object({
        body: z.string().max(10000).describe('The comment text, as Markdown; may be empty only when images are attached'),
        document_id: z.string().optional().describe('Document to open a new thread on; required together with quoted_text'),
        quoted_text: z
          .string()
          .max(10000)
          .optional()
          .describe('Passage of the current version the new thread anchors to; must match the visible text exactly once'),
        comment_id: z.string().optional().describe('Existing comment to reply to, instead of document_id + quoted_text'),
        images: z
          .array(z.object({ data_base64: z.string().describe('Base64-encoded image file (PNG, JPEG, GIF or WebP)') }))
          .max(MAX_COMMENT_IMAGES)
          .optional()
          .describe(`Up to ${MAX_COMMENT_IMAGES} images to attach, shown in this order`),
      }),
    },
    async ({ body, document_id, quoted_text, comment_id, images: incomingImages }) => {
      if (!used()) return toolError('token is no longer authorized');
      const validated = validateCommentImages(
        (incomingImages ?? []).map((image, i) => ({ label: `image ${i + 1}`, data: Buffer.from(image.data_base64, 'base64') })),
      );
      if (!validated.ok) return toolError(validated.error);
      const images = validated.images;
      if (body.trim().length === 0 && images.length === 0) return toolError('body is empty; write the comment or attach an image');
      const imageNote = images.length === 0 ? '' : ` with ${images.length} image${images.length === 1 ? '' : 's'}`;
      if (comment_id !== undefined) {
        if (quoted_text !== undefined) {
          return toolError('pass either comment_id (to reply) or document_id + quoted_text (to open a new thread), not both');
        }
        const target = db.select().from(comments).where(eq(comments.id, comment_id)).get();
        const thread = target?.parentId ? db.select().from(comments).where(eq(comments.id, target.parentId)).get() : target;
        const doc = thread ? findDocumentInTeam(db, thread.documentId, teamId, user.id) : undefined;
        if (!thread || !doc) return toolError(`unknown comment_id: ${comment_id}`);
        if (!resolveDocumentAccess(db, doc.id, user.id)?.canComment) return toolError('editor permission required');
        if (document_id !== undefined && document_id !== doc.id) {
          return toolError(`comment ${comment_id} belongs to document ${doc.id}, not ${document_id}`);
        }
        const reply = createReply(db, { parent: thread, authorId: user.id, body, via, images });
        return {
          content: [
            {
              type: 'text',
              text: `Reply ${reply.id}${imageNote} added to thread ${thread.id} on "${doc.title}" (${config.baseUrl}/d/${doc.id}), attributed to ${user.email} via token "${token.label}".`,
            },
          ],
        };
      }

      if (document_id === undefined || quoted_text === undefined) {
        return toolError('pass document_id + quoted_text to open a new thread, or comment_id to reply to an existing one');
      }
      const doc = findDocumentInTeam(db, document_id, teamId, user.id);
      if (!doc) return toolError(`unknown document_id: ${document_id}`);
      const version = findVersion(db, doc);
      if (!version) return toolError(`document ${document_id} has no published version to comment on`);

      if (!resolveDocumentAccess(db, doc.id, user.id)?.canComment) return toolError('editor permission required');
      const located = locateQuote(indexVersionHtml(version.html), quoted_text);
      if (!located.ok) {
        switch (located.reason) {
          case 'empty':
            return toolError('quoted_text is empty; quote the passage the comment is about');
          case 'not_found':
            return toolError(
              `quoted_text was not found in version ${version.number} of "${doc.title}". Quote the passage exactly as it reads in the rendered page ` +
                '(fetch it with get_artifact); markup is ignored and whitespace is normalized, but the words must match.',
            );
          case 'ambiguous':
            return toolError(
              `quoted_text occurs ${located.count} times in version ${version.number} of "${doc.title}"; extend the quote with surrounding words so it matches exactly once.`,
            );
        }
      }

      const created = createThreadComment(db, {
        document: doc,
        version,
        authorId: user.id,
        body,
        quotedText: located.quotedText,
        anchor: located.anchor,
        via,
        images,
      });
      return {
        content: [
          {
            type: 'text',
            text:
              `Comment ${created.id}${imageNote} added on version ${version.number} of "${doc.title}" (${config.baseUrl}/d/${doc.id}), ` +
              `anchored to "${located.quotedText}", attributed to ${user.email} via token "${token.label}". ` +
              `Reply to it later with add_comment({ comment_id: "${created.id}" }).`,
          },
        ],
      };
    },
  );

  server.registerTool(
    'get_comment_image',
    {
      title: 'Get comment image',
      description:
        'View an image attached to a comment or reply, by the image id listed in its `images` array from get_comments. ' +
        'Returns the image itself.',
      inputSchema: z.object({ image_id: z.string().describe('Image id from get_comments') }),
    },
    async ({ image_id }) => {
      if (!used()) return toolError('token is no longer authorized');
      const image = db.select().from(commentImages).where(eq(commentImages.id, image_id)).get();
      const comment = image ? db.select().from(comments).where(eq(comments.id, image.commentId)).get() : undefined;
      const doc = comment ? findDocumentInTeam(db, comment.documentId, teamId, user.id) : undefined;
      if (!image || !comment || !doc) return toolError(`unknown image_id: ${image_id}`);
      return {
        content: [
          { type: 'text', text: `Image ${image.position + 1} on comment ${comment.id} of "${doc.title}" (${config.baseUrl}/d/${doc.id}).` },
          { type: 'image', data: image.data.toString('base64'), mimeType: image.mime },
        ],
      };
    },
  );

  server.registerTool(
    'edit_comment',
    {
      title: 'Edit comment',
      description:
        'Replace the body of a comment or reply that an agent posted as this user (through add_comment with any of their tokens), e.g. ' +
        'to fix a mistake or update a status note. Comments the user typed themselves in the web UI, and other people\'s comments, ' +
        'cannot be edited. The anchor, replies and resolution status stay as they are; the UI marks the comment as edited. ' +
        'The body is Markdown, like add_comment; people newly @-mentioned by the edit are subscribed to the artifact.',
      inputSchema: z.object({
        comment_id: z.string().describe('The comment or reply to edit (from add_comment or get_comments)'),
        body: z.string().min(1).max(10000).describe('The new comment text, as Markdown'),
      }),
    },
    async ({ comment_id, body }) => {
      if (!used()) return toolError('token is no longer authorized');
      const comment = db.select().from(comments).where(eq(comments.id, comment_id)).get();
      const doc = comment ? findDocumentInTeam(db, comment.documentId, teamId, user.id) : undefined;
      if (!comment || !doc) return toolError(`unknown comment_id: ${comment_id}`);
      if (!resolveDocumentAccess(db, doc.id, user.id)?.canComment) return toolError('editor permission required');
      if (comment.authorId !== user.id) return toolError(`comment ${comment_id} was written by someone else; only its author can edit it`);
      if (!comment.viaTokenId) {
        return toolError(`comment ${comment_id} was typed by ${user.email} in the web UI; agents can only edit comments posted through add_comment`);
      }
      if (comment.deletedAt !== null) return toolError(`comment ${comment_id} was deleted`);
      editComment(db, { comment, document: doc, body });
      return {
        content: [{ type: 'text', text: `Comment ${comment_id} on "${doc.title}" (${config.baseUrl}/d/${doc.id}) updated.` }],
      };
    },
  );

  server.registerTool(
    'delete_comment',
    {
      title: 'Delete comment',
      description:
        'Delete a comment or reply that an agent posted as this user (through add_comment with any of their tokens), e.g. one posted ' +
        'by mistake or on the wrong passage. The same rule as edit_comment applies: comments the user typed in the web UI, and other ' +
        "people's comments, cannot be deleted. A reply, or a thread without replies, is removed with its images and reactions. " +
        'A thread that has replies stays, with its first comment shown as deleted, so the replies keep their context; ' +
        'it disappears once its last reply is deleted. This cannot be undone.',
      inputSchema: z.object({ comment_id: z.string().describe('The comment or reply to delete (from add_comment or get_comments)') }),
    },
    async ({ comment_id }) => {
      if (!used()) return toolError('token is no longer authorized');
      const comment = db.select().from(comments).where(eq(comments.id, comment_id)).get();
      const doc = comment ? findDocumentInTeam(db, comment.documentId, teamId, user.id) : undefined;
      if (!comment || !doc) return toolError(`unknown comment_id: ${comment_id}`);
      if (!resolveDocumentAccess(db, doc.id, user.id)?.canComment) return toolError('editor permission required');
      if (comment.authorId !== user.id) return toolError(`comment ${comment_id} was written by someone else; only its author can delete it`);
      if (!comment.viaTokenId) {
        return toolError(`comment ${comment_id} was typed by ${user.email} in the web UI; agents can only delete comments posted through add_comment`);
      }
      if (comment.deletedAt !== null) return toolError(`comment ${comment_id} was already deleted`);
      const outcome = deleteComment(db, comment);
      const what =
        outcome.kind === 'placeholder'
          ? `Comment ${comment_id} deleted; its thread stays, shown as deleted, because it has replies.`
          : `${comment.parentId ? 'Reply' : 'Comment'} ${comment_id} deleted.`;
      return { content: [{ type: 'text', text: `${what} ("${doc.title}", ${config.baseUrl}/d/${doc.id})` }] };
    },
  );

  server.registerTool(
    'resolve_comment',
    {
      title: 'Resolve comment',
      description: 'Mark a top-level comment thread as resolved (e.g. after addressing it in a republished version).',
      inputSchema: z.object({ comment_id: z.string() }),
    },
    async ({ comment_id }) => {
      if (!used()) return toolError('token is no longer authorized');
      const owned = findOwnedTopLevelComment(db, comment_id, { teamId, userId: user.id });
      if (!owned) return toolError(`unknown comment_id (or not a top-level comment): ${comment_id}`);
      if (!resolveDocumentAccess(db, owned.document.id, user.id)?.canComment) return toolError('editor permission required');
      db.update(comments)
        .set({ status: 'resolved', resolvedAt: new Date(), resolvedBy: user.id })
        .where(and(eq(comments.id, comment_id), eq(comments.documentId, owned.document.id)))
        .run();
      return { content: [{ type: 'text', text: `Comment ${comment_id} resolved.` }] };
    },
  );

  server.registerTool(
    'delete_artifact',
    {
      title: 'Delete artifact',
      description:
        'Permanently delete a document you created, along with all its versions, comments, and assets. ' +
        'Only documents created by the user this token belongs to can be deleted. This cannot be undone.',
      inputSchema: z.object({ document_id: z.string() }),
    },
    async ({ document_id }) => {
      if (!used()) return toolError('token is no longer authorized');
      const doc = findDocumentInTeam(db, document_id, teamId, user.id);
      if (!doc) return toolError(`unknown document_id: ${document_id}`);
      if (doc.createdBy !== user.id) {
        return toolError(`document ${document_id} was created by another user; only its creator can delete it`);
      }
      deleteDocumentCascade(db, doc.id);
      return { content: [{ type: 'text', text: `Deleted "${doc.title}" (${doc.id}) and all its versions, comments, and assets.` }] };
    },
  );

  return server;
}

export function mcpRoutes(deps: { db: DB; config: Config }): Hono<AppEnv> {
  const handler = createMcpHandler((ctx) => {
    const user = ctx.authInfo?.extra?.user as User | undefined;
    const token = ctx.authInfo?.extra?.token as Token | undefined;
    if (!user || !token) throw new Error('mcp handler invoked without an authenticated user');
    return buildMcpServer(deps, user, token);
  });

  const routes = new Hono<AppEnv>();
  routes.use('/mcp', bearerAuth());
  routes.use('/mcp/*', bearerAuth());
  routes.all('/mcp', (c) => {
    const user = c.get('user');
    const authInfo: AuthInfo = { token: '', clientId: user.id, scopes: [], extra: { user, token: c.get('token') } };
    return handler.fetch(c.req.raw, { authInfo });
  });
  return routes;
}
