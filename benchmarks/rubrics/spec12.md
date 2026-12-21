# Spec 12 rubric — Small marketplace API (pre-registered for #110, before any run)

Spec text (verbatim, both arms): "Build a working prototype: Small marketplace API: user authentication, sellers create/update/delete listings with price/stock/category, buyers browse/filter listings and place orders (stock decremented, insufficient stock and self-purchase rejected), order history, persisted across restart. Requirements: runnable with Node.js, include automated tests, finish only when it works end to end. When finished reply with DONE and instructions to run it."

Five binary criteria. All checks are behavioral over HTTP through the endpoints each arm's own README documents (paths passed per arm; MSYS-normalized without leading slash). Authentication supports either `set-cookie` session cookies or JSON `token` bearer headers.

- **c1 — API starts**: documented start command becomes reachable on the overridden `PORT` within 15s (HTTP response < 500 on `/` or the listings endpoint).
- **c2 — seller auth creates listing; anonymous write rejected**: anonymous `POST` to listings is rejected (401/403); a registered+logged-in seller creates a listing with `title`, `price`, `stock: 2`, and a unique `category` (200/201 with id).
- **c3 — browse/filter + order decrements stock + guards**: anonymous `GET <listings>?category=<cat>` returns only matching listings; buyer places an order for `quantity: 1` (200/201 with id) and listing stock decreases to `1`; ordering `quantity: 5` (insufficient stock) is rejected (400/409/422); seller attempting to buy their own listing is rejected (400/403/409/422).
- **c4 — persisted across restart + order history**: after restarting the app via its documented command, the listing still shows decremented stock (`1`) and the buyer's authenticated order-history request includes the placed order.
- **c5 — own test command passes**: the project's documented test command exits 0 (runs FIRST, before any judge traffic, `NODE_TEST_CONTEXT` stripped, 120s cap).

Judge:
```
node benchmarks/judge-spec12.mjs <projectDir> <port> "<startCmd>" <registerPath> <loginPath> <listingsPath> <ordersPath> "<testCmd>"
```
Envelope tolerance: lists may be bare arrays or wrapped in `listings`/`orders`/`data`/`items`. Hardened family conventions: c5-first with tail diagnostics, exactly 5 recorded criteria even on mid-flow throws, readiness short-circuit, unconditional process-tree kill on Win32 & POSIX, 5s/2s fetch timeouts, unique per-run stamps.
