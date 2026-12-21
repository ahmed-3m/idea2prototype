// Idea2Prototype feature: auth-local — username/password accounts with
// scrypt hashing, HMAC-signed session cookies, server-side logout revocation,
// HTTPS Secure cookies, and password change / reset-token flows. Zero dependencies.
// Compose into other routes: import { requireAuth } from './auth.mjs'
//   methods: { GET: requireAuth(async (ctx) => [200, { hello: ctx.user.username }]) }
import { createHash, createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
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
const REVOKED_FILE = join(DATA_DIR, 'revoked-sessions.json');
const RESET_FILE = join(DATA_DIR, 'reset-tokens.json');
const SECRET_FILE = join(DATA_DIR, '.auth-secret');
const COOKIE_NAME = 'i2p_session';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const RESET_TTL_MS = 15 * 60 * 1000;

let usersReady = null; // memoized cold load: concurrent first callers share ONE array
let revokedReady = null;
let resetReady = null;
const durableRevoked = new Map(); // jti -> exp for revocations confirmed on disk
const accountLocks = new Map(); // username -> tail Promise
const resetNotifyLocks = new Map(); // username -> tail Promise for delivery ordering
let secretCache = null; // resolved HMAC key — never '' (that key is public)
let secretReady = null; // one in-flight read/create; dropped if it rejects so a fixed file works without a restart

let resetNotifier = ({ username, expiresAt }) => {
  console.info(`[auth] password reset requested for ${username} (expires ${new Date(expiresAt).toISOString()})`);
};

// Plug in email/SMS delivery without modifying route logic.
// Returns the previous notifier so callers and tests can restore it.
export function setResetNotifier(fn) {
  if (typeof fn !== 'function') throw new TypeError('reset notifier must be a function');
  const prev = resetNotifier;
  resetNotifier = fn;
  return prev;
}

// Serialize per-key async operations so rollbacks or deliveries stay ordered.
function withKeyedLock(map, key, fn) {
  const prev = map.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(() => {}, () => {});
  map.set(key, tail);
  tail.then(() => {
    if (map.get(key) === tail) map.delete(key);
  });
  return next;
}

// Wait for any in-flight operation for this key to settle without acquiring it.
async function waitKeyIdle(map, key) {
  while (map.has(key)) {
    await map.get(key);
  }
}

// Serialize credential mutations (password change, reset confirm) per account
// so a rollback from one failed write can never clobber a concurrent commit.
function withAccountLock(username, fn) {
  return withKeyedLock(accountLocks, username, fn);
}

function withResetNotifyLock(username, fn) {
  return withKeyedLock(resetNotifyLocks, username, fn);
}

function pruneExpired(list, now = Date.now()) {
  for (let i = list.length - 1; i >= 0; i--) {
    if (typeof list[i]?.exp !== 'number' || list[i].exp < now) list.splice(i, 1);
  }
  return list;
}

function pruneDurableRevoked(now = Date.now()) {
  for (const [jti, exp] of durableRevoked) {
    if (typeof exp !== 'number' || exp < now) durableRevoked.delete(jti);
  }
}

async function loadJsonList(filePath, label, keepEntry = null, { failOnReadError = false, failOnCorrupt = false, shapeEntry = null } = {}) {
  let cache = null;
  let raw = null;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      if (failOnReadError) throw err;
      console.error(`[auth] could not read ${label} (${err?.code ?? err}) — starting empty`);
    }
  }
  if (raw !== null) {
    try {
      cache = JSON.parse(raw);
    } catch {
      cache = null;
    }
  }
  if (raw === null || cache === null || !Array.isArray(cache)) {
    if (raw !== null) {
      // A revocation store must NOT take the quarantine road: quarantining moves
      // the file away, the very next load reads ENOENT, and the memoized []
      // silently re-authorizes every session revoked before the restart. Leave
      // the corrupt file in place so every load keeps failing (fail closed)
      // until an operator fixes or deletes it — deleting it is the explicit
      // decision to accept fresh-install semantics.
      if (failOnCorrupt) {
        throw new Error(`${label} at ${filePath} is not a valid JSON list — left in place; fix or delete the file to recover`);
      }
      // Any other corrupt store is never silently wiped — the next write would
      // overwrite data that may still be recoverable. Quarantine, say so
      // loudly, start empty.
      const quarantine = `${filePath}.corrupt-${Date.now().toString(36)}`;
      try {
        await rename(filePath, quarantine);
        console.error(`[auth] ${label} is not a valid JSON list — quarantined as ${quarantine}; starting empty`);
      } catch (err) {
        console.error(`[auth] ${label} is corrupt AND could not be quarantined (${err?.code ?? err}) — the next write will overwrite it`);
      }
    }
    cache = [];
  }
  if (shapeEntry) {
    for (let i = cache.length - 1; i >= 0; i--) {
      if (!shapeEntry(cache[i])) {
        // Same doctrine as a corrupt file: a malformed ENTRY in the revocation
        // list would be silently pruned below and re-authorize that session.
        // Fail the load instead; the operator fixes or deletes the file.
        throw new Error(`${label} at ${filePath} holds a malformed entry (index ${i}) — left in place; fix or delete the file to recover`);
      }
    }
  }
  if (keepEntry) {
    for (let i = cache.length - 1; i >= 0; i--) {
      if (!keepEntry(cache[i])) cache.splice(i, 1);
    }
  }
  return cache;
}

