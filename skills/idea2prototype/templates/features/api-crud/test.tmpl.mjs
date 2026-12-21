import test from 'node:test';
import assert from 'node:assert/strict';
import { start } from '../server.mjs';

const JSON_HEADERS = { 'content-type': 'application/json' };

test('{{resource}} CRUD roundtrip', async () => {
  const app = await start(0);
  const base = `http://127.0.0.1:${app.port}/api/{{resource}}`;
  try {
    const createdRes = await fetch(base, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ title: 'first item' }),
    });
    assert.equal(createdRes.status, 201);
    const created = await createdRes.json();
    assert.ok(created.id, 'created item has an id');

    const list = await (await fetch(base)).json();
    assert.ok(list.some((x) => x.id === created.id), 'created item appears in list');

    const fetched = await (await fetch(`${base}/${created.id}`)).json();
    assert.equal(fetched.title, 'first item');

    const updated = await (
      await fetch(`${base}/${created.id}`, {
        method: 'PUT',
        headers: JSON_HEADERS,
        body: JSON.stringify({ title: 'updated item' }),
      })
    ).json();
    assert.equal(updated.title, 'updated item');

    const deleted = await fetch(`${base}/${created.id}`, { method: 'DELETE' });
    assert.equal(deleted.status, 204);
    assert.equal((await fetch(`${base}/${created.id}`)).status, 404);
  } finally {
    await app.close();
  }
});

test('{{resource}} ignores client-sent id and createdAt', async () => {
  const app = await start(0);
  const base = `http://127.0.0.1:${app.port}/api/{{resource}}`;
  try {
    const spoof = { id: 'client-chosen', createdAt: '1999-01-01T00:00:00.000Z', title: 'spoof' };
    const a = await (await fetch(base, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(spoof) })).json();
    const b = await (await fetch(base, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(spoof) })).json();
    assert.notEqual(a.id, 'client-chosen');
    assert.notEqual(a.id, b.id, 'two creates must never share an id');
    assert.notEqual(a.createdAt, spoof.createdAt);

    const put = await (await fetch(`${base}/${a.id}`, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(spoof) })).json();
    assert.equal(put.id, a.id);
    assert.equal(put.createdAt, a.createdAt);

    for (const item of [a, b]) await fetch(`${base}/${item.id}`, { method: 'DELETE' });
  } finally {
    await app.close();
  }
});

test('{{resource}} rejects non-object bodies', async () => {
  const app = await start(0);
  try {
    const res = await fetch(`http://127.0.0.1:${app.port}/api/{{resource}}`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(['nope']),
    });
    assert.equal(res.status, 400);
  } finally {
    await app.close();
  }
});

// #107: list supports ?limit=&offset= paging (limit capped at 100) and
// equality filters — every other query param must match, compared as strings.
test('{{resource}} list pages with limit/offset and filters by equality', async () => {
  const app = await start(0);
  const base = `http://127.0.0.1:${app.port}/api/{{resource}}`;
  try {
    // Exact counts need a known starting state: check runs test files
    // serially in sorted order, so a later file sees an earlier file's
    // writes — sweep any rows left behind before counting.
    const clear = async () => {
      for (const item of await (await fetch(base)).json()) {
        await fetch(`${base}/${item.id}`, { method: 'DELETE' });
      }
    };
    await clear();

    const mk = async (title, tag) =>
      (await (
        await fetch(base, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ title, tag }) })
      ).json());
    await mk('alpha', 'red');
    await mk('beta', 'blue');
    const gamma = await mk('gamma', 'red');

    // equality filter, string comparison on any field
    const reds = await (await fetch(`${base}?tag=red`)).json();
    assert.equal(reds.length, 2);
    assert.ok(reds.every((x) => x.tag === 'red'));
    // a filter nothing matches is an empty page, not everything
    assert.equal((await (await fetch(`${base}?tag=nope`)).json()).length, 0);
    // absent fields do not match the literal string "undefined"
    assert.equal((await (await fetch(`${base}?missing=undefined`)).json()).length, 0);
    // an unconvertible field value is a non-match, never a 500
    const odd = await (
      await fetch(base, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ title: 'odd', meta: { toString: null } }) })
    ).json();
    const oddRes = await fetch(`${base}?meta=x`);
    assert.equal(oddRes.status, 200);
    assert.equal((await oddRes.json()).length, 0);
    await fetch(`${base}/${odd.id}`, { method: 'DELETE' });
    // limit + offset slice the filtered result
    const page = await (await fetch(`${base}?tag=red&limit=1&offset=1`)).json();
    assert.equal(page.length, 1);
    assert.equal(page[0].id, gamma.id);
    // limit=0, fractional < 1, or absent means the full list
    assert.equal((await (await fetch(`${base}`)).json()).length, 3);
    assert.equal((await (await fetch(`${base}?limit=0`)).json()).length, 3);
    assert.equal((await (await fetch(`${base}?limit=0.5`)).json()).length, 3);
    // overflowing limit clamps to the cap; overflowing offset returns an empty page
    assert.equal((await (await fetch(`${base}?limit=1e309`)).json()).length, 3);
    assert.equal((await (await fetch(`${base}?offset=1e309`)).json()).length, 0);

    // Leave the store empty for the next test file.
    await clear();
  } finally {
    await app.close();
  }
});

// #107: PATCH is a shallow merge like PUT, and every write stamps updatedAt.
test('{{resource}} PATCH merges like PUT and writes stamp updatedAt', async () => {
  const app = await start(0);
  const base = `http://127.0.0.1:${app.port}/api/{{resource}}`;
  try {
    const created = await (
      await fetch(base, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ title: 'first', done: false, id: 'spoofed', createdAt: 'spoofed', updatedAt: '2000-01-01T00:00:00.000Z' }) })
    ).json();
    assert.notEqual(created.id, 'spoofed', 'id stays server-owned on create');
    assert.notEqual(created.createdAt, 'spoofed', 'createdAt stays server-owned on create');
    assert.equal(created.updatedAt, undefined, 'a client-sent updatedAt is stripped — create stamps createdAt only');

    await new Promise((r) => setTimeout(r, 5)); // distinct timestamps
    const patched = await (
      await fetch(`${base}/${created.id}`, { method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify({ done: true }) })
    ).json();
    assert.equal(patched.title, 'first', 'PATCH merges — omitted fields stay');
    assert.equal(patched.done, true);
    assert.equal(patched.id, created.id);
    assert.equal(patched.createdAt, created.createdAt);
    assert.ok(patched.updatedAt > created.createdAt, 'updatedAt is stamped on write');

    await new Promise((r) => setTimeout(r, 5));
    const put = await (
      await fetch(`${base}/${created.id}`, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify({ title: 'renamed', done: false, id: 'spoofed', createdAt: 'spoofed' }) })
    ).json();
    assert.equal(put.title, 'renamed');
    assert.equal(put.done, false, 'PUT merges too — documented PATCH semantics');
    assert.equal(put.id, created.id, 'id stays server-owned');
    assert.equal(put.createdAt, created.createdAt, 'createdAt stays server-owned');
    assert.ok(put.updatedAt >= patched.updatedAt, 'updatedAt advances');

    await fetch(`${base}/${created.id}`, { method: 'DELETE' });
  } finally {
    await app.close();
  }
});
