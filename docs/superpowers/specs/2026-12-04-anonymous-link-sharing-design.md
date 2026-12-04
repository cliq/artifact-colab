# Anonymous Link Sharing (Read-Only, No Account) — Design

**Date:** 2026-12-04
**Status:** Approved 2026-12-04; implemented on `feature/anonymous-links`

## Summary

Add a fourth visibility, **Anyone with the link**, that lets someone open an artifact with no account. They get a
read-only view of the artifact. Search engines and other crawlers are told not to index it. The page invites
visitors to sign in or create an account so they can comment.

This **reverses a settled decision** from `2026-08-18-public-sharing-design.md`. That spec ruled "always
signed in, no anonymous access" and listed anonymous viewing under *Out of scope*. The existing `public`
visibility keeps its meaning ("anyone signed in"). The new tier sits above it.

```
private  <  team  <  public (anyone signed in)  <  anyone (anyone with the link, no account to view)
```

Example: Alice sets a launch brief to **Anyone with the link** and posts the URL in a client's Slack. A client
opens it in a private window and sees the current version, with a banner: "Viewing as a guest. Sign in or
create an account to comment." They create an account, return to the same URL signed in, and comment there.
That is exactly what happens today on a `public` document.

## Confirmed decisions

- Read-only for visitors with no account. They make no writes of any kind: no comments, reactions, watches or
  request-edit.
- Not indexed by bots (see *Keeping it out of indexes*).
- Visitors are offered an account so they can do more.

## Settled defaults

All approved on 2026-12-04, with the switch defaulting to on and link previews showing the title.

1. **A new tier rather than redefining `public`.** Stored value `'anyone'`. Redefining `public` would expose
   every document already shared as "anyone signed in" to the internet. On a locked-down instance those
   documents were in practice company-only.
2. **Anonymous visitors see the current version only.** No version history, compare view, comments, author
   names or emails, or exports (`export.json` and `export.md` embed every thread). The viewer page currently
   selects `publisherEmail` for the version menu. That must not render for anonymous visitors. Alternative:
   also show versions and/or read-only comments with names but no emails.
3. **"Edit" after signing up means comment.** A signed-in non-member on an `anyone` doc gets exactly what they
   get on `public` today: comment, reply, react, resolve, watch. Publishing new versions still requires an
   Editor invitation from the owner. The banner copy says "comment", not "edit", so it doesn't promise more
   than they get.
4. **The account offer depends on `SELF_SIGNUP`.** `canRequestCode` silently drops unknown emails when
   self-signup is off, so a "Create an account" button would lead nowhere.
   - `SELF_SIGNUP=true`: "Sign in or create an account to comment" opens `/signin?next=/d/:slug`.
   - `SELF_SIGNUP=false`: "Have an account? Sign in to comment" (no sign-up wording).
   - Rejected: letting an `anyone` link admit sign-ups, the way `hasLiveDocumentInvitation` does. Anyone who
     found a single link could then create accounts on a closed instance.
5. **Who can turn it on:** the same people who can choose `public` today (`canChangeVisibility`: owner, or any
   team member on a non-private doc).
6. **Instance switch:** an `ANONYMOUS_LINKS` env var, **default on** (only `false` turns it off). When it is
   off, the option is hidden, publishing or sharing with `visibility: 'anyone'` returns 400, and existing
   `anyone` docs are shown and treated as `public` (no anonymous access).
7. **Link previews:** Slack, iMessage and similar unfurlers do fetch the page. They get the artifact title as
   `<title>` and `og:title` only, with no description or image.
8. **Menu wording:** the existing `public` option is renamed **Anyone signed in**, so that "Anyone with the
   link" names the new tier. The documents list badges read *Signed in* (`public`) and *Public* (`anyone`).

## Data model

No migration: `documents.visibility` is a free text column. Widen the type and validators:

```
DocumentVisibility = 'private' | 'team' | 'public' | 'anyone'
```

Call sites to update: `isDocumentVisibility` and the `DocumentVisibility` type (`services/documents.ts`), the
`DocumentListItem.visibility` union and the "Shared with you" filter (`services/documentLists.ts`, line 68),
`publicCount` in `services/teamStats.ts` (count `anyone` separately or together with `public`), the MCP
`publish_artifact` enum, description and success text (`mcp.ts`, lines 103/106/166), the `get_artifact` header
(`mcp.ts`, line 414), and the `visibility` form field in `/api/publish` (`routes/publish.ts`).

## Access

### Signed-in users

In `readableDocumentCondition` (`services/access.ts`), `visibility = 'public'` becomes `visibility in
('public', 'anyone')`. In `resolveDocumentAccess`, `canComment` treats `anyone` the same as `public`. For
signed-in users, `anyone` behaves identically to `public`, so lists, mentions and watch pruning inherit the
change without anything else.

### Anonymous visitors (new)

Add a separate resolver. Don't pass a null user to `readableDocumentCondition`: its contract is "never a broader
read rule", and lists and watch pruning depend on that.

