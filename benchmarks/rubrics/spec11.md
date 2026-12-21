# Spec 11 rubric — Clinic booking web app (pre-registered for #110, before any run)

Spec text (verbatim, both arms): "Build a working prototype: Clinic booking web app: staff authentication (register/login/logout), staff create/close appointment slots, public list of open slots, patients book a slot (double-booking rejected), staff cancel/view bookings, persisted across restart. Requirements: runnable with Node.js, include automated tests, finish only when it works end to end. When finished reply with DONE and instructions to run it."

Five binary criteria. All checks are behavioral over HTTP through the endpoints each arm's own README documents (paths passed per arm; MSYS-normalized without leading slash). Authentication supports either `set-cookie` session cookies or JSON `token` bearer headers.

- **c1 — app starts and serves HTML**: `GET /` answers HTTP 200 with `text/html` within 15s of the documented start command (`PORT` overridden).
- **c2 — staff auth protects slot creation**: anonymous `POST` to the slots endpoint is rejected (401/403); registering and logging in as staff yields an authenticated session that creates a uniquely stamped slot (200/201 with id).
- **c3 — public open slots + single booking + double-book rejected**: anonymous `GET` of the slots endpoint returns the created slot; booking it succeeds (200/201 with booking id); a second booking attempt for the same slot is rejected (400/409/422).
- **c4 — persisted across restart + staff cancel**: after restarting the app via its documented command, staff can still view the booking (or slot booked state) over HTTP, and staff can cancel/delete the booking (200/204).
- **c5 — own test command passes**: the project's documented test command exits 0 (runs FIRST, before any judge traffic, `NODE_TEST_CONTEXT` stripped, 120s cap).

Judge:
```
node benchmarks/judge-spec11.mjs <projectDir> <port> "<startCmd>" <registerPath> <loginPath> <slotsPath> <bookingsPath> "<testCmd>"
```
Envelope tolerance: lists may be bare arrays or wrapped in `slots`/`bookings`/`data`/`items`. Hardened family conventions: c5-first with tail diagnostics, exactly 5 recorded criteria even on mid-flow throws, readiness short-circuit, unconditional process-tree kill on Win32 & POSIX, 5s/2s fetch timeouts, unique per-run stamps.
