// Idea2Prototype feature: auth-local — username/password accounts with
// scrypt hashing and HMAC-signed session cookies. Zero dependencies.
// Compose into other routes: import { requireAuth } from './auth.mjs'
//   methods: { GET: requireAuth(async (ctx) => [200, { hello: ctx.user.username }]) }
import { createHmac, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Paths are anchored to this file, not to the shell's working directory:
// `node my-app/server.mjs` from the parent folder must find the same data/.
const PROJECT_DIR = fileURLToPath(new URL('..', import.meta.url)); // this file lives in routes/
// Stores live in I2P_DATA_DIR when it is set — `check` points it at a
// throwaway directory so generated tests never touch the live data/ a running
// `npm start` is using. Unset, it is data/ in the project directory.
const DATA_DIR = process.env.I2P_DATA_DIR ? resolve(process.env.I2P_DATA_DIR) : join(PROJECT_DIR, 'data');
const USERS_FILE = join(DATA_DIR, 'users.json');
const SECRET_FILE = join(DATA_DIR, '.auth-secret');
const COOKIE_NAME = 'i2p_session';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

let usersReady = null; // memoized cold load: concurrent first callers share ONE array
let secretCache = null; // resolved HMAC key — never '' (that key is public)
let secretReady = null; // one in-flight read/create; dropped if it rejects so a fixed file works without a restart

function loadUsers() {
  if (!usersReady) {
    usersReady = (async () => {
      let usersCache = null;
      let raw = null;
      try {
        raw = await readFile(USERS_FILE, 'utf8');
      } catch (err) {
        if (err?.code !== 'ENOENT') console.error(`[auth] could not read users store (${err?.code ?? err}) — starting empty`);
      }
      if (raw !== null) {
        try {
          usersCache = JSON.parse(raw);
        } catch {
          usersCache = null;
        }
      }
      if (raw === null || usersCache === null || !Array.isArray(usersCache)) {
        // A users store that exists but is corrupt must never be silently
        // wiped — the next register would overwrite every account. Quarantine,
        // say so, start empty (accounts can be re-registered; the old file is
        // preserved). If the rename itself fails, say THAT loudly too.
        if (raw !== null) {
          const quarantine = `${USERS_FILE}.corrupt-${Date.now().toString(36)}`;
          try {
            await rename(USERS_FILE, quarantine);
            console.error(`[auth] users store is not a valid JSON list — quarantined as ${quarantine}; starting empty`);
          } catch (err) {
            console.error(`[auth] users store is corrupt AND could not be quarantined (${err?.code ?? err}) — the next write will overwrite it`);
          }
        }
        usersCache = [];
      }
      return usersCache;
    })();
  }
  return usersReady;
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

// Chained + atomic (temp file, then rename), same as api-crud and jobs: two
// concurrent registers must not interleave their writes into a corrupt store,
// which the next start would quarantine — every account gone.
let persistChain = Promise.resolve();
function persistUsers() {
  const write = persistChain.then(async () => {
    await mkdir(DATA_DIR, { recursive: true });
    const tmp = `${USERS_FILE}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(await loadUsers(), null, 2));
    await renameWithRetry(tmp, USERS_FILE);
  });
  persistChain = write.catch(() => {});
  return write;
}

// Same shape as loadUsers(): concurrent first callers share ONE promise.
// A rejection is not memoized — an empty file, or a read/write error, must
// be retryable on the next request once the file is fixed (no restart).
// async on purpose: a caller always gets a Promise, cached key or not.
async function getSecret() {
  if (secretCache) return secretCache;
  if (!secretReady) {
    secretReady = (async () => {
      let text = null;
      try {
        text = await readFile(SECRET_FILE, 'utf8');
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      if (text !== null) {
        const secret = text.trim();
        // An empty or whitespace-only file (a crashed write, a `touch`) must
        // not sign sessions: HMAC key '' is public, so a forged cookie would
        // be accepted. Leave the file alone and fail the request.
        if (secret === '') {
          throw new Error('data/.auth-secret is empty — put a secret in it, or delete it so a new one is generated (an empty secret signs sessions with a publicly known key)');
        }
        secretCache = secret;
        return secret;
      }
      // Atomic, like persistUsers(): a crash mid-write must not leave the
      // empty file this function refuses to sign with. Cached only after rename.
      const secret = randomUUID();
      const tmp = `${SECRET_FILE}.${process.pid}.tmp`;
      try {
        await mkdir(DATA_DIR, { recursive: true });
        await writeFile(tmp, `${secret}\n`, { mode: 0o600 });
        await renameWithRetry(tmp, SECRET_FILE);
      } catch (err) {
        // ENOENT: the write never created the temp file. Any other unlink
        // failure must not replace the write/rename error the request sees.
        try {
          await unlink(tmp);
        } catch (unlinkErr) {
          if (unlinkErr?.code !== 'ENOENT') console.error(`[auth] could not remove temp secret (${unlinkErr?.code ?? unlinkErr})`);
        }
        throw err;
      }
      secretCache = secret;
      return secret;
    })().catch((err) => {
      secretReady = null;
      throw err;
    });
  }
  return secretReady;
}

function hashPassword(password, salt) {
  return scryptSync(password, salt, 64).toString('hex');
}

function verifyPassword(password, salt, expectedHex) {
  const actual = Buffer.from(hashPassword(password, salt), 'hex');
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// An UNKNOWN username is checked against this pair for its cost only: the
// same scrypt a real account runs, so the response time does not reveal
// which usernames exist. Not a secret, and not a usable credential.
const DUMMY_SALT = '00000000-0000-4000-8000-000000000000';
const DUMMY_HASH = '00'.repeat(64);

// Call getSecret() before makeToken — the token signs with secretCache.
function makeToken(username) {
  const body = Buffer.from(JSON.stringify({ u: username, exp: Date.now() + SESSION_TTL_MS })).toString('base64url');
  const mac = createHmac('sha256', secretCache).update(body).digest('base64url');
  return `${body}.${mac}`;
}
function sessionCookie(token) {
  return `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`;
}

function clearedCookie() {
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
}

function readToken(req) {
  const cookies = req.headers.cookie ?? '';
  const match = cookies.split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE_NAME}=`));
  return match ? match.slice(COOKIE_NAME.length + 1) : null;
}

async function userFromToken(req) {
  const token = readToken(req);
  if (!token) return null;
  const [body, mac] = token.split('.');
  if (!body || !mac) return null;
  const expected = createHmac('sha256', await getSecret()).update(body).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.u || typeof payload.exp !== 'number' || payload.exp < Date.now()) return null;
    return { username: payload.u };
  } catch {
    return null;
  }
}

