# Contributing to idea2prototype

PRs welcome — especially new templates and features. The bar is simple: **the engine suite stays green and every template passes `check` on a clean scaffold.**

## Adding a feature (`add <name>`)

1. Create `skills/idea2prototype/templates/features/<name>/route.tmpl.mjs` (+ `test.tmpl.mjs`).
   - Route contract: default-export `{ path, methods }`; handlers receive `ctx = { url, params, req, res, body, rawBody }` and return `[status, payload, headers?]`. Buffer payloads are sent raw with your content-type. `check` fails its syntax step on a route object that breaks the contract and names the file; the servers skip such an object and keep serving the other routes.
   - Tests must cover the happy path plus one validation/failure case, and use `try/finally` around `app.close()` (a leaked server hangs the runner).
2. Register it in the `FEATURES` map in `skills/idea2prototype/scripts/idea2prototype.mjs` (files mapping + summary lines).
3. Add an engine test in `tests/engine.test.mjs`: scaffold → `add <name>` → `check` must PASS.

## Adding a template (`new --template <name>`)

1. Create `skills/idea2prototype/templates/<name>/` — must include `tests/*.test.mjs` (node:test), `package.json` (with the `__IDEA2PROTOTYPE_CMD__` check script), `.idea2prototype.json` marker, `PROTOTYPE.md`, `README.md`, `.gitignore.tmpl` (npm pack strips a file named .gitignore; `new` renames the template to `.gitignore`).
2. Zero runtime dependencies. Node >= 18.17 built-ins only.
3. Add an engine test: scaffold → `check` PASS.

## Before opening a PR

```bash
node --test tests/engine.test.mjs   # full e2e suite, all green
node --test tests/consistency.test.mjs   # version sync across engine/package/plugin/markers/CHANGELOG
node --check skills/idea2prototype/scripts/idea2prototype.mjs
```

## Stress suite

`tests/stress.test.mjs` hammers the engine and the generated servers with concurrency, request bursts, fuzzed argv/HTTP input, and pathological repos. It is slower (a few minutes) and runs as its own CI job, so run it when you touch the engine, a server template, or a store-writing feature:

```bash
npm run test:stress                                    # random seed, printed at the top
I2P_STRESS_SEED=1337 node --test tests/stress.test.mjs # replay an exact run
I2P_STRESS_SCALE=3 node --test tests/stress.test.mjs   # 3x the iterations
I2P_STRESS_KEEP=1 node --test tests/stress.test.mjs    # keep the temp projects for inspection
```

Every failure message ends with `[replay: I2P_STRESS_SEED=<n>]` — rerun with that seed to get the same inputs. A stress failure that turns out to be a real bug gets a focused regression test in `tests/engine.test.mjs`, not just a green stress rerun.

CI runs the engine and consistency suites on Ubuntu, Windows and macOS across Node 18/22/24, and the stress suite as a separate job on Ubuntu and Windows with Node 22 only (seed 1337 on pushes and PRs, plus a weekly run with a fresh seed). See `AGENTS.md` for architecture context — it's written for coding agents and humans alike.
