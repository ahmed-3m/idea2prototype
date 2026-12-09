// Test-only preload (node --import): `new`'s copy step finishes on disk and
// then fails, leaving a partial scaffold. The engine itself is unchanged.
import { createRequire, syncBuiltinESMExports } from 'node:module';

const fsp = createRequire(import.meta.url)('node:fs/promises');
const { cp } = fsp;

fsp.cp = async (...args) => {
  await cp(...args);
  throw Object.assign(new Error('injected copy failure'), { code: 'EIO' });
};
syncBuiltinESMExports();