// Wrap any handler so it only runs for logged-in users (ctx.user set, else 401).
export function requireAuth(handler) {
  return async (ctx) => {
    const user = await userFromToken(ctx.req);
    if (!user) return [401, { error: 'authentication required' }];
    ctx.user = user;
    return handler(ctx);
  };
}

const validUsername = (u) => typeof u === 'string' && /^[a-zA-Z0-9_.-]{3,32}$/.test(u);
const validPassword = (p) => typeof p === 'string' && p.length >= 8 && p.length <= 200;

export default [
  {
    path: '/api/auth/register',
    methods: {
      POST: async ({ body }) => {
        if (!body || typeof body !== 'object') return [400, { error: 'JSON object body required' }];
        const { username, password } = body;
        if (!validUsername(username)) return [400, { error: 'username must be 3-32 chars: letters, digits, _ . -' }];
        if (!validPassword(password)) return [400, { error: 'password must be 8-200 chars' }];
        const users = await loadUsers();
        if (users.some((u) => u.username === username)) return [409, { error: 'username already taken' }];
        const salt = randomUUID();
        users.push({ username, salt, hash: hashPassword(password, salt), createdAt: new Date().toISOString() });
        await persistUsers();
        return [201, { username }];
      },
    },
  },
  {
    path: '/api/auth/login',
    methods: {
      POST: async ({ body }) => {
        const username = body?.username;
        const password = typeof body?.password === 'string' ? body.password : '';
        const user = (await loadUsers()).find((u) => u.username === username);
        const matched = verifyPassword(
          password,
          user ? user.salt : DUMMY_SALT,
          user ? user.hash : DUMMY_HASH,
        );
        if (!user || !matched) return [401, { error: 'invalid credentials' }];
        await getSecret();
        return [200, { username }, { 'set-cookie': sessionCookie(makeToken(username)) }];
      },
    },
  },
  {
    path: '/api/auth/me',
    methods: {
      GET: async ({ req }) => {
        const user = await userFromToken(req);
        return user ? [200, { username: user.username }] : [401, { error: 'not logged in' }];
      },
    },
  },
  {
    path: '/api/auth/logout',
    methods: {
      // Clears the BROWSER cookie only. Session tokens are stateless HMAC —
      // there is no server-side session store, so a token copied before
      // logout keeps authenticating until it expires (SESSION_TTL_MS).
      // Anything user-facing on top of this demo should shorten the TTL or
      // add a server-side revocation list.
      POST: async () => [200, { ok: true }, { 'set-cookie': clearedCookie() }],
    },
  },
];
