# {{name}}

Idea2Prototype prototype (worker template).

- Run: `npm start` (or `node worker.mjs`). It processes the jobs still queued in `data/jobs.json` and keeps the rest; an empty queue gets two demo jobs. `npm start -- --reset` empties the queue first.
- Verify: `npm run check`
- Spec: see `PROTOTYPE.md`

Built-in job types: `echo`, `delay`, `fail`. Register your own:
`registerHandler('email', async ({ payload }) => { ... })`.
Jobs persist in `data/jobs.json`; failures retry up to 3 attempts.
Zero runtime dependencies — Node >= 18 only.