function loadUsers() {
  if (!usersReady) usersReady = loadJsonList(USERS_FILE, 'users store');
  return usersReady;
}

// Fail closed for revocations on ANY store problem — a read error OR corrupt
// content (which stays in place, never quarantined): returning [] would
// silently re-authorize logged-out tokens. Clear memoization on rejection so
// a later request retries once the operator has fixed or deleted the file.
function loadRevoked() {
  if (!revokedReady) {
    const now = Date.now();
    revokedReady = loadJsonList(
      REVOKED_FILE,
      'revoked sessions store',
      (r) => r && typeof r.jti === 'string' && typeof r.exp === 'number' && r.exp >= now,
      {
        failOnReadError: true,
        failOnCorrupt: true,
        shapeEntry: (r) => r && typeof r.jti === 'string' && typeof r.exp === 'number',
      },
    )
      .then((list) => {
        for (const entry of list) {
          durableRevoked.set(entry.jti, entry.exp);
        }
        return list;
      })
      .catch((err) => {
        revokedReady = null;
        throw err;
      });
  }
  return revokedReady;
}

// Transient read errors (the Windows EPERM/EACCES/EBUSY class renameWithRetry
// exists for) must not be swallowed into a memoized []: once access recovers,
// the next reset-request would persist that empty list plus one token over a
// file that still holds other accounts' live links. Fail the request instead;
// the rejection is not memoized, so the load retries next request. Corrupt
// content keeps the users-store policy — quarantine and start empty — because
// tokens are re-requestable and the quarantine copy keeps them recoverable.
function loadResetTokens() {
  if (!resetReady) {
    const now = Date.now();
    resetReady = loadJsonList(
      RESET_FILE,
      'reset tokens store',
      (r) => r && typeof r.username === 'string' && typeof r.tokenHash === 'string' && typeof r.exp === 'number' && r.exp >= now,
      { failOnReadError: true },
    ).catch((err) => {
      resetReady = null;
      throw err;
    });
  }
  return resetReady;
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
// concurrent writes must not interleave into a corrupt store, which the next
// start would quarantine.
let persistUsersChain = Promise.resolve();
function persistUsers() {
  const write = persistUsersChain.then(async () => {
    await mkdir(DATA_DIR, { recursive: true });
    const tmp = `${USERS_FILE}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(await loadUsers(), null, 2));
    await renameWithRetry(tmp, USERS_FILE);
  });
  persistUsersChain = write.catch(() => {});
  return write;
}

let persistRevokedChain = Promise.resolve();
function persistRevoked() {
  const write = persistRevokedChain.then(async () => {
    await mkdir(DATA_DIR, { recursive: true });
    const list = pruneExpired(await loadRevoked());
    const snapshot = list.map((entry) => ({ jti: entry.jti, exp: entry.exp }));
    const tmp = `${REVOKED_FILE}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(snapshot, null, 2));
    await renameWithRetry(tmp, REVOKED_FILE);
    pruneDurableRevoked();
    for (const entry of snapshot) {
      durableRevoked.set(entry.jti, entry.exp);
    }
  });
  persistRevokedChain = write.catch(() => {});
  return write;
}

