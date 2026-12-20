import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv, requireEnv } from '../env.mjs';

test('loadEnv parses keys, strips quotes, skips comments, and preserves existing values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'i2p-env-'));
  try {
    const envPath = join(dir, '.env');
    writeFileSync(
      envPath,
      [
        '# comment line',
        '',
        'HOST=0.0.0.0',
        'APP_NAME="My App"',
        "SINGLE='value with spaces'",
        'EXISTING=from-file',
        '__proto__=polluted',
        '123INVALID=skip',
      ].join('\n'),
    );
    const target = { EXISTING: 'already-set' };
    loadEnv(envPath, target);
    assert.equal(target.HOST, '0.0.0.0');
    assert.equal(target.APP_NAME, 'My App');
    assert.equal(target.SINGLE, 'value with spaces');
    assert.equal(target.EXISTING, 'already-set');
    assert.equal(Object.hasOwn(target, '__proto__'), false);
    assert.equal(target['123INVALID'], undefined);

    // Missing .env file is a silent no-op.
    assert.doesNotThrow(() => loadEnv(join(dir, 'does-not-exist.env'), target));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('requireEnv returns present keys and lists all missing keys', () => {
  const ok = requireEnv(['PORT', 'HOST'], { PORT: '3000', HOST: '0.0.0.0', EXTRA: 'ignored' });
  assert.deepEqual(ok, { PORT: '3000', HOST: '0.0.0.0' });

  assert.throws(
    () => requireEnv(['PORT', 'SECRET', 'APP_URL'], { PORT: '3000', SECRET: '' }),
    /missing required environment variables: SECRET, APP_URL/,
  );
});
