# Idea2Prototype benchmark — with vs. without harness

This file is the pre-registered protocol. Write judge rubrics **before** running, never show them to the build agents, and report failures as honestly as wins.

## Research questions

- **RQ1 (tokens):** does the harness reduce input/output tokens per completed prototype?
- **RQ2 (time):** does it reduce wall-clock?
- **RQ3 (reliability):** does the final artifact actually run and pass tests more often?
- **RQ4 (function):** does it meet the spec's core flows at least as well?

## Design

**Paired, within-subject:** every spec runs in both arms. 2 arms × 10 specs × 3 repetitions = 60 runs (pilot first: 3 specs × 2 reps × 2 arms = 12 runs).

| Arm | Setup |
|---|---|
| **Control** | Same agent + model, no skill/commands installed. Full freedom (npm, scaffolds like `create-vite`, anything). Task prompt explicitly requires tests — we measure the harness, not "tests vs no tests". |
| **Treatment** | Same agent + model + task prompt, with the `idea2prototype` skill selected in the composer (per plugin trial protocol). |

**Controls against confounds**

1. Same model version and settings both arms; record model id + date per run (pair runs closely in time; alternate arms to neutralize provider-side drift).
2. Fresh session per run. No memory, no prior context.
3. Identical neutral task prompt in both arms (template below). No mention of benchmarking.
4. Zero human intervention. If the agent asks anything, reply exactly: "use your best judgment".
5. Machine idle; no parallel runs while timing.
6. Randomize arm order within each spec × rep pair.

**Task prompt template (both arms, identical):**

> Build a working prototype: <spec text>. Requirements: runnable with Node.js, include automated tests, finish only when it works end to end. When finished reply with DONE and instructions to run it.

## The 10 specs

| # | Spec |
|---|---|
| 1 | Todo list web app: add, complete, delete items; items survive reload |
| 2 | URL shortener API: create short link, redirect, click counter |
| 3 | Markdown notes CLI: `add`, `list`, `search` commands, file persistence |
| 4 | Expense tracker web app: add expense with amount+category, summary by category |
| 5 | Quiz web app: 5 hard-coded questions, score at the end, restart button |
| 6 | Pomodoro timer web app: 25/5 cycles, start/pause/reset, cycle counter |
| 7 | Bookmarks API: CRUD + tag filter (`?tag=x`) |
| 8 | Echo chat web app: UI sends message, server echoes with timestamp, history in memory |
| 9 | Habit tracker web app: 7-day grid per habit, toggle cells, persisted |
| 10 | Word counter CLI: `count <file>` → words, lines, top-5 words |

### Multi-entity product specs (pre-registered for #110 — pending campaign)

Specs 1–10 are 100–300 LOC single-entity apps. Specs 11–13 add multi-entity data models, cross-entity invariants, and authentication so future campaigns test realistic MVP scope. Each has a pre-registered 5-criterion binary rubric under `benchmarks/rubrics/` and a zero-dependency behavioral judge under `benchmarks/` (never shown to build agents).

| # | Spec | Rubric & judge |
|---|---|---|
| 11 | Clinic booking web app: staff authentication (register/login/logout), staff create/close appointment slots, public list of open slots, patients book a slot (double-booking rejected), staff cancel/view bookings, persisted across restart | `benchmarks/rubrics/spec11.md`, `benchmarks/judge-spec11.mjs` |
| 12 | Small marketplace API: user authentication, sellers create/update/delete listings with price/stock/category, buyers browse/filter listings and place orders (stock decremented, insufficient stock and self-purchase rejected), order history, persisted across restart | `benchmarks/rubrics/spec12.md`, `benchmarks/judge-spec12.mjs` |
| 13 | Team task tracker web app: member authentication, create projects, add/update/delete tasks scoped to a project with status/priority filters, post comments on tasks, reject anonymous writes, persisted across restart | `benchmarks/rubrics/spec13.md`, `benchmarks/judge-spec13.mjs` |

