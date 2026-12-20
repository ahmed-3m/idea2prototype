import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../db.mjs';

test('sqlite-store CRUD roundtrip and persistence across reopen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'i2p-sqlite-'));
  const dbPath = join(dir, 'app.sqlite');
  let store = openDb(dbPath);
  try {
    assert.throws(() => store.collection('Bad-Name!'), /invalid collection name/);
    const notes = store.collection('notes');
    assert.deepEqual(notes.list(), []);

    const created = notes.insert({ title: 'First', done: false, id: 'spoofed' });
    assert.notEqual(created.id, 'spoofed');
    assert.equal(created.title, 'First');
    assert.equal(created.done, false);

    assert.equal(notes.get(created.id)?.title, 'First');
    assert.equal(notes.list().length, 1);

    const updated = notes.update(created.id, { done: true, id: 'spoofed' });
    assert.equal(updated.id, created.id);
    assert.equal(updated.done, true);

    store.close();
    store = null;
    store = openDb(dbPath);
    const reopened = store.collection('notes');
    assert.equal(reopened.get(created.id)?.done, true);

    assert.equal(reopened.remove(created.id), true);
    assert.equal(reopened.remove(created.id), false);
    assert.equal(reopened.get(created.id), null);
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sqlite-store transaction commits on success and rolls back on error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'i2p-sqlite-tx-'));
  const dbPath = join(dir, 'app.sqlite');
  const store = openDb(dbPath);
  try {
    const items = store.collection('items');
    store.transaction(() => {
      items.insert({ name: 'committed' });
    });
    assert.equal(items.list().length, 1);

    assert.throws(() => {
      store.transaction(() => {
        items.insert({ name: 'rolled-back' });
        throw new Error('boom');
      });
    }, /boom/);

    // Native async callback is rejected BEFORE running so late writes after await never land.
    assert.throws(() => {
      store.transaction(async () => {
        await Promise.resolve();
        items.insert({ name: 'async-late-write' });
      });
    }, /synchronous/);
    await new Promise((resolve) => setImmediate(resolve));

    // A non-async callback returning a rejected promise is rolled back cleanly with no unhandled rejection.
    assert.throws(() => {
      store.transaction(() => Promise.reject(new Error('rejected-thenable')));
    }, /synchronous/);
    await new Promise((resolve) => setImmediate(resolve));

    // A `then` getter that throws during the thenable check is a synchronous
    // error like any other — the store must roll back and stay usable, not
    // escape with the transaction left open.
    assert.throws(() => {
      store.transaction(() => ({ get then() { throw new Error('then getter threw'); } }));
    }, /then getter threw/);
    await new Promise((resolve) => setImmediate(resolve));

    store.transaction(() => {
      items.insert({ name: 'after-getter-throw' });
    });

    assert.deepEqual(items.list().map((x) => x.name), ['committed', 'after-getter-throw']);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
