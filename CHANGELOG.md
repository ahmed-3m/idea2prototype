# Changelog

## Unreleased

Fixes from the 2026-12-07 review, security first, each with a regression test that fails on the pre-fix code:

- Security: an empty or whitespace-only `data/.auth-secret` used to sign sessions with a publicly known key (HMAC key `''`), so a forged `i2p_session` cookie was accepted. `getSecret()` now fails that request (500, and the message names the file) without caching or overwriting it — put a secret in the file, or delete it so the next request generates one, no restart — and a missing secret is created with the same atomic tmp + rename as the user store, so a crash mid-write cannot leave the empty file.
- Fix: `add <feature> --resource` is now rejected unless the feature is `api-crud` (`--resource applies only to api-crud … — <feature> takes no options`). It used to be accepted for every feature, echoed as `added <feature> resource "…"`, and stored in `.idea2prototype.json` even though only api-crud uses it.
- Fix: value flags accept `--flag=value` as well as `--flag value` (split on the first `=`; every error names `--<key>`, so `--template=` still needs a value and `--json=true` takes no value). `--help` or `-h` after `new`, `add`, `check`, `doctor`, `verify`, `map`, or `list` prints the usage and exits 0.
- Fix: scaffolds made with `npx` or a published install ship a `.gitignore` again. npm strips every file named `.gitignore` from a tarball, so those scaffolds had none and `git add -A` staged `data/users.json` and the session-signing secret. The templates carry `.gitignore.tmpl` (`data/`, `node_modules/`, `.env`, `uploads/`) and `new` renames it; a consistency test reads the real `npm pack` file list; `i2p doctor` warns when the file is absent.
- Fix: `check` and `verify` always exit by themselves — an unref'd 1.5 s watchdog closes the run. A project server whose `close()` worked but left a timer or socket open used to hang `verify` forever after printing its verdict.
- Fix: `check` and `verify` take `I2P_TEST_TIMEOUT_MS` (whole milliseconds, minimum 100; default 15000) as the test budget, and the spawn budget scales with it (10 s floor, 30-minute ceiling). Judge mode met slower suites with a hard-coded budget and no knob; anything but a whole number stops the run with a readable message. The budget is the runner's `--test-timeout`: of one test on Node 24+, of one test FILE on Node 20.11–22 whose runner applies the flag to the whole file — a file that merely needs longer there takes a larger value — and on Node < 20.11 (no `--test-timeout` flag) the whole-run spawn budget only.
- Fix: a suite where every test passes but the process never exits is reported as "N tests passed, but the run never finished — a leaked handle or a suite slower than the spawn budget", naming `I2P_TEST_TIMEOUT_MS`. It used to be reported as a hung test. On Node 20.11–22, whose runner ends the file itself, the diagnosis is the same and names the file: "N tests passed, but <file> never finished — a leaked handle, a test that never settles, or a file that needs more than the budget".
- Fix: a failing test is reported by name even when the run then never finishes. A test that throws before closing the server or timer it opened — the commonest way a suite both fails and hangs — used to get the bare timeout verdict instead ("tests timed out after Ns — no summary produced" where the spawn budget ends the run, "the runner's own timeout killed the blocked test" on Node 22), and the name was lost with it. The report is now the failure plus one note about the handle left open.
- Fix: the Node 18 fallback (retry bare `--test`) fires only on a non-zero exit plus node's own `bad option` line on stderr. A passing suite whose tests merely printed "unknown option" was re-run unserialized and judged on that second run.
- Fix: an unreadable nested directory is skipped and counted in the syntax detail (`, 1 unreadable directory skipped`) instead of killing `check` with a raw EPERM stack; an unreadable project root fails the syntax step (`project root is unreadable (<code>) — no files parsed`) instead of passing on an empty walk.
- Fix: `i2p doctor` warns when `scripts.check` pins an engine path that no longer exists (it passed), and the re-pin note uses the marker's version — `npx -y @ahmed-3m/idea2prototype@<x.y.z> check`, falling back to the running version for anything but `x.y.z`. Re-pinning to the running engine would silently upgrade the scaffold; `@latest` is named as the way to upgrade on purpose.
- Fix: the worker template's store renames through `renameWithRetry` like the other three JSON stores, so Windows' transient EPERM/EACCES/EBUSY (another process holding the file) no longer fails the write.
- Fix: a job type named `constructor` or `toString` is unregistered in both job runners (the worker template and `worker-jobs`). `HANDLERS[type]` used to resolve the inherited member and run it as the handler.
- Fix: the upload feature's generated tests remove the files they store. Every `check` used to leave three more files behind in `uploads/`.
- Fix: `.claude-plugin/marketplace.json` says 1.2.0 like every other version field (it said 1.0.1); a consistency test keeps the two equal.
- Fix: project lock wait and stale-age limits scale with `I2P_TEST_TIMEOUT_MS` (wait >= spawn-budget ceiling + 5 min; stale age >= ceiling + 10 min, keeping the 15 min / 30 min defaults). The lock file stays a bare PID so older pinned engines still read it, while the holder's stale-age limit is stored in a generation-bound `.meta` sidecar (`pid` + `dev` + 64-bit `ino`, created exclusively with `wx` and never following symlinks) so a default-env waiter or `i2p doctor` respects a live raised-budget run without applying an old holder's budget to a successor, and dead holders still recover immediately.
- Fix: `verify` no longer adds a "no Node project found" failure when the project root itself is unreadable — the empty-project check now requires the syntax step to have read the root and found zero files.
- Fix: on Node < 20.11, whose test runner lacks `--test-timeout` and falls back to bare `--test`, setting `I2P_TEST_TIMEOUT_MS` now prints a stderr warning that the knob sets only the whole-run budget instead of silently discarding the per-test limit.
- Fix: `i2p doctor` resolves a relative `scripts.check` engine path against the project directory (where `npm run check` executes) rather than the caller's working directory.
- Fix: `auth-local`'s generated test suite no longer truncates and restores `data/.auth-secret` inside the user's project (a killed test run could leave the secret empty, and a concurrent dev server could observe the empty file); the empty-secret guard remains pinned by the engine's own tests on throwaway scaffolds.
- Fix: `registerHandler('__proto__', fn)` works in both job runners (the worker template and `worker-jobs`) — registering uses `Object.defineProperty` so `__proto__` becomes an own data property instead of mutating the handlers object's prototype.
- Fix: `stepTests()` matches TAP file entries by exact relative/absolute path instead of bare suffix (preventing `ba.test.mjs` from blaming `a.test.mjs` and tests whose titles end with a filename from being dropped), keeps top-level file crashes visible even when another file times out, and rejects `I2P_TEST_TIMEOUT_MS` values above Node's 32-bit `--test-timeout` limit (`2147483647`).
- Fix: in web and api projects `check` fails its syntax step on a `routes/*.mjs` file that breaks the route contract and names the file (`route contract: routes/x.mjs`), evaluated in a killable child process (15s combined timeout with `SIGKILL`, per-route findings streamed so earlier defects survive a later timeout, and stdout forwarded to stderr during both route validation and `boot` so `check --json` stays clean) that also catches throwing getters, rejects falsy default exports (`export default false`/`null`), and preserves filenames with spaces. The servers skip that file or object (including throwing getters and falsy defaults) and keep serving the other routes. A duplicate path and a malformed route object used to PASS check (the first declaration silently won; the server answered 500 or never started), and a route file that throws at import surfaced only as bare failing test names. `doctor` warns when a route file has no default export (`route-exports`), ignoring commented-out or string-literal exports while respecting regex literals. Templates without a route loader (cli, worker, library) are not judged.
- Fix: a validation schema is checked itself, eagerly. `{ count: 'integer' }` (not a supported tag) used to answer 400 `field "count" must be a integer` on every request, and a non-string tag threw `TypeError: tag.endsWith is not a function` inside the wrapper at request time. `validate()` now throws `invalid validation schema: …` before it looks at the body, and `validated()` throws the same error when the wrapper is created, so a route with a bad schema fails at import and `check` names the file in the syntax step. A valid schema's messages and decisions are unchanged.
- Fix: `cors({ credentials: true })` throws at call time when the configured origin would emit `*` (the default, or an allowlist containing `*`) — `cors({ credentials: true }) needs an explicit origin — browsers reject "*" together with access-control-allow-credentials`. That pair used to be sent, and browsers rejected it with no hint. `access-control-allow-credentials` is now emitted only when credentials are on and the request origin is allowed, so an unmatched allowlist origin gets neither header. An explicit origin, an allowlist of explicit origins, and requests without credentials are unchanged; a route that calls the bad form at import fails `check`'s syntax step by file name.
- Fix: `POST /api/auth/login` reads the password once as a string (`''` when it is not) and runs exactly one `verifyPassword` scrypt either way — a known username against the account, an unknown one against a fixed `DUMMY_SALT`/`DUMMY_HASH` pair for the cost only. An unknown username used to skip the hash and answer ~30× faster, revealing which names were registered, and a non-string password used to throw inside `scryptSync` and answer 500 (leaking the Node message) only when the username existed. Both are now 401 `invalid credentials`.
- Fix: a schema tag `JSON.stringify` cannot serialize (a BigInt, a circular object) no longer masks the validation schema error with its own `TypeError: Do not know how to serialize a BigInt`. The tag falls back to `String(tag)` inside the message, so the field name and the four supported tags always reach the error and `check`'s route note.
- Fix: a schema tag that neither `JSON.stringify` nor `String()` can render (a circular tag with a null prototype has no toPrimitive) no longer escapes as its own `TypeError: Cannot convert object to primitive value` — the schema error names the field with the placeholder `an unrepresentable value`, so the diagnostic and `check`'s route note survive every tag.
- Fix: doctor no longer warns "no default export" for `export { default } from ...` re-exports, which genuinely satisfy the route contract; the check now recognizes default among neighbor specifiers.
- Fix: `check` fails its syntax step when a static route path is covered by an earlier-declared parameterized route (cross-file or same-file) — the later path was silently dead for every method — and when a route declares the server's built-in `/api/health`. The server answers that path itself, before routes are consulted.
- Fix: an unrecordable lock sidecar now warns on stderr (i2p doctor and concurrent runs will treat this run as stale after the default 30 minutes and may take over the lock) instead of being silent; the run still proceeds — the sidecar stays best-effort.
- Fix: every command now warns once on stderr when the running Node is below the engine floor (>= 18.17) instead of running silently; doctor's own floor warning is unchanged.
- Fix: `new` builds the scaffold in a hidden sibling staging directory and renames it into place, so a failed copy or placeholder step no longer strands a partial scaffold the next `new` refuses to overwrite; a target that already exists (empty) is still built in place — nothing ever deletes a user's directory.
- Fix (review): doctor's re-export check no longer uses a nested quantifier that backtracked exponentially on long named-only specifier lists (18 re-exported names ~3s, 28 hangs the event loop) — one flat lazy scan, linear at any size, same decisions.
- Fix (review): `check`'s dead-route lint flags only the exact `/api/health` spelling the server answers itself; a variant like `/api/health/` still reaches routes and runs, and no longer fails the syntax step.
- Fix (review): on POSIX, where `rename()` silently replaces an empty target directory, `new` claims the target name with a non-recursive `mkdir` before publishing and aborts on `EEXIST` — a directory that appears mid-build is left untouched (Windows already refuses with `EPERM`).
- Docs: `I2P_TEST_TIMEOUT_MS` in the engine header, SKILL.md and docs/how-to-use.md; the CI matrix wording (the engine suite runs on ubuntu/windows/macos — only the stress job is ubuntu/windows); the reserved-resource list gains `validation`; `i2p doctor`'s checks include `.gitignore` presence; the worker README says `npm start` replaces `data/jobs.json`; CONTRIBUTING's template checklist names `.gitignore.tmpl`.
- Tests: `check returns promptly` measures the dead time after the verdict instead of total wall time, so a loaded machine no longer fails it while the code is fine.
- Tests: the stepTests fixtures use a 3000ms budget instead of 1000ms (and the slow-file fixture sleeps 1500ms per test). On Node 20.11–22 the runner bounds the whole test FILE by `--test-timeout` from the moment it starts loading, so a 1000ms budget can fire before any test reports on a machine that booted slowly — the suite then failed with the bare timeout verdict it was built to catch, looking like a code regression. The Node < 20.11 probe uses `--test-timeout=30000` for the same reason.
- Fix: two concurrent `new` launches into the same target directory both passed the empty check and interleaved their copies. The build now takes the same per-path lock as the project commands, keyed on the resolved target — a live holder is waited for, a crashed one taken over, the lock lives in the OS temp dir and is released on every exit path including the mid-copy discard — and a `new` that waited re-checks under the lock and refuses honestly ("exists and is not empty") instead of racing; the re-check never counts the run's own lock file (with the temp dir pointed at the target, the lock lands inside it — matched by directory entry, never by a symlink that merely points at the lock, which is user contents).
- Fix: the new-target lock key is canonical — the deepest existing ancestor is resolved and the absent remainder rejoined — so the caller's spelling cannot split the lock: the OS hands different spellings of one path to different processes (a symlinked prefix on macOS, an 8.3 short name on Windows), and on case-insensitive volumes (macOS's default) `App` and `app` share one key, probed on the target's own volume; a case-sensitive volume keeps every spelling distinct.

