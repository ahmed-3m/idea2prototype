// Idea2Prototype feature: sqlite-store — zero-dependency SQLite store using
// Node's built-in node:sqlite (Node 22.13+ / 23.4+ / 24+, unflagged) with WAL mode and transactions.
// Usage — from routes/ modules:            import { openDb } from '../db.mjs';
//          from the project root (worker.mjs,
//          jobs.mjs):                        import { openDb } from './db.mjs';
//   const store = openDb();
//   const items = store.collection('items');
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_DIR = dirname(fileURLToPath(import.meta.url));
const VALID_TABLE = /^[a-z][a-z0-9_]*$/;

function defaultDbPath() {
  const dataDir = process.env.I2P_DATA_DIR ? resolve(process.env.I2P_DATA_DIR) : join(PROJECT_DIR, 'data');
  return join(dataDir, 'app.sqlite');
}

function assertObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be a JSON object`);
  }
}

function hydrate(row) {
  if (!row) return null;
  const payload = JSON.parse(row.data);
  return { ...payload, id: row.id, createdAt: row.created_at, updatedAt: row.updated_at };
}

export function openDb(dbPath = defaultDbPath()) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');

  function collection(name) {
    if (typeof name !== 'string' || !VALID_TABLE.test(name)) {
      throw new Error(`invalid collection name "${name}" — use lowercase letters, digits, underscores`);
    }
    db.exec(
      `CREATE TABLE IF NOT EXISTS "${name}" (` +
      'id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)',
    );
    const selectAll = db.prepare(`SELECT id, data, created_at, updated_at FROM "${name}" ORDER BY created_at ASC, id ASC`);
    const selectOne = db.prepare(`SELECT id, data, created_at, updated_at FROM "${name}" WHERE id = ?`);
    const insertRow = db.prepare(`INSERT INTO "${name}" (id, data, created_at, updated_at) VALUES (?, ?, ?, ?)`);
    const updateRow = db.prepare(`UPDATE "${name}" SET data = ?, updated_at = ? WHERE id = ?`);
    const deleteRow = db.prepare(`DELETE FROM "${name}" WHERE id = ?`);

    return {
      list() {
        return selectAll.all().map(hydrate);
      },
      get(id) {
        return hydrate(selectOne.get(String(id)));
      },
      insert(item) {
        assertObject(item, 'item');
        const id = randomUUID();
        const now = new Date().toISOString();
        const record = { ...item, id, createdAt: now, updatedAt: now };
        const { id: _id, createdAt: _c, updatedAt: _u, ...body } = record;
        insertRow.run(id, JSON.stringify(body), now, now);
        return record;
      },
      update(id, patch) {
        assertObject(patch, 'patch');
        const existing = hydrate(selectOne.get(String(id)));
        if (!existing) return null;
        const now = new Date().toISOString();
        const record = { ...existing, ...patch, id: existing.id, createdAt: existing.createdAt, updatedAt: now };
        const { id: _id, createdAt: _c, updatedAt: _u, ...body } = record;
        updateRow.run(JSON.stringify(body), now, existing.id);
        return record;
      },
      remove(id) {
        const info = deleteRow.run(String(id));
        return info.changes > 0;
      },
    };
  }

  function transaction(fn) {
    if (fn?.constructor?.name === 'AsyncFunction') {
      throw new TypeError('transaction callback must be synchronous (node:sqlite DatabaseSync does not support async transactions)');
    }
    db.exec('BEGIN');
    let result;
    try {
      result = fn();
      // The thenable check lives INSIDE the protected block: a callback can
      // return an object whose `then` getter throws (or a Proxy that revokes)
      // — that must roll back like any other synchronous error. Outside the
      // try it would escape with the transaction left open, and every later
      // transaction() would fail with "cannot start a transaction within a
      // transaction".
      if (result && typeof result.then === 'function') {
        // Consume rejection so throwing TypeError below never leaves an unhandled rejection.
        try {
          result.then(() => {}, () => {});
        } catch {}
        throw new TypeError('transaction callback must be synchronous (node:sqlite DatabaseSync does not support async transactions)');
      }
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
    try {
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
    return result;
  }

  return {
    db,
    collection,
    transaction,
    close() {
      db.close();
    },
  };
}
