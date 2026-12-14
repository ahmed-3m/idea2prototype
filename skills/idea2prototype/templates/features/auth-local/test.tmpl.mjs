import test from 'node:test';
import assert from 'node:assert/strict';
import { start } from '../server.mjs';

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

    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ username, password: 'correct horse battery' }),
    });
    assert.equal(login.status, 200);
    const cookie = firstCookie(login);
    assert.match(cookie, /^i2p_session=/);

    const me = await fetch(`${base}/api/auth/me`, { headers: { cookie } });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).username, username);

    const tampered = await fetch(`${base}/api/auth/me`, { headers: { cookie: `${cookie}x` } });
    assert.equal(tampered.status, 401);

    const logout = await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { cookie } });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get('set-cookie') ?? '', /Max-Age=0/);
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