let persistResetChain = Promise.resolve();
function persistResetTokens() {
  const write = persistResetChain.then(async () => {
    await mkdir(DATA_DIR, { recursive: true });
    const list = pruneExpired(await loadResetTokens());
    const tmp = `${RESET_FILE}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(list, null, 2));
    await renameWithRetry(tmp, RESET_FILE);
  });
  persistResetChain = write.catch(() => {});
  return write;
}

// Remove one reset token (by hash) from the live store and persist the
// removal best-effort. Called only where a token must be consumed: a stale
// generation, or a successful password write whose credentialVersion bump
// already prevents reuse — a failed removal never re-enables the link.
async function removeResetToken(tokenHash) {
  try {
    const list = pruneExpired(await loadResetTokens());
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].tokenHash === tokenHash) {
        list.splice(i, 1);
        await persistResetTokens();
        return;
      }
    }
  } catch {}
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

// Async scrypt (#106): the sync form blocked the event loop for every
// register and login. All callers await; the unknown-user path still runs
// the same scrypt cost below, so response time does not reveal which
// usernames exist.
function hashPassword(password, salt) {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(key.toString('hex'))));
  });
}

async function verifyPassword(password, salt, expectedHex) {
  const actual = Buffer.from(await hashPassword(password, salt), 'hex');
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// An UNKNOWN username is checked against this pair for its cost only: the
// same scrypt a real account runs, so the response time does not reveal
// which usernames exist. Not a secret, and not a usable credential.
const DUMMY_SALT = '00000000-0000-4000-8000-000000000000';
const DUMMY_HASH = '00'.repeat(64);

// Direct TLS (req.socket.encrypted) and explicit I2P_COOKIE_SECURE=1|0 always
// apply. X-Forwarded-Proto is honored ONLY when I2P_TRUST_PROXY=1 is set
// explicitly behind a reverse proxy that strips/overwrites client headers.
function isSecureRequest(req) {
  if (process.env.I2P_COOKIE_SECURE === '1') return true;
  if (process.env.I2P_COOKIE_SECURE === '0') return false;
  if (req?.socket?.encrypted) return true;
  if (process.env.I2P_TRUST_PROXY === '1') {
    const proto = String(req?.headers?.['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase();
    return proto === 'https';
  }
  return false;
}

// Call getSecret() before makeToken — the token signs with secretCache.
// Keep iat strictly above passwordChangedAt even if the wall clock moves back.
function makeToken(username, passwordChangedAt = 0) {
  const now = Date.now();
  const iat = passwordChangedAt ? Math.max(now, passwordChangedAt + 1) : now;
  const body = Buffer.from(JSON.stringify({
    u: username,
    jti: randomUUID(),
    iat,
    exp: now + SESSION_TTL_MS,
  })).toString('base64url');
  const mac = createHmac('sha256', secretCache).update(body).digest('base64url');
  return `${body}.${mac}`;
}

function sessionCookie(token, req) {
  const secure = isSecureRequest(req) ? '; Secure' : '';
  return `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure}`;
}

function clearedCookie(req) {
  const secure = isSecureRequest(req) ? '; Secure' : '';
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`;
}

function readToken(req) {
  const cookies = req.headers.cookie ?? '';
  const match = cookies.split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE_NAME}=`));
  return match ? match.slice(COOKIE_NAME.length + 1) : null;
}

async function decodeVerifiedToken(req) {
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
    return payload;
  } catch {
    return null;
  }
}

async function userFromToken(req) {
  const payload = await decodeVerifiedToken(req);
  if (!payload) return null;
  if (typeof payload.jti === 'string') {
    const revoked = pruneExpired(await loadRevoked());
    if (revoked.some((r) => r.jti === payload.jti)) return null;
  }
  const user = (await loadUsers()).find((u) => u.username === payload.u);
  if (!user) return null;
  if (typeof user.passwordChangedAt === 'number' && (payload.iat ?? 0) <= user.passwordChangedAt) {
    return null;
  }
  return { username: payload.u };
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

// Email-style logins (#106): @ and + are allowed so the username can be an
// email address; 3-254 spans the shortest handle to the longest address the
// cookie can reasonably carry. Local-part pragmatism, not RFC 5322.
// Matching stays case-sensitive on purpose — these are prototype account
// names, not normalized emails: Alice@x.com and alice@x.com are two accounts.
const validUsername = (u) => typeof u === 'string' && /^[a-zA-Z0-9_.@+-]{3,254}$/.test(u);
const validPassword = (p) => typeof p === 'string' && p.length >= 8 && p.length <= 200;

export default [
  {
    path: '/api/auth/register',
    methods: {
      POST: async ({ body }) => {
        if (!body || typeof body !== 'object' || Array.isArray(body)) return [400, { error: 'JSON object body required' }];
        const { username, password } = body;
        if (!validUsername(username)) return [400, { error: 'username must be 3-254 chars: letters, digits, _ . - @ +' }];
        if (!validPassword(password)) return [400, { error: 'password must be 8-200 chars' }];
        return withAccountLock(username, async () => {
          const users = await loadUsers();
          if (users.some((u) => u.username === username)) return [409, { error: 'username already taken' }];
          const salt = randomUUID();
          const entry = {
            username,
            salt,
            hash: await hashPassword(password, salt),
            credentialVersion: 0,
            createdAt: new Date().toISOString(),
          };
          users.push(entry);
          try {
            await persistUsers();
          } catch (err) {
            const i = users.indexOf(entry);
            if (i !== -1) users.splice(i, 1);
            throw err;
          }
          return [201, { username }];
        });
      },
    },
  },
  {
    // Login is not rate-limited by default — wrap this endpoint with
    // rateLimit() when the app is public-facing (see the rate-limit feature).
    path: '/api/auth/login',
    methods: {
      POST: async ({ body, req }) => {
        const username = body?.username;
        const password = typeof body?.password === 'string' ? body.password : '';
        const users = await loadUsers();
        // Wait for any in-flight credential write for this account to commit or
        // roll back so login only ever verifies committed credentials.
        if (typeof username === 'string') await waitKeyIdle(accountLocks, username);
        const user = users.find((u) => u.username === username);
        const verifiedChangedAt = user?.passwordChangedAt ?? 0;
        const verifiedVersion = user?.credentialVersion ?? 0;
        const matched = await verifyPassword(
          password,
          user ? user.salt : DUMMY_SALT,
          user ? user.hash : DUMMY_HASH,
        );
        if (!user || !matched) return [401, { error: 'invalid credentials' }];
        await getSecret();
        // Wait without holding the lock if a credential write started during
        // getSecret(): a committed change rejects this login, while a failed
        // write leaves the previously verified credentials intact.
        if (typeof username === 'string') await waitKeyIdle(accountLocks, username);
        const current = users.find((u) => u.username === username);
        if (
          !current ||
          (current.passwordChangedAt ?? 0) !== verifiedChangedAt ||
          (current.credentialVersion ?? 0) !== verifiedVersion
        ) {
          return [401, { error: 'invalid credentials' }];
        }
        return [200, { username }, { 'set-cookie': sessionCookie(makeToken(username, verifiedChangedAt), req) }];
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
      // Clears the browser cookie AND durably revokes the session's jti on the
      // server until its TTL expires. Failed writes are retried on the next call.
      POST: async ({ req }) => {
        const payload = await decodeVerifiedToken(req);
        if (typeof payload?.jti === 'string' && !durableRevoked.has(payload.jti)) {
          const revoked = pruneExpired(await loadRevoked());
          if (!revoked.some((r) => r.jti === payload.jti)) {
            revoked.push({ jti: payload.jti, exp: payload.exp });
          }
          await persistRevoked();
        }
        return [200, { ok: true }, { 'set-cookie': clearedCookie(req) }];
      },
    },
  },
  {
    path: '/api/auth/password',
    methods: {
      POST: requireAuth(async ({ body, req, user }) => {
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return [400, { error: 'JSON object body required' }];
        }
        const { currentPassword, newPassword } = body;
        if (typeof currentPassword !== 'string') return [401, { error: 'invalid current password' }];
        if (!validPassword(newPassword)) return [400, { error: 'password must be 8-200 chars' }];
        return withAccountLock(user.username, async () => {
          const account = (await loadUsers()).find((u) => u.username === user.username);
          if (!account) return [401, { error: 'authentication required' }];
          if (!(await verifyPassword(currentPassword, account.salt, account.hash))) {
            return [401, { error: 'invalid current password' }];
          }
          const prev = {
            salt: account.salt,
            hash: account.hash,
            hasChangedAt: Object.hasOwn(account, 'passwordChangedAt'),
            passwordChangedAt: account.passwordChangedAt,
            hasVersion: Object.hasOwn(account, 'credentialVersion'),
            credentialVersion: account.credentialVersion,
          };
          // Hash first, mutate the shared account only once the hash exists:
          // assigning salt before scrypt resolves exposed a torn salt+old-hash
          // pair to any concurrent persistUsers (another account's register or
          // password change) — a crash in that window would leave a login that
          // accepts neither password.
          const salt = randomUUID();
          const hash = await hashPassword(newPassword, salt);
          account.salt = salt;
          account.hash = hash;
          account.passwordChangedAt = Math.max(Date.now(), (prev.passwordChangedAt ?? 0) + 1);
          account.credentialVersion = (prev.credentialVersion ?? 0) + 1;
          try {
            await persistUsers();
          } catch (err) {
            account.salt = prev.salt;
            account.hash = prev.hash;
            if (prev.hasChangedAt) account.passwordChangedAt = prev.passwordChangedAt;
            else delete account.passwordChangedAt;
            if (prev.hasVersion) account.credentialVersion = prev.credentialVersion;
            else delete account.credentialVersion;
            throw err;
          }
          // Best-effort cleanup: prior reset tokens are already invalidated by
          // the incremented credentialVersion persisted above — and the
          // reset-store loader fails closed on read errors, so even a failing
          // READ here must not 500 an already-successful password change.
          try {
            const tokens = pruneExpired(await loadResetTokens());
            let cleared = false;
            for (let i = tokens.length - 1; i >= 0; i--) {
              if (tokens[i].username === account.username) {
                tokens.splice(i, 1);
                cleared = true;
              }
            }
            if (cleared) await persistResetTokens();
          } catch {}
          return [200, { ok: true }, { 'set-cookie': clearedCookie(req) }];
        });
      }),
    },
  },
  {
    path: '/api/auth/reset-request',
    methods: {
      POST: async ({ body }) => {
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return [400, { error: 'JSON object body required' }];
        }
        const username = typeof body.username === 'string' ? body.username : '';
        if (!username) return [400, { error: 'username is required' }];
        const account = (await loadUsers()).find((u) => u.username === username);
        // Acknowledge BEFORE any account-specific work, identically for known
        // and unknown usernames: a slower response — or a 500 from a failing
        // store write or notifier — would reveal which usernames exist (and
        // real delivery is far too slow to hold the request open). The write
        // and the notifier run after the response; their failures are logged,
        // never surfaced. Only existing accounts reach the store so
        // unauthenticated requests cannot bloat it; wrap this endpoint with
        // rateLimit() when public-facing.
        if (account) {
          setImmediate(() => {
            // The store write runs under the account lock; the notifier does
            // NOT — a stalled email/SMS gateway must never queue later
            // password changes or reset requests for this account. A notifier
            // failure only loses this one delivery: the link is already
            // saved, and the user can re-request it.
            withAccountLock(account.username, async () => {
              const token = randomBytes(32).toString('hex');
              const expiresAt = Date.now() + RESET_TTL_MS;
              const tokens = pruneExpired(await loadResetTokens());
              // Replace this account's previous link in one step; the removal
              // is only committed to the store once the write below succeeds.
              const removed = [];
              for (let i = tokens.length - 1; i >= 0; i--) {
                if (tokens[i].username === account.username) removed.push(tokens.splice(i, 1)[0]);
              }
              const entry = {
                username: account.username,
                tokenHash: createHash('sha256').update(token).digest('hex'),
                gen: account.credentialVersion ?? 0,
                exp: expiresAt,
              };
              tokens.push(entry);
              try {
                await persistResetTokens();
              } catch (err) {
                // The write failed: disk still holds the previous link(s), so
                // put them back — otherwise the live store would treat the
                // old link as dead until a restart re-reads the file. The
                // undelivered replacement is dropped; re-request it.
                tokens.splice(tokens.indexOf(entry), 1);
                for (const prev of removed) tokens.push(prev);
                console.error(`[auth] could not persist the reset token for ${account.username} (${err?.code ?? err}) — the previous link stays active`);
                return null;
              }
              return { token, expiresAt };
            })
              .then((delivery) => {
                if (!delivery) return;
                // Serialize notifications per account on a separate chain so
                // delivery order stays monotonic without blocking accountLocks.
                return withResetNotifyLock(account.username, async () => {
                  try {
                    await resetNotifier({ username: account.username, token: delivery.token, expiresAt: delivery.expiresAt });
                  } catch (err) {
                    // The link IS saved; only its delivery failed. Never fail
                    // an already-acknowledged request for it.
                    console.error(`[auth] reset notifier failed for ${account.username} (${err?.code ?? err}) — the new link is saved but was not delivered`);
                  }
                });
              })
              .catch((err) => {
                console.error(`[auth] reset token delivery failed for ${account.username} (${err?.code ?? err})`);
              });
          });
        }
        // Always answer 200 so reset requests never reveal which usernames exist.
        return [200, { ok: true }];
      },
    },
  },
  {
    path: '/api/auth/reset-confirm',
    methods: {
      POST: async ({ body }) => {
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return [400, { error: 'JSON object body required' }];
        }
        const { token, newPassword } = body;
        if (typeof token !== 'string' || !token) return [400, { error: 'token is required' }];
        if (!validPassword(newPassword)) return [400, { error: 'password must be 8-200 chars' }];
        const expectedBuf = Buffer.from(createHash('sha256').update(token).digest('hex'), 'hex');
        const tokens = pruneExpired(await loadResetTokens());
        let idx = -1;
        for (let i = 0; i < tokens.length; i++) {
          const actualBuf = Buffer.from(tokens[i].tokenHash, 'hex');
          const match = actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf);
          if (match && idx === -1) idx = i;
        }
        if (idx === -1) return [400, { error: 'invalid or expired reset token' }];
        const matched = tokens[idx];
        // The token stays in the persisted list until the password write
        // succeeds: splicing it out early lets a concurrent reset-store write
        // commit its removal, and a failed password write would then burn the
        // caller's only link after the next restart. Duplicates are still
        // safe — they queue on the account lock below, and the generation
        // check rejects anyone arriving after a successful confirm.
        return withAccountLock(matched.username, async () => {
          const account = (await loadUsers()).find((u) => u.username === matched.username);
          const expectedGen = matched.gen ?? 0;
          // Decide against the lock-consistent store: the token must still
          // be present (a newer reset request may have replaced it) and the
          // account must still be on the generation this link was issued for.
          const liveTokens = pruneExpired(await loadResetTokens());
          const stillPresent = liveTokens.some((t) => t.tokenHash === matched.tokenHash);
          if (!stillPresent || !account || (account.credentialVersion ?? 0) !== expectedGen) {
            // Stale link: the credential moved on since it was issued —
            // consume it so it cannot be retried (best-effort).
            if (stillPresent) await removeResetToken(matched.tokenHash);
            return [400, { error: 'invalid or expired reset token' }];
          }
          const prev = {
            salt: account.salt,
            hash: account.hash,
            hasChangedAt: Object.hasOwn(account, 'passwordChangedAt'),
            passwordChangedAt: account.passwordChangedAt,
            hasVersion: Object.hasOwn(account, 'credentialVersion'),
            credentialVersion: account.credentialVersion,
          };
          // Same ordering as the password change: hash into a local first so
          // no concurrent persistUsers ever sees a torn salt+old-hash pair.
          const salt = randomUUID();
          const hash = await hashPassword(newPassword, salt);
          account.salt = salt;
          account.hash = hash;
          account.passwordChangedAt = Math.max(Date.now(), (prev.passwordChangedAt ?? 0) + 1);
          account.credentialVersion = (prev.credentialVersion ?? 0) + 1;
          try {
            await persistUsers();
          } catch (err) {
            account.salt = prev.salt;
            account.hash = prev.hash;
            if (prev.hasChangedAt) account.passwordChangedAt = prev.passwordChangedAt;
            else delete account.passwordChangedAt;
            if (prev.hasVersion) account.credentialVersion = prev.credentialVersion;
            else delete account.credentialVersion;
            // The token was never removed from the store on this path: a
            // failed password write must leave the caller's link retryable.
            throw err;
          }
          // Consume the token only now that the password write succeeded —
          // the generation bump above already prevents its reuse, so a
          // failed removal here never re-enables it.
          await removeResetToken(matched.tokenHash);
          return [200, { ok: true }];
        });
      },
    },
  },
];
