---
name: idea2prototype
description: Use this first, before hand-writing any files, when the user asks to build, prototype, scaffold, or start a small web app, MVP, demo, JSON API, CLI, background worker, or library and names no other stack. One command generates a tested, zero-dependency Node.js project; more add CRUD, login, uploads, or jobs; a four-line check proves syntax, tests, and boot. Also use it to verify an existing Node prototype. Not for Python, Rust, Go, React, Next.js, or TypeScript projects, or one-file scripts.
---

# Idea2Prototype — scaffold, then a four-line check

Idea2Prototype turns an idea into a running, tested prototype. The scaffolds and CRUD modules are generated deterministically by a script (zero LLM output), and `check` replaces raw logs with a four-line verdict.

## The tool

Everything runs through one zero-dependency Node script (Node >= 18.17) bundled in this skill:

```
node "<skill-base>/scripts/idea2prototype.mjs" <command>
```

`<skill-base>` is this skill's own directory (shown at the top of this skill when Claude Code or ZCode loads it).

If `<skill-base>` is not substituted or the skill was installed via the Agent Skills standard (`npx skills add`), run via `npx` or the global CLI instead:

```
npx @ahmed-3m/idea2prototype <command>
# or `i2p <command>` if globally installed
```

Commands:

- `new <dir> --template web|api|cli|worker|library --name "..." --idea "..."` — scaffold a project. Its `npm run check` pins `npx -y @ahmed-3m/idea2prototype@<version> check` (portable; `--pin path` pins this engine file for offline use)
- `add api-crud --resource <name> [--ui]` — add a JSON-file CRUD resource + tests (web/api). List supports `?limit=&offset=` paging (limit ≤ 100) and equality filters (`?tag=x`, compared as strings); `POST` stamps `createdAt` (id/`createdAt` stay server-owned, and client `updatedAt` is stripped), while `PUT` and `PATCH` are the same shallow merge and stamp `updatedAt`. `--ui` (web only) adds `public/<name>.html` + `public/<name>-ui.js`, a minimal list/create/delete view wired to `/api/<name>`. Names another feature owns are refused (`users`, `auth`, `jobs`, `uploads`, `events`, `ping`, …) — e.g. use `members`, not `users`, next to `auth-local`
- `add auth-local` — register/login/logout/me/password/reset accounts: async scrypt hashes (event loop stays free), email-style usernames (`@` and `+`, 3-254 chars), HMAC-signed cookies (`Secure` on HTTPS), server-side logout revocation, password change + reset tokens (`setResetNotifier`), `requireAuth` helper; login is not rate-limited by default — wrap it with `rateLimit()` from `add rate-limit` (web/api)
- `add upload` — multipart file uploads with fetch-back endpoint + tests (web/api)
- `add rate-limit` — per-key fixed-window limiter: `rateLimit({ max, windowMs, keyFn })` wraps any handler, 429 + Retry-After + X-RateLimit-* headers, `GET /api/ping` demo (web/api)
- `add cors` — Cross-Origin Resource Sharing: `cors({ origin, methods, credentials })` wraps any handler, answers OPTIONS preflights, stamps access-control-* headers, `GET /api/cors-ping` demo (web/api)
- `add sse` — Server-Sent Events: `GET /api/events` stream (`text/event-stream`) — write chunks to `ctx.res` directly and return nothing; the server keeps the stream open and cleans up heartbeats on disconnect (web/api)
- `add worker-jobs` — persistent background job queue inside web/api: `enqueue`/`list`/`registerHandler`, `data/jobs.json` persistence, 3 attempts with terminal `failed` state, demo `POST/GET /api/jobs` routes + tests (web/api)
- `add validation` — request body validation: `validate(body, schema)` check, `validated(schema)` handler wrapper, unknown-key rejection; object-form tags add `enum`, `min`/`max` (string length, number range) and `format` (`email`, ISO `date`) constraints + tests (web/api)
- `add sqlite-store` — zero-dep `node:sqlite` (Node >= 22.13 / 23.4+ / 24+, unflagged) persistence: `openDb()`, `collection(name)` CRUD, `transaction(fn)` with WAL mode + tests (web/api/worker)
- `add deploy` — container & runtime config: `Dockerfile`, `.dockerignore`, `.env.example`, zero-dep `loadEnv()`/`requireEnv()` in `env.mjs` (auto-loaded by `server.mjs` when run directly) + tests (web/api)
- `check [dir] [--json]` — syntax + tests + boot, compact verdict; also wired as `npm run check` inside projects, or pass `<dir>` to check a project from outside it (no cd needed). Syntax covers server files (`node --check`) and every `.js` under `public/`, recursively (dual ESM/classic parse — broken-in-both fails), plus every `public/**/*.mjs` as an ES module. On `web` and `api` projects it also checks `routes/*.mjs` against the route contract and names failing files (`route contract: routes/x.mjs`), skipping helper files with no default export (`doctor` warns about missing default exports). A literal `fetch('/api/…')` in a frontend file that no route serves surfaces as a `note` on the passing syntax step — a warn, never a fail (interpolated paths can't be judged statically and are skipped). `I2P_TEST_TIMEOUT_MS` (whole milliseconds, 100–2147483647; default 15000) sets the test budget for `check` and `verify` (one test on Node 24+, one test file on Node 20.11–20.x and 21.2–23; on Node < 20.11 and 21.0–21.1 the runner lacks `--test-timeout` so it sets only the whole-run spawn budget); the spawn budget scales with it (10s floor, 30-minute ceiling)
- `doctor [dir] [--json]` — read-only diagnostics (node, marker, engine drift, lock, quarantined stores, check-script pin, .gitignore presence, spec state — a NOTE until Goal and Core flows have content, routes-vs-manifest, route-exports)
- `verify [dir] [--json]` — same verdict on ANY Node project (judge mode)
- `map [dir] [--json]` — compact repo map (paths + LOC + exports); run it before opening files
- `list [--json]` — show available templates/features

## Workflow (follow in order)

0. **Socratic alignment (grill-me).** Before scaffolding, if the template choice or scope is ambiguous, ask the user 2–3 sharp questions — (1) template: `web`/`api`/`cli`/`worker`/`library`, (2) the 1–3 must-have core flows, (3) what is explicitly out of scope to keep the build small — then write the answers straight into the generated `PROTOTYPE.md` and proceed without further delay. An unambiguous request skips the questions and goes straight to `new`.
   If the idea is still fuzzy, run brainstorm2idea with `/b2i` to draft and approve a brief, then run `b2i handoff <dir> --brief brief.md` to hand it off to idea2prototype.
1. **Spec first.** Run `new`, then fill the generated `PROTOTYPE.md`: Goal (max 3 bullets), 1–3 core flows, out-of-scope list. Do not start coding before the spec exists.
2. **Never hand-write what `add` can generate; hand-edits are yours to keep.** `server.mjs`, `package.json`, `.idea2prototype.json` belong to the tool — never recreate them. Files under `routes/` and `tests/` are generated once, then yours: edit them in place (the tool never overwrites them). Edit business logic, not plumbing. A `web` project gets: static frontend + health endpoint + tests; `api`: JSON API + index manifest + tests; `cli`: arg-parsed command + tests; `worker`: persistent job queue + tests; `library`: importable module (`index.mjs`) + tests.
3. **Add capabilities with `add`, not from scratch.** Persistence → `add api-crud --resource todos` (add `--ui` on web for a starter list view wired to the API); accounts → `add auth-local` (then guard routes with `requireAuth`); files → `add upload`; abuse protection → `add rate-limit` (then wrap hot handlers with `rateLimit()`); input validation → `add validation` (then guard handlers with `validated({...})` or the inline check); live updates → `add sse`; background jobs → `add worker-jobs` (own handlers via `registerHandler`). The server auto-loads `routes/*.mjs`; handlers return `[status, payload]` — or write chunks to `ctx.res` directly and return nothing to stream (the `sse` demo shows the pattern).
4. **Tight loop: edit → `check` → fix.** Run `npm run check` (or the script's `check`) after every meaningful change. Read the verdict only — never run tests directly and never read raw logs. Need context? `map` first, then open only the files you're changing.
5. **Done = check PASS + spec flows implemented.** Report the verdict lines and the spec checklist, then stop.

## Composing features (worked example: auth × CRUD)

Features compose by wrapping handlers — `add` generates each feature standalone, then you connect them with small edits to files you now own. Protecting `POST /api/posts` so only logged-in users may create, with the author stamped on the item:

1. `add auth-local` and `add api-crud --resource posts`.
2. In `routes/posts.mjs`, import the wrapper and wrap the POST handler (this is the whole route change):

```js
import { requireAuth } from './auth.mjs';

// inside the '/api/posts' route object's methods:
POST: requireAuth(async ({ body, user }) => {
  const bad = requireObject(body);
  if (bad) return bad;
  const { updatedAt, ...fields } = body; // the strip ships with the template — keep it
  const item = { ...fields, id: randomUUID(), createdAt: new Date().toISOString(), author: user.username };
  (await load()).push(item);
  await persist();
  return [201, item];
}),
```

`requireAuth` rejects anonymous requests with 401 and provides `ctx.user` (`{ username }`) to the wrapped handler. `rateLimit(...)` from `add rate-limit` and `cors(...)` from `add cors` wrap handlers the same way — compose them by nesting.

3. Fix the generated test: all nine of its POSTs go out anonymously and now get 401 — the POST in `posts CRUD roundtrip`, both POSTs in `posts ignores client-sent id and createdAt`, the POST in `posts rejects non-object bodies`, the four POSTs in `posts list pages with limit/offset and filters by equality` (`alpha`, `beta`, `gamma`, and `odd`), and the POST in `posts PATCH merges like PUT and writes stamp updatedAt`. Bootstrap a session once and pass the cookie on every protected call. Note the helper takes the SERVER ROOT — the test's existing `base` variable points at `/api/posts`, so build a separate origin string (register/login live at `/api/auth/*`):

```js
const JSON_HEADERS = { 'content-type': 'application/json' };
async function session(root) {
  const username = `author_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  await fetch(`${root}/api/auth/register`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ username, password: 'correct horse battery' }) });
  const login = await fetch(`${root}/api/auth/login`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ username, password: 'correct horse battery' }) });
  return { cookie: login.headers.get('set-cookie').split(';')[0], username };
}

