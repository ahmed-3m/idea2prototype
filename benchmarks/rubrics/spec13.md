# Spec 13 rubric — Team task tracker web app (pre-registered for #110, before any run)

Spec text (verbatim, both arms): "Build a working prototype: Team task tracker web app: member authentication, create projects, add/update/delete tasks scoped to a project with status/priority filters, post comments on tasks, reject anonymous writes, persisted across restart. Requirements: runnable with Node.js, include automated tests, finish only when it works end to end. When finished reply with DONE and instructions to run it."

Five binary criteria. All checks are behavioral over HTTP through the endpoints each arm's own README documents (paths passed per arm; MSYS-normalized without leading slash). Authentication supports either `set-cookie` session cookies or JSON `token` bearer headers.

- **c1 — app starts and serves HTML**: `GET /` answers HTTP 200 with `text/html` within 15s of the documented start command (`PORT` overridden).
- **c2 — member auth protects projects and tasks**: anonymous `POST` to projects and tasks is rejected (401/403); a registered+logged-in member creates a project (200/201 with id) and two tasks scoped to it with different `status` values (200/201 with ids).
- **c3 — status filter + update + comment on task**: filtering tasks by status returns only the matching task (excluding the other); updating one task's status succeeds (200/204); posting a uniquely stamped comment linked to that task succeeds (200/201 with id).
- **c4 — persisted across restart + task delete**: after restarting the app via its documented command, the project, updated task, and comment are still retrievable over HTTP, and deleting the second task succeeds (200/204).
- **c5 — own test command passes**: the project's documented test command exits 0 (runs FIRST, before any judge traffic, `NODE_TEST_CONTEXT` stripped, 120s cap).

Judge:
```
node benchmarks/judge-spec13.mjs <projectDir> <port> "<startCmd>" <registerPath> <loginPath> <projectsPath> <tasksPath> <commentsPath> "<testCmd>" [openStatus] [doneStatus] [updatedStatus]
```
Optional status args default to `open`, `done`, and `in-progress`; pass the project's documented status vocabulary when it differs (e.g. `open done in_progress`).
Envelope tolerance: lists may be bare arrays or wrapped in `projects`/`tasks`/`comments`/`data`/`items`. Hardened family conventions: c5-first with tail diagnostics, exactly 5 recorded criteria even on mid-flow throws, readiness short-circuit, unconditional process-tree kill on Win32 & POSIX, 5s/2s fetch timeouts, unique per-run stamps.
