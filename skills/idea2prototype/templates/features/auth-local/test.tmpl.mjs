import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from '../server.mjs';
import { setResetNotifier } from '../routes/auth.mjs';

const JSON_HEADERS = { 'content-type': 'application/json' };

function firstCookie(res) {
  const raw = res.headers.get('set-cookie') ?? '';
  return raw.split(';')[0];
}

// Fresh module instances (cache-busted imports) simulate restarts: the
// memoized loads of the instance that minted the session cannot see a file
// that changed after the first read. The counter keeps every import unique —
// reusing a query string returns the CACHED instance, with the DATA_DIR of
// whichever test created it.
let freshAuthCounter = 0;
const freshAuth = async () => import(`../routes/auth.mjs?instance=${++freshAuthCounter}`);
const handler = (mod, path, method) => mod.default.find((r) => r.path === path).methods[method];
const reqWith = (cookie) => ({ headers: cookie ? { cookie } : {}, socket: {} });

// The reset flow acknowledges requests before its delivery task runs
// (setImmediate), so tests poll for that task's side effects instead of
// assuming the handler awaited them.
const waitFor = async (probe, what) => {
  for (let i = 0; i < 400 && !probe(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  if (!probe()) throw new Error(`timed out waiting for ${what}`);
};

test('auth-local full session flow', async () => {
  const app = await start(0);
  const base = `http://127.0.0.1:${app.port}`;
  // Unique identity per run: `check` gives each run a fresh store, but a
  // bare `node --test` reuses data/users.json, where a fixed username would
  // 409 on the second run. Keep it <= 32 chars
  // (route-side username validation).
  const username = `alice_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  try {
    const badRegister = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ username: 'x', password: 'short' }),
    });
    assert.equal(badRegister.status, 400);

    const register = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: 'correct horse battery' }),
    });
    assert.equal(register.status, 201);

    const duplicate = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: 'another password' }),
    });
    assert.equal(duplicate.status, 409);

    const wrongLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: 'wrong password!' }),
    });
    assert.equal(wrongLogin.status, 401);

    const anon = await fetch(`${base}/api/auth/me`);
    assert.equal(anon.status, 401);

    let cookie;
    const prevSecure = process.env.I2P_COOKIE_SECURE;
    const prevTrustProxy = process.env.I2P_TRUST_PROXY;
    try {
      delete process.env.I2P_COOKIE_SECURE;
      delete process.env.I2P_TRUST_PROXY;

      const login = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ username, password: 'correct horse battery' }),
      });
      assert.equal(login.status, 200);
      assert.doesNotMatch(login.headers.get('set-cookie') ?? '', /;\s*Secure\b/i);
      cookie = firstCookie(login);
      assert.match(cookie, /^i2p_session=/);

      // X-Forwarded-Proto is ignored unless I2P_TRUST_PROXY=1 is opted in.
      const untrustedXfp = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'x-forwarded-proto': 'https' },
        body: JSON.stringify({ username, password: 'correct horse battery' }),
      });
      assert.equal(untrustedXfp.status, 200);
      assert.doesNotMatch(untrustedXfp.headers.get('set-cookie') ?? '', /;\s*Secure\b/i);

      process.env.I2P_TRUST_PROXY = '1';
      const httpsLogin = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'x-forwarded-proto': 'https' },
        body: JSON.stringify({ username, password: 'correct horse battery' }),
      });
      assert.equal(httpsLogin.status, 200);
      assert.match(httpsLogin.headers.get('set-cookie') ?? '', /;\s*Secure\b/);

      process.env.I2P_COOKIE_SECURE = '1';
      const forcedSecure = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ username, password: 'correct horse battery' }),
      });
      assert.equal(forcedSecure.status, 200);
      assert.match(forcedSecure.headers.get('set-cookie') ?? '', /;\s*Secure\b/);

      process.env.I2P_COOKIE_SECURE = '0';
      const forcedInsecure = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'x-forwarded-proto': 'https' },
        body: JSON.stringify({ username, password: 'correct horse battery' }),
      });
      assert.equal(forcedInsecure.status, 200);
      assert.doesNotMatch(forcedInsecure.headers.get('set-cookie') ?? '', /;\s*Secure\b/i);
    } finally {
      if (prevSecure === undefined) delete process.env.I2P_COOKIE_SECURE;
      else process.env.I2P_COOKIE_SECURE = prevSecure;
      if (prevTrustProxy === undefined) delete process.env.I2P_TRUST_PROXY;
      else process.env.I2P_TRUST_PROXY = prevTrustProxy;
    }

    const me = await fetch(`${base}/api/auth/me`, { headers: { cookie } });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).username, username);

    const tampered = await fetch(`${base}/api/auth/me`, { headers: { cookie: `${cookie}x` } });
    assert.equal(tampered.status, 401);

    const logout = await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { cookie } });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get('set-cookie') ?? '', /Max-Age=0/);

    const replayed = await fetch(`${base}/api/auth/me`, { headers: { cookie } });
    assert.equal(replayed.status, 401);
  } finally {
    await app.close();
  }
});

test('login refuses a non-string password with 401', async () => {
  const app = await start(0);
  const base = `http://127.0.0.1:${app.port}`;
  // Unique identity per run: `check` gives each run a fresh store, but a
  // bare `node --test` reuses data/users.json, where a fixed username would
  // 409 on the second run. Keep it <= 32 chars
  // (route-side username validation).
  const username = `bob_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  try {
    const register = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: 'correct horse battery' }),
    });
    assert.equal(register.status, 201);

    // A number, object, or array used to throw inside scrypt and answer 500
    // (the Node message in the body) when the username existed. An unknown
    // username with the same body answered 401. Both are invalid credentials.
    const attempts = [
      { username, password: 123 },
      { username, password: { password: 'x' } },
      { username, password: ['x'] },
      { username: `nobody_${Date.now().toString(36)}`, password: 123 },
    ];
    for (const body of attempts) {
      const res = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 401, JSON.stringify(body));
      assert.equal((await res.json()).error, 'invalid credentials');
    }
  } finally {
    await app.close();
  }
});

test('auth-local password change invalidates prior sessions', async () => {
  const app = await start(0);
  const base = `http://127.0.0.1:${app.port}`;
  const username = `carol_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  try {
    await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: 'initial password 1' }),
    });
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: 'initial password 1' }),
    });
    const cookie = firstCookie(login);

    const wrongCurrent = await fetch(`${base}/api/auth/password`, {
      method: 'POST',
      headers: { ...JSON_HEADERS, cookie },
      body: JSON.stringify({ currentPassword: 'wrong current pass', newPassword: 'updated password 2' }),
    });
    assert.equal(wrongCurrent.status, 401);

    const changed = await fetch(`${base}/api/auth/password`, {
      method: 'POST',
      headers: { ...JSON_HEADERS, cookie },
      body: JSON.stringify({ currentPassword: 'initial password 1', newPassword: 'updated password 2' }),
    });
    assert.equal(changed.status, 200);
    assert.match(changed.headers.get('set-cookie') ?? '', /Max-Age=0/);

    const oldSession = await fetch(`${base}/api/auth/me`, { headers: { cookie } });
    assert.equal(oldSession.status, 401);

    const relogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: 'updated password 2' }),
    });
    assert.equal(relogin.status, 200);
  } finally {
    await app.close();
  }
});

test('auth-local password reset token flow is single-use', async () => {
  const app = await start(0);
  const base = `http://127.0.0.1:${app.port}`;
  const username = `dave_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  let captured = null;
  const prevNotifier = setResetNotifier((info) => {
    captured = info;
  });
  try {
    await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: 'before reset pass' }),
    });

    const reqUnknown = await fetch(`${base}/api/auth/reset-request`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ username: `unknown_${username}` }),
    });
    assert.equal(reqUnknown.status, 200);
    assert.equal(captured, null);

    const reqKnown = await fetch(`${base}/api/auth/reset-request`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ username }),
    });
    assert.equal(reqKnown.status, 200);
    // Delivery runs after the acknowledgment — wait for the link.
    await waitFor(() => captured !== null, 'the notifier to capture the reset link');
    assert.ok(captured && typeof captured.token === 'string' && captured.token.length >= 32);

    const confirm = await fetch(`${base}/api/auth/reset-confirm`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ token: captured.token, newPassword: 'after reset pass' }),
    });
    assert.equal(confirm.status, 200);

    const reuse = await fetch(`${base}/api/auth/reset-confirm`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ token: captured.token, newPassword: 'another pass 123' }),
    });
    assert.equal(reuse.status, 400);

    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: 'after reset pass' }),
    });
    assert.equal(login.status, 200);
  } finally {
    setResetNotifier(prevNotifier);
    await app.close();
  }
});

test('auth-local password change invalidates outstanding reset tokens (credentialVersion guard)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'i2p-auth-gen-'));
  const prevDataDir = process.env.I2P_DATA_DIR;
  process.env.I2P_DATA_DIR = dir;
  try {
    // Fresh instances isolate this test from the shared memoized stores — the
    // same reason a real restart re-reads the files.
    const first = await freshAuth();
    const username = `gina_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    let captured = null;
    first.setResetNotifier((info) => {
      captured = info;
    });
    const [regStatus] = await handler(first, '/api/auth/register', 'POST')({ body: { username, password: 'generation gap 1' } });
    assert.equal(regStatus, 201);
    const [loginStatus, , loginHeaders] = await handler(first, '/api/auth/login', 'POST')({
      body: { username, password: 'generation gap 1' },
      req: reqWith(),
    });
    assert.equal(loginStatus, 200);
    const cookie = loginHeaders['set-cookie'].split(';')[0];

    const [resetStatus] = await handler(first, '/api/auth/reset-request', 'POST')({ body: { username } });
    assert.equal(resetStatus, 200);
    await waitFor(() => captured !== null, 'the notifier to capture the reset link');
    assert.ok(captured, 'the notifier captured the reset link');

    // The password change bumps the persisted credentialVersion (and clears
    // the live token store). Re-plant the captured link with the OLD
    // generation — exactly the state a failed clear or a restored backup
    // leaves — and confirm must reject it by generation, not trust the entry.
    const [changedStatus] = await handler(first, '/api/auth/password', 'POST')({
      body: { currentPassword: 'generation gap 1', newPassword: 'generation gap 2' },
      req: reqWith(cookie),
    });
    assert.equal(changedStatus, 200);
    const tokenHash = createHash('sha256').update(captured.token).digest('hex');
    writeFileSync(join(dir, 'reset-tokens.json'), JSON.stringify([{ username, tokenHash, gen: 0, exp: Date.now() + 60_000 }]));

    const second = await freshAuth();
    const [confirmStatus] = await handler(second, '/api/auth/reset-confirm', 'POST')({
      body: { token: captured.token, newPassword: 'stale link landed 99' },
    });
    assert.equal(confirmStatus, 400);
  } finally {
    if (prevDataDir === undefined) delete process.env.I2P_DATA_DIR;
    else process.env.I2P_DATA_DIR = prevDataDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auth-local revocation store fails closed while corrupt and recovers without a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'i2p-auth-revoke-'));
  const prevDataDir = process.env.I2P_DATA_DIR;
  process.env.I2P_DATA_DIR = dir;
  try {
    // Fresh instances simulate the restart: the instance that minted the
    // session cannot see a store file that changed after its first read.
    const first = await freshAuth();
    const username = `erin_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const [regStatus] = await handler(first, '/api/auth/register', 'POST')({ body: { username, password: 'revocation story 1' } });
    assert.equal(regStatus, 201);
    const [loginStatus, , loginHeaders] = await handler(first, '/api/auth/login', 'POST')({
      body: { username, password: 'revocation story 1' },
      req: reqWith(),
    });
    assert.equal(loginStatus, 200);
    const cookie = loginHeaders['set-cookie'].split(';')[0];

    const [logoutStatus] = await handler(first, '/api/auth/logout', 'POST')({ req: reqWith(cookie) });
    assert.equal(logoutStatus, 200);

    // Corrupt the revocation store, then "restart": the new instance must not
    // quarantine-and-forget — a memoized [] would let the revoked cookie back in.
    const storePath = join(dir, 'revoked-sessions.json');
    const good = readFileSync(storePath, 'utf8');
    writeFileSync(storePath, 'not a json list');
    const second = await freshAuth();

    await assert.rejects(handler(second, '/api/auth/me', 'GET')({ req: reqWith(cookie) }), /revoked sessions store/);
    assert.equal(readdirSync(dir).some((f) => f.includes('.corrupt-')), false);

    // The operator fixes the file in place: the same instance retries the load
    // (the failed load was not memoized) and the revocation still applies.
    writeFileSync(storePath, good);
    const [meStatus] = await handler(second, '/api/auth/me', 'GET')({ req: reqWith(cookie) });
    assert.equal(meStatus, 401);

    // A malformed ENTRY (a hand-edited jti/exp) follows the same fail-closed
    // doctrine as corrupt file content: the loader must reject instead of
    // silently pruning the entry, which would re-authorize that session.
    writeFileSync(storePath, '[{"jti": 123, "exp": "soon"}]');
    const third = await freshAuth();
    await assert.rejects(handler(third, '/api/auth/me', 'GET')({ req: reqWith(cookie) }), /malformed entry/);
    // In-place fix on the same instance: the load retries, the revocation applies.
    writeFileSync(storePath, good);
    const [meStatus2] = await handler(third, '/api/auth/me', 'GET')({ req: reqWith(cookie) });
    assert.equal(meStatus2, 401);
  } finally {
    if (prevDataDir === undefined) delete process.env.I2P_DATA_DIR;
    else process.env.I2P_DATA_DIR = prevDataDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auth-local password change stays 200 when the reset store is unreadable mid-cleanup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'i2p-auth-cleanup-'));
  const prevDataDir = process.env.I2P_DATA_DIR;
  process.env.I2P_DATA_DIR = dir;
  try {
    // The token cleanup after a successful password change is best-effort:
    // the incremented credentialVersion already invalidates old links, so a
    // failing reset-store READ (a directory in the file's place gives EISDIR,
    // a non-ENOENT error the strict loader propagates) must not 500 the
    // already-successful change.
    const auth = await freshAuth();
    const username = `hank_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const [regStatus] = await handler(auth, '/api/auth/register', 'POST')({ body: { username, password: 'cleanup story 1' } });
    assert.equal(regStatus, 201);
    const [loginStatus, , loginHeaders] = await handler(auth, '/api/auth/login', 'POST')({
      body: { username, password: 'cleanup story 1' },
      req: reqWith(),
    });
    assert.equal(loginStatus, 200);
    const cookie = loginHeaders['set-cookie'].split(';')[0];

    mkdirSync(join(dir, 'reset-tokens.json'));

    const [changedStatus] = await handler(auth, '/api/auth/password', 'POST')({
      body: { currentPassword: 'cleanup story 1', newPassword: 'cleanup story 2' },
      req: reqWith(cookie),
    });
    assert.equal(changedStatus, 200);

    // The change itself persisted: the new password logs in.
    const [reloginStatus] = await handler(auth, '/api/auth/login', 'POST')({
      body: { username, password: 'cleanup story 2' },
      req: reqWith(),
    });
    assert.equal(reloginStatus, 200);
  } finally {
    if (prevDataDir === undefined) delete process.env.I2P_DATA_DIR;
    else process.env.I2P_DATA_DIR = prevDataDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auth-local reset request acknowledges before delivery and survives a failing notifier', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'i2p-auth-deliver-'));
  const prevDataDir = process.env.I2P_DATA_DIR;
  process.env.I2P_DATA_DIR = dir;
  const prevError = console.error;
  const errors = [];
  console.error = (...args) => { errors.push(args.map(String).join(' ')); };
  try {
    const auth = await freshAuth();
    const username = `ivan_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const [regStatus] = await handler(auth, '/api/auth/register', 'POST')({ body: { username, password: 'delivery story 1' } });
    assert.equal(regStatus, 201);

    // The acknowledgment must leave before any account-specific work: a
    // slower (or failing) path for real accounts would reveal which
    // usernames exist. Pin the ORDER, then the failure contract: a throwing
    // notifier never changes the already-sent response; the link is saved
    // anyway and the failure is logged.
    const order = [];
    const prevNotifier = auth.setResetNotifier(() => {
      order.push('delivered');
      throw new Error('SMTP is down');
    });
    const [knownStatus] = await handler(auth, '/api/auth/reset-request', 'POST')({ body: { username } });
    order.push('acked');
    const [unknownStatus] = await handler(auth, '/api/auth/reset-request', 'POST')({ body: { username: `ghost_${username}` } });
    assert.equal(knownStatus, 200);
    assert.equal(unknownStatus, 200);
    await waitFor(() => order.includes('delivered'), 'the post-acknowledgment delivery');
    assert.deepEqual(order, ['acked', 'delivered']);
    assert.ok(errors.some((line) => line.includes('reset notifier failed')), 'the notifier failure is logged');
    const stored = JSON.parse(readFileSync(join(dir, 'reset-tokens.json'), 'utf8'));
    assert.equal(stored.length, 1);
    assert.equal(stored[0].username, username);
    auth.setResetNotifier(prevNotifier);
  } finally {
    console.error = prevError;
    if (prevDataDir === undefined) delete process.env.I2P_DATA_DIR;
    else process.env.I2P_DATA_DIR = prevDataDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auth-local failed reset-link replacement keeps the previous link usable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'i2p-auth-replace-'));
  const prevDataDir = process.env.I2P_DATA_DIR;
  process.env.I2P_DATA_DIR = dir;
  const prevError = console.error;
  const errors = [];
  console.error = (...args) => { errors.push(args.map(String).join(' ')); };
  try {
    const auth = await freshAuth();
    const username = `judy_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const [regStatus] = await handler(auth, '/api/auth/register', 'POST')({ body: { username, password: 'replacement story 1' } });
    assert.equal(regStatus, 201);
    const links = [];
    const prevNotifier = auth.setResetNotifier((info) => { links.push(info); });
    const [firstStatus] = await handler(auth, '/api/auth/reset-request', 'POST')({ body: { username } });
    assert.equal(firstStatus, 200);
    await waitFor(() => links.length === 1, 'the first reset link');

    // Fail the replacement's store write: a directory at the temp-file path
    // makes writeFile throw before the rename (EISDIR — a non-ENOENT error
    // the strict loader propagates), while the store file itself stays
    // readable.
    mkdirSync(join(dir, `reset-tokens.json.${process.pid}.tmp`));
    const [secondStatus] = await handler(auth, '/api/auth/reset-request', 'POST')({ body: { username } });
    assert.equal(secondStatus, 200);
    await waitFor(() => errors.some((line) => line.includes('could not persist the reset token')), 'the failed replacement to roll back');
    assert.equal(links.length, 1, 'the undelivered replacement never reaches the notifier');

    // The first link still confirms: the write failure must not strand the
    // replacement in the live store, where it would 400 the old link until
    // a restart re-reads the file.
    const [confirmStatus] = await handler(auth, '/api/auth/reset-confirm', 'POST')({ body: { token: links[0].token, newPassword: 'rescued link works' } });
    assert.equal(confirmStatus, 200);
    const [loginStatus] = await handler(auth, '/api/auth/login', 'POST')({ body: { username, password: 'rescued link works' } });
    assert.equal(loginStatus, 200);
    auth.setResetNotifier(prevNotifier);
  } finally {
    console.error = prevError;
    if (prevDataDir === undefined) delete process.env.I2P_DATA_DIR;
    else process.env.I2P_DATA_DIR = prevDataDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auth-local failed password write keeps the reset link retryable across a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'i2p-auth-retry-'));
  const prevDataDir = process.env.I2P_DATA_DIR;
  process.env.I2P_DATA_DIR = dir;
  const usersPath = join(dir, 'users.json');
  const tmpPath = join(dir, `users.json.${process.pid}.tmp`);
  try {
    const first = await freshAuth();
    const userA = `kate_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const userB = `liam_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    for (const name of [userA, userB]) {
      const [regStatus] = await handler(first, '/api/auth/register', 'POST')({ body: { username: name, password: 'retry story 1' } });
      assert.equal(regStatus, 201);
    }
    const links = [];
    const prevNotifier = first.setResetNotifier((info) => { links.push(info); });
    const [resetStatus] = await handler(first, '/api/auth/reset-request', 'POST')({ body: { username: userA } });
    assert.equal(resetStatus, 200);
    await waitFor(() => links.length === 1, 'A\'s reset link');

    // Fail A's password write mid-confirmation. On Windows a read-only
    // users.json makes the atomic rename retry EPERM for ~2s — a window in
    // which the confirmation is in flight; a second account's reset request
    // then persists the token store from the live list. POSIX has no
    // portable per-file rename blocker, so the interleaving is only pinned
    // on the Windows lane; the retryability itself is asserted everywhere.
    if (process.platform === 'win32') {
      chmodSync(usersPath, 0o444);
      const confirmA = handler(first, '/api/auth/reset-confirm', 'POST')({ body: { token: links[0].token, newPassword: 'retry story 2' } });
      // The temp file is written after the live list is touched — its
      // appearance orders B's store write inside A's failed confirm.
      await waitFor(() => existsSync(tmpPath), 'A\'s in-flight password write');
      const [resetBStatus] = await handler(first, '/api/auth/reset-request', 'POST')({ body: { username: userB } });
      assert.equal(resetBStatus, 200);
      await assert.rejects(confirmA, (err) => ['EPERM', 'EACCES', 'EBUSY'].includes(err?.code));
      await waitFor(() => links.length === 2, 'B\'s reset link');
      chmodSync(usersPath, 0o666);
      // Restart: the persisted list must still hold A's link — B's write ran
      // while A's confirmation was failing, and a failed password write must
      // not have let it commit the link's removal.
      const second = await freshAuth();
      const [confirmAgain] = await handler(second, '/api/auth/reset-confirm', 'POST')({ body: { token: links[0].token, newPassword: 'retry story 2' } });
      assert.equal(confirmAgain, 200);
      const [loginStatus] = await handler(second, '/api/auth/login', 'POST')({ body: { username: userA, password: 'retry story 2' } });
      assert.equal(loginStatus, 200);
    } else {
      // Instant write failure (writeFile to a directory path) with no
      // in-flight window: the link must simply survive the failed confirm.
      mkdirSync(tmpPath);
      await assert.rejects(handler(first, '/api/auth/reset-confirm', 'POST')({ body: { token: links[0].token, newPassword: 'retry story 2' } }));
      rmSync(tmpPath, { recursive: true, force: true });
      const [retryStatus] = await handler(first, '/api/auth/reset-confirm', 'POST')({ body: { token: links[0].token, newPassword: 'retry story 2' } });
      assert.equal(retryStatus, 200);
      const [loginStatus] = await handler(first, '/api/auth/login', 'POST')({ body: { username: userA, password: 'retry story 2' } });
      assert.equal(loginStatus, 200);
    }
    first.setResetNotifier(prevNotifier);
  } finally {
    try { chmodSync(usersPath, 0o666); } catch {}
    if (prevDataDir === undefined) delete process.env.I2P_DATA_DIR;
    else process.env.I2P_DATA_DIR = prevDataDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auth-local login refuses credentials that changed while the secret was loading', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'i2p-auth-loginrace-'));
  const prevDataDir = process.env.I2P_DATA_DIR;
  process.env.I2P_DATA_DIR = dir;
  try {
    const auth = await freshAuth();
    const username = `mia_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const [regStatus] = await handler(auth, '/api/auth/register', 'POST')({ body: { username, password: 'race pass 1' } });
    assert.equal(regStatus, 201);
    const links = [];
    const prevNotifier = auth.setResetNotifier((info) => { links.push(info); });
    const [reqStatus] = await handler(auth, '/api/auth/reset-request', 'POST')({ body: { username } });
    assert.equal(reqStatus, 200);
    await waitFor(() => links.length === 1, 'the reset link');
    auth.setResetNotifier(prevNotifier);

    // The store chains are warm, but the session secret is still cold —
    // nothing has minted a session yet. Fire the login first, then the
    // confirmation: login verifies the old password and parks in
    // getSecret()'s cold disk I/O; the confirmation's in-memory commit
    // (synchronous, microtask-queued) lands before that read completes, so
    // login resumes to a changed credential. It must refuse rather than
    // mint a session for the credentials it verified a moment too early.
    const loginP = handler(auth, '/api/auth/login', 'POST')({ body: { username, password: 'race pass 1' }, req: reqWith() });
    const confirmP = handler(auth, '/api/auth/reset-confirm', 'POST')({ body: { token: links[0].token, newPassword: 'race pass 2' } });
    const [loginStatus] = await loginP;
    assert.equal(loginStatus, 401);
    const [confirmStatus] = await confirmP;
    assert.equal(confirmStatus, 200);

    // The confirmed password is the live one now.
    const [reloginStatus] = await handler(auth, '/api/auth/login', 'POST')({ body: { username, password: 'race pass 2' }, req: reqWith() });
    assert.equal(reloginStatus, 200);
  } finally {
    if (prevDataDir === undefined) delete process.env.I2P_DATA_DIR;
    else process.env.I2P_DATA_DIR = prevDataDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auth-local a stalled reset notifier does not block the account lock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'i2p-auth-stall-'));
  const prevDataDir = process.env.I2P_DATA_DIR;
  process.env.I2P_DATA_DIR = dir;
  try {
    const auth = await freshAuth();
    const username = `neil_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const [regStatus] = await handler(auth, '/api/auth/register', 'POST')({ body: { username, password: 'stall pass 1' } });
    assert.equal(regStatus, 201);
    const [, , loginHeaders] = await handler(auth, '/api/auth/login', 'POST')({ body: { username, password: 'stall pass 1' }, req: reqWith() });
    const cookie = loginHeaders['set-cookie'].split(';')[0];

    // The notifier accepts the delivery and then never settles — an
    // email/SMS gateway wedging mid-send.
    let entered = false;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const prevNotifier = auth.setResetNotifier(() => { entered = true; return gate; });
    const [reqStatus] = await handler(auth, '/api/auth/reset-request', 'POST')({ body: { username } });
    assert.equal(reqStatus, 200);
    await waitFor(() => entered, 'the stalled notifier to take the delivery');

    // The notifier is wedged mid-delivery, but it runs OUTSIDE the account
    // lock: credential operations for this account must still complete.
    const changeP = handler(auth, '/api/auth/password', 'POST')({
      body: { currentPassword: 'stall pass 1', newPassword: 'stall pass 2' },
      req: reqWith(cookie),
    });
    const [changeStatus] = await Promise.race([
      changeP,
      new Promise((_, reject) => setTimeout(() => reject(new Error('the password change is blocked behind the stalled notifier')), 2_000)),
    ]);
    assert.equal(changeStatus, 200);
    release();
    auth.setResetNotifier(prevNotifier);
  } finally {
    if (prevDataDir === undefined) delete process.env.I2P_DATA_DIR;
    else process.env.I2P_DATA_DIR = prevDataDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

// #106.2: @ and + are legal username characters so email-style logins work,
// and the old 32-char ceiling is gone (254 covers real addresses).
test('auth-local accepts email-style usernames end to end', async () => {
  const app = await start(0);
  const base = `http://127.0.0.1:${app.port}`;
  const username = `alice+${Date.now().toString(36)}@mail.example.com`;
  try {
    const register = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: 'correct horse battery' }),
    });
    assert.equal(register.status, 201);

    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: 'correct horse battery' }),
    });
    assert.equal(login.status, 200);

    const me = await fetch(`${base}/api/auth/me`, {
      headers: { cookie: firstCookie(login) },
    });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).username, username);

    // The character/length rules still reject what they should: a space and
    // an over-limit username (255 > 254).
    for (const bad of ['has space@x.com', 'x'.repeat(255)]) {
      const rejected = await fetch(`${base}/api/auth/register`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ username: bad, password: 'correct horse battery' }),
      });
      assert.equal(rejected.status, 400, bad);
      assert.equal((await rejected.json()).error, 'username must be 3-254 chars: letters, digits, _ . - @ +');
    }
  } finally {
    await app.close();
  }
});

// #106.1: hashing runs on the libuv thread pool, so a register in flight does
// not block the event loop — /api/health answers first. With the sync form
// the register handler monopolizes the loop for the whole scrypt and the
// health response can only land after it.
test('auth-local hashing is asynchronous — the event loop stays responsive', async () => {
  const app = await start(0);
  const base = `http://127.0.0.1:${app.port}`;
  const username = `bob_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  try {
    const register = fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: 'correct horse battery' }),
    });
    const health = fetch(`${base}/api/health`);
    let healthFirst = null;
    await Promise.all([
      register.then(() => { if (healthFirst === null) healthFirst = false; }),
      health.then(() => { if (healthFirst === null) healthFirst = true; }),
    ]);
    assert.equal(healthFirst, true);
  } finally {
    await app.close();
  }
});
