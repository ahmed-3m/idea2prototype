import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
