// Idea2Prototype feature: deploy — zero-dependency .env loader, required env
// validation, Dockerfile, .dockerignore, and .env.example.
// Usage in server or routes:
//   import { loadEnv, requireEnv } from './env.mjs';
//   loadEnv();
//   const { APP_URL } = requireEnv(['APP_URL']);
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_DIR = dirname(fileURLToPath(import.meta.url));
const VALID_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function loadEnv(filePath = join(PROJECT_DIR, '.env'), target = process.env) {
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return target;
    throw err;
  }
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!VALID_KEY.test(key) || BLOCKED_KEYS.has(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (!Object.hasOwn(target, key) || target[key] === undefined) target[key] = value;
  }
  return target;
}

export function requireEnv(names, source = process.env) {
  const missing = [];
  const result = {};
  for (const name of names) {
    const value = source[name];
    if (typeof value !== 'string' || value === '') missing.push(name);
    else result[name] = value;
  }
  if (missing.length > 0) {
    throw new Error(`missing required environment variables: ${missing.join(', ')}`);
  }
  return result;
}
