import test from 'node:test';
import assert from 'node:assert/strict';
import { start } from '../server.mjs';
import { setResetNotifier } from '../routes/auth.mjs';

const JSON_HEADERS = { 'content-type': 'application/json' };

function firstCookie(res) {
  const raw = res.headers.get('set-cookie') ?? '';
  return raw.split(';')[0];
}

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
