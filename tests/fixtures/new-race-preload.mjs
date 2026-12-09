// Test-only preload (node --import): simulates a concurrent creator making an
// empty `app` in the cwd while `new` is still building its staging directory,
// by creating it right after the real copy step completes. The engine itself
// is unchanged.
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { mkdirSync } from 'node:fs';

const fsp = createRequire(import.meta.url)('node:fs/promises');
const { cp } = fsp;

fsp.cp = async (...args) => {
  const result = await cp(...args);
  try {
    mkdirSync('app'); // the "concurrent" empty target, mid-build
  } catch {}
  return result;
};
syncBuiltinESMExports();
