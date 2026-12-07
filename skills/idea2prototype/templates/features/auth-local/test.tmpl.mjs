import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { start } from '../server.mjs';

const JSON_HEADERS = { 'content-type': 'application/json' };

function firstCookie(res) {
  const raw = res.headers.get('set-cookie') ?? '';
  return raw.split(';')[0];
}

// First in this file: the secret is read once per process, so this must run
// before any login caches a real one. Restores whatever was on disk (or
// deletes the file when there was none) so a second `check` still passes.
test('auth-local never signs with an empty secret', async () => {
  const secretPath = join(process.cwd(), 'data', '.auth-secret');
  let previous = null;
  try {
    previous = await readFile(secretPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  await mkdir(join(process.cwd(), 'data'), { recursive: true });
  await writeFile(secretPath, '');
  let app;
  try {
    app = await start(0);
    const body = Buffer.from(JSON.stringify({ u: 'forged', exp: Date.now() + 60 * 60 * 1000 })).toString('base64url');
    const mac = createHmac('sha256', '').update(body).digest('base64url');
    const res = await fetch(`http://127.0.0.1:${app.port}/api/auth/me`, {
      headers: { cookie: `i2p_session=${body}.${mac}` },
    });
    assert.equal(res.status, 500);
    assert.match((await res.json()).error, /data\/\.auth-secret is empty/);
  } finally {
    try {
      if (app) await app.close();
    } finally {
      if (previous === null) await rm(secretPath, { force: true });
      else await writeFile(secretPath, previous);
    }
  }
});

test('auth-local full session flow', async () => {
  const app = await start(0);
  const base = `http://127.0.0.1:${app.port}`;
  // Unique identity per run: data/users.json persists between `check` runs,
  // so a fixed username would 409 on the second run. Keep it <= 32 chars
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
