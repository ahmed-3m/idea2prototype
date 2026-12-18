// Idea2Prototype worker template — zero-dependency persistent job queue (Node >= 18)
// Jobs are persisted to data/jobs.json; failed jobs retry up to maxAttempts.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Paths are anchored to this file, not to the shell's working directory:
// `node my-app/server.mjs` from the parent folder must find the same data/.
const PROJECT_DIR = dirname(fileURLToPath(import.meta.url)); // this file lives at the project root
// Stores live in I2P_DATA_DIR when it is set — `check` points it at a
// throwaway directory so generated tests never touch the live data/ a running
// `npm start` is using. Unset, it is data/ in the project directory.
const DATA_DIR = process.env.I2P_DATA_DIR ? resolve(process.env.I2P_DATA_DIR) : join(PROJECT_DIR, 'data');
const STORE_PATH = join(DATA_DIR, 'jobs.json');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let jobs = null;
let ready = null; // memoized cold load: concurrent first callers share ONE array

function load() {
  if (!ready) {
    ready = (async () => {
      let raw = null;
      try {
        raw = await readFile(STORE_PATH, 'utf8');
      } catch (err) {
        if (err?.code !== 'ENOENT') console.error(`[jobs] could not read store (${err?.code ?? err}) — starting empty`);
      }
      if (raw !== null) {
        try {
          jobs = JSON.parse(raw);
        } catch {
          jobs = null;
        }
      }
      if (raw === null || jobs === null || !Array.isArray(jobs)) {
        // A store that exists but is corrupt must never be silently wiped —
        // the next persist would overwrite recoverable job history. Quarantine
        // it, say so loudly, start empty.
        if (raw !== null) {
          const quarantine = `${STORE_PATH}.corrupt-${Date.now().toString(36)}`;
          try {
            await rename(STORE_PATH, quarantine);
            console.error(`[jobs] store is not a valid JSON list — quarantined as ${quarantine}; starting empty`);
          } catch (err) {
            console.error(`[jobs] store is corrupt AND could not be quarantined (${err?.code ?? err}) — the next write will overwrite it`);
          }
        }
        jobs = [];
      }
      return jobs;
    })();
  }
  return ready;
}

// Windows refuses to rename over a file another handle has open (a reader in
// another process, the search indexer, antivirus) with a transient EPERM/
// EACCES/EBUSY — measured at 2 in 3 renames under a concurrent reader. Retry
// briefly instead of failing the write.
async function renameWithRetry(from, to) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (err) {
      if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(err?.code)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 10 * attempt));
    }
  }
}

// Writes are chained: two in-flight writeFile calls on the same store can
// finish out of order — a staler snapshot written last would resurrect
// finished jobs as queued. Each write goes to a temp file then renames into
// place (atomic), and the chain recovers from a failed write.
let persistChain = Promise.resolve();
function persist() {
  const write = persistChain.then(async () => {
    await mkdir(DATA_DIR, { recursive: true });
    const tmp = `${STORE_PATH}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(jobs, null, 2));
    await renameWithRetry(tmp, STORE_PATH);
  });
  persistChain = write.catch(() => {}); // one failed write must not block later writes
  return write;
}

const HANDLERS = {
  echo: async ({ payload }) => ({ echoed: payload }),
  delay: async ({ payload }) => {
    const ms = Number(payload?.ms ?? 10);
    await sleep(ms);
    return { waited: ms };
  },
  fail: async () => {
    throw new Error('intentional failure (fail job)');
  },
};

// defineProperty so a type named "__proto__" becomes an own data property
// instead of mutating HANDLERS' prototype (which Object.hasOwn would miss).
export function registerHandler(type, handler) {
  Object.defineProperty(HANDLERS, type, { value: handler, writable: true, enumerable: true, configurable: true });
}

export async function reset() {
  jobs = [];
  ready = Promise.resolve(jobs); // keep the memo coherent — do not re-read disk
  await persist();
}

export async function enqueue(type, payload = {}) {
  const job = {
    id: randomUUID(),
    type,
    payload,
    status: 'queued',
    attempts: 0,
    result: null,
    error: null,
    createdAt: new Date().toISOString(),
    finishedAt: null,
  };
  (await load()).push(job);
  await persist();
  return job;
}

export async function list(filter = {}) {
  const all = await load();
  return filter.status ? all.filter((j) => j.status === filter.status) : all;
}

async function processNext(maxAttempts) {
  const queue = await load();
  const job = queue.find((j) => j.status === 'queued');
  if (!job) return false;
  job.attempts += 1;
  // own property only: a job type named after an inherited member
  // ("constructor", "toString", …) must read as unregistered, not as a handler
  const handler = Object.hasOwn(HANDLERS, job.type) ? HANDLERS[job.type] : undefined;
  try {
    if (!handler) throw new Error(`no handler registered for "${job.type}"`);
    job.result = await handler({ payload: job.payload });
    job.status = 'done';
    job.finishedAt = new Date().toISOString();
  } catch (err) {
    job.error = String(err?.message ?? err);
    if (job.attempts >= maxAttempts) {
      job.status = 'failed';
      job.finishedAt = new Date().toISOString();
    } else {
      job.status = 'queued'; // retry on a later tick
    }
  }
  await persist();
  return true;
}

// Process the queue until it drains (or stop() is called). Returns { stop, done }.
export async function start(options = {}) {
  const { interval = 25, maxAttempts = 3 } = options;
  let stopped = false;
  const done = (async () => {
    while (!stopped) {
      const processed = await processNext(maxAttempts);
      if (!processed && !(await load()).some((j) => j.status === 'queued')) break;
      if (!processed) await sleep(interval);
    }
  })();
  return {
    stop() {
      stopped = true;
    },
    done,
  };
}

// `npm start` keeps what data/jobs.json already holds: jobs still queued from
// an earlier run are processed, done and failed ones stay as history. The demo
// jobs are added only to an empty queue. `npm start -- --reset` starts over.
const isMain = import.meta.url === pathToFileURL(process.argv[1] ?? '').href;
if (isMain) {
  if (process.argv.slice(2).includes('--reset')) await reset();
  if ((await list()).length === 0) {
    await enqueue('echo', { hello: 'worker' });
    await enqueue('delay', { ms: 20 });
  }
  const run = await start();
  await run.done;
  const final = await list();
  console.log(`${final.length} jobs in ${STORE_PATH}:`);
  for (const job of final) console.log(`  ${job.type} -> ${job.status} (attempts: ${job.attempts})`);
}