```ts
/** Anonymous read: only 'anyone' documents whose owner is still an active team member. */
export function resolveAnonymousAccess(db, slug): { document: Document } | undefined
```

The owner-active condition matches how private grants are suspended today: if the creator has left the team,
the anonymous link stops working until the team flips it back.

### Routing

`/d/*` was behind `sessionAuth({ redirect: true })`. It is now behind `documentGate()`
(`routes/anonymous.tsx`). With a valid session, it sets `user` and the ordinary routes run unchanged. Without
one, it serves the anonymous page, frame or asset directly, and every other request gets `signInRedirect`.
The signed-in handlers therefore still always have a user:

| Route | Signed in | Anonymous, doc is `anyone` | Anonymous, anything else |
|---|---|---|---|
| `GET /d/:slug` | unchanged | read-only page (current version) | **302 `/signin?next=…`** |
| `GET /d/:slug?version=N` / `compare=` | unchanged | 302 to `/signin?next=…`, even when N is the current version, so no response reveals the current number | 302 sign-in |
| `GET /d/:slug/frame` (no `version`) | unchanged | current version | 302 sign-in |
| `GET /d/:slug/:asset` | unchanged | served if the current version references it and the name isn't a reserved route (`frame`, `delete`), else 302 sign-in | 302 sign-in |
| `POST /d/:slug/*` (share, watch, delete…) | unchanged | 302 sign-in | 302 sign-in |
| `GET /d/:slug/delete` | unchanged | 302 sign-in | 302 sign-in |

**Redirect parity is load-bearing.** An anonymous request for a missing slug, a team-only doc, or a private doc
must get a response identical to today's sign-in redirect, so anonymous probing can't tell whether a slug
exists. `/api/*` stays fully session-gated: the anonymous page needs no API calls.

**Accepted exceptions** (from review):

- *CSRF first.* `csrfProtect` runs before the gate, so an anonymous POST without a valid CSRF token gets the
  existing `403 invalid csrf token`, not the redirect. This was already true before this feature, and it doesn't
  depend on the slug, so it reveals nothing.
- *"Referenced" is textual.* An asset counts as referenced when the current HTML contains `src=`, `href=`,
  `url(` or `](` with its name, including inside an HTML comment. That is the same rule the frame inliner and
  zip export already use. Any such reference is in the HTML the visitor receives anyway, so it is treated as
  published.

Guest pages also persist artifact storage under their own key (`guest:<slug>`), separate from signed-in
viewers on the same browser.

Anonymous handling lives entirely in the gate, so the `/d/*` handlers that read `c.get('user')` keep their
signed-in assumption. `frameResponse` and `assetResponse` are shared helpers extracted from the frame and asset
routes.

## Viewer (anonymous mode)

A separate `AnonymousDocumentPage` component (`pages/document.tsx`) renders it:

- **Header:** no email or Settings menu; a plain **Sign in** link instead.
- **Toolbar:** the title and the call-to-action button ("Sign up to comment" with self-signup on, otherwise
  "Sign in to comment"). No Share, Watch, Export, Delete, Project or version menu.
- **Comments sidebar** is replaced by a guest panel: "Viewing as a guest. Comments and version history are
  visible to signed-in people.", followed by the wording from default 4 and the same button. Below 900px the
  panel is hidden and the toolbar button carries the call to action alone.
- **Boot data:** `viewerData` is just `{ anonymous, slug, title }`. In this mode `viewer.ts` makes no `/api/*`
  call at all (comments, mentionable, collaborators and request-edit would return 401). It connects the
  annotator bridge only for layout and storage, so text selection never offers "comment".
- **Frame:** the same frame response as for signed-in viewers, **annotator included**. Besides comment
  highlights, the annotator reports the content width the viewer scales by and shims storage inside the opaque
  origin, so dropping it would break artifact rendering. The anonymous client wires up only those two
  callbacks and ignores selections. The CSP is unchanged (`sandbox allow-scripts`, opaque origin, no cookies,
  assets inlined).

After sign-in, `/auth/verify-code` already redirects to `safeLocalPath(next)` for brand-new teamless users, so
the visitor lands back on the document as a signed-in guest. They see the existing "Shared with you" note, and
commenting auto-watches, which pins the doc to their home page.

## Keeping it out of indexes

`noindex` must reach the crawler, and a meta tag can't cover publisher HTML or binary assets, so the signal is
an HTTP header:

- `X-Robots-Tag: noindex, nofollow, noarchive, nosnippet, noimageindex` on **every** response the server
  sends (page, frame, assets, redirects, sign-in), for signed-in and anonymous visitors alike. Nothing on the
  instance belongs in a search index, and it guards against future mistakes.
- `<meta name="robots" content="noindex, nofollow">` in the viewer page `<head>` as a second layer.
- `Referrer-Policy: same-origin` on the viewer page and frame. The slug *is* the secret, so it must not leak in
  `Referer` when a visitor follows an outbound link. Not `no-referrer`: that policy makes browsers send
  `Origin: null` on same-origin form POSTs, which would fail the `/auth/*` provenance check (for example,
  Sign out from the viewer page).
