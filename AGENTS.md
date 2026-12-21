# AGENTS.md — developing idea2prototype itself

Guidance for coding agents working on THIS repository.

## Layout

- `skills/idea2prototype/scripts/idea2prototype.mjs` — the entire engine (single zero-dependency file). Commands: `new`, `add`, `check`, `verify`, `map`, `list`.
- `skills/idea2prototype/templates/<name>/` — scaffold templates; placeholders `{{name}}`, `{{slug}}`, `{{idea}}`, `__IDEA2PROTOTYPE_CMD__` (check command: registry-pinned npx by default, the engine path only from a git checkout of this repo; `new --pin npx|path` overrides) are replaced by `new`.
- `skills/idea2prototype/templates/features/<feature>/` — feature modules: `route.tmpl.mjs` + `test.tmpl.mjs`, registered in the `FEATURES` map in the engine.
- `skills/idea2prototype/SKILL.md` — the agent-facing workflow skill (ZCode).
- `commands/` — ZCode slash commands. `tests/engine.test.mjs` — the e2e suite. `bin/i2p.mjs` — npm shim.

## Hard rules

1. **Zero dependencies, forever.** Node >= 18.17 built-ins only. No npm installs anywhere.
2. **Every template must pass check on a clean scaffold** — the engine suite enforces this; run it before claiming done: `node --test tests/engine.test.mjs`.
3. **No destructive operations.** `new` refuses non-empty dirs; nothing deletes user files.
4. Templates are exemplars: agents read them to learn the route contract. Keep them clean and commented.
5. Route contract (checked by `check` on `web` and `api` projects only — `cli`, `worker`, and `library` are not judged): `routes/*.mjs` default-export route objects `{ path, methods }`; handlers get `ctx = { url, params, req, res }` (plus `rawBody` — the exact request bytes — on every `POST`/`PUT`/`PATCH`, and `body` when it parses: JSON — any request labelled `json`, or an unlabelled body that parses (an unlabelled body that does not parse still 400s `invalid JSON body`) — or `application/x-www-form-urlencoded` HTML form fields as strings; `multipart/form-data` and every other explicitly-labelled non-JSON body stay raw-only for the handler to parse itself; neither on `GET`) and return `[status, payload, headers?]`; Buffer payloads send raw. `check` fails its syntax step on a route object that breaks the contract and names the file; the servers skip such an object and keep serving the other routes.

## Windows pitfalls we already fixed (do not regress)

- Normalize `\r\n` before parsing TAP from spawned `node --test`.
- Strip `NODE_TEST_CONTEXT` from the env when spawning `node --test` from inside a test runner.
- Use `process.execPath`, never `"node"`. Pass explicit test file paths to `node --test` — glob arguments need Node >= 21.
- `--test-timeout` means three things across CI. Node 24+ applies it to each test; Node 20.11–20.x and 21.2–23 apply it to the whole test FILE and report `not ok N - <file>` even when every test in it passed; Node < 20.11 (including CI's Node 18) and 21.0–21.1 reject the flag and take the bare `--test` fallback, where `I2P_TEST_TIMEOUT_MS` sets only the whole-run spawn budget. Read the TAP's file-level entry (`failureType: 'testTimeoutFailure'`), never assume one shape — and run the suite on Node 22 as well as 24 before claiming done.

## Conventions

Commit style: `Loop <X>: <what and why>`. Version bumps: plugin.json + package.json + the `VERSION` const + the README status line (CI-pinned by the consistency suite) + `D:/side_hustle/opensources_gh/marketplace.json` stay in sync.