## 1.2.0

- Feature: `add validation` — request body validation and handler wrapper (`validate(body, schema)` check returning `[400, { error }]` or `null`, `validated(schema)` wrapper in the `rateLimit()` pattern): flat type tags (`'string'`, `'number'`, `'boolean'`, `'array'` with optional `'?'` suffix), unknown-key rejection to catch client typos, non-object body guards, zero dependencies, pure ESM, plus unit tests.
- Feature: `doctor [dir] [--json]` — read-only project diagnostics printed in the compact verdict style: checks Node version against the engine floor (>= 18.17), marker parse + feature count, engine version drift, lock file presence and age vs staleness threshold (observing only, never acquiring or deleting), quarantined corrupt data stores (`data/*.json.corrupt-*`), package.json `scripts.check` pinning, PROTOTYPE.md spec placeholder state, and routes vs manifest drift.

## 1.1.0

- Added: `list --json` — machine-readable introspection of the live template and feature set: one JSON document on stdout (`{ ok, version, templates, features }`), templates sorted from the live `TEMPLATES_DIR` scan, features in the human output's order. The human `list` output is unchanged, and unknown flags still die with the allowed list (`--json` now allowed). Consumers: `brainstorm2idea` v0.5.0 `handoff` uses this for live template discovery with a pinned fallback, so this release is fully backwards-compatible and non-urgent for existing users. Tests: JSON shape + parity with the human list + strictness preserved.

