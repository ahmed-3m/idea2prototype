// Idea2Prototype feature: api-crud — resource "{{resource}}"
// Contract: handlers return [status, payload]; the server sends payload as JSON.
// Persistence: JSON file at data/{{resource}}.json (created on first write).
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// Paths are anchored to this file, not to the shell's working directory:
// `node my-app/server.mjs` from the parent folder must find the same data/.
const PROJECT_DIR = fileURLToPath(new URL('..', import.meta.url)); // this file lives in routes/
// Stores live in I2P_DATA_DIR when it is set — `check` points it at a
// throwaway directory so generated tests never touch the live data/ a running
// `npm start` is using. Unset, it is data/ in the project directory.
const DATA_DIR = process.env.I2P_DATA_DIR ? resolve(process.env.I2P_DATA_DIR) : join(PROJECT_DIR, 'data');
const STORE_PATH = join(DATA_DIR, '{{resource}}.json');
let ready = null; // memoized cold load: concurrent first callers share ONE array

function load() {
  if (!ready) {
    ready = (async () => {
      let cache = null;
      let raw = null;
      try {
        raw = await readFile(STORE_PATH, 'utf8');
      } catch (err) {
        if (err?.code !== 'ENOENT') console.error(`[{{resource}}] could not read data store (${err?.code ?? err}) — starting empty`);
      }
      if (raw !== null) {
        try {
          cache = JSON.parse(raw);
        } catch {
          cache = null;
        }
      }
      if (raw === null || cache === null || !Array.isArray(cache)) {
        // A store that exists but is corrupt (unparseable, or not a list) must
        // never be silently wiped — the next persist() would overwrite data
        // that may still be recoverable. Quarantine it, say so loudly, start
        // empty. If even the quarantine rename fails, do NOT pretend it is
        // safe: the original file WILL be overwritten by the next persist.
        if (raw !== null) {
          const quarantine = `${STORE_PATH}.corrupt-${Date.now().toString(36)}`;
          try {
            await rename(STORE_PATH, quarantine);
            console.error(`[{{resource}}] data store is not a valid JSON list — quarantined as ${quarantine}; starting empty`);
          } catch (err) {
            console.error(`[{{resource}}] data store is corrupt AND could not be quarantined (${err?.code ?? err}) — the next write will overwrite it`);
          }
        }
        cache = [];
      }
      return cache;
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

// Writes are chained, not concurrent: two in-flight writeFile calls on the
// same file interleave, and a burst of POSTs left a store with trailing
// garbage — quarantined on the next start, every row gone. Each write goes to
// a temp file then renames into place (atomic — a crash mid-write never leaves
// a half-written store), and one failed write does not block later ones.
let persistChain = Promise.resolve();
function persist() {
  const write = persistChain.then(async () => {
    await mkdir(DATA_DIR, { recursive: true });
    const tmp = `${STORE_PATH}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(await load(), null, 2));
    await renameWithRetry(tmp, STORE_PATH);
  });
  persistChain = write.catch(() => {});
  return write;
}

function requireObject(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return [400, { error: 'JSON object body required' }];
  }
  return null;
}

// #107: the merge both write methods share — a shallow merge (PATCH
// semantics): fields the body omits stay, fields it sends replace, id and
// createdAt are server-owned, and every write stamps updatedAt.
async function mergeInto(params, body) {
  const list = await load();
  const index = list.findIndex((x) => x.id === params.id);
  if (index === -1) return [404, { error: 'not found' }];
  const updated = {
    ...list[index],
    ...body,
    id: list[index].id,
    createdAt: list[index].createdAt,
    updatedAt: new Date().toISOString(),
  };
  list[index] = updated;
  await persist();
  return [200, updated];
}

function fieldEquals(item, key, value) {
  if (item == null || typeof item !== 'object' || !Object.hasOwn(item, key)) return false;
  try {
    return String(item[key]) === value;
  } catch {
    return false;
  }
}

export default [
  {
    path: '/api/{{resource}}',
    methods: {
      GET: async ({ url }) => {
        let items = await load();
        // Equality filters (#107): every query param except limit/offset must
        // match, compared as strings — ?tag=x, ?done=false, ?seats=2. A filter
        // on a field no item carries yields an empty page, not everything.
        for (const [key, value] of url.searchParams) {
          if (key === 'limit' || key === 'offset') continue;
          items = items.filter((x) => fieldEquals(x, key, value));
        }
        // Pagination (#107): absent params keep the full list; a limit is
        // capped at 100 so one request can never page unbounded data.
        const limitWanted = Number(url.searchParams.get('limit'));
        const offsetWanted = Number(url.searchParams.get('offset'));
        const limit = Number.isFinite(limitWanted) && limitWanted >= 1 ? Math.min(Math.trunc(limitWanted), 100) : items.length;
        const offset = Number.isFinite(offsetWanted) && offsetWanted > 0 ? Math.trunc(offsetWanted) : 0;
        return [200, items.slice(offset, offset + limit)];
      },
      POST: async ({ body }) => {
        const bad = requireObject(body);
        if (bad) return bad;
        // body first: the server owns id + createdAt — a client-sent id would
        // otherwise duplicate (or shadow) an existing item. updatedAt is the
        // server's too (mergeInto stamps it on every write), so a client's is
        // stripped here rather than surviving to forge the record's history.
        const { updatedAt, ...fields } = body;
        const item = { ...fields, id: randomUUID(), createdAt: new Date().toISOString() };
        (await load()).push(item);
        await persist();
        return [201, item];
      },
    },
  },
  {
    path: '/api/{{resource}}/:id',
    methods: {
      GET: async ({ params }) => {
        const item = (await load()).find((x) => x.id === params.id);
        return item ? [200, item] : [404, { error: 'not found' }];
      },
      // PUT and PATCH are the same shallow merge (#107) — documented as such.
      // If you need replace semantics, replace the whole item explicitly.
      PUT: async ({ params, body }) => {
        const bad = requireObject(body);
        if (bad) return bad;
        return mergeInto(params, body);
      },
      PATCH: async ({ params, body }) => {
        const bad = requireObject(body);
        if (bad) return bad;
        return mergeInto(params, body);
      },
      DELETE: async ({ params }) => {
        const list = await load();
        const index = list.findIndex((x) => x.id === params.id);
        if (index === -1) return [404, { error: 'not found' }];
        list.splice(index, 1);
        await persist();
        return [204, null];
      },
    },
  },
];