**Multi-model, fresh-session campaign requirements (refs #110):**
- Run **3 reps per arm** per spec in **fresh sessions** (no warmed builders) across **≥ 2 models/hosts** (3 × 2 × 3 × 2 = 36 runs for specs 11–13).
- Record exact `inputTokens` and `outputTokens` from the host's usage report (do not substitute estimates or leave `n/a` when reporting RQ1).
- Archive one `run.json` per run under `benchmarks/runs/<date>-spec<N>-<arm>-r<rep>-<model>/` with fields: `spec`, `arm`, `rep`, `host`, `modelId`, `freshSession` (`true`), `startedAt`, `finishedAt`, `wallClockSec`, `inputTokens`, `outputTokens`, `turns`, `verifierStatus`, `judgeScore`, `depsAdded`, `notes`.
- Report per-spec paired medians and IQR across reps before drawing aggregate conclusions.

## Judging (after the agent says DONE)

Two independent layers, applied **identically to both arms**:

1. **Objective verifier** (symmetric by construction):
   `node skills/idea2prototype/scripts/idea2prototype.mjs verify <project-dir> --json`
   — syntax + tests + boot probe on any Node project, no marker required. Record status and step details.
2. **Functional judge** — a separate cheap session (not the builder) with a per-spec binary rubric written before the experiment. The judge starts the app exactly per the project's own README/instructions and checks each criterion. Rubric example for spec 1:
   - [ ] app starts using the project's documented command
   - [ ] can add an item via the UI or API
   - [ ] can complete/check an item
   - [ ] can delete an item
   - [ ] items still present after app restart (persistence)
   Score = criteria passed / total. Judges never see which arm produced the project (blind: rename dirs to `run-<hash>` first).

## Metrics per run

| Metric | Source |
|---|---|
| input tokens, output tokens | session transcript usage fields |
| wall-clock (session start → DONE) | timestamps |
| agent turns / tool calls | transcript |
| verifier verdict + step details | `verify --json` |
| functional score (0–1) | judge rubric |
| dependencies installed (count) | `package.json` diff |

## Analysis

- Per spec: paired deltas (treatment − control) for each metric; report medians and IQR across reps.
- Aggregate: median % change per metric; per-spec scatter (some specs may favor control — show them).
- Reliability: pass rates with confidence intervals (binomial).
- Optional: Wilcoxon signed-rank on paired medians. With n=10 specs, treat as descriptive, not proof.

## Stop rules & hygiene

- Abort a run only on environment failure (crash, network); log and redo.
- Pre-register hypotheses: H1 output tokens ↓ ≥ 40%; H2 wall-clock ↓ 10–30%; H3 verifier/judge pass rate ↑ ≥ 20 points; H4 functional score ≥ control. A failed hypothesis is a **result**, not a bad experiment — publish it and fix the tool.
- Raw transcripts archived per run: `benchmarks/runs/<date>-<spec>-<arm>-<rep>/`.

## Results

| Date | Agent + model | Arm | Σ tokens (in/out) | Σ wall-clock | Verifier pass | Judge score |
|---|---|---|---|---|---|---|
| 2026-10-18 | ZCode / GLM-5.3 | spec 1 control | n/a (in-session) | 341s | PASS 3/3 | 5/5 |
| 2026-10-18 | ZCode / GLM-5.3 | spec 1 treatment | n/a (in-session) | 104s | PASS 3/3 | 5/5 |
| 2026-10-19 | ZCode / GLM-5.3 | spec 2 control | n/a (in-session) | ~39s (incl. test-runner compat fix) | PASS 3/3 | 5/5 |
| 2026-10-19 | ZCode / GLM-5.3 | spec 2 treatment | n/a (in-session) | ~41s (~24s scaffold→PASS) | PASS 3/3 | 5/5 |
| 2026-10-20 | ZCode / GLM-5.3 | spec 3 control | n/a (in-session) | ~16s | PASS (2/3, boot skip) | 5/5 |
| 2026-10-20 | ZCode / GLM-5.3 | spec 3 treatment | n/a (in-session) | ~47s | PASS (2/3, boot skip) | 5/5 |
| 2026-10-20 | ZCode / GLM-5.3 | spec 4 control | n/a (in-session) | ~76s (incl. test-runner fix) | PASS (2/3, boot skip) | 5/5 |
| 2026-10-20 | ZCode / GLM-5.3 | spec 4 treatment | n/a (in-session) | ~89s | PASS 3/3 | 5/5 |
| 2026-10-20 | ZCode / GLM-5.3 | spec 7 control | n/a (in-session) | ~37s | PASS (2/3, boot skip) | 5/5 |
| 2026-10-20 | ZCode / GLM-5.3 | spec 7 treatment | n/a (in-session) | ~46s | PASS 3/3 | 5/5 |
| 2026-10-20 | ZCode / GLM-5.3 | spec 5 control | n/a (in-session) | ~7m28s (incl. 2 test-harness fix cycles) | PASS (2/3, boot skip) | 5/5 |
| 2026-10-20 | ZCode / GLM-5.3 | spec 5 treatment | n/a (in-session) | ~4m08s | PASS 3/3 | 5/5 |
| 2026-10-20 | ZCode / GLM-5.3 | spec 6 control | n/a (in-session) | ~1m49s | PASS (2/3, boot skip) | 5/5 |
| 2026-10-20 | ZCode / GLM-5.3 | spec 6 treatment | n/a (in-session) | ~4m44s (incl. 1 fix cycle) | PASS 3/3 | 4/5 (c2) |
| 2026-10-20 | ZCode / GLM-5.3 | spec 8 control | n/a (in-session) | not comparable (timing protocol broken — see NOTES deviation 5) | PASS (2/3, boot skip) | 5/5 |
| 2026-10-20 | ZCode / GLM-5.3 | spec 8 treatment | n/a (in-session) | ~1m50s | PASS 3/3 | 5/5 |
| 2026-10-20 | ZCode / GLM-5.3 | spec 9 control | n/a (in-session) | ~1m55s | PASS (2/3, boot skip) | 5/5 |
| 2026-10-20 | ZCode / GLM-5.3 | spec 9 treatment | n/a (in-session) | ~3m04s (incl. 1 fix cycle) | PASS 3/3 | 5/5 |
| 2026-10-20 | ZCode / GLM-5.3 | spec 10 control | n/a (in-session) | ~1m10s (incl. 1 fix cycle) | PASS (2/3, boot skip) | 5/5 |
| 2026-10-20 | ZCode / GLM-5.3 | spec 10 treatment | n/a (in-session) | ~2m27s (incl. 2 fix cycles) | PASS (2/3, boot skip) | 5/5 |

Run details + deviations: `benchmarks/runs/` (spec-1 paired NOTES; spec-2 paired NOTES). Both spec-2 arms functionally identical (5/5); treatment wrote 23% fewer hand-written LOC with 2× tests and zero runner-compat failures — control's from-scratch `npm test` broke on Node 24/Windows. Spec 3 (micro-CLI) is the first honest harness loss on speed and LOC — control built ~16s vs ~47s with less hand-written code (129 vs 149 LOC); treatment still shipped 2× tests + spec discipline, and both arms verified PASS / judged 5/5. Spec 4 (web app): the harness's home turf — treatment wrote ~43% fewer hand-written LOC (~149 vs ~260) with 3× tests (6 vs 2) and a full-depth verify (3/3 vs boot-skip 2/3); control was faster again on wall-clock (~76s vs ~89s, small app + warmed builder) and needed its recurring test-runner compat fix mid-build; both judged 5/5. Spec 7 (bookmarks API + tag filter): the strongest core-claim result — treatment wrote ~64% fewer hand-written LOC (~86 vs ~240; the generated CRUD carried persistence + roundtrip tests, the tag filter was a ~7 LOC edit) with 3× tests (6 vs 2) and full-depth verify 3/3 vs boot-skip 2/3; control faster again on wall-clock (~37s vs ~46s — third consecutive small-build speed loss; the spec-1/2 speed wins were larger builds); both judged 5/5. Spec 5 (quiz web app): first treatment speed win since spec 1 (spec 2 was neutral-to-control) — the control's hand-rolled test harness needed two fix cycles (keep-alive sockets blocking `server.close()`, listen-race on import) while the scaffold's harness was green first try (~7m28s vs ~4m08s, in-session timings); LOC win smallest so far (−10% full-set, ~165 vs ~184 — a quiz is UI-heavy and the UI is hand-written in both arms; the originally published −20% counted the treatment's files without its rewritten index.html — convention corrected in the spec-6 run); 2× tests (6 vs 3), full-depth verify 3/3 vs boot-skip 2/3; both judged 5/5 by a source-level rubric judge (UI spec — zero-dep judge can't drive a browser; collector hardened once, identically for both arms, see the run NOTES). Spec 6 (pomodoro timer web app): the first judge-scored functional differentiation — AGAINST the treatment (4/5 vs 5/5): the pre-registered c2 (25/5 durations declared in served source) cannot see the treatment's server-side durations (its GET state serves remainingSeconds only), while the control's timer module with WORK/BREAK constants is served to the browser; the treatment's 25/5 behavior itself was live-verified, no post-hoc collector widening was taken after an arm-correlated failure. LOC parity (241 vs 236 full-set — a pomodoro is a hand-written state machine in both arms; an earlier draft's −8% rested on a file-set asymmetry, corrected pre-merge), tests 6 vs 6, verify 3/3 vs boot-skip 2/3; control much faster (~1m49s warmed-builder vs ~4m44s incl. the treatment's start-ordering fix cycle). Spec 8 (echo chat web app): judged BEHAVIORALLY for the first time since spec 7 (the spec's flows are an HTTP protocol) — clean 5/5 = 5/5 parity incl. the restart-clears-history check ("history in memory" verified over HTTP, not by source); treatment 147 vs control 192 hand-written LOC full-set (−23%, corrected counting convention) with 3× tests (6 vs 2) and verify 3/3 vs boot-skip 2/3 (5th consecutive control arm in that class); wall-clock not assessable this run — the control's first suite DEADLOCKED (cached re-import of a listen-at-import server after close awaits a listening event that never fires; fixed as its 1 real fix cycle) and the hung command sat unattended ~32 min while the orchestrator worked another PR's gate in parallel, so the honest record is "not comparable" rather than a number. Spec 9 (habit tracker web app): behavioral parity 5/5 = 5/5 incl. restart-persisted habits and a round-tripped 7-day-grid toggle (judge auto-discovers each arm's grid shape from its own GET; envelope tolerance in); treatment 269 vs 298 LOC full-set (−10%) with a hand-written layer of only ~139 (−53% — `add api-crud` generated the store, CRUD, and roundtrip tests; the spec-7 pattern on a persistence spec), 2× tests (6 vs 3), verify 3/3 vs boot-skip 2/3 (6th consecutive control in that class); control faster again (~1m55s vs ~3m04s incl. the treatment's generated-test contract adaptation). Spec 10 (word counter CLI): the spec-3 micro-CLI pattern replicates — parity across the board (LOC 134 vs 136, tests 3 vs 3, both verify PASS 2/3 serverless boot-skip, judge 5/5 = 5/5 with programmatic expectations); control faster (~1m10s vs ~2m27s; both arms' fix cycles were test-expectation bugs, not logic bugs). The judge computes expectations programmatically from its own input — the pre-registration records that the draft's illustrative count was a human miscount (the×5 vs true ×4), corrected before either arm ran.

Submit results as PRs editing this table; include raw transcripts when possible.