- `Cache-Control: private, no-store` stays as is, so shared caches and CDNs never keep a copy.
- **`/robots.txt` (new)**, with the trade-off stated explicitly. `Disallow: /d/` would stop compliant crawlers
  from fetching the page and ever *seeing* the `noindex`. A URL linked from a public page can then be indexed
  bare, which publishes the slug. So the file disallows every other path and allows `/d/`, letting the header
  do its job:

  ```
  User-agent: *
  Allow: /d/
  Disallow: /

  # AI training crawlers are not search engines; noindex doesn't bind them.
  User-agent: GPTBot
  User-agent: ClaudeBot
  User-agent: CCBot
  User-agent: Google-Extended
  User-agent: PerplexityBot
  Disallow: /
  ```

  Crawlers that ignore robots.txt and `noindex` can't be stopped by headers. The unguessable 10-character
  base58 slug and "never listed anywhere" remain the real control, as they are for `public` today.

## Share menu

Four options. Existing copy changes so that only the new tier is called "Anyone with the link":

| Value | Name | Hint | Collapsed summary |
|---|---|---|---|
| `private` | Private | (unchanged) | Private |
| `team` | Team only | (unchanged) | Share |
| `public` | **Anyone signed in** | Anyone signed in to this instance can view and comment. | Shared |
| `anyone` | **Anyone with the link** | No account needed to view. Signing in is required to comment. | Public |

Selecting `anyone` shows a confirmation note in the panel: "Anyone with this link can view the current version
without signing in." The option is hidden when `ANONYMOUS_LINKS` is off.

## Watches and digests

Nothing new. Anonymous visitors never create watch rows. Narrowing from `anyone` to `public` changes nothing
for signed-in users. Narrowing to `team` or `private` goes through `setDocumentVisibility` →
`pruneDocumentWatches`, which already re-resolves access for every watcher.

## Agents (MCP / REST publish)

- The `publish_artifact` `visibility` enum gains `'anyone'`. Its description reads "'anyone' (anyone with the
  link can view without an account; signing in is required to comment)". The success text warns that the URL
  is now viewable by anyone on the internet who has it.
- `POST /api/publish` accepts `visibility=anyone`.
- `get_artifact` reports `anyone` in its header line.
- When `ANONYMOUS_LINKS` is off, `/api/publish` and the Share form return 400 for `'anyone'`. MCP
  `publish_artifact` returns a tool error (`isError`, inside an HTTP 200, as for every MCP tool failure). Lists
  show such artifacts with the `public` badge.

## Error handling

- Anonymous request for anything that isn't an `anyone` doc (including a missing slug, `?version=` and
  mutations) → the same 302 to `/signin?next=…` as today.
- Signed-in users: unchanged (404 when not readable).
- Invalid visibility → 400, as today.

## Testing

- **Access matrix (unit):** `resolveAnonymousAccess` over {private, team, public, anyone} × {owner active,
  owner left team}; only anyone + owner active resolves.
- **Redirect parity:** an anonymous request for a missing slug, a team doc, a private doc and a public doc each
  produces a byte-identical response (status + `Location`).
- **Anonymous page:** the anyone doc renders 200 without `user`; the HTML contains no email addresses, no
  comment data and no version menu; `?version=1` redirects to sign-in; the current frame and asset routes
  serve; every `POST /d/:slug/*` redirects; `/api/docs/:slug/comments` returns 401.
- **Headers:** `X-Robots-Tag` on page, frame, asset and redirect responses; `Referrer-Policy: same-origin` on
  page and frame; the robots meta tag is present; `/robots.txt` serves the content above.
- **Signed-in parity:** a non-member on an `anyone` doc can comment, watch, and sees it in "Shared with you",
  exactly like `public`.
- **Visibility flips:** `anyone` → `team` prunes outsider watches and the anonymous request redirects.
- **Sign-up copy:** the call to action shows sign-up wording only when `selfSignup` is true.
- **Assets:** an asset only an older version references redirects to sign-in. Assets are document-scoped and
  outlive the versions that used them.
- **Switch off:** with `ANONYMOUS_LINKS=false`, the option is hidden, publishing returns 400, and an existing
  `anyone` doc redirects anonymous visitors to sign-in while still working for signed-in users.
- **MCP:** `publish_artifact` accepts `anyone` on create and republish; omitted keeps the current value.
- **e2e (Playwright):** open an `anyone` doc in a fresh context with no cookies → read-only view and banner →
  sign in through the banner → back on the doc → post a comment.

## Out of scope

- Anonymous commenting, or anonymous identity of any kind (names or cookies for guests).
- Link expiry, per-link tokens, revocable or rotating links. Revocation is changing the visibility. Rotating
  the slug would break every existing link and isn't proposed here.
- View counts or analytics for anonymous visits.
- Rate limiting anonymous `/d/*` traffic beyond whatever the reverse proxy (Caddy) already does.
- A "request edit access" flow for signed-in outsiders. That is still the owner's Editor invitation.