## 1.0.2

First-trial friction fixes (2026-10-21 external review) and every confirmed finding of the 2026-10-21 adversarial stress suite (new: `tests/stress.test.mjs`, `npm run test:stress`, its own CI job + a weekly fresh-seed run) — the stress fixes first:

- Fix: the web and api servers answer malformed request targets (`//%5c..%5c`, `/%E0%A4%A`, a bare `%` in a route param) with 400 — `new URL`/`decodeURIComponent` used to throw outside any handler and kill the whole server with an unhandled rejection.
- Fix: the web and api servers reject JSON bodies nested more than 100 levels deep with 400 (a linear scan of the raw text before parsing, so a hostile body allocates nothing) — `JSON.parse` accepts depth `JSON.stringify` cannot write back, so one anonymous 20k-deep POST stored by `api-crud` made every later GET/POST of that resource answer 500 "Maximum call stack size exceeded" until a restart.
- Fix: `api-crud` and `auth-local` store writes are chained and atomic (tmp + rename, as `worker-jobs` already did) — concurrent requests interleaved bare `writeFile`s, losing rows or leaving a truncated store. All three stores retry the rename on Windows' transient EPERM/EACCES/EBUSY (another process reading the file), which used to surface as a 500.
- Fix: the `rate-limit` and `cors` wrappers pass non-array handler results through instead of destructuring them ("is not iterable").
- Fix: `new` substitutes `--name`/`--idea` literally — `$'`, `$&`, `$$` were expanded as replacement patterns and corrupted the manifest after every file was written; U+2028/U+2029 are rejected up front (they end a `//` comment and broke the library template's own syntax check).
- Fix: concurrent engine runs on one project serialize on a per-project lock (stale-pid and max-age takeover serialized so two waiters cannot both take over and only ever deleting the same lock file it judged stale, a lock released mid-check retried instead of mistaken for an ancient one, an existing but unreadable lock waited on under the deadline instead of spun on, Windows delete-pending contention retried, `add` refusing to run if the lock cannot be created at all while `check`/`verify` warn and still judge, a readable wait notice, a clear timeout message) — parallel `add`s dropped features from the manifest, parallel `check`s failed each other through the shared data store.
- Fix: a hand-edited `.idea2prototype.json` with a UTF-8 BOM parses; a missing `features` list is recreated and a non-list one dies with a readable message instead of a TypeError.
- Fix: `check`/`verify` give a passing suite that logs more than 16 MiB a verdict (it used to read as "? failed"; the cap is now 256 MiB with an explicit "output exceeded" fail beyond it); a test file whose name starts with `-` runs instead of being parsed as a runner flag; the syntax step skips dot-directories (`.next/`, `.cache/`).
- Fix: `map` skips unreadable entries (a dangling symlink, an EACCES file, an unreadable root reported as `.`) and counts them instead of crashing.
- Tests: a focused engine-suite regression per finding above; each fails on the pre-fix code.

First-trial friction fixes (2026-10-21 external review):

- Fix: the `web`/`api` server templates hunt past a busy port — with no explicit `PORT`, a taken 3000 falls forward to 3001, 3002, … (Vite-style, silent: the boot URL line names the port it landed on) instead of crashing with an unhandled `EADDRINUSE` stack. An explicit `PORT` never hunts: it fails with a one-line readable error. `start(0)` (dynamic OS port, what `check` boots with) is untouched.
- Fix: `check` accepts an optional directory — `i2p check my-app` from the parent works instead of dying with "check takes no arguments"; `check` with no argument still checks the cwd. Mirrors the existing `verify [dir]`/`map [dir]` convention, including the `no such directory` guard.
- Packaging: a root `plugin.json` (name/displayName/version/description/suggestedPrompts) so agent registries that scan the repository root (Google Antigravity, Gemini CLI) discover the plugin natively; pinned to the engine version by the consistency suite alongside the other manifests.
- Packaging: `commands/` ships in the npm tarball (`files[]`) — global installs used to lose the `/proto-new` and `/proto-check` slash commands.
- Also carried from a parallel working session: marketplace/manifest fields for Antigravity (`version`, `displayName`, `category`, `skills`, `commands` pointers), an `idea2prototype` bin alias, npx fallbacks in SKILL.md/`proto-new` when `<skill-base>` is unsubstituted, and a `sep`-boundary fix for static path traversal to sibling `public-*` directories in the web template (+ regression test).
- Also from the parallel session: a Socratic-alignment step 0 in the workflow (2–3 scope questions before scaffolding when the idea is ambiguous, answers written straight into `PROTOTYPE.md`), the root `plugin.json` converged to the package description + review prompts, and port-hunting test hardening (retries-exhausted path; `npm start` on a busy explicit PORT exits 1 with the one-line message and no stack internals).
- Tests: engine + consistency suite 73 → 79.
- Fix: the tests line of a check verdict says `1 file` when a single test file ran.
- Feature: `list --json` — machine-readable template and feature introspection (`{ ok, version, templates, features }`) for agents and tooling composing on top of the catalog; the plain form is unchanged.
- Docs: `docs/how-to-use.md` — the complete user walkthrough (every install path, the first-prototype flow, a live-captured worked session, command reference, troubleshooting), relayed from the how-to-use workflow with every captured line re-verified against the current engine; linked from the README quickstart and shipped in the npm tarball.

## 1.0.1

Fixes for the critical + high findings of the 2026-10-20 repo review:

- Security: `add api-crud` refuses resource names another feature owns (`users`, `auth`, `jobs`, `uploads`, `events`, `sse`, `ping`, `ratelimit`, `cors`, `cors-ping`, `health`). `--resource users` used to share `data/users.json` with `auth-local` — anonymous `GET /api/users` served every salt + hash, and an anonymous POST could plant a login-capable account.
- Security: `upload` serves only passive types inline (text, csv, json, raster images); everything else — including html, svg, js — comes back as `application/octet-stream` + `content-disposition: attachment`, and every response carries `x-content-type-options: nosniff` + a sandboxing CSP. Uploaded HTML used to render on the app's own origin (stored XSS).
- Fix: `verify`/`check` boot the server even when no tests exist — a `start()` that throws used to verify PASS on syntax alone. Boot still skips after a syntax failure (structured `cause` on the tests step, no string coupling).
- Fix: `verify` accepts a foreign `start()` that returns a bare `http.Server` (port via `address()`, callback-style close) and never lets a throwing/hanging `close()` replace the verdict — it crashed with `app.close(...).catch is not a function` before printing anything.
- Fix: boot runs with the project as cwd (as the tests step already did), so `verify <dir>` from elsewhere boots the same app as `verify` from inside — scaffolds used to boot with no routes and no `public/`, foreign servers failed on cwd-relative reads.
- Fix: `api-crud` POST ignores client-sent `id`/`createdAt` (two POSTs with the same `id` created duplicates, the second unreachable); PUT keeps `createdAt` too. SKILL.md/README composition snippets follow the same body-first pattern.
- Tests: regression test per finding above (engine suite + the generated template tests that every scaffold runs). The review's seventh finding — `rateLimit()` sharing one bucket map — was fixed independently on main and shipped in 1.0.0.
- Fix: the upload route's path guard checks the separator boundary (`uploads` + `/`) — a sibling directory sharing the prefix (`uploads-x/`) used to pass the traversal check (flagged in review; served inert either way).

## 1.0.0

First stable release. The scaffold contract — route objects, check/verify verdicts, `add`-module shapes — is frozen as-is; 1.x commits to additive changes only.

- Stress: every finding of the 2026-10-20 stress test (#49–#60) triaged and resolved. Data stores that fail to parse are quarantined (`data/<name>.json.corrupt-<ts>`, original bytes preserved) instead of silently wiped; single-writer and stateless-token semantics documented in the README; `ci.yml` runs with minimal permissions; README status line pinned by CI.
- Fix: `verify` (judge mode) discovers tests by node:test's own conventions (`*.test.{js,mjs,cjs}`, `test-*.js`, `*-test.js`/`*_test.js`, `test.js`, and everything under a `test/` dir, at any depth) — no more false PASS when failing tests live outside `tests/*.test.mjs` — and never reads or executes anything under `uploads/`, `data/`, `dist/`, `coverage/`, or `node_modules/`. The verdict header names its mode, boot-skip names the real cause, and an empty directory fails.
- Fix: `new` validates everything before writing a single file — reserved Windows device names (CON, NUL, COM1–9, …) and a 200-char cap apply to the final directory name AND every path component that will be created; quotes/backslashes/control characters in `--name`/`--idea` die instead of poisoning the JSON manifest mid-scaffold.
- Fix: the CLI never silently ignores input it doesn't understand — unknown flags, empty or flag-like flag values, and extra positional arguments die with the allowed list on every command; nested `new sub/proj` (missing parents created) works while an unusable parent dies with a readable message; a hung test run reports a `tests timed out` verdict on every supported Node (22's file-level runner timeout and 24's spawn-budget timeout both covered).
- Fix: `rateLimit({...})` instances own their buckets — independently configured wrappers no longer drain one shared budget (#54).
- Fix: the server templates answer oversize bodies with 413 before destroying the socket (up to 2× the limit drained so the 413 can be delivered; beyond that destroyed to bound the cost), turn contract-violating handler returns into clean 500s, clamp non-standard statuses, and send `null` for `[status]`-only returns. Both web and api templates are covered by live e2e tests.
- Fix: the package identity is scoped everywhere in-repo — `package.json` is `@ahmed-3m/idea2prototype` (what the release pipeline actually publishes); `publish.yml` no longer rewrites the name at publish time; tarball/global installs and the engine's registry-pin detection agree (pinned by a consistency test).
- CI: SHA-pinned actions upgraded to current majors (checkout v7.0.1, setup-node v7.1.0) plus weekly Dependabot bump-PRs so the pins stop rotting; nothing auto-merges.
- Benchmark: the 10-spec paired benchmark set is complete (this release archives specs 5–6 and 8–10: quiz, pomodoro, echo chat, habit tracker, word-counter CLI; spec 7 landed in 0.9.0). Across n=10: hand-written LOC −10%…−64% on 7 of 8 build-type specs (spec 6 at parity) and generated tests 2–3× the control's (parity on spec 6), full-depth verify vs. the control's recurring boot-skip; wall-clock split honestly, with the from-scratch arm faster on several small builds. All rubrics pre-registered; all judges mechanical.
- Tests: engine + consistency suite 46 → 69.

## 0.9.1

- Fix: scaffolds made through a published install (`npx`, `npm i -g`) now pin registry coordinates in the check script (`npx -y @ahmed-3m/idea2prototype@<scaffold-version> check`) instead of an absolute path into the volatile npx cache — `npm run check` survives `npm cache clean` and runs on a second machine. Checkouts (repo clone, plugin cache) still pin the stable local engine path; the exact-version guarantee is unchanged either way. Template placeholder renamed `__IDEA2PROTOTYPE_BIN__` → `__IDEA2PROTOTYPE_CMD__` to match the broader contract.
- CI: release publishes now fail loudly when `NPM_TOKEN` is missing instead of skipping with a warning — npmjs is the documented primary channel, and a mirror-only release with a green run would silently invert the README's install claims. Manual `workflow_dispatch` without the secret keeps the visible skip.

## 0.9.0

- Feature: `add worker-jobs` — the worker template's persistent job queue as a feature module for web/api projects: `enqueue`/`list`/`registerHandler`, `data/jobs.json` persistence, 3 attempts with a terminal `failed` state, disposable demo routes `POST/GET /api/jobs`. `enqueue` auto-kicks a background drain; concurrent enqueues share one serialized drain, so double-processing is designed out, and the drain exits on an empty queue (no long-lived timer; server `close()` unaffected). Closes the previously documented "web app + background jobs" cross-template gap. Review-hardened: memoized cold load (concurrent first enqueues share one array), chained atomic store writes (write-to-tmp + rename; a failed write can't poison later ones or leave a half-written store), honest drain diagnostics, handler contract documented.
- Fix: `verify` no longer hangs forever on foreign servers that listen at import time and export no `start()` (found by benchmark specs 4 + 7 control arms) — the verdict prints and the process exits explicitly, after stdout flushes, on every boot path where no app handle came back to close. An unconditional exit was rejected with evidence: it races libuv's handle wind-down after `app.close()` and aborts on Windows.
- Fix: `check` runs test files one at a time in sorted order (`--test-concurrency=1`) — concurrent test files each hold an in-memory cache over the same JSON data store and lost updates nondeterministically (found by benchmark spec 4: generated CRUD rows leaked in 2 of 3 runs). The spawn budget scales with the file count (90 s floor, 30 s/file, 5-min ceiling). Nodes without both runner flags keep the bare-runner fallback — identical to prior behavior there.
- Fix: engine `help` and header comment list the feature set correctly again (cors, sse, worker-jobs had drifted out); the worker template shares the hardened load/persist logic.
- Benchmark: specs 4 (expense tracker web) and 7 (bookmarks API + tag filter) paired runs archived — spec 4: treatment wrote ~43% fewer hand-written LOC with 3× tests and a full-depth verify (control faster on wall-clock again); spec 7: the strongest core-claim result — ~64% fewer hand-written LOC, the tag filter itself a ~7 LOC edit, 3× tests (third consecutive small-build speed loss recorded honestly). Both arms judged 5/5 by mechanical, review-hardened judges (`judge-spec4.mjs`, `judge-spec7.mjs`; rubrics pre-registered with timestamps).
- Tests: engine + consistency suite 41 → 45 (verify-exit regression, serialized-file-execution ordering, worker-jobs web/api variants).

## 0.8.0

- Feature: `add sse` — Server-Sent Events (`GET /api/events`: `text/event-stream`, immediate `connected` event, 1 s heartbeats, cleanup tied to the response stream) and the streaming route contract it introduces: handlers may write chunks directly to `ctx.res` and return nothing — the server leaves the stream open (`headersSent` guard); a handler that throws after sending headers kills the socket instead of crashing the process, and a handler that neither writes nor returns still fails as a clean 500.
- Benchmark: spec 3 (Markdown notes CLI) paired run archived — both arms verify PASS (serverless projects boot-skip honestly) and judge 5/5 via the new mechanical `judge-spec3.mjs`; the first honest harness loss on speed and hand-written LOC (~16 s vs ~47 s, 129 vs 149 LOC on a micro-CLI — fixed overhead dominates), published as a result per the pre-registered protocol.
- CI: releases now also publish to npmjs.org — NPM_TOKEN-gated with a visible skip until the secret exists (`--access public`, unconditional tag/version guard, GitHub Packages job on release events only).

## 0.7.0

Fixes for all five findings of the 2026-10-19 complex-task stress test (#16–#20):

- Fix (#16): `auth-local`'s generated test registers a unique user per run — the fixed username `alice` 409'd on the second `npm run check` because `data/users.json` persists across runs; the re-check loop is now pinned by an engine test that checks the same project twice.
- Fix (#17): the syntax step now covers `public/*.js`. Each frontend file is parsed via stdin as both ESM and classic script — only code broken in both modes fails, so sloppy-mode classic scripts pass and browser ESM works on every supported Node (no version split). Detail line names its coverage: `3 files parse clean (2 server + 1 frontend)`. Large-file parse errors handled with a 16 MiB buffer (review-hardened).
- Fix (#18): the boot probe also asks `GET /` after the health contract — a 5xx root fails boot, so a server whose every real route 500s no longer verifies PASS 3/3; 4xx roots (API-only projects) stay in the ok-range; symmetric for scaffolded and foreign projects; `judge-spec1.mjs` untouched (frozen).
- Docs (#19): "Composing features" section in SKILL.md + README with the worked auth×crud example (`requireAuth` route wrap with author stamp + session-bootstrap test pattern), executed end-to-end and pinned by an engine test that follows the documented steps literally; rule 2 reworded — "never hand-write what `add` can generate; hand-edits are yours to keep"; multi-feature stacking pinned by test (auth + api-crud×2 + rate-limit → PASS).
- Minor (#20): single-process persistence note in SECURITY.md; `rate-limit`/`cors` add summaries state the demo route is disposable (pinned by test); optional `## Modules` section in all 5 PROTOTYPE.md stubs; cross-template boundary documented — features compose within a template, templates do not compose with each other.
- Tests: engine+consistency suite 29 → 38 — re-check loop, broken/classic/large frontend files, 500-root and API-only boot probes, feature stacking, documented composition, demo-route warnings.

## 0.6.0

- Feature: `add cors` — Cross-Origin Resource Sharing wrapper (`cors({ origin, methods, headers, maxAge, credentials })`) in the rateLimit() pattern: OPTIONS preflights answered 204 + CORS headers without invoking the handler, `access-control-*` headers merged into every response, origin allowlists with matched-origin reflection; `GET/OPTIONS /api/cors-ping` demo + tests.
- Benchmark: spec 2 (URL shortener) paired run archived — both arms verify PASS 3/3 and rubric 5/5; treatment wrote 23% fewer hand-written LOC with 2× tests and zero test-runner compat failures (control's from-scratch `npm test` broke on Node 24/Windows); results table in `benchmarks/specs.md` now carries specs 1–2.

## 0.5.2

- Fix: `check`/`verify` lingered ~15s after the verdict — `withTimeout`'s timer was never cleared (web check 15.7s → 0.69s wall-clock; full engine suite minutes → ~11s).
- Fix: the booted server is closed even when a probe fails — a dropped connection used to leave a leaked listener that hung `check` indefinitely.
- Fix: `uploads/` is excluded from the syntax step (matching `map`) — user uploads can no longer fail `check`; an ESM `.js` upload was a CommonJS SyntaxError under `node --check` on Node 18.
- Test: automated version-consistency guard in CI — engine/package/plugin/template-marker versions, the CHANGELOG section, and the npm files manifest are asserted in one place; version drift is now a failing check, not a manual 8-field checklist.
- Tests: regression coverage for redirect probes, the tests-failed boot skip, `add` template applicability, uploads isolation, prompt check return, and `--json` output shapes.
- Docs: quickstart works from a clean clone today (npm `npx` form preserved under "once published"); `agents/` ships in the npm tarball; `agents/CLAUDE.md` title fixed; `help()` documents `version`.
- Repo: `main` is branch-protected — all 6 CI legs required before merge, force-pushes disabled, admins included.

## 0.5.1

- Verifier fairness fix (found by the first control-arm benchmark run): `verify`'s boot probe required `/api/health` — a route only this tool's own templates ship. Boot now falls back to `GET /` when health returns 404 and accepts any 2xx/redirect, so foreign projects that never heard of our health route are judged on whether they start and serve, not on our template's DNA.

## 0.5.0

- Feature: `add rate-limit` — per-key fixed-window limiter (`rateLimit({ max, windowMs, keyFn })` handler wrapper) with 429 + `Retry-After` + `X-RateLimit-*` headers, lazy bucket cleanup (no timers), and a live `GET /api/ping` demo route.
- `agents/AGENTS.md` + `agents/CLAUDE.md` snippets now list all five templates and all four features (they had drifted to `web|api|cli`).

## 0.4.0

- Template: `library` — importable zero-dep module (`createStore` observable state container, `memoAsync` with in-flight dedupe) plus tests; for library/util prototypes instead of apps.
- `check` boot step becomes an import smoke test for `library` scaffolds (loads `index.mjs`, verifies the public API exports) — 3/3 PASS, no server needed.
- `check` now reports scaffold/engine version drift as a non-fatal note line; `check --json` includes `scaffoldVersion`.
- Community files: issue templates (bug/feature), PR template, `SECURITY.md`, `CODE_OF_CONDUCT.md`.
- Docs: help text and SKILL.md now list all five templates (`web`, `api`, `cli`, `worker`, `library`).

## 0.3.0

- Template: `worker` — persistent job queue (JSON-file store, retry with maxAttempts, custom handlers via `registerHandler`) with restart-persistence tests.
- First archived benchmark run (treatment arm, spec 1): `benchmarks/runs/2026-10-19-spec1-treatment/` — 71s scaffold→PASS, 2 of 8 files hand-written.

## 0.2.0

- Features: `add auth-local` (scrypt + HMAC-signed cookie sessions, `requireAuth` helper), `add upload` (zero-dep multipart parser, 5MB cap, traversal guards).
- `map [dir]`: compact repo map (paths + LOC + exports) for surgical context loading.
- npm packaging: `npx idea2prototype` / `i2p` bin; publish-ready `package.json`.
- Engine self-test suite (12 e2e tests) + GitHub Actions CI (ubuntu/windows × Node 18/22/24).
- Route contract: handlers may return `[status, payload, headers]` (Set-Cookie) and Buffer payloads (raw bodies); servers expose `ctx.rawBody` for multipart.
- Agent integration snippets (`agents/AGENTS.md`, `agents/CLAUDE.md`), repo `AGENTS.md`, `CONTRIBUTING.md`.
- Windows robustness: CRLF normalization in TAP parsing; `NODE_TEST_CONTEXT` stripped for spawned test runs.

## 0.1.1

- `verify [dir] [--json]`: the check verdict on ANY Node project (no marker required) — symmetric judge mode for benchmarking with/without the harness.
- Rigorous pre-registered benchmark protocol: paired 2-arm design, blind functional judge rubrics, stop rules, hypotheses (benchmarks/specs.md).

## 0.1.0

Initial release.

- Templates: `web`, `api`, `cli` — zero-dependency, Node >= 18.17, built-in `node:test` suites.
- `idea2prototype new <dir>` scaffolding with spec stub (`PROTOTYPE.md`) and `npm run check` wiring.
- `idea2prototype add api-crud --resource <name>`: JSON-file CRUD resource with roundtrip tests.
- `idea2prototype check`: syntax + tests + live boot probe, compact verdict, `--json` mode, non-zero exit on failure.
- ZCode plugin packaging: `idea2prototype` skill + `/proto-new`, `/proto-check` commands.
- Benchmark protocol and 10 fixed prototype specs (`benchmarks/specs.md`).