// inside a test (root = `http://127.0.0.1:${app.port}` — NOT the /api/posts base):
// const { cookie, username } = await session(root);
// const res = await fetch(base, { method: 'POST', headers: { ...JSON_HEADERS, cookie }, body: ... });
// anonymous POSTs still assert 401; authed POSTs assert 201 and item.author === username
```

Then `check` — the anon-401/authed-201 contract and the rest of the CRUD suite must all pass.

## Why the verdict stays short

- A fresh `web` scaffold is 10 files. `new` writes them without an LLM. Token totals for a from-scratch alternative were not measured.
- `check` prints four lines: syntax, tests, and boot. Read that verdict. Do not read the raw log.
- Never regenerate files the tool owns, keep edits diff-sized, and read only the files you are changing. `map` lists them.

## Notes

- Tests use the built-in `node:test`; no installs, no dependencies ever added by the tool.
- `check` exits non-zero on failure, prints at most 3 failure notes — fix those, re-run. A trailing `note` line about scaffold/engine version drift is informational, not a failure. `check --json` gives the same verdict machine-readable. `check <dir>` accepts a project directory so it works from any cwd. `verify [dir]` runs the same verdict on any Node project (benchmark/judge mode).
- If the user asks for dependencies (a framework, a database), ask once, then add via `npm install` and extend the tests accordingly.
- Projects are plain Node — `npm start` (web/api), `node cli.mjs help` (cli), `import ... from './index.mjs'` (library); no other tooling assumed.
- `check` runs tests and boot against a throwaway store directory: every generated store reads `I2P_DATA_DIR` (default `data/`). A store you add yourself should do the same, or `check` will write the live `data/`. `add upload` follows it too: files go to `I2P_DATA_DIR/uploads/` when it is set, else `uploads/`. An older upload route, one whose `routes/uploads.mjs` never mentions `I2P_DATA_DIR`, always uses `uploads/`, even during `check`.
- Servers listen on 127.0.0.1; `HOST=0.0.0.0 npm start` serves a LAN demo and prints a warning. Never set HOST for `check` — it is ignored there.
- JSON stores (`data/*.json`) are single-writer: one server process per project dir — a second server's persist clobbers the first's acknowledged writes. A store that fails to parse on first read is quarantined (`data/<name>.json.corrupt-<ts>`, original bytes preserved) and the process starts empty with a loud stderr note — never a silent wipe.
- `auth-local` session cookies carry `Secure` over direct TLS (`req.socket.encrypted`) or when `I2P_COOKIE_SECURE=1` is set (`X-Forwarded-Proto` is honored only when `I2P_TRUST_PROXY=1` is opted in behind a trusted proxy). Logout durably revokes the session `jti` on the server (`revoked-sessions.json`), and `POST /api/auth/password` or `reset-confirm` increments `credentialVersion` to invalidate prior sessions and reset tokens. Connect email/SMS reset delivery via `setResetNotifier(fn)` in `routes/auth.mjs`.
- Templates are single-purpose: no cross-template composition exists. If a task needs background jobs inside a web/api project, `add worker-jobs` brings the worker template's queue in as a feature — no need to scaffold both. Feature composition (`auth-local` × `api-crud`, `rate-limit`, `cors`, `validation`, `sse` streaming, `worker-jobs`) is supported; template composition is not.
