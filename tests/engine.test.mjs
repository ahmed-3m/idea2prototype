// Engine self-tests: exercise every idea2prototype command end-to-end.
// These are also the CI workhorse — `node --test tests/engine.test.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm, cp, symlink, utimes, chmod, stat, lstat } from 'node:fs/promises';
import { existsSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { lookup as lookupHost } from 'node:dns/promises';
import { createHash, createHmac } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const run = promisify(execFile);
const HERE = fileURLToPath(new URL('.', import.meta.url));
const SCRIPT = fileURLToPath(new URL('../skills/idea2prototype/scripts/idea2prototype.mjs', import.meta.url));
const i2p = (args, opts = {}) => run(process.execPath, [SCRIPT, ...args], { timeout: 180_000, ...opts });

// Scaffold a throwaway project (auto-cleaned via t.after) and return its dir.
// Every scaffold-based test goes through this so the ritual exists once.
async function scaffold(t, { template = 'web', name, idea, feature, resource, extraArgs = [] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await i2p([
    'new', 'app', '--template', template,
    ...(name ? ['--name', name] : []),
    ...(idea ? ['--idea', idea] : []),
  ], { cwd: dir });
  const projectDir = join(dir, 'app');
  if (feature) {
    await i2p(['add', feature, ...(resource ? ['--resource', resource] : []), ...extraArgs], { cwd: projectDir });
  }
  return projectDir;
}

test('scaffolds the web template and passes check', async (t) => {
  const projectDir = await scaffold(t, { template: 'web', name: 'My App', idea: 'todo list' });
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /boot\s+PASS/);
});

// #43: the scaffold's check script must keep invoking the engine that built it,
// but HOW depends on where the engine ran from. A source checkout pins the
// local path (stable across machines-less moves); a published install (npx
// cache, npm i -g) lives in a volatile node_modules dir, so it pins registry
// coordinates instead — npm cache clean or a second machine re-fetches.
test('check script pins the engine path from a checkout, registry coordinates from a published install', async (t) => {
  const PKG = '@ahmed-3m/idea2prototype';

  // checkout form: this suite runs the engine straight from the repo
  const sourceRoot = await mkdtemp(join(tmpdir(), 'i2p-src-'));
  t.after(() => rm(sourceRoot, { recursive: true, force: true }));
  await i2p(['new', 'from-source', '--template', 'cli'], { cwd: sourceRoot });
  const pkgSource = JSON.parse(await readFile(join(sourceRoot, 'from-source', 'package.json'), 'utf8'));
  assert.match(pkgSource.scripts.check, /^node ".+" check$/);
  assert.ok(!pkgSource.scripts.check.includes(PKG), 'a checkout scaffold must not depend on the registry');

  // published-install form: the same engine files under node_modules/<pkg>/
  const installRoot = await mkdtemp(join(tmpdir(), 'i2p-pub-'));
  t.after(() => rm(installRoot, { recursive: true, force: true }));
  const fakeInstall = join(installRoot, 'node_modules', PKG);
  await cp(join(HERE, '..', 'skills', 'idea2prototype'), join(fakeInstall, 'skills', 'idea2prototype'), { recursive: true });
  const fakeEngine = join(fakeInstall, 'skills', 'idea2prototype', 'scripts', 'idea2prototype.mjs');
  await run(process.execPath, [fakeEngine, 'new', 'from-npx', '--template', 'cli'], { cwd: installRoot, timeout: 60_000 });
  const pkgNpx = JSON.parse(await readFile(join(installRoot, 'from-npx', 'package.json'), 'utf8'));
  const version = JSON.parse(await readFile(join(HERE, '..', 'package.json'), 'utf8')).version;
  assert.equal(pkgNpx.scripts.check, `npx -y ${PKG}@${version} check`);
});

// Regression for #17: the syntax step used to skip public/ entirely, so a
// destroyed frontend still reported 'parse clean'. Frontend files are now
// dual-parsed (ESM, then classic) — only code broken in BOTH modes fails.
test('broken public/app.js fails the syntax step', async (t) => {
  const projectDir = await scaffold(t, {});
  await writeFile(
    join(projectDir, 'public', 'app.js'),
    'function broken( {\nthis is not javascript at all\n',
  );
  const err = await i2p(['check'], { cwd: projectDir }).then(() => null, (e) => e);
  assert.ok(err, 'check must exit non-zero on a broken frontend');
  assert.match(err.stdout, /syntax\s+FAIL/);
  assert.match(err.stdout, /public\/app\.js: does not parse as ESM or classic script/);
});

test('classic (non-ESM) scripts in public/ still pass check', async (t) => {
  const projectDir = await scaffold(t, {});
  // 0755 is a legal sloppy-mode octal literal but illegal in ESM — this file
  // only passes via the CommonJS fallback parse.
  await writeFile(join(projectDir, 'public', 'legacy.js'), 'var mode = 0755;\nconsole.log(mode);\n');
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  // web template ships exactly one public/*.js (app.js); legacy.js makes 2.
  assert.match(stdout, /\(\d+ server \+ 2 frontend\)/);
});

// Big-file behavior (from review finding B1 on this very PR, empirically
// corrected): a >1 MiB VALID file parses clean, and a >1 MiB single-line
// BROKEN file is still caught — the default 1 MiB spawnSync maxBuffer
// ENOBUFSs on that error output (status null); the 16 MiB buffer keeps the
// status meaningful.
test('large (>1 MiB) frontend files: valid passes, broken single-line fails', async (t) => {
  const projectDir = await scaffold(t, {});
  const valid = `const a = [${'"x",'.repeat(800_000)}];\nexport default a;\n`; // ~1.6 MB
  const broken = `const a = [${'"x",'.repeat(800_000)}]; this is ( not js\n`; // ~1.6 MB one line
  await writeFile(join(projectDir, 'public', 'big-ok.js'), valid);
  await writeFile(join(projectDir, 'public', 'big-bad.js'), broken);
  const err = await i2p(['check'], { cwd: projectDir }).then(() => null, (e) => e);
  assert.ok(err, 'check must exit non-zero when a big frontend file is broken');
  assert.match(err.stdout, /syntax\s+FAIL/);
  assert.match(err.stdout, /big-bad\.js: does not parse as ESM or classic script/);
  assert.doesNotMatch(err.stdout, /big-ok\.js/);
});

test('add api-crud keeps the web project green', async (t) => {
  const projectDir = await scaffold(t, { feature: 'api-crud', resource: 'todos' });
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /8 tests passed/); // 3 web + 5 crud (roundtrip, server-owned ids, validation, paging/filters, PATCH/updatedAt)
});

// #107: the list caps ?limit= at 100 so one request can never page unbounded
// data. With a handful of items the cap is unobservable, so the store is
// seeded directly with 101 rows and the GET handler is invoked in a CHILD
// process — the route resolves I2P_DATA_DIR at import time, and the child
// keeps that env mutation out of this runner's process.
test('api-crud caps ?limit= at 100; limit=0/absent/invalid mean no limit', async (t) => {
  const projectDir = await scaffold(t, { feature: 'api-crud', resource: 'items' });
  const dataDir = await mkdtemp(join(tmpdir(), 'i2p-cap-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await writeFile(join(dataDir, 'items.json'), JSON.stringify(
    Array.from({ length: 101 }, (_, i) => ({ id: `row-${i}`, title: `row ${i}`, createdAt: '2026-01-01T00:00:00.000Z' })),
  ));
  const probe = await mkdtemp(join(tmpdir(), 'i2p-probe-'));
  t.after(() => rm(probe, { recursive: true, force: true }));
  const probePath = join(probe, 'cap-probe.mjs');
  await writeFile(probePath, [
    "import { join } from 'node:path';",
    "import { pathToFileURL } from 'node:url';",
    'const projectDir = process.argv[2];',
    'const dataDir = process.argv[3];',
    'process.env.I2P_DATA_DIR = dataDir;',
    "const routes = (await import(pathToFileURL(join(projectDir, 'routes', 'items.mjs')).href)).default;",
    "const list = routes.find((r) => r.path === '/api/items');",
    'const get = async (qs) => (await list.methods.GET({ url: new URL(`http://x/api/items${qs}`) }))[1].length;',
    'console.log(JSON.stringify({',
    "  limit101: await get('?limit=101'),",
    "  limit500: await get('?limit=500'),",
    "  window: await get('?limit=3&offset=99'),",
    "  plain: await get(''),",
    "  limit0: await get('?limit=0'),",
    "  badLimit: await get('?limit=abc'),",
    "  negOffset: await get('?offset=-5'),",
    '}));',
    '',
  ].join('\n'));
  const { stdout } = await run(process.execPath, [probePath, projectDir, dataDir]);
  assert.deepEqual(JSON.parse(stdout), {
    limit101: 100, // the cap
    limit500: 100, // oversized asks cap, never error
    window: 2, // slice(99, 102) of 101 rows
    plain: 101, // no params — full list
    limit0: 101, // limit=0 means no limit, not an empty page
    badLimit: 101, // unparseable limit degrades to the full list
    negOffset: 101, // negative offset clamps to 0
  });
});

// #105: --ui ships a list/create/delete view wired to the API, and the
// fetch-path check stays silent because every literal fetch targets a served
// route (or the interpolated DELETE, which is out of scope by design).
test('add api-crud --ui ships a wired view and stays warn-free', async (t) => {
  const projectDir = await scaffold(t, { name: 'Cost $& App', feature: 'api-crud', resource: 'todos', extraArgs: ['--ui'] });
  assert.ok(existsSync(join(projectDir, 'public', 'todos.html')), 'the UI page must exist');
  assert.ok(existsSync(join(projectDir, 'public', 'todos-ui.js')), 'the UI script must exist');
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /8 tests passed/);
  assert.doesNotMatch(stdout, /warn:/);
  const page = await readFile(join(projectDir, 'public', 'todos.html'), 'utf8');
  assert.match(page, /todos-ui\.js/, 'the page loads its script');
  // The title ships the project's literal name — including `$&` — never a placeholder or substitution.
  assert.match(page, /<title>todos — Cost \$& App<\/title>/, 'the title keeps dollar patterns literal');
  assert.doesNotMatch(page, /\{\{name\}\}/);
});

test('add api-crud --ui refuses the api template and foreign features', async (t) => {
  const apiDir = await scaffold(t, { template: 'api' });
  await assert.rejects(
    i2p(['add', 'api-crud', '--resource', 'todos', '--ui'], { cwd: apiDir }),
    (err) => /--ui needs the web template \(this project: api\) — the api template serves no static files/.test(err.stderr),
  );
  const webDir = await scaffold(t, {});
  await assert.rejects(
    i2p(['add', 'auth-local', '--ui'], { cwd: webDir }),
    (err) => /--ui applies only to api-crud/.test(err.stderr),
  );
});

// #105: the fetch-path check — a literal /api/... fetch no route serves is a
// warn on the PASSing syntax step; served routes (and the server's own
// /api/health, and interpolated paths) stay silent.
test('check warns when a frontend file fetches an unrouted path, without failing', async (t) => {
  const projectDir = await scaffold(t, {});
  await writeFile(
    join(projectDir, 'public', 'rogue.js'),
    [
      'const x = fetch("/api/nope");',
      'const ws = fetch ("/api/spaced");',
      '// fetch("/api/in-line-comment");',
      '/* fetch("/api/in-block-comment"); */',
      'const ex = "fetch(\'/api/in-string\')";',
      'const y = fetch(`/api/todos/${x}`);',
      'const z = fetch("/api/health");',
      'const w = fetch("/api/todos/" + id);',
      'const wc = fetch("/api/concat-comment/" /* join */ + id);',
      '',
    ].join('\n'),
  );
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /warn: public\/rogue\.js fetches "\/api\/nope" — no route serves it/);
  assert.match(stdout, /warn: public\/rogue\.js fetches "\/api\/spaced" — no route serves it/);
  assert.doesNotMatch(stdout, /\/api\/in-line-comment/);
  assert.doesNotMatch(stdout, /\/api\/in-block-comment/);
  assert.doesNotMatch(stdout, /\/api\/in-string/);
  assert.doesNotMatch(stdout, /\/api\/todos/);
  assert.doesNotMatch(stdout, /\/api\/concat-comment/);
  assert.doesNotMatch(stdout, /\/api\/health" — no route/);
});

test('fetch-path scanner handles line terminators, template exprs, escapes, and postfix ops', async (t) => {
  const projectDir = await scaffold(t, {});
  await writeFile(
    join(projectDir, 'public', 'edge.js'),
    [
      '// line comment ends at U+2028\u2028fetch("/api/after-ls");',
      'const tmpl = `${fetch("/api/in-template-expr")}`;',
      'const esc = fetch("/api/\\u0068ealth");',
      'let n = 4; const ratio = n++ / 2; fetch("/api/after-postfix");',
      '',
    ].join('\n'),
  );
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /warn: public\/edge\.js fetches "\/api\/after-ls" — no route serves it/);
  assert.match(stdout, /warn: public\/edge\.js fetches "\/api\/in-template-expr" — no route serves it/);
  assert.match(stdout, /warn: public\/edge\.js fetches "\/api\/after-postfix" — no route serves it/);
  assert.doesNotMatch(stdout, /u0068ealth/);
  assert.doesNotMatch(stdout, /\/api\/health" — no route/);
});

// The silence side of the same check: when the route scan cannot finish (a
// crashing import), which paths serve is UNKNOWN — the warn must stay quiet
// rather than guess. The verdict header must still print: a served:null that
// reached the warn pass would throw before any verdict line.
test('check stays silent about fetch paths when the route scan cannot finish', async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'));
  await writeFile(join(projectDir, 'routes', 'boom.mjs'), "process.exit(9);\nexport default { path: '/api/boom', methods: {} };\n");
  await writeFile(join(projectDir, 'public', 'rogue.js'), 'fetch("/api/nope");\n');
  const err = await i2p(['check'], { cwd: projectDir }).then(() => null, (e) => e);
  assert.ok(err, 'the crashing route must fail the syntax step');
  assert.match(err.stdout, /Idea2Prototype check — FAIL/);
  assert.match(err.stdout, /routes\/boom\.mjs: import failed/);
  assert.doesNotMatch(err.stdout, /fetches "\//, 'an unfinished scan must not guess about served paths');
});

// Warns ride on the PASSing syntax step only: a failing step must stay clean
// of them (the rogue fetch below is real, but syntax is already broken).
test('fetch-path warns appear only on a passing syntax step', async (t) => {
  const projectDir = await scaffold(t, { feature: 'api-crud', resource: 'todos' });
  await writeFile(join(projectDir, 'public', 'rogue.js'), 'fetch("/api/nope");\n');
  await writeFile(join(projectDir, 'public', 'app.js'), 'function broken( {\n');
  const err = await i2p(['check'], { cwd: projectDir }).then(() => null, (e) => e);
  assert.ok(err, 'the broken frontend must fail the syntax step');
  assert.match(err.stdout, /syntax\s+FAIL/);
  assert.doesNotMatch(err.stdout, /warn:/, 'no fetch warns on a failing step');
});

// Review finding 1: a CRUD resource over another feature's store or route is
// refused in EITHER add order. "users" shared data/users.json with auth-local:
// anonymous GET /api/users served salts + hashes, anonymous POST planted a
// login-capable account. Nothing may be written on refusal.
test('add api-crud refuses resource names another feature owns', async (t) => {
  const projectDir = await scaffold(t, {});
  for (const [resource, owner] of [['users', /auth-local/], ['jobs', /worker-jobs/], ['events', /sse/]]) {
    await assert.rejects(
      i2p(['add', 'api-crud', '--resource', resource], { cwd: projectDir }),
      (err) => /is reserved/.test(err.stderr) && owner.test(err.stderr),
      `--resource ${resource} must be refused`,
    );
    await assert.rejects(readFile(join(projectDir, 'routes', `${resource}.mjs`)), { code: 'ENOENT' });
  }
  const marker = JSON.parse(await readFile(join(projectDir, '.idea2prototype.json'), 'utf8'));
  assert.deepEqual(marker.features, []);
  // the safe alternative next to auth-local still works
  await i2p(['add', 'auth-local'], { cwd: projectDir });
  await i2p(['add', 'api-crud', '--resource', 'members'], { cwd: projectDir });
});

// Regression for the corrupt-store stress finding: a data/*.json that exists
// but does not parse must never be silently wiped by the next persist — the
// loader quarantines it (original bytes preserved) and starts empty LOUDLY.
// The route resolves its store from process.cwd() at import time, so the
// scaffold's own server is booted as a subprocess with the project as cwd.
test('a corrupt api-crud store is quarantined, not silently wiped', async (t) => {
  const projectDir = await scaffold(t, { feature: 'api-crud', resource: 'item' });
  const garbage = Buffer.alloc(2048, 7); // valid file, invalid JSON
  await mkdir(join(projectDir, 'data'), { recursive: true });
  await writeFile(join(projectDir, 'data', 'item.json'), garbage);

  const child = spawn(process.execPath, ['server.mjs'], { cwd: projectDir, env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const stop = async () => {
    if (child.exitCode !== null) return;
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
    } else {
      child.kill('SIGKILL'); // the server has no children — a bare kill suffices
    }
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 3_000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    await new Promise((r) => setTimeout(r, 300)); // let Windows release the cwd handle
  };
  t.after(stop); // belt — the test body also stops before returning
  let bootLog = '';
  child.stdout.on('data', (c) => { bootLog += c; });
  child.stderr.on('data', (c) => { bootLog += c; });
  const deadline = Date.now() + 15_000;
  let port = 0;
  while (Date.now() < deadline && !port) {
    port = Number(/running at http:\/\/127\.0\.0\.1:(\d+)/.exec(bootLog)?.[1]);
    if (!port) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(port, `server never booted; log: ${bootLog}`);

  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/api/item`, { signal: AbortSignal.timeout(5_000) })).json();
    assert.deepEqual(list, []); // serves empty…
    assert.match(bootLog, /quarantined/i); // …but says so loudly

    const dataDir = await readdir(join(projectDir, 'data'));
    const quarantined = dataDir.find((f) => /^item\.json\.corrupt-/.test(f));
    assert.ok(quarantined, `expected a quarantine file, got: ${dataDir.join(', ')}`);
    const kept = await readFile(join(projectDir, 'data', quarantined));
    assert.equal(kept.length, garbage.length); // original bytes preserved for recovery

    const post = await fetch(`http://127.0.0.1:${port}/api/item`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'after-garbage' }),
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(post.status, 201);
    const after = JSON.parse(await readFile(join(projectDir, 'data', 'item.json'), 'utf8'));
    assert.equal(after.length, 1); // the new store has only the new write…
    // …and the quarantine file still holds the ORIGINAL bytes on disk (not a
    // stale in-memory buffer) — a POST that clobbered it would fail here.
    const keptOnDisk = await readFile(join(projectDir, 'data', quarantined));
    assert.equal(keptOnDisk.length, garbage.length);
  } finally {
    await stop(); // kill inside the test so the scaffold's rm after-hook never races a live cwd
  }
});

test('add auth-local keeps the web project green', async (t) => {
  const projectDir = await scaffold(t, { feature: 'auth-local' });
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /16 tests passed/); // 3 web + 13 auth (the sync-scrypt event-loop probe was vacuous — its guarantee is a consistency-suite template pin now)
});

// Shared helper for the template-behavior tests: boot a scaffold's server as
// a subprocess (its routes resolve from process.cwd()) and resolve once the
// boot log names the port. Platform-branched kill mirrors the quarantine test.
// A HOST in the caller's env would move the bind away from 127.0.0.1, so it
// is dropped unless the test passes one in `env`.
// fromParent runs `node app/server.mjs` from the folder above the project.
async function bootServer(t, projectDir, env = {}, { fromParent = false } = {}) {
  const childEnv = { ...process.env, PORT: '0' };
  delete childEnv.HOST;
  delete childEnv.I2P_DATA_DIR;
  Object.assign(childEnv, env);
  const [cwd, entry] = fromParent ? [dirname(projectDir), join(basename(projectDir), 'server.mjs')] : [projectDir, 'server.mjs'];
  const child = spawn(process.execPath, [entry], { cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  const stop = async () => {
    if (child.exitCode !== null) return;
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
    } else {
      child.kill('SIGKILL');
    }
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 3_000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    await new Promise((r) => setTimeout(r, 300)); // let Windows release the cwd handle before scaffold cleanup
  };
  t.after(stop);
  let bootLog = '';
  child.stdout.on('data', (c) => { bootLog += c; });
  child.stderr.on('data', (c) => { bootLog += c; });
  const deadline = Date.now() + 15_000;
  let port = 0;
  while (Date.now() < deadline && !port) {
    port = Number(/running at http:\/\/(?:\[[^\]]+\]|[^:/\s]+):(\d+)/.exec(bootLog)?.[1]);
    if (!port) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(port, `server never booted; log: ${bootLog}`);
  return { port, stop, log: () => bootLog };
}

// #96: both servers bind loopback unless HOST says otherwise. The default
// banner stays byte-stable (agents and this suite parse it); a HOST other
// than a loopback name earns a warning that the app is reachable beyond the
// machine. The wildcard case binds every interface, so it runs only where
// that cannot raise a firewall prompt on a developer machine.
test('servers bind HOST when set and keep the loopback default', async (t) => {
  for (const template of ['web', 'api']) {
    await t.test(`${template}: default`, async () => {
      const projectDir = await scaffold(t, { template });
      const { port, stop, log } = await bootServer(t, projectDir);
      try {
        assert.match(log(), new RegExp(`running at http://127\\.0\\.0\\.1:${port}`));
        assert.doesNotMatch(log(), /reachable beyond this machine/);
      } finally {
        await stop();
      }
    });
    await t.test(`${template}: HOST=localhost`, async () => {
      const projectDir = await scaffold(t, { template });
      const { port, stop, log } = await bootServer(t, projectDir, { HOST: 'localhost' });
      try {
        assert.match(log(), new RegExp(`running at http://localhost:${port}`));
        assert.doesNotMatch(log(), /reachable beyond this machine/);
        // listen('localhost') binds the FIRST address one dns.lookup returns.
        // Connect to exactly that one: a client that tries the other family
        // first (fetch, and node:http with autoSelectFamily) can stall on
        // Windows, which retries a refused connection for seconds.
        const { address, family } = await lookupHost('localhost');
        const status = await new Promise((resolve, reject) => {
          const req = request({ host: address, family, port, path: '/api/health', timeout: 5_000 }, (res) => { res.resume(); resolve(res.statusCode); });
          req.on('timeout', () => req.destroy(new Error('GET /api/health via localhost timed out')));
          req.on('error', reject);
          req.end();
        });
        assert.equal(status, 200);
      } finally {
        await stop();
      }
    });
    await t.test(`${template}: HOST=0.0.0.0`, { skip: process.platform === 'win32' && 'binding every interface can raise a firewall prompt' }, async () => {
      const projectDir = await scaffold(t, { template });
      const { port, stop, log } = await bootServer(t, projectDir, { HOST: '0.0.0.0' });
      try {
        assert.match(log(), new RegExp(`running at http://127\\.0\\.0\\.1:${port}`));
        // bootServer returns on the "running at" line; the network lines and
        // the warning are later writes that can land in a later chunk (macOS).
        const warning = /HOST=0\.0\.0\.0: reachable beyond this machine/;
        for (const until = Date.now() + 5_000; !warning.test(log()) && Date.now() < until;) await new Promise((r) => setTimeout(r, 50));
        assert.match(log(), warning);
        const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(5_000) });
        assert.equal(res.status, 200);
      } finally {
        await stop();
      }
    });
  }
});

// #96: a HOST that cannot be bound (some environments export HOST for
// unrelated reasons) names the variable instead of a bare resolver error.
test('a HOST that cannot be bound is named in the startup error', async (t) => {
  for (const template of ['web', 'api']) {
    const projectDir = await scaffold(t, { template });
    const env = { ...process.env, PORT: '0', HOST: 'no-such-host.invalid' };
    const result = spawnSync(process.execPath, ['server.mjs'], { cwd: projectDir, env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 1, `${template}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /Cannot listen on HOST=no-such-host\.invalid \((?:ENOTFOUND|EAI_AGAIN)\)/);
  }
});

// #96: HOST is for `npm start`. check's tests and boot probe ask 127.0.0.1,
// so a HOST left in the shell (here an address no machine owns) must not
// reach them — it would fail the boot, or every server a test starts.
test('check ignores a HOST meant for npm start', async (t) => {
  const projectDir = await scaffold(t, { feature: 'auth-local' });
  const { stdout } = await i2p(['check'], { cwd: projectDir, env: { ...process.env, HOST: '203.0.113.1' } });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
});

// Review of #96 (CodeRabbit): HOST is read only when server.mjs runs as
// `npm start`. start() called from a test binds loopback, so the generated
// suites, run directly with a HOST left in the shell, still reach the
// servers they fetch from 127.0.0.1 (here an address no machine owns).
test('generated suites run directly ignore a HOST meant for npm start', async (t) => {
  for (const template of ['web', 'api']) {
    const projectDir = await scaffold(t, { template, feature: 'auth-local' });
    const files = (await readdir(join(projectDir, 'tests'))).filter((f) => f.endsWith('.test.mjs')).map((f) => `tests/${f}`);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'NODE_TEST_CONTEXT' && k !== 'I2P_DATA_DIR'));
    env.HOST = '203.0.113.1';
    await run(process.execPath, ['--test', ...files], { cwd: projectDir, env, timeout: 120_000 });
  }
});

// #101: rawBody must be the exact request bytes on every body method (HMAC
// webhook pattern), and an HTML form POST (urlencoded) must reach the handler
// parsed — not die as "invalid JSON body". Both templates, both content types.
const BODY_ECHO_ROUTE = [
  "import { createHmac } from 'node:crypto';",
  '',
  'export default {',
  "  path: '/api/bodyecho',",
  '  methods: {',
  '    POST: async ({ body, rawBody }) => [200, {',
  '      body,',
  '      bytes: rawBody.length,',
  "      hmac: createHmac('sha256', 'k3y').update(rawBody).digest('hex'),",
  '    }],',
  '  },',
  '};',
  '',
].join('\n');

const BODY_TESTS = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { createHmac } from 'node:crypto';",
  "import { start } from '../server.mjs';",
  '',
  "test('urlencoded form POST parses into ctx.body; rawBody carries the exact bytes', async () => {",
  '  const app = await start(0);',
  '  try {',
  // '+' decodes to a space — this is the parse, not a byte passthrough
  "    const form = 'title=hello+world&count=2';",
  '    const res = await fetch(`http://127.0.0.1:${app.port}/api/bodyecho`, {',
  "      method: 'POST',",
  "      headers: { 'content-type': 'application/x-www-form-urlencoded' },",
  '      body: form,',
  '    });',
  '    assert.equal(res.status, 200);',
  '    const { body, bytes, hmac } = await res.json();',
  "    assert.equal(body.title, 'hello world');",
  "    assert.equal(body.count, '2'); // form values arrive as strings",
  '    assert.equal(bytes, form.length);',
  "    assert.equal(hmac, createHmac('sha256', 'k3y').update(Buffer.from(form)).digest('hex'));",
  '  } finally {',
  '    await app.close();',
  '  }',
  '});',
  '',
  "test('JSON POST still parses; rawBody enables the HMAC webhook check', async () => {",
  '  const app = await start(0);',
  '  try {',
  "    const json = '{\"event\":\"push\",\"size\":7}';",
  '    const res = await fetch(`http://127.0.0.1:${app.port}/api/bodyecho`, {',
  "      method: 'POST',",
  "      headers: { 'content-type': 'application/json' },",
  '      body: json,',
  '    });',
  '    assert.equal(res.status, 200);',
  '    const { body, bytes, hmac } = await res.json();',
  '    assert.deepEqual(body, { event: "push", size: 7 });',
  '    assert.equal(bytes, json.length);',
  "    assert.equal(hmac, createHmac('sha256', 'k3y').update(Buffer.from(json)).digest('hex'));",
  '  } finally {',
  '    await app.close();',
  '  }',
  '});',
  '',
  "test('empty-body POST keeps rawBody at zero bytes and body undefined', async () => {",
  '  const app = await start(0);',
  '  try {',
  '    const res = await fetch(`http://127.0.0.1:${app.port}/api/bodyecho`, {',
  "      method: 'POST',",
  "      headers: { 'content-type': 'application/json' },",
  '    });',
  '    assert.equal(res.status, 200);',
  '    const { body, bytes } = await res.json();',
  '    assert.equal(body, undefined);',
  '    assert.equal(bytes, 0);',
  '  } finally {',
  '    await app.close();',
  '  }',
  '});',
  '',
  "test('an explicitly-labelled non-JSON body stays raw-only instead of 400ing as invalid JSON', async () => {",
  '  const app = await start(0);',
  '  try {',
  "    const xml = '<note><to>you</to></note>';",
  '    const res = await fetch(`http://127.0.0.1:${app.port}/api/bodyecho`, {',
  "      method: 'POST',",
  "      headers: { 'content-type': 'text/xml' },",
  '      body: xml,',
  '    });',
  '    assert.equal(res.status, 200);',
  '    const { body, bytes, hmac } = await res.json();',
  '    assert.equal(body, undefined); // never JSON-guessed',
  '    assert.equal(bytes, xml.length);',
  "    assert.equal(hmac, createHmac('sha256', 'k3y').update(Buffer.from(xml)).digest('hex'));",
  '  } finally {',
  '    await app.close();',
  '  }',
  '});',
  '',
].join('\n');

for (const template of ['web', 'api']) {
  test(`${template}: urlencoded form POST reaches the handler and rawBody is always the exact bytes`, { timeout: 180_000 }, async (t) => {
    const projectDir = await scaffold(t, { template });
    await mkdir(join(projectDir, 'routes'), { recursive: true });
    await writeFile(join(projectDir, 'routes', 'bodyecho.mjs'), BODY_ECHO_ROUTE);
    await writeFile(join(projectDir, 'tests', 'body.test.mjs'), BODY_TESTS);
    const { stdout } = await i2p(['check'], { cwd: projectDir });
    assert.match(stdout, /PASS \(3\/3 passed\)/);
    assert.match(stdout, /7 tests passed/); // 3 template + 4 body tests
  });
}

// #58.1: >10MB bodies used to get a TCP reset (curl exit 56, no status at
// all) because readRawBody destroyed the socket before any response. The
// server must answer 413 first and stay alive. Both server templates carry
// identical body-handling code — drive both.
test('oversize request bodies get a 413 response, not a connection reset', async (t) => {
  for (const template of ['web', 'api']) {
    await t.test(template, async () => {
      const projectDir = await scaffold(t, { template });
      await mkdir(join(projectDir, 'routes'), { recursive: true });
      await writeFile(join(projectDir, 'routes', 'big.mjs'),
        "export default {\n  path: '/api/big',\n  methods: { POST: async () => [200, { ok: true }] },\n};\n");
      const { port, stop } = await bootServer(t, projectDir);
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/big`, {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream' },
          body: Buffer.alloc(11 * 1024 * 1024, 1), // over readRawBody's 10MB limit
          signal: AbortSignal.timeout(10_000),
        });
        assert.equal(res.status, 413);
        // the server survives the oversized upload
        const health = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(5_000) });
        assert.equal(health.status, 200);
      } finally {
        await stop();
      }
    });
  }
});

// #58.4/#58.5: contract-violating handler returns and non-standard statuses
// must degrade to clean 500s ("handler returned an invalid result" / clamp),
// never leak parser plumbing ("result is not iterable", "Invalid status
// code: b"), and never crash the server process.
// code: b"), and never crash the server process. Both server templates carry
// identical dispatch code — drive both.
test('contract-violating handler returns get clean 500s; [200] sends null; server survives', async (t) => {
  for (const template of ['web', 'api']) {
    await t.test(template, async () => {
      const projectDir = await scaffold(t, { template });
      await mkdir(join(projectDir, 'routes'), { recursive: true });
      await writeFile(join(projectDir, 'routes', 'junk.mjs'),
        "export default {\n" +
        "  path: '/api/junk',\n" +
        '  methods: {\n' +
        '    GET: async (ctx) => {\n' +
        "      const kind = ctx.url.searchParams.get('kind');\n" +
        "      if (kind === 'string') return 'not an array';\n" +
        "      if (kind === 'undef') return undefined;\n" +
        "      if (kind === 'weird') return [999, 'x'];\n" +
        '      return [200];\n' +
        '    },\n' +
        '  },\n' +
        '};\n');
      const { port, stop } = await bootServer(t, projectDir);
      try {
        for (const kind of ['string', 'undef', 'weird']) {
          const res = await fetch(`http://127.0.0.1:${port}/api/junk?kind=${kind}`, { signal: AbortSignal.timeout(5_000) });
          assert.equal(res.status, 500, `${kind} must be a 500`);
          const body = await res.json();
          if (kind === 'weird') {
            assert.equal(body, 'x'); // 999 clamps to 500; the payload still goes out verbatim
          } else {
            assert.match(String(body.error), /invalid result/); // no "not iterable" internals
          }
        }
        const noPayload = await fetch(`http://127.0.0.1:${port}/api/junk`, { signal: AbortSignal.timeout(5_000) });
        assert.equal(noPayload.status, 200); // [200] with no payload: "null", not a TypeError
        assert.equal(await noPayload.text(), 'null');
        const health = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(5_000) });
        assert.equal(health.status, 200);
      } finally {
        await stop();
      }
    });
  }
});

// Regression for #16: auth-local persists data/users.json in the project dir,
// so a fixed test username 409s on the SECOND check. The template now
// registers a unique user per run — re-checking the same project must pass.
test('add auth-local passes check twice in a row (re-check loop)', async (t) => {
  const projectDir = await scaffold(t, { feature: 'auth-local' });
  const first = await i2p(['check'], { cwd: projectDir });
  assert.match(first.stdout, /PASS \(3\/3 passed\)/);
  const second = await i2p(['check'], { cwd: projectDir });
  assert.match(second.stdout, /PASS \(3\/3 passed\)/);
  assert.match(second.stdout, /16 tests passed/); // 3 web + 13 auth
});

// HMAC key '' is public. An empty or whitespace-only data/.auth-secret used
// to be trimmed to that key, so a cookie forged with it was accepted. Each
// case boots its own server: the secret is cached in the process that read it.
const EMPTY_SECRET_ERROR = 'data/.auth-secret is empty — put a secret in it, or delete it so a new one is generated (an empty secret signs sessions with a publicly known key)';

function cookieForgedWithEmptyKey() {
  const body = Buffer.from(JSON.stringify({ u: 'forged', exp: Date.now() + 60 * 60 * 1000 })).toString('base64url');
  const mac = createHmac('sha256', '').update(body).digest('base64url');
  return `i2p_session=${body}.${mac}`;
}

async function expectForgedCookieRefused(t, contents) {
  const projectDir = await scaffold(t, { feature: 'auth-local' });
  await mkdir(join(projectDir, 'data'), { recursive: true });
  const secretPath = join(projectDir, 'data', '.auth-secret');
  await writeFile(secretPath, contents);
  const { port, stop } = await bootServer(t, projectDir);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/auth/me`, {
      headers: { cookie: cookieForgedWithEmptyKey() },
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(res.status, 500);
    assert.equal((await res.json()).error, EMPTY_SECRET_ERROR);
    assert.equal(await readFile(secretPath, 'utf8'), contents); // not overwritten with a generated key
  } finally {
    await stop();
  }
}

test('empty auth-secret plus a forged cookie is a 500', async (t) => {
  await expectForgedCookieRefused(t, '');
});

test('whitespace-only auth-secret plus a forged cookie is a 500', async (t) => {
  await expectForgedCookieRefused(t, ' \t\r\n');
});

test('absent auth-secret is created as one newline-terminated line and leaves no temp file', async (t) => {
  const projectDir = await scaffold(t, { feature: 'auth-local' });
  const { port, stop } = await bootServer(t, projectDir);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/auth/me`, {
      headers: { cookie: cookieForgedWithEmptyKey() },
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(res.status, 401); // a real key was created, so the forged cookie is refused
    const text = await readFile(join(projectDir, 'data', '.auth-secret'), 'utf8');
    assert.match(text, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\n$/);
    const leftovers = (await readdir(join(projectDir, 'data'))).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);
  } finally {
    await stop();
  }
});

// #97: the generated tests run in the USER'S project, next to a dev server
// that may be serving the same data/. check points every store at a
// throwaway directory (I2P_DATA_DIR) for its tests and boot, so a run neither
// creates data/, nor leaves test accounts and jobs in it, nor rewrites the
// key and stores a running `npm start` is reading.
test('check never writes the live data/ directory', async (t) => {
  const projectDir = await scaffold(t, { feature: 'auth-local' });
  await i2p(['add', 'api-crud', '--resource', 'rooms'], { cwd: projectDir });
  await i2p(['add', 'worker-jobs'], { cwd: projectDir });
  const dataDir = join(projectDir, 'data');
  // A failed check rejects with only "Command failed"; the verdict naming
  // the failing step is on its stdout.
  const check = () => i2p(['check'], { cwd: projectDir }).catch((err) => {
    throw new Error(`check failed:\n${err.stdout ?? ''}${err.stderr ?? ''}`);
  });

  const first = await check();
  assert.match(first.stdout, /PASS \(3\/3 passed\)/);
  assert.ok(!existsSync(dataDir), 'check created data/ in the project');

  // A demo's live state: a key, an account, a record. A time no run could
  // produce: if a file is emptied and restored, its mtime moves even though
  // its bytes come back.
  await mkdir(dataDir);
  const live = {
    '.auth-secret': '11111111-2222-3333-4444-555555555555\n',
    'users.json': '[]\n',
    'rooms.json': '[{"id":"live-1","name":"Demo room"}]\n',
  };
  const old = new Date('2020-01-01T00:00:00Z');
  for (const [name, text] of Object.entries(live)) {
    await writeFile(join(dataDir, name), text);
    await utimes(join(dataDir, name), old, old);
  }
  const second = await check();
  assert.match(second.stdout, /PASS \(3\/3 passed\)/);
  assert.deepEqual((await readdir(dataDir)).sort(), Object.keys(live).sort());
  for (const [name, text] of Object.entries(live)) {
    assert.equal(await readFile(join(dataDir, name), 'utf8'), text, `data/${name} changed during check`);
    assert.ok((await stat(join(dataDir, name))).mtimeMs < Date.now() - 24 * 60 * 60_000, `data/${name} was rewritten during check`);
  }
});

// Review of Loop F3 (CodeRabbit), kept under #97: check isolates the stores,
// but a bare `npm test` / `node --test` still runs the generated suite
// against the live data/. A test that empties data/.auth-secret and puts it
// back in `finally` leaves the key empty whenever the run is killed in
// between, so the generated tests must leave the key alone.
test('auth-local generated tests, run bare, never rewrite data/.auth-secret', async (t) => {
  const projectDir = await scaffold(t, { feature: 'auth-local' });
  await mkdir(join(projectDir, 'data'));
  const secretPath = join(projectDir, 'data', '.auth-secret');
  const secret = '11111111-2222-3333-4444-555555555555\n';
  await writeFile(secretPath, secret);
  // A time no run could produce: if the file is emptied and restored, its
  // mtime moves even though its bytes come back.
  const old = new Date('2020-01-01T00:00:00Z');
  await utimes(secretPath, old, old);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'NODE_TEST_CONTEXT' && k !== 'I2P_DATA_DIR' && k !== 'HOST'));
  await run(process.execPath, ['--test', join('tests', 'auth.test.mjs')], { cwd: projectDir, env, timeout: 120_000 });
  assert.equal(await readFile(secretPath, 'utf8'), secret);
  assert.ok((await stat(secretPath)).mtimeMs < Date.now() - 24 * 60 * 60_000, 'data/.auth-secret was rewritten by the generated tests');
});

// REGRESSION: login of an unknown username used to skip scrypt, so it answered
// ~30× faster than a wrong password and revealed which names were registered.
// Both samples run the same scrypt and load slows both, so this is a lower
// bound on the unknown path RELATIVE to the known path, never an upper bound
// on wall time (the total-wall assertion removed from this suite was the
// opposite kind). The scaffold's own suite must not measure time.
test('auth-local login: an unknown username is not answered faster than a wrong password', async (t) => {
  const projectDir = await scaffold(t, { feature: 'auth-local' });
  const { port, stop } = await bootServer(t, projectDir);
  const root = `http://127.0.0.1:${port}`;
  const headers = { 'content-type': 'application/json' };
  const username = `alice_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const unknownBody = { username: 'no-such-user', password: 'wrong password!' };
  const knownWrongBody = { username, password: 'wrong password!' };
  // From before fetch to after the body is read, in this process.
  const timedLogin = async (body) => {
    const started = performance.now();
    const res = await fetch(`${root}/api/auth/login`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    await res.text();
    return { ms: performance.now() - started, status: res.status };
  };
  const median = (samples) => {
    const sorted = [...samples].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  };
  try {
    const register = await fetch(`${root}/api/auth/register`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ username, password: 'correct horse battery' }),
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(register.status, 201);
    await timedLogin(unknownBody); // warm-up, discarded
    await timedLogin(knownWrongBody);
    const unknownTimes = [];
    const knownTimes = [];
    for (let i = 0; i < 7; i++) {
      const unknown = await timedLogin(unknownBody);
      const known = await timedLogin(knownWrongBody);
      assert.equal(unknown.status, 401);
      assert.equal(known.status, 401);
      unknownTimes.push(unknown.ms);
      knownTimes.push(known.ms);
    }
    const u = median(unknownTimes);
    const k = median(knownTimes);
    assert.ok(u >= k / 4, `unknown username answered in ${u}ms, a wrong password in ${k}ms — the unknown-username path skips the hash`);
  } finally {
    await stop();
  }
});

// Pins #19's composition story: stacking several features (auth + two CRUD
// resources + rate-limit) on one scaffold must stay green out of the box.
test('stacking multiple features keeps the project green', async (t) => {
  const projectDir = await scaffold(t, {});
  await i2p(['add', 'auth-local'], { cwd: projectDir });
  await i2p(['add', 'api-crud', '--resource', 'posts'], { cwd: projectDir });
  await i2p(['add', 'api-crud', '--resource', 'comments'], { cwd: projectDir });
  await i2p(['add', 'rate-limit'], { cwd: projectDir });
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /29 tests passed/); // 3 web + 13 auth + 5+5 crud (posts, comments) + 3 rate-limit
});

// Executes the SKILL.md "Composing features" worked example literally:
// requireAuth-wrapped POST + author stamp + session-bootstrapped tests. If
// the documented steps drift from what the templates generate, this goes red.
test('documented auth x crud composition works end to end', async (t) => {
  const projectDir = await scaffold(t, {});
  await i2p(['add', 'auth-local'], { cwd: projectDir });
  await i2p(['add', 'api-crud', '--resource', 'posts'], { cwd: projectDir });

  // Step 1-2 of the docs: wrap the generated POST with requireAuth + stamp author.
  const routePath = join(projectDir, 'routes', 'posts.mjs');
  let route = await readFile(routePath, 'utf8');
  // Assert every replacement anchor up front — a replace that silently no-ops
  // makes this test debug the composed app's behavior instead of naming the
  // template drift (#119 CI round 1: the create line moved to ...fields after
  // the updatedAt strip, the stamp replace no-opped, and only the composed
  // project's own protected-posts test went red).
  assert.match(route, /import \{ randomUUID \} from 'node:crypto';/);
  assert.match(route, /POST: async \(\{ body \}\) => \{/);
  assert.match(route, /const \{ updatedAt, \.\.\.fields \} = body;/);
  assert.match(route, /const item = \{ \.\.\.fields, id: randomUUID\(\), createdAt: new Date\(\)\.toISOString\(\) \};/);
  assert.match(route, /return \[201, item\];\r?\n      \},/);
  route = route
    .replace(
      "import { randomUUID } from 'node:crypto';",
      "import { randomUUID } from 'node:crypto';\nimport { requireAuth } from './auth.mjs';",
    )
    .replace('POST: async ({ body }) => {', 'POST: requireAuth(async ({ body, user }) => {')
    .replace(
      'const item = { ...fields, id: randomUUID(), createdAt: new Date().toISOString() };',
      'const item = { ...fields, id: randomUUID(), createdAt: new Date().toISOString(), author: user.username };',
    )
    .replace(/return \[201, item\];\r?\n      \},/, 'return [201, item];\n      }),');
  await writeFile(routePath, route);

  // Step 3 of the docs: session-bootstrap BOTH generated POSTs. The embedded
  // file is the documented session pattern verbatim (\${ escapes the outer
  // template literal; the generated file keeps its own interpolation).
  await writeFile(
    join(projectDir, 'tests', 'posts.test.mjs'),
    `import test from 'node:test';
import assert from 'node:assert/strict';
import { start } from '../server.mjs';

const JSON_HEADERS = { 'content-type': 'application/json' };
async function session(root) {
  const username = \`author_\${Date.now().toString(36)}\${Math.random().toString(36).slice(2, 7)}\`;
  await fetch(\`\${root}/api/auth/register\`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ username, password: 'correct horse battery' }) });
  const login = await fetch(\`\${root}/api/auth/login\`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ username, password: 'correct horse battery' }) });
  return { cookie: login.headers.get('set-cookie').split(';')[0], username };
}

test('protected posts: anon 401, authed 201 + author stamp', async () => {
  const app = await start(0);
  const root = \`http://127.0.0.1:\${app.port}\`;
  const base = \`\${root}/api/posts\`;
  try {
    const { cookie, username } = await session(root);
    const anon = await fetch(base, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ title: 'anon' }) });
    assert.equal(anon.status, 401);
    const created = await fetch(base, { method: 'POST', headers: { ...JSON_HEADERS, cookie }, body: JSON.stringify({ title: 'first' }) });
    assert.equal(created.status, 201);
    assert.equal((await created.json()).author, username);
  } finally { await app.close(); }
});

test('protected posts: non-object body still 400 with a session', async () => {
  const app = await start(0);
  const root = \`http://127.0.0.1:\${app.port}\`;
  try {
    const { cookie } = await session(root);
    const res = await fetch(\`\${root}/api/posts\`, { method: 'POST', headers: { ...JSON_HEADERS, cookie }, body: JSON.stringify(['nope']) });
    assert.equal(res.status, 400);
  } finally { await app.close(); }
});
`,
  );

  const first = await i2p(['check'], { cwd: projectDir });
  assert.match(first.stdout, /PASS \(3\/3 passed\)/);
  assert.match(first.stdout, /18 tests passed/); // 3 web + 13 auth + 2 protected posts
  // The unique-username pattern must also survive a re-check (data persists).
  const second = await i2p(['check'], { cwd: projectDir });
  assert.match(second.stdout, /PASS \(3\/3 passed\)/);
});

test('add upload keeps the web project green', async (t) => {
  const projectDir = await scaffold(t, { feature: 'upload' });
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /6 tests passed/); // 3 web + 3 upload (roundtrip, inert html/svg, validation)
});

test('add rate-limit keeps the web project green', async (t) => {
  const projectDir = await scaffold(t, { feature: 'rate-limit' });
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /6 tests passed/); // 3 web + 3 rate-limit (headers, keys, budget independence)
});

// #106.4: whichever order the two features are added in, `add` must say that
// auth-local's login is not rate-limited by default and where the wrapper
// belongs — on the add that completes the pair, never the first one.
test('add names the login rate-limit wrapper when auth-local meets rate-limit, both add orders', async (t) => {
  const note = /note: auth-local \+ rate-limit — wrap POST \/api\/auth\/login and POST \/api\/auth\/register with rateLimit\(\) \(login is not rate-limited by default\)/;
  for (const order of [['auth-local', 'rate-limit'], ['rate-limit', 'auth-local']]) {
    const projectDir = await scaffold(t, {});
    const outs = [];
    for (const feature of order) {
      const { stdout } = await i2p(['add', feature], { cwd: projectDir });
      outs.push(stdout);
    }
    assert.doesNotMatch(outs[0], note, `first add (${order[0]}) must stay silent`);
    assert.match(outs[1], note, `second add (${order[1]}) must name the wrapper`);
  }
});

test('add cors keeps the web project green', async (t) => {
  const projectDir = await scaffold(t, { feature: 'cors' });
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /9 tests passed/); // 3 web + 6 cors
});

// REGRESSION: cors({ credentials: true }) with the default origin '*' used to
// import cleanly, so check PASSed while browsers rejected the header pair.
// The wrapper throws at call time, so the route fails at import and the
// syntax step names the file.
test('cors credentials with wildcard origin fails check at import', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, { feature: 'cors' });
  await writeFile(join(projectDir, 'routes', 'creds.mjs'), [
    "import { cors } from './cors.mjs';",
    'cors({ credentials: true });',
    'export default {',
    "  path: '/api/open',",
    '  methods: { GET: async () => [200, { ok: true }] },',
    '};',
    '',
  ].join('\n'));
  const report = await checkJson(projectDir);
  assert.equal(report.status, 'FAIL');
  const syntax = stepNamed(report, 'syntax');
  assert.equal(syntax.status, 'fail');
  assert.equal(syntax.detail, 'route contract: routes/creds.mjs');
  assert.deepEqual(syntax.notes, [
    'routes/creds.mjs: import failed: cors({ credentials: true }) needs an explicit origin — browsers reject "*" together with access-control-allow-credentials',
  ]);
  assert.equal(stepNamed(report, 'tests').status, 'skip');
  assert.equal(stepNamed(report, 'boot').status, 'skip');
});

test('add sse keeps the web project green', async (t) => {
  const projectDir = await scaffold(t, { feature: 'sse' });
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /4 tests passed/); // 3 web + 1 sse stream
});

test('add sse keeps the api project green', async (t) => {
  const projectDir = await scaffold(t, { template: 'api', feature: 'sse' });
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /4 tests passed/); // 3 api + 1 sse stream
});

test('add worker-jobs keeps the web project green', async (t) => {
  const projectDir = await scaffold(t, { feature: 'worker-jobs' });
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /7 tests passed/); // 3 web + 4 job queue
});

test('add worker-jobs keeps the api project green', async (t) => {
  const projectDir = await scaffold(t, { template: 'api', feature: 'worker-jobs' });
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /7 tests passed/); // 3 api + 4 job queue
});

// Pins the streaming-contract guard from the non-streaming side: a handler
// that returns nothing (and never wrote to res) must land as a clean 500 —
// not a crash, not a hang. The streaming side is the sse feature test above.
test('handler returning nothing yields a clean 500 (stream contract)', async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'), { recursive: true });
  await writeFile(
    join(projectDir, 'routes', 'broken.mjs'),
    `export default [
  { path: "/api/broken", methods: { GET: async () => {} } },
  {
    path: "/api/throw-after-headers",
    methods: {
      // streaming shape: headers sent, then the handler blows up — the
      // outer catch must kill the socket, NOT call sendJson (which would
      // throw ERR_HTTP_HEADERS_SENT inside the catch and crash the server)
      GET: async ({ res }) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("event: boom\\n\\n");
        throw new Error("mid-stream failure");
      },
    },
  },
];
`,
  );
  await writeFile(
    join(projectDir, 'tests', 'broken.test.mjs'),
    `import test from 'node:test';
import assert from 'node:assert/strict';
import { start } from '../server.mjs';

test('GET /api/broken -> 500 JSON error, server stays up', async () => {
  const app = await start(0);
  try {
    const res = await fetch(\`http://127.0.0.1:\${app.port}/api/broken\`);
    assert.equal(res.status, 500);
    assert.ok((await res.json()).error);
    const health = await fetch(\`http://127.0.0.1:\${app.port}/api/health\`);
    assert.equal(health.status, 200);
  } finally { await app.close(); }
});

test('handler throwing AFTER headers: connection breaks, server survives', async () => {
  const app = await start(0);
  const root = \`http://127.0.0.1:\${app.port}\`;
  try {
    // Race-tolerant: headers may reach the client before the server kills
    // the socket — either the fetch itself rejects, or the body read does.
    const res = await fetch(\`\${root}/api/throw-after-headers\`).catch(() => null);
    if (res) await assert.rejects(res.text(), /terminated|abort|socket|fetch failed/i);
    const health = await fetch(\`\${root}/api/health\`);
    assert.equal(health.status, 200);
  } finally { await app.close(); }
});
`,
  );
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /5 tests passed/); // 3 web + both embedded contract tests
});

// #20: the rate-limit/cors add summaries must tell the agent the demo route
// is disposable — otherwise /api/ping clutter stays on the real API surface.
test('demo-route features warn that their demo route is disposable', async (t) => {
  const projectDir = await scaffold(t, {});
  const rl = await i2p(['add', 'rate-limit'], { cwd: projectDir });
  assert.match(rl.stdout, /demo route: delete GET \/api\/ping from routes\/ratelimit\.mjs/);
  const cors = await i2p(['add', 'cors'], { cwd: projectDir });
  assert.match(cors.stdout, /demo route: delete GET \/api\/cors-ping from routes\/cors\.mjs/);
});

test('scaffolds the api template and passes check', async (t) => {
  const projectDir = await scaffold(t, { template: 'api' });
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
});

test('scaffolds the cli template and passes check', async (t) => {
  const projectDir = await scaffold(t, { template: 'cli' });
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(2\/3 passed\)/);
  assert.match(stdout, /no server\.mjs/);
});

test('scaffolds the worker template and passes check', async (t) => {
  const projectDir = await scaffold(t, { template: 'worker' });
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(2\/3 passed\)/);
  assert.match(stdout, /3 tests passed/);
  assert.match(stdout, /no server\.mjs/);
});

test('scaffolds the library template and passes check with an import smoke test', async (t) => {
  const projectDir = await scaffold(t, { template: 'library', name: 'My Lib', idea: 'state helpers' });
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /boot\s+PASS/);
  assert.match(stdout, /index\.mjs loads/);
  assert.match(stdout, /createStore, memoAsync/);
  // fresh scaffold matches the engine version — no drift note expected
  assert.doesNotMatch(stdout, /note\s+scaffolded by/);
});

test('check reports scaffold/engine version drift without failing', async (t) => {
  const projectDir = await scaffold(t, {});
  const markerPath = join(projectDir, '.idea2prototype.json');
  const marker = JSON.parse(await readFile(markerPath, 'utf8'));
  marker.version = '0.0.1';
  await writeFile(markerPath, JSON.stringify(marker));
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /scaffolded by v0\.0\.1, engine v/);
  const json = JSON.parse((await i2p(['check', '--json'], { cwd: projectDir })).stdout);
  assert.equal(json.scaffoldVersion, '0.0.1');
});

test('map lists code files with LOC and exports', async (t) => {
  const projectDir = await scaffold(t, { feature: 'api-crud', resource: 'todos' });
  const { stdout } = await i2p(['map'], { cwd: projectDir });
  assert.match(stdout, /map — 5 code files/);
  assert.match(stdout, /server\.mjs.*→.*start/);
  assert.match(stdout, /routes\/todos\.mjs.*→.*default/);
});

test('check fails cleanly on a syntax error', async (t) => {
  const projectDir = await scaffold(t, {});
  await writeFile(join(projectDir, 'broken.mjs'), 'syntax error here({\n');
  await assert.rejects(
    i2p(['check'], { cwd: projectDir }),
    (err) => {
      assert.match(err.stdout, /FAIL/);
      assert.match(err.stdout, /syntax\s+FAIL/);
      return true;
    },
  );
});

// #103: a FAIL verdict used to name only the file (syntax) or the test name
// (tests) — the agent had to re-run node --check or the suite itself to see
// the actual error. Both notes now carry the first line of the message, in
// the text output and in the --json step notes alike.
test('syntax FAIL notes carry the actual SyntaxError message', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'));
  await writeFile(join(projectDir, 'routes', 'broken.mjs'), 'const broken = ({\n');
  await writeFile(join(projectDir, 'public', 'alsobroken.js'), 'const broken = ({\n');
  const report = await checkJson(projectDir);
  const syntax = stepNamed(report, 'syntax');
  assert.equal(syntax.status, 'fail');
  const server = syntax.notes.find((n) => /broken\.mjs/.test(n));
  assert.ok(server, `notes: ${JSON.stringify(syntax.notes)}`);
  assert.match(server, /broken\.mjs:\d+ — SyntaxError: Unexpected end of input/);
  const front = syntax.notes.find((n) => /alsobroken\.js/.test(n));
  assert.ok(front, `notes: ${JSON.stringify(syntax.notes)}`);
  assert.match(front, /does not parse as ESM or classic script — SyntaxError: Unexpected end of input/);
});

// #103 review round 2: a file without a trailing newline makes node --check
// print the SOURCE line before the diagnostic — a routes file holding just
// `TypeError(` made the old word-boundary match pick that source line as the
// reason. Real diagnostics carry `Name: message`, so requiring the colon keeps
// the diagnostic the only match.
test('a syntax note picks the diagnostic over a printed source line', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'));
  // No trailing newline on purpose — it is what makes node print the line.
  await writeFile(join(projectDir, 'routes', 'typo.mjs'), 'TypeError(');
  const report = await checkJson(projectDir);
  const syntax = stepNamed(report, 'syntax');
  assert.equal(syntax.status, 'fail');
  const note = syntax.notes.find((n) => /typo\.mjs/.test(n));
  assert.ok(note, `notes: ${JSON.stringify(syntax.notes)}`);
  assert.match(note, /typo\.mjs:\d+ — SyntaxError: Unexpected end of input/);
  assert.doesNotMatch(note, /TypeError\(/);
});

// #103 review round 2: the web template loads app.js as type="module"
// (templates/web/public/index.html), so the module parse's reason is the
// operative one — but the note named only the classic-script `Cannot use
// import statement outside a module` and dropped the module's `Unexpected end
// of input`. Both are kept, module reason first.
test('frontend notes keep the module reason when both grammars fail', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await writeFile(
    join(projectDir, 'public', 'app.js'),
    'import x from "./x.js";\nconst broken = ({',
  );
  const report = await checkJson(projectDir);
  const syntax = stepNamed(report, 'syntax');
  assert.equal(syntax.status, 'fail');
  const note = syntax.notes.find((n) => /app\.js/.test(n));
  assert.ok(note, `notes: ${JSON.stringify(syntax.notes)}`);
  assert.match(
    note,
    /app\.js: does not parse as ESM or classic script — SyntaxError: Unexpected end of input — \(as a classic script: SyntaxError: Cannot use import statement outside a module\)/,
  );
});

test('tests FAIL notes carry the first assertion line and thrown error messages', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await writeFile(
    join(projectDir, 'tests', 'broke.test.mjs'),
    [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('web app serves list', async () => {",
      '  assert.equal(200, 401);',
      '});',
      "test('throws plainly', () => {",
      "  throw new Error('user not found');",
      '});',
      '',
    ].join('\n'),
  );
  const report = await checkJson(projectDir);
  const tests = stepNamed(report, 'tests');
  assert.equal(tests.status, 'fail');
  const assertion = tests.notes.find((n) => n.startsWith('web app serves list'));
  assert.ok(assertion, `notes: ${JSON.stringify(tests.notes)}`);
  assert.match(assertion, /web app serves list — Expected values to be strictly equal: 200 !== 401/);
  const thrown = tests.notes.find((n) => n.startsWith('throws plainly'));
  assert.ok(thrown, `notes: ${JSON.stringify(tests.notes)}`);
  assert.match(thrown, /throws plainly — user not found/);
});

// #103 review round 1: Node's TAP writer picks the scalar quote character by
// content — an apostrophe forces "…", both quote kinds force `…` (verified:
// error: "can't find user", error: `can't "open" file`). The extractor read
// only the '…' form, so those messages silently dropped the actual error.
test('tests FAIL notes survive Node\'s double-quoted and backtick TAP scalars', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await writeFile(
    join(projectDir, 'tests', 'quoted.test.mjs'),
    [
      "import { test } from 'node:test';",
      "test('apostrophe case', () => {",
      '  throw new Error("can\'t find user");',
      '});',
      "test('both quotes case', () => {",
      '  throw new Error(`can\'t "open" file`);',
      '});',
      '',
    ].join('\n'),
  );
  const report = await checkJson(projectDir);
  const tests = stepNamed(report, 'tests');
  assert.equal(tests.status, 'fail');
  const apostrophe = tests.notes.find((n) => n.startsWith('apostrophe case'));
  assert.ok(apostrophe, `notes: ${JSON.stringify(tests.notes)}`);
  assert.match(apostrophe, /apostrophe case — can't find user/);
  const both = tests.notes.find((n) => n.startsWith('both quotes case'));
  assert.ok(both, `notes: ${JSON.stringify(tests.notes)}`);
  assert.match(both, /both quotes case — can't "open" file/);
});

// #103 review round 2: U+2028/U+2029 are line terminators in JS's grammar but
// Node's TAP writer keeps them raw inside the quoted scalar — where `.` never
// matches them, so the capture never reached the closing quote and the message
// silently vanished. The capture takes every char except the real newlines,
// and the single-line note renders the separators as plain spaces.
test('tests FAIL notes keep messages holding Unicode line separators', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await writeFile(
    join(projectDir, 'tests', 'separator.test.mjs'),
    [
      "import { test } from 'node:test';",
      "test('separator case', () => {",
      "  throw new Error('x\\u2028y');",
      '});',
      '',
    ].join('\n'),
  );
  const report = await checkJson(projectDir);
  const tests = stepNamed(report, 'tests');
  assert.equal(tests.status, 'fail');
  const note = tests.notes.find((n) => n.startsWith('separator case'));
  assert.ok(note, `notes: ${JSON.stringify(tests.notes)}`);
  assert.equal(note, 'separator case — x y');
});

// #103 review round 1: a location long enough to fill the 200-char note cap
// ate the appended reason entirely (a 215-char path left a location-only
// note with the SyntaxError gone). The head is clipped so the reason survives.
test('a location past the note cap still carries the error reason', { timeout: 180_000 }, async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'i2p-long-'));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  // Deepen with 40-char segments until the file path passes the 200-char note
  // cap, staying clear of Windows' ~260-char path ceiling.
  let deep = base;
  while (join(deep, 'server.mjs').length < 210) {
    if (join(join(deep, 'd'.repeat(40)), 'server.mjs').length > 245) break;
    deep = join(deep, 'd'.repeat(40));
  }
  assert.ok(join(deep, 'server.mjs').length >= 190, `tmpdir too long to build a deep path (${deep.length})`);
  await mkdir(deep, { recursive: true });
  await writeFile(join(deep, 'server.mjs'), 'const broken = ({\n');
  await writeFile(join(deep, 'package.json'), '{"name":"deep","version":"1.0.0"}');
  // verify FAILS this fixture, so the command exits non-zero and promisified
  // execFile rejects — read the report off the rejection like every other
  // failing-verdict test in this file does.
  await assert.rejects(
    i2p(['verify', deep], { cwd: HERE }),
    (err) =>
      /syntax\s+FAIL/.test(err.stdout ?? '') &&
      /— SyntaxError: Unexpected end of input/.test(err.stdout ?? ''),
  );
});

test('verify judges a foreign (non-scaffolded) project from another cwd', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-foreign-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'tests'));
  await writeFile(join(dir, 'math.mjs'), 'export function add(a, b) { return a + b }\n');
  await writeFile(
    join(dir, 'tests', 'math.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../math.mjs';\ntest('add', () => assert.equal(add(2, 3), 5));\n",
  );
  await assert.rejects(
    i2p(['verify', 'definitely-missing-dir'], { cwd: tmpdir() }),
    (err) => /no such directory/.test(err.stderr ?? ''),
  );
  const res = await i2p(['verify', dir], { cwd: HERE });
  assert.match(res.stdout, /PASS/);
  assert.match(res.stdout, /1 tests? passed/);
});

test('verify boots a foreign project that serves only a static root (no /api/health)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-foreign2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'tests'));
  await writeFile(
    join(dir, 'server.mjs'),
    "import { createServer } from 'node:http';\n" +
      'export function start(port = 0) {\n' +
      '  const server = createServer((req, res) => {\n' +
      '    if (req.url === "/api/health") { res.writeHead(404); return res.end(); }\n' +
      '    res.writeHead(200, { "Content-Type": "text/html" }); res.end("<h1>hi</h1>");\n' +
      '  });\n' +
      '  return new Promise((resolve) => server.listen(port, () => resolve({ server, port: server.address().port, close: () => new Promise((r) => server.close(() => r())) })));\n' +
      '}\n',
  );
  await writeFile(join(dir, 'tests', 'smoke.test.mjs'), "import test from 'node:test';\ntest('ok', () => {});\n");
  const { stdout } = await i2p(['verify', dir], { cwd: HERE });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /GET \/api\/health -> 404, GET \/ -> 200/);
});

// Review of #97 (CodeRabbit): the throwaway store is for a scaffold's
// stores. A foreign project keeps the I2P_DATA_DIR its own env configures,
// for its tests and its boot.
test('verify leaves a foreign project\'s own I2P_DATA_DIR alone', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-foreign-data-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configured = join(dir, 'fixtures');
  await mkdir(join(dir, 'tests'));
  await writeFile(
    join(dir, 'server.mjs'),
    "import { createServer } from 'node:http';\n" +
      'export function start(port = 0) {\n' +
      `  if (process.env.I2P_DATA_DIR !== ${JSON.stringify(configured)}) throw new Error('boot saw I2P_DATA_DIR=' + process.env.I2P_DATA_DIR);\n` +
      '  const server = createServer((req, res) => { res.writeHead(200); res.end("ok"); });\n' +
      '  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ server, port: server.address().port, close: () => new Promise((r) => server.close(() => r())) })));\n' +
      '}\n',
  );
  await writeFile(
    join(dir, 'tests', 'env.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n" +
      `test('configured data dir', () => assert.equal(process.env.I2P_DATA_DIR, ${JSON.stringify(configured)}));\n`,
  );
  const { stdout } = await i2p(['verify', dir], { cwd: HERE, env: { ...process.env, I2P_DATA_DIR: configured } });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
});

// #51: verify (judge mode) must judge projects by their REAL tests — Node's
// own conventions (test/ dir, root-level *.test.mjs) — instead of silently
// passing when nothing lives under tests/*.test.mjs. Plus verdict semantics:
// the header names the mode, boot-skip reasons match the actual cause, and
// an empty directory is not a green "project".
const FAILING_TEST = "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('deliberately failing', () => assert.equal(1, 2));\n";

test('verify fails a project whose failing tests live in test/ (singular)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-disc1-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await mkdir(join(dir, 'test'));
  await writeFile(join(dir, 'test', 'fail.test.mjs'), FAILING_TEST);
  await assert.rejects(
    i2p(['verify', dir], { cwd: HERE }),
    (err) => /FAIL/.test(err.stdout ?? '') && /deliberately failing/.test(err.stdout ?? ''),
  );
});

test('verify fails a project whose failing tests are root-level *.test.mjs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-disc2-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await writeFile(join(dir, 'fail.test.mjs'), FAILING_TEST);
  await assert.rejects(
    i2p(['verify', dir], { cwd: HERE }),
    (err) => /FAIL/.test(err.stdout ?? ''),
  );
});

test('verify header names the mode; boot skip names the real cause; empty dir is not a project', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-disc3-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const empty = await mkdtemp(join(tmpdir(), 'i2p-disc4-'));
  t.after(() => rm(empty, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

  // empty dir: FAIL with the project step, header says "verify"
  await assert.rejects(
    i2p(['verify', empty], { cwd: HERE }),
    (err) => /Idea2Prototype verify — FAIL/.test(err.stdout ?? '') && /no Node project found/.test(err.stdout ?? ''),
  );

  // sources but no tests anywhere: tests SKIP with the loud note; boot still
  // RUNS (no tests is not a reason to skip it) and skips only for its own
  // reason — here, no server.mjs. Header still says verify.
  await writeFile(join(dir, 'math.mjs'), "export const add = (a, b) => a + b;\n");
  const res = await i2p(['verify', dir], { cwd: HERE });
  assert.match(res.stdout, /Idea2Prototype verify — PASS \(1\/3 passed\)/);
  assert.match(res.stdout, /tests\s+SKIP\s+no test files found/);
  assert.match(res.stdout, /if your tests live elsewhere, this verdict covers syntax \+ boot only/);
  assert.match(res.stdout, /boot\s+SKIP\s+no server\.mjs/);
});

// Review finding 3: with no tests, boot used to be skipped too — a server
// whose start() throws verified PASS on syntax alone. Boot now runs.
test('verify boots a project with no tests: a crashing start() fails, a healthy one passes', async (t) => {
  const crashing = await mkdtemp(join(tmpdir(), 'i2p-notests1-'));
  t.after(() => rm(crashing, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await writeFile(join(crashing, 'server.mjs'), "export async function start() { throw new Error('boom: db unreachable'); }\n");
  await assert.rejects(
    i2p(['verify', crashing], { cwd: HERE, timeout: 60_000 }),
    (err) => /verify — FAIL/.test(err.stdout ?? '') && /boot\s+FAIL\s+boom: db unreachable/.test(err.stdout ?? ''),
  );

  const healthy = await mkdtemp(join(tmpdir(), 'i2p-notests2-'));
  t.after(() => rm(healthy, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await writeFile(
    join(healthy, 'server.mjs'),
    "import { createServer } from 'node:http';\n" +
      'export function start(port = 0) {\n' +
      '  const server = createServer((req, res) => { res.writeHead(200); res.end("hi"); });\n' +
      '  return new Promise((resolve) => server.listen(port, () => resolve({ port: server.address().port, close: () => new Promise((r) => server.close(() => r())) })));\n' +
      '}\n',
  );
  const { stdout } = await i2p(['verify', healthy], { cwd: HERE, timeout: 60_000 });
  assert.match(stdout, /verify — PASS \(2\/3 passed\)/);
  assert.match(stdout, /tests\s+SKIP\s+no test files found/);
  assert.match(stdout, /boot\s+PASS/);
});

// Review finding 4: a foreign start() returning a bare http.Server (no .port,
// callback-style close) crashed verify with "app.close(...).catch is not a
// function" before any verdict printed. A 60s timeout stands in for a hang.
test('verify judges a foreign start() that returns a bare http.Server', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-bare-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await writeFile(
    join(dir, 'server.mjs'),
    "import { createServer } from 'node:http';\n" +
      'export function start(port = 0) {\n' +
      '  const server = createServer((req, res) => { res.writeHead(200); res.end("ok"); });\n' +
      '  return new Promise((resolve) => server.listen(port, () => resolve(server)));\n' +
      '}\n',
  );
  await writeFile(join(dir, 'smoke.test.mjs'), "import test from 'node:test';\ntest('ok', () => {});\n");
  const { stdout } = await i2p(['verify', dir], { cwd: HERE, timeout: 60_000 });
  assert.match(stdout, /verify — PASS \(3\/3 passed\)/);
  assert.match(stdout, /boot\s+PASS\s+GET \/api\/health -> 200, GET \/ -> 200/);
});

// Review finding 5: boot runs in the engine process, so cwd-relative paths
// resolved against the CALLER's directory — a foreign server reading
// config.json failed from outside its dir, and a scaffold booted with no
// routes and no public/ (GET / -> 404) yet still passed. Boot now chdirs.
test('verify boots the project from its own directory regardless of the caller cwd', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-cwd-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await writeFile(join(dir, 'config.json'), '{"greeting":"hi"}\n');
  await writeFile(
    join(dir, 'server.mjs'),
    "import { readFileSync } from 'node:fs';\nimport { createServer } from 'node:http';\n" +
      "const config = JSON.parse(readFileSync('config.json', 'utf8')); // cwd-relative on purpose\n" +
      'export function start(port = 0) {\n' +
      '  const server = createServer((req, res) => { res.writeHead(200); res.end(config.greeting); });\n' +
      '  return new Promise((resolve) => server.listen(port, () => resolve({ port: server.address().port, close: () => new Promise((r) => server.close(() => r())) })));\n' +
      '}\n',
  );
  await writeFile(join(dir, 'smoke.test.mjs'), "import test from 'node:test';\ntest('ok', () => {});\n");
  const foreign = await i2p(['verify', dir], { cwd: HERE, timeout: 60_000 });
  assert.match(foreign.stdout, /verify — PASS \(3\/3 passed\)/);

  // scaffold verified from its parent: the static root must really be served
  const projectDir = await scaffold(t, {});
  const scaffolded = await i2p(['verify', 'app'], { cwd: join(projectDir, '..') });
  assert.match(scaffolded.stdout, /boot\s+PASS\s+GET \/api\/health -> 200, GET \/ -> 200/);
});

// review round: uploaded/generated .test. files must never be EXECUTED by
// check — the walk skips uploads/, dist/, data/, coverage/ exactly like the
// syntax step refuses to read uploads (empirical repro: pre-fix, an
// uploads/evil.test.mjs ran and flipped a green scaffold to FAIL).
test('uploaded or generated .test. files are never executed by check', async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'uploads'));
  await writeFile(join(projectDir, 'uploads', 'evil.test.mjs'), FAILING_TEST);
  await mkdir(join(projectDir, 'dist'));
  await writeFile(join(projectDir, 'dist', 'bundled.test.js'), FAILING_TEST);
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/); // scaffold tests only — the evil files never ran
  assert.doesNotMatch(stdout, /deliberately failing/);
});

// review round: node:test's wider basename conventions (test-*.js, *-test.js,
// *_test.js, plain test.js) and NESTED test/ directories are discovered too —
// a mixed project (passing a.test.js + failing b-test.js) must not false-PASS.
test('verify honors node:test basename conventions and nested test/ dirs', async (t) => {
  for (const rel of ['b-test.js', 'c_test.mjs', 'd.test.js']) {
    const dir = await mkdtemp(join(tmpdir(), 'i2p-disc5-'));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
    await writeFile(join(dir, rel), FAILING_TEST);
    await assert.rejects(
      i2p(['verify', dir], { cwd: HERE }),
      (err) => /FAIL/.test(err.stdout ?? ''),
      `${rel} must be discovered and run`,
    );
  }
  const nested = await mkdtemp(join(tmpdir(), 'i2p-disc6-'));
  t.after(() => rm(nested, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await mkdir(join(nested, 'src', 'test'), { recursive: true });
  await writeFile(join(nested, 'src', 'test', 'x.js'), FAILING_TEST);
  await assert.rejects(
    i2p(['verify', nested], { cwd: HERE }),
    (err) => /FAIL/.test(err.stdout ?? ''),
    'nested test/ dir must be discovered and run',
  );
});

// review round: when syntax fails, tests are skipped for THAT reason — boot
// must say so instead of claiming no tests were found.
test('boot skip names a syntax failure as the cause', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-disc7-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await writeFile(join(dir, 'broken.mjs'), 'syntax error here({\n');
  await writeFile(join(dir, 'ok.test.mjs'), "import test from 'node:test';\ntest('ok', () => {});\n");
  await assert.rejects(
    i2p(['verify', dir], { cwd: HERE }),
    (err) => /boot\s+SKIP\s+skipped \(syntax failed\)/.test(err.stdout ?? '')
      && !/no test files found/.test(err.stdout ?? ''),
  );
});

test('check still names itself check and finds scaffolded tests/ files', async (t) => {
  const projectDir = await scaffold(t, { template: 'cli' });
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /Idea2Prototype check — PASS/);
  assert.match(stdout, /tests\s+PASS\s+\d+ tests passed/); // discovery found tests/, not nothing
});

test('new refuses to overwrite a non-empty directory', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-refuse-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'app'));
  await writeFile(join(dir, 'app', 'keep.txt'), 'precious');
  await assert.rejects(
    i2p(['new', 'app', '--template', 'web'], { cwd: dir }),
    (err) => /never overwrites/.test(err.stderr),
  );
});

// A failed copy used to leave `app` on disk, and the next `new` refused to
// overwrite it. The scaffold is staged in a hidden sibling and renamed into
// place; the failure path discards that sibling and the target stays absent.
test('new discards its staging directory when the copy step fails and leaves the target absent', async (t) => {
  if (!process.allowedNodeEnvironmentFlags.has('--import')) {
    t.skip('needs node --import (Node >= 18.18)');
    return;
  }
  const preload = pathToFileURL(join(HERE, 'fixtures', 'new-cp-fail-preload.mjs')).href;
  const cwd = await mkdtemp(join(tmpdir(), 'i2p-newfail-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await assert.rejects(
    run(process.execPath, ['--import', preload, SCRIPT, 'new', 'app', '--template', 'web'], { cwd, timeout: 60_000 }),
    (err) => {
      assert.match(err.stderr, /could not create "app" — the partial scaffold was discarded \(EIO\)/);
      return true;
    },
  );
  assert.equal(existsSync(join(cwd, 'app')), false, 'target must stay absent');
  const leftovers = (await readdir(cwd)).filter((name) => name.startsWith('.i2p-'));
  assert.deepEqual(leftovers, []);
});

// REGRESSION (review round on this PR): POSIX rename() silently replaces an
// empty target directory. A directory created by anything else while the
// scaffold is being built must survive the publish: `new` claims the target
// name with a non-recursive mkdir first and aborts on EEXIST, discarding only
// its own staging. (On Windows the rename itself refuses any existing target
// with EPERM, so there is nothing to guard — the test is POSIX-only.)
test('new leaves a target that appears mid-build untouched (POSIX)', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows rename already refuses an existing target (EPERM)');
    return;
  }
  if (!process.allowedNodeEnvironmentFlags.has('--import')) {
    t.skip('needs node --import (Node >= 18.8)');
    return;
  }
  const preload = pathToFileURL(join(HERE, 'fixtures', 'new-race-preload.mjs')).href;
  const cwd = await mkdtemp(join(tmpdir(), 'i2p-newrace-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await assert.rejects(
    run(process.execPath, ['--import', preload, SCRIPT, 'new', 'app', '--template', 'web'], { cwd, timeout: 60_000 }),
    (err) => {
      assert.match(err.stderr, /could not create "app" — the partial scaffold was discarded \(EEXIST\)/);
      return true;
    },
  );
  assert.equal((await readdir(cwd)).filter((name) => name.startsWith('.i2p-')).length, 0, 'staging must be discarded');
  assert.equal((await readdir(join(cwd, 'app'))).length, 0, 'the concurrent empty target must be untouched');
});

// Loop J: two concurrent `new` launches into the same target directory both
// passed the empty check and interleaved their copies (a double-launch mostly
// produced one clean scaffold and one loud loser, but the loser's failure
// point was timing-dependent). `new` now takes the same per-path lock as the
// project commands, keyed on the resolved target.
//
// The engine keys that lock on resolve(process.cwd(), dir), and the OS
// reports process.cwd() in PHYSICAL form — on macOS the temp dir is a
// /var -> /private/var symlink, so hashing the logical tmpdir() spelling
// (macOS CI caught this) plants a lock the child never sees. Replicate the
// child's key: realpath the target when it exists, else canonicalize the
// deepest existing ancestor and rejoin the name (the engine's own
// fallback), folding case on volumes that fold it (the engine probes the
// target's volume; so does this helper).
let caseFoldedVolume;
const caseFoldedHere = (dir) => {
  if (caseFoldedVolume !== undefined) return caseFoldedVolume;
  const name = `i2p-case-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const lower = join(dir, name);
  const upper = join(dir, name.toUpperCase());
  caseFoldedVolume = false;
  try {
    writeFileSync(lower, 'x', { flag: 'wx' });
    writeFileSync(upper, 'x', { flag: 'wx' });
  } catch (err) {
    caseFoldedVolume = err?.code === 'EEXIST';
  } finally {
    try { unlinkSync(lower); } catch {}
    try { unlinkSync(upper); } catch {}
  }
  return caseFoldedVolume;
};
const newLockPath = (target) => {
  let real;
  try {
    real = realpathSync.native(target);
  } catch {
    const tail = [];
    let head = target;
    for (;;) {
      const parent = dirname(head);
      if (parent === head) break;
      tail.unshift(basename(head));
      try {
        head = realpathSync.native(parent);
        real = tail.length ? join(head, ...tail) : head;
        break;
      } catch {
        head = parent;
      }
    }
    if (process.platform !== 'win32' && caseFoldedHere(head)) real = real.toLowerCase();
  }
  const key = process.platform === 'win32' ? real.toLowerCase() : real;
  return join(tmpdir(), `idea2prototype-${createHash('sha1').update(key).digest('hex').slice(0, 16)}.lock`);
};

test('new waits for a live lock holder on the same target and takes over a dead one', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'i2p-newlock-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const lockPath = newLockPath(resolve(cwd, 'app'));
  t.after(() => rm(lockPath, { force: true }));

  await writeFile(lockPath, '2147483646'); // no such process: taken over at once
  await i2p(['new', 'app', '--template', 'web'], { cwd, timeout: 60_000 });
  assert.equal(existsSync(join(cwd, 'app', '.idea2prototype.json')), true, 'the scaffold must be built after the takeover');
  assert.equal(existsSync(lockPath), false, 'the lock must be released when the build is done');

  // alive holder (this test process): a second `new`, into a fresh target, must wait
  const lockPath2 = newLockPath(resolve(cwd, 'app2'));
  t.after(() => rm(lockPath2, { force: true }));
  await writeFile(lockPath2, String(process.pid));
  const child = spawn(process.execPath, [SCRIPT, 'new', 'app2', '--template', 'web'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  t.after(() => child.kill());
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && child.exitCode === null && !/waiting for another run/.test(stderr)) await new Promise((r) => setTimeout(r, 100));
  assert.match(stderr, /waiting for another run \(pid \d+\)/, 'new did not wait for the live holder');
  assert.equal(child.exitCode, null, 'new must wait, not build alongside the holder');
  await rm(lockPath2); // the holder lets go
  assert.equal(await exited, 0, stderr);
  assert.equal(existsSync(join(cwd, 'app2', '.idea2prototype.json')), true, 'the scaffold must be built after the wait');
  assert.equal(existsSync(lockPath2), false, 'the lock must be released when the build is done');
});

// Loop J, the honest loser: the holder fills the target while our `new`
// waits. The waiter re-checks under the lock and refuses ("exists and is not
// empty"), never touching a file that appeared after its own fast-path check
// passed. An empty target exists, so the in-place build branch is the one
// being refused.
test('a second new into a target filled while it waited for the lock refuses it untouched', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'i2p-newlock2-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const target = resolve(cwd, 'app');
  await mkdir(target); // empty target: the build would run in place
  const lockPath = newLockPath(target);
  t.after(() => rm(lockPath, { force: true }));

  await writeFile(lockPath, String(process.pid)); // alive: this test process
  const child = spawn(process.execPath, [SCRIPT, 'new', 'app', '--template', 'web'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  t.after(() => child.kill());
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && child.exitCode === null && !/waiting for another run/.test(stderr)) await new Promise((r) => setTimeout(r, 100));
  assert.match(stderr, /waiting for another run \(pid \d+\)/, 'new did not wait for the live holder');
  await writeFile(join(target, 'user-file.txt'), 'hands off'); // the user fills the empty target meanwhile
  await rm(lockPath); // the holder lets go
  assert.equal(await exited, 1, stderr);
  assert.match(stderr, /exists and is not empty — idea2prototype never overwrites existing files/, 'the waiter must refuse honestly');
  assert.deepEqual(await readdir(target), ['user-file.txt'], 'the file that appeared while it waited must be the only one there');
  assert.equal((await readdir(cwd)).filter((name) => name.startsWith('.i2p-')).length, 0, 'no staging directory may be left');
  assert.equal(existsSync(lockPath), false, 'the lock must be released by the refusing run');
});

// Loop J, the dying holder: a `new` that fails mid-copy (H4's EIO injection)
// discards its staging and dies — the exit hook must still release the
// target lock. The planted stale lock makes this honest: it is taken over
// first, so a pre-lock engine leaves it behind and fails this test.
test('a new that dies discarding its staging directory releases its target lock', async (t) => {
  if (!process.allowedNodeEnvironmentFlags.has('--import')) {
    t.skip('needs node --import (Node >= 18.19)');
    return;
  }
  const preload = pathToFileURL(join(HERE, 'fixtures', 'new-cp-fail-preload.mjs')).href;
  const cwd = await mkdtemp(join(tmpdir(), 'i2p-newlock3-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const target = resolve(cwd, 'app');
  const lockPath = newLockPath(target);
  t.after(() => rm(lockPath, { force: true }));

  await writeFile(lockPath, '2147483646'); // stale: taken over before the build
  await assert.rejects(
    run(process.execPath, ['--import', preload, SCRIPT, 'new', 'app', '--template', 'web'], { cwd, timeout: 60_000 }),
    (err) => {
      assert.match(err.stderr, /could not create "app" — the partial scaffold was discarded \(EIO\)/);
      return true;
    },
  );
  assert.equal(existsSync(target), false, 'target must stay absent');
  assert.equal((await readdir(cwd)).filter((name) => name.startsWith('.i2p-')).length, 0, 'staging must be discarded');
  assert.equal(existsSync(lockPath), false, 'the dying run must release the lock it took over');
});

// Loop J, review round: with the temp dir pointed AT the target, the
// acquired lock file lands inside the directory being built — the
// under-lock re-check must not count this run's own lock as user contents
// and refuse the honest build. (The re-check introduced the regression; the
// pre-lock fast-path check never sees the lock, which is created after it.)
test('new builds into an empty target that is also the temp dir, not counting its own lock as contents', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'i2p-newlock4-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const target = join(cwd, 'app');
  await mkdir(target); // empty target that is also the child's temp dir
  // Point the temp dir at the target through an ALIAS spelling (a symlink on
  // POSIX, a junction on Windows): the OS hands different spellings of one
  // path to different processes (/var -> /private/var on macOS, 8.3 short
  // names on Windows runners), and the run must still recognize its own
  // lock file inside the target — by identity, not by spelling. (macOS CI
  // caught the string compare; the alias makes every platform exercise it.)
  const alias = join(cwd, 'app-tmp-alias');
  let tmp = target;
  try {
    await symlink(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
    tmp = alias;
  } catch {
    // no symlink privilege: the direct spelling still covers the scenario
  }
  const env = process.platform === 'win32'
    ? { ...process.env, TMP: tmp, TEMP: tmp }
    : { ...process.env, TMPDIR: tmp };
  await i2p(['new', 'app', '--template', 'web'], { cwd, env, timeout: 60_000 });
  assert.equal(existsSync(join(target, '.idea2prototype.json')), true, 'the scaffold must be built');
  const leftovers = (await readdir(target)).filter((name) => name.startsWith('idea2prototype-') && name.endsWith('.lock'));
  assert.deepEqual(leftovers, [], 'the lock must not be left inside the scaffold');
});

// Loop J, review round 3: a file that merely POINTS at the run's lock is
// user contents, not the lock. A symlink planted in the target while this
// run waited realpaths to the lock's identity, so exempting by identity
// would let the build replace the user's link; the exemption matches the
// lock's directory entry — same name, same canonical parent, not a link.
test('new refuses a target containing a symlink to the lock instead of treating it as the lock', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'i2p-newlock6-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const target = resolve(cwd, 'app');
  await mkdir(target); // empty target: the build would run in place
  const lockPath = newLockPath(target);
  t.after(() => rm(lockPath, { force: true }));

  await writeFile(lockPath, String(process.pid)); // alive: this test process
  const child = spawn(process.execPath, [SCRIPT, 'new', 'app', '--template', 'web'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  t.after(() => child.kill());
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && child.exitCode === null && !/waiting for another run/.test(stderr)) await new Promise((r) => setTimeout(r, 100));
  assert.match(stderr, /waiting for another run \(pid \d+\)/, 'new did not wait for the live holder');
  const linkPath = join(target, 'user-link');
  try {
    await symlink(lockPath, linkPath); // a user's link AT the lock file
  } catch {
    // The hooks rm the scratch dir, which the child still holds as its cwd —
    // kill it and WAIT, or the cleanup EBUSYs on Windows and the rm stalls.
    child.kill();
    await exited;
    t.skip('creating a file symlink needs privileges here');
    return;
  }
  await rm(lockPath); // the holder lets go
  assert.equal(await exited, 1, stderr);
  assert.match(stderr, /exists and is not empty — idea2prototype never overwrites existing files/, 'the link must count as user contents');
  assert.equal((await lstat(linkPath)).isSymbolicLink(), true, 'the user\'s link must survive untouched');
  assert.deepEqual(await readdir(target), ['user-link'], 'nothing may be built into the target');
  assert.equal(existsSync(lockPath), false, 'the lock must be released by the refusing run');
});

// Loop J, review round 2: the CI lanes caught the alias hole in the key — a
// `new` target that does not exist yet keyed the lock on the caller's
// SPELLING, and the OS hands different spellings to different processes
// (macOS: /var vs /private/var; Windows: 8.3 short names in the temp dir).
// Two launches spelling the same target differently keyed two locks and
// both ran. The key is now canonical — deepest existing ancestor resolved,
// absent remainder rejoined — so the spelling cannot split the lock.
// (POSIX-only probe: it needs a symlink; on Windows the CI lanes pin the
// short-name alias through the absent-target tests above.)
test('two news that spell the same not-yet-existing target differently still share one lock', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows symlinks need privileges; the CI lanes pin the Windows alias (8.3 short names) directly');
    return;
  }
  const cwd = await mkdtemp(join(tmpdir(), 'i2p-newlock5-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await mkdir(join(cwd, 'real'));
  await symlink('real', join(cwd, 'alias')); // a second spelling of the same directory
  const lockPath = newLockPath(join(cwd, 'real', 'app')); // the canonical spelling's key
  t.after(() => rm(lockPath, { force: true }));

  await writeFile(lockPath, String(process.pid)); // alive: this test process
  const child = spawn(process.execPath, [SCRIPT, 'new', 'alias/app', '--template', 'web'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  t.after(() => child.kill());
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && child.exitCode === null && !/waiting for another run/.test(stderr)) await new Promise((r) => setTimeout(r, 100));
  assert.match(stderr, /waiting for another run \(pid \d+\)/, 'the aliased spelling must hit the same lock');
  assert.equal(child.exitCode, null, 'new must wait, not build alongside the holder');
  await rm(lockPath); // the holder lets go
  assert.equal(await exited, 0, stderr);
  assert.equal(existsSync(join(cwd, 'real', 'app', '.idea2prototype.json')), true, 'the scaffold must be built through the alias after the wait');
  assert.equal(existsSync(lockPath), false, 'the lock must be released when the build is done');
});

// Loop J, review round 3: on a case-insensitive volume (macOS's default),
// 'App' and 'app' name the SAME absent directory — the spellings must share
// one lock key, or two launches key two locks and both run (the second takes
// the in-place branch when the first's placeholder appears, and the builds
// overlap). The engine probes the target's volume and folds the key; on a
// case-sensitive volume the spellings genuinely name different targets and
// the test skips. Windows folds by platform, so its lane pins that branch
// on every run.
test('new shares one lock across case spellings of an absent target on case-folded volumes', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'i2p-newlock7-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  if (process.platform !== 'win32' && !caseFoldedHere(cwd)) {
    t.skip('case-sensitive volume: different spellings name different targets');
    return;
  }
  const lockPath = newLockPath(resolve(cwd, 'app')); // the folded key both spellings share
  t.after(() => rm(lockPath, { force: true }));
  await writeFile(lockPath, String(process.pid)); // alive: this test process
  const child = spawn(process.execPath, [SCRIPT, 'new', 'App', '--template', 'web'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  t.after(() => child.kill());
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && child.exitCode === null && !/waiting for another run/.test(stderr)) await new Promise((r) => setTimeout(r, 100));
  assert.match(stderr, /waiting for another run \(pid \d+\)/, 'the other-case spelling must hit the same lock');
  assert.equal(child.exitCode, null, 'new must wait, not build alongside the holder');
  await rm(lockPath); // the holder lets go
  assert.equal(await exited, 0, stderr);
  assert.equal(existsSync(join(cwd, 'App', '.idea2prototype.json')), true, 'the scaffold must be built under the child\'s spelling');
  assert.equal(existsSync(lockPath), false, 'the lock must be released when the build is done');
});

// #52/#53/#57: everything `new` validates happens BEFORE any file is written,
// and unknown flags die on every command instead of being silently ignored.
test('new rejects reserved Windows device names and over-long names before writing', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'i2p-names-'));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  for (const bad of ['CON', 'nul', 'Aux', 'com1', 'lpt9', 'con/proj', 'sub/nul/x']) {
    await assert.rejects(
      i2p(['new', bad], { cwd: base }),
      (err) => /reserved Windows device name/i.test(err.stderr ?? ''),
    );
  }
  await assert.rejects(
    i2p(['new', 'a'.repeat(201)], { cwd: base }),
    (err) => /directory name too long/.test(err.stderr ?? ''),
  );
  assert.deepEqual(await readdir(base), []); // nothing scaffolded by any attempt
  // boundary: COM1-9 are reserved; COM10 reads as an ordinary name and scaffolds
  await i2p(['new', 'com10'], { cwd: base });
  assert.deepEqual(await readdir(base), ['com10']);
});

test('new fails on quote/backslash --name or --idea before writing any files', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'i2p-badval-'));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await assert.rejects(
    i2p(['new', 'proj', '--name', 'x"y'], { cwd: base }),
    (err) => /invalid --name value/.test(err.stderr ?? ''),
  );
  await assert.rejects(
    i2p(['new', 'proj', '--idea', 'say "hi"'], { cwd: base }),
    (err) => /invalid --idea value/.test(err.stderr ?? ''),
  );
  assert.deepEqual(await readdir(base), []);
});

test('unknown flags die with the allowed list instead of being ignored', async (t) => {
  const dir = await scaffold(t, { template: 'cli' });
  await assert.rejects(
    i2p(['check', '--frobnicate'], { cwd: dir }),
    (err) => /unknown flag "--frobnicate" \(allowed: --json\)/.test(err.stderr ?? ''),
  );
  await assert.rejects(
    i2p(['new', 'x', '--nope'], { cwd: dir }),
    (err) => /unknown flag "--nope"/.test(err.stderr ?? ''),
  );
  await assert.rejects(
    i2p(['list', '--nope'], { cwd: HERE }),
    (err) => /unknown flag "--nope" \(allowed: --json\)/.test(err.stderr ?? ''),
  );
  await assert.rejects(
    i2p(['map', '--nope'], { cwd: HERE }),
    (err) => /unknown flag "--nope" \(allowed: --json\)/.test(err.stderr ?? ''),
  );
  // a value flag with no value, an empty string, or a flag-like next token is not silently skipped
  await assert.rejects(
    i2p(['new', 'x', '--template'], { cwd: dir }),
    (err) => /needs a value/.test(err.stderr ?? ''),
  );
  await assert.rejects(
    i2p(['new', 'x', '--name', ''], { cwd: dir }),
    (err) => /needs a value/.test(err.stderr ?? ''),
  );
  await assert.rejects(
    i2p(['new', 'x', '--idea', '--name'], { cwd: dir }),
    (err) => /needs a value/.test(err.stderr ?? ''),
  );
  // single-dash operands are typos of flags this CLI does not have
  await assert.rejects(
    i2p(['new', 'x', '--idea', '-nope'], { cwd: dir }),
    (err) => /needs a value/.test(err.stderr ?? ''),
  );
});

// --resource is api-crud's option alone. Other features used to echo it and store it.
test('add rejects --resource on a non-crud feature', async (t) => {
  for (const feature of ['auth-local', 'upload']) {
    const projectDir = await scaffold(t, {});
    const markerBefore = await readFile(join(projectDir, '.idea2prototype.json'), 'utf8');
    const listingBefore = (await readdir(projectDir)).sort();
    await assert.rejects(
      i2p(['add', feature, '--resource', '../../junk'], { cwd: projectDir }),
      (err) => err.stderr.replace(/\r?\n$/, '') === `idea2prototype: --resource applies only to api-crud (e.g. --resource todos) — ${feature} takes no options`,
    );
    assert.equal(existsSync(join(projectDir, 'routes')), false, `${feature}: routes/ must not be created`);
    assert.deepEqual((await readdir(projectDir)).sort(), listingBefore, `${feature}: nothing written`);
    const markerAfter = await readFile(join(projectDir, '.idea2prototype.json'), 'utf8');
    assert.equal(markerAfter, markerBefore, `${feature}: marker unchanged`);
    assert.deepEqual(JSON.parse(markerAfter).features, [], `${feature}: features list stays empty`);
  }
});

// Pins existing behaviour: an unknown feature dies in cmdAdd before --resource is considered.
test('add nope --resource still dies with unknown feature', async () => {
  await assert.rejects(
    i2p(['add', 'nope', '--resource', 'x']),
    (err) => /unknown feature "nope" — available:/.test(err.stderr ?? ''),
  );
});

// Pins existing behaviour — passes on the pre-fix engine too. api-crud still records --resource.
test('add api-crud --resource todos records the resource', async (t) => {
  const projectDir = await scaffold(t, {});
  const { stdout } = await i2p(['add', 'api-crud', '--resource', 'todos'], { cwd: projectDir });
  assert.match(stdout, /added api-crud resource "todos"/);
  const marker = JSON.parse(await readFile(join(projectDir, '.idea2prototype.json'), 'utf8'));
  assert.equal(marker.features.length, 1);
  assert.equal(marker.features[0].name, 'api-crud');
  assert.equal(marker.features[0].resource, 'todos');
  assert.equal(existsSync(join(projectDir, 'routes', 'todos.mjs')), true);
});

test('new app --template=api scaffolds the api template', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'i2p-eqtpl-'));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await i2p(['new', 'app', '--template=api'], { cwd: base });
  const marker = JSON.parse(await readFile(join(base, 'app', '.idea2prototype.json'), 'utf8'));
  assert.equal(marker.template, 'api');
});

test('equals form rejects an empty value and a boolean value', async (t) => {
  const dir = await scaffold(t, { template: 'cli' });
  await assert.rejects(
    i2p(['check', '--json=true'], { cwd: dir }),
    (err) => /flag "--json" takes no value \(allowed: --json\)/.test(err.stderr ?? '')
      && !/flag "--json=/.test(err.stderr ?? ''),
  );
  const base = await mkdtemp(join(tmpdir(), 'i2p-eqempty-'));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await assert.rejects(
    i2p(['new', 'app', '--template='], { cwd: base }),
    (err) => /flag "--template" needs a value \(allowed:/.test(err.stderr ?? '')
      && !/flag "--template="/.test(err.stderr ?? ''),
  );
  assert.equal(existsSync(join(base, 'app')), false);
});

// Pins existing behaviour — passes on the pre-fix engine too. The `=` split
// must stay limited to `--` tokens; a positional with an `=` was never a flag.
test('positional a=b is not an unknown flag', async (t) => {
  const dir = await scaffold(t, { template: 'cli' });
  await assert.rejects(
    i2p(['check', 'a=b'], { cwd: dir }),
    (err) => /no such directory/.test(err.stderr ?? '') && !/unknown flag/.test(err.stderr ?? ''),
  );
});

test('subcommand --help and -h print usage', async () => {
  const { stdout: helpOut } = await i2p(['help']);
  const helpFirst = helpOut.split(/\r?\n/)[0];
  const version = JSON.parse(await readFile(join(HERE, '..', 'package.json'), 'utf8')).version;
  assert.match(helpFirst, /^idea2prototype /);
  assert.ok(helpFirst.includes(version), helpFirst);
  for (const command of ['new', 'add', 'check', 'doctor', 'verify', 'map', 'list']) {
    for (const flag of ['--help', '-h']) {
      const { stdout } = await i2p([command, flag]);
      assert.equal(stdout.split(/\r?\n/)[0], helpFirst, `${command} ${flag}`);
    }
  }
});

// extra positionals are not silently ignored either: `verify a b` that
// quietly ignores b and checks a is a silent wrong answer. (check/map/verify
// accept ONE optional directory; a second positional still dies.)
test('extra positional arguments die instead of being ignored', async (t) => {
  const dir = await scaffold(t, { template: 'cli' });
  for (const [args, msg] of [
    [['check', 'a', 'b'], /unexpected argument "b" — check takes one optional directory/],
    [['verify', 'a', 'b'], /unexpected argument "b" — verify takes one optional directory/],
    [['map', 'a', 'b'], /unexpected argument "b" — map takes one optional directory/],
    [['list', 'x'], /unexpected argument "x" — list takes no arguments/],
    [['new', 'a', 'b'], /unexpected argument "b" — new takes one directory name/],
    [['add', 'rate-limit', 'extra'], /unexpected argument "extra" — add takes one feature name/],
  ]) {
    await assert.rejects(
      i2p(args, { cwd: args[0] === 'list' ? HERE : dir }),
      (err) => msg.test(err.stderr ?? ''),
    );
  }
});

test('new reports an unusable parent directory instead of a raw ENOENT', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'i2p-parent-'));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await writeFile(join(base, 'notadir'), 'a file, not a directory');
  await assert.rejects(
    i2p(['new', 'notadir/sub'], { cwd: base }),
    (err) => /does not exist or is not a directory/.test(err.stderr ?? '') && !/ENOENT/.test(err.stderr ?? ''),
  );
});

// cp(recursive) creates missing intermediate parents, so nested paths like
// `new sub/proj` with sub absent are supported inputs — pinned after a review
// round nearly traded them away for the friendly-parent-error fix above.
test('new scaffolds into a nested path whose parents do not exist yet', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'i2p-nested-'));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const { stdout } = await i2p(['new', 'sub/proj'], { cwd: base });
  assert.match(stdout, /prototype ready: proj/);
  assert.ok(await readFile(join(base, 'sub', 'proj', '.idea2prototype.json'), 'utf8'), 'marker landed');
});

// #57.3: a hung test run must surface as a timeout verdict, not spawn
// plumbing — and it takes TWO shapes depending on Node version: 22's runner
// kills a top-level-blocked file itself (--test-timeout fires at file level,
// TAP says "testTimeoutFailure"), 24's never fires so the engine's spawn
// budget is the only bound (ETIMEDOUT, no summary). The predicate accepts
// both; anything else ("? failed of ?", spawnSync errors) is a regression.
// COST: on runners where the file-level timeout does not fire this test
// deliberately burns the full spawn budget (~90s of the suite). That is the
// point; do not "fix" it by shortening. On POSIX the budget kill reaches only
// the direct child (node --test), so a spinning test worker may briefly
// outlive it — acceptable on disposable CI runners (Windows kills the tree
// cleanly; verified locally).
test('verify reports a hung test run as a timeout verdict, not spawn plumbing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-hang-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await mkdir(join(dir, 'tests'));
  await writeFile(join(dir, 'tests', 'hang.test.mjs'), 'while (true) {}\n');
  await assert.rejects(
    i2p(['verify', dir], { cwd: HERE }),
    (err) => /tests timed out/.test(err.stdout ?? '')
      && !/spawnSync/.test(err.stdout ?? '') && !/\? failed of \?/.test(err.stdout ?? ''),
  );
});

test('npm bin shim runs the engine', async () => {
  const bin = fileURLToPath(new URL('../bin/i2p.mjs', import.meta.url));
  const { stdout } = await run(process.execPath, [bin, 'version'], { timeout: 30_000 });
  assert.match(stdout, /\d+\.\d+\.\d+/);
});

test('list shows templates and features', async () => {
  const { stdout } = await i2p(['list'], { cwd: HERE });
  assert.match(stdout, /templates: api, cli, library, web, worker/);
  for (const name of ['api', 'cli', 'library', 'web', 'worker']) {
    assert.match(stdout, new RegExp(`\\b${name}\\b`));
  }
});

test('list --json emits machine-readable templates and features', async () => {
  const human = await i2p(['list'], { cwd: HERE });
  assert.equal(human.stderr, '');
  const templatesLine = human.stdout.split('\n').find((l) => l.startsWith('templates: '));
  assert.ok(templatesLine, 'human output contains templates line');
  const humanTemplates = templatesLine.replace('templates: ', '').trim().split(', ').map((s) => s.trim()).filter(Boolean);

  const res = await i2p(['list', '--json'], { cwd: HERE });
  assert.equal(res.stderr, '');
  const parsed = JSON.parse(res.stdout);

  const pkg = JSON.parse(await readFile(join(HERE, '..', 'package.json'), 'utf8'));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.version, pkg.version);
  assert.deepEqual(new Set(parsed.templates), new Set(humanTemplates));
  assert.deepEqual(parsed.templates, ['api', 'cli', 'library', 'web', 'worker']);

  const featuresLine = human.stdout.split('\n').find((l) => l.startsWith('features: '));
  assert.ok(featuresLine, 'human output contains features line');
  for (const feat of parsed.features) {
    assert.match(featuresLine, new RegExp(`\\b${feat}\\b`));
  }
});

// Below the engine floor the commands used to run silently. Warn once on
// stderr and still run; check --json stdout stays pure JSON.
test('a Node below 18.17 warns once on stderr and the command still runs', async (t) => {
  if (!process.allowedNodeEnvironmentFlags.has('--import')) {
    t.skip('needs node --import (Node >= 18.8)');
    return;
  }
  const preload = pathToFileURL(join(HERE, 'fixtures', 'fake-node-version-preload.mjs')).href;
  const cwd = await mkdtemp(join(tmpdir(), 'i2p-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { stdout, stderr } = await run(process.execPath, ['--import', preload, SCRIPT, 'list', '--json'], { cwd, timeout: 30_000 });
  assert.equal(JSON.parse(stdout).ok, true);
  assert.equal(stderr, 'idea2prototype: node v18.16.0 is below the engine floor (>= 18.17) — i2p doctor names this too; commands will still run\n');
});

test('check returns promptly — no lingering timeout timer', async (t) => {
  const projectDir = await scaffold(t, {});
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [SCRIPT, 'check'], {
    cwd: projectDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let lastChunk = Date.now();
  child.stdout.on('data', (chunk) => {
    lastChunk = Date.now();
    stdout += chunk;
  });
  child.stderr.resume();
  const { exitCode, exitAt } = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('never exited'));
    }, 30_000);
    let exitCode = null;
    let exitAt = 0;
    let exited = false;
    let stdoutClosed = false;
    const done = () => {
      if (!exited || !stdoutClosed) return;
      clearTimeout(timer);
      resolve({ exitCode, exitAt });
    };
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      exited = true;
      exitCode = code;
      exitAt = Date.now();
      done();
    });
    child.stdout.on('close', () => {
      stdoutClosed = true;
      done();
    });
  });
  assert.match(stdout, /^Idea2Prototype check — PASS /m);
  const dead = exitAt - lastChunk;
  assert.ok(dead < 3000, `dead time after the last stdout chunk was ${dead}ms`);
  assert.equal(exitCode, 0);
});

test('user uploads are never syntax-checked', async (t) => {
  const projectDir = await scaffold(t, { feature: 'upload' });
  await mkdir(join(projectDir, 'uploads'), { recursive: true });
  await writeFile(join(projectDir, 'uploads', 'junk.js'), 'this is not javascript\n');
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
});

test('add rejects features that do not apply to the template', async (t) => {
  const projectDir = await scaffold(t, { template: 'cli' });
  await assert.rejects(
    i2p(['add', 'auth-local'], { cwd: projectDir }),
    (err) => /applies to web\/api/.test(err.stderr),
  );
});

test('verify does not follow redirects off the probe target', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-redirect-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'tests'));
  await writeFile(
    join(dir, 'server.mjs'),
    "import { createServer } from 'node:http';\n" +
      'export function start(port = 0) {\n' +
      '  const server = createServer((req, res) => {\n' +
      '    res.writeHead(302, { Location: "http://127.0.0.1:9/" }); res.end();\n' +
      '  });\n' +
      '  return new Promise((resolve) => server.listen(port, () => resolve({ server, port: server.address().port, close: () => new Promise((r) => server.close(() => r())) })));\n' +
      '}\n',
  );
  await writeFile(join(dir, 'tests', 'smoke.test.mjs'), "import test from 'node:test';\ntest('ok', () => {});\n");
  const { stdout } = await i2p(['verify', dir], { cwd: HERE });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /GET \/api\/health -> 302/);
});

// Regression for #18: the boot probe used to ask only /api/health, so a
// server whose every real route 500s still verified PASS 3/3. The root is
// now probed too — a 5xx root fails boot; a 4xx root (API-only project)
// stays in the ok-range.
test('verify fails a server whose root 500s even with a healthy /api/health', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-probe500-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'tests'));
  await writeFile(
    join(dir, 'server.mjs'),
    "import { createServer } from 'node:http';\n" +
      'export function start(port = 0) {\n' +
      '  const server = createServer((req, res) => {\n' +
      '    if (req.url === "/api/health") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ status: "ok" })); return; }\n' +
      '    res.writeHead(500, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "boom" }));\n' +
      '  });\n' +
      '  return new Promise((resolve) => server.listen(port, () => resolve({ server, port: server.address().port, close: () => new Promise((r) => server.close(() => r())) })));\n' +
      '}\n',
  );
  await writeFile(join(dir, 'tests', 'smoke.test.mjs'), "import test from 'node:test';\ntest(\'ok\', () => {});\n");
  const err = await i2p(['verify', dir], { cwd: HERE }).then(() => null, (e) => e);
  assert.ok(err, 'verify must exit non-zero when every real route 500s');
  assert.match(err.stdout, /boot\s+FAIL/);
  assert.match(err.stdout, /GET \/api\/health -> 200, GET \/ -> 500/);
});

test('verify still passes an API-only server whose root is a 404', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-api-only-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'tests'));
  await writeFile(
    join(dir, 'server.mjs'),
    "import { createServer } from 'node:http';\n" +
      'export function start(port = 0) {\n' +
      '  const server = createServer((req, res) => {\n' +
      '    if (req.url === "/api/health") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ status: "ok" })); return; }\n' +
      '    if (req.url === "/api/items") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify([])); return; }\n' +
      '    res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "not found" }));\n' +
      '  });\n' +
      '  return new Promise((resolve) => server.listen(port, () => resolve({ server, port: server.address().port, close: () => new Promise((r) => server.close(() => r())) })));\n' +
      '}\n',
  );
  await writeFile(join(dir, 'tests', 'smoke.test.mjs'), "import test from 'node:test';\ntest(\'ok\', () => {});\n");
  const { stdout } = await i2p(['verify', dir], { cwd: HERE });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /GET \/api\/health -> 200, GET \/ -> 404/);
});

test('boot is skipped with a clear reason when tests fail', async (t) => {
  const projectDir = await scaffold(t, {});
  await writeFile(
    join(projectDir, 'tests', 'zz-regression.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('deliberate failure', () => assert.equal(1, 2));\n",
  );
  await assert.rejects(
    i2p(['check'], { cwd: projectDir }),
    (err) => {
      assert.match(err.stdout, /tests\s+FAIL/);
      assert.match(err.stdout, /boot\s+SKIP/);
      assert.match(err.stdout, /skipped \(tests failed\)/);
      return true;
    },
  );
});

test('--json output is well-formed for check, map, and verify', async (t) => {
  const projectDir = await scaffold(t, {});
  const check = JSON.parse((await i2p(['check', '--json'], { cwd: projectDir })).stdout);
  assert.equal(check.tool, 'idea2prototype');
  assert.equal(check.status, 'PASS');
  assert.deepEqual(check.steps.map((s) => s.name), ['syntax', 'tests', 'boot']);

  const map = JSON.parse((await i2p(['map', '--json'], { cwd: projectDir })).stdout);
  assert.ok(map.files.length > 0);
  assert.ok(map.files.every((f) => typeof f.path === 'string' && typeof f.loc === 'number'));

  const dir = await mkdtemp(join(tmpdir(), 'i2p-json-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'tests'));
  await writeFile(join(dir, 'x.mjs'), 'export const one = 1;\n');
  await writeFile(
    join(dir, 'tests', 'x.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { one } from '../x.mjs';\ntest('one', () => assert.equal(one, 1));\n",
  );
  const verify = JSON.parse((await i2p(['verify', dir, '--json'], { cwd: HERE })).stdout);
  assert.equal(verify.status, 'PASS');
  assert.ok(!('scaffoldVersion' in verify)); // foreign project: no scaffold version in JSON
});

// Benchmark finding (spec 4/7 control arms): a foreign server.mjs that
// listens at import time and exports nothing leaves an unreachable listener
// in the verify process — the verdict used to print and then hang forever.
// runChecks now exits explicitly once the verdict is complete. A 60s timeout
// stands in for "hangs forever": without the fix this await rejects (killed).
test('verify exits after its verdict on a foreign server that listens at import', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-hang-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'tests'));
  await writeFile(
    join(dir, 'server.mjs'),
    [
      "import { createServer } from 'node:http';",
      '// foreign entry point: listens at import time, exports nothing',
      "const server = createServer((req, res) => {",
      "  res.writeHead(200, { 'content-type': 'application/json' });",
      "  res.end(JSON.stringify({ ok: true }));",
      '});',
      "server.listen(0, '127.0.0.1');",
      '',
    ].join('\n'),
  );
  await writeFile(
    join(dir, 'tests', 'x.test.mjs'),
    "import test from 'node:test';\ntest('trivially passes', () => {});\n",
  );
  const { stdout } = await i2p(['verify', dir, '--json'], { cwd: HERE, timeout: 60_000 });
  const verdict = JSON.parse(stdout);
  assert.equal(verdict.status, 'PASS');
  const boot = verdict.steps.find((s) => s.name === 'boot');
  assert.equal(boot.status, 'skip');
  assert.match(boot.detail, /does not export start\(\)/);
});

// Benchmark finding (spec 4 treatment arm): check ran test FILES concurrently,
// and each file is its own process with its own in-memory cache over the same
// JSON data store — concurrent CRUD tests lost updates nondeterministically
// (2 leaked rows in 3 runs). stepTests now runs files one at a time, in sorted
// order, so a later file deterministically observes an earlier file's writes.
test('test files run serially — a later test file sees an earlier one\'s store writes', async (t) => {
  // The serialized path only activates when the runner accepts BOTH flags.
  // --test-concurrency exists since 18.19/20.10/21, but --test-timeout (also
  // passed) only since 20.11/21.2 — and on any Node lacking either flag the
  // engine already takes the bare-runner fallback (status-quo behavior).
  const [major, minor] = process.versions.node.split('.').map(Number);
  const serialSupported = major > 21 || (major === 21 && minor >= 2) || (major === 20 && minor >= 11);
  if (!serialSupported) return t.skip('serialized file execution needs --test-concurrency AND --test-timeout (Node >= 20.11); older Nodes keep the bare-runner fallback');

  const projectDir = await scaffold(t, { feature: 'api-crud', resource: 'todos' });
  await writeFile(
    join(projectDir, 'tests', 'a-seed.test.mjs'),
    [
      "import test from 'node:test';",
      "import { start } from '../server.mjs';",
      "test('seed one row (delayed — a concurrent b-observe would read first)', async () => {",
      '  const app = await start(0);',
      '  try {',
      '    // Under serial file execution b-observe has not started yet; under',
      '    // concurrent execution its immediate read happens ~3s before this',
      '    // write lands — the delay makes the race deterministic, not flaky.',
      '    await new Promise((resolve) => setTimeout(resolve, 3000));',
      "    const res = await fetch(`http://127.0.0.1:${app.port}/api/todos`, {",
      "      method: 'POST',",
      "      headers: { 'content-type': 'application/json' },",
      "      body: JSON.stringify({ title: 'seed-marker' }),",
      '    });',
      '    if (res.status !== 201) throw new Error(`seed failed: ${res.status}`);',
      '  } finally {',
      '    await app.close();',
      '  }',
      '});',
      '',
    ].join('\n'),
  );
  await writeFile(
    join(projectDir, 'tests', 'b-observe.test.mjs'),
    [
      "import test from 'node:test';",
      "import { start } from '../server.mjs';",
      "test('observes the seeded row (runs after a-seed by sorted order)', async () => {",
      '  const app = await start(0);',
      '  try {',
      '    const list = await (await fetch(`http://127.0.0.1:${app.port}/api/todos`)).json();',
      "    if (!list.some((x) => x.title === 'seed-marker')) {",
      "      throw new Error('seed-marker missing — test files did not run in sorted serial order');",
      '    }',
      '  } finally {',
      '    await app.close();',
      '  }',
      '});',
      '',
    ].join('\n'),
  );
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  // web template (3) + generated CRUD (5) + seed + observe
  assert.match(stdout, /10 tests passed/);
});

// `i2p check my-app` from the parent dir is the first command a fresh agent
// tries after `i2p new my-app` — it used to die with "check takes no arguments".
test('check <dir> verifies a project from outside it (no cd required)', async (t) => {
  const projectDir = await scaffold(t, { template: 'web' });
  const parent = join(projectDir, '..');
  const outside = await i2p(['check', 'app'], { cwd: parent });
  assert.match(outside.stdout, /PASS \(3\/3 passed\)/);
  const inside = await i2p(['check'], { cwd: projectDir });
  assert.match(inside.stdout, /PASS \(3\/3 passed\)/);
  await assert.rejects(
    i2p(['check', 'definitely-missing'], { cwd: parent }),
    (err) => /no such directory/.test(err.stderr ?? ''),
  );
});

// Two prototypes side by side: the second `npm start` must fall forward to
// the next port (Vite-style), not crash with an unhandled EADDRINUSE stack.
// An explicit PORT never hunts — it fails with a one-line readable error.
test('server start() hunts past a busy port; explicit PORT fails with a clean message', async (t) => {
  const previousPort = process.env.PORT;
  delete process.env.PORT;
  try {
    for (const template of ['web', 'api']) {
      const projectDir = await scaffold(t, { template });
      const { start } = await import(pathToFileURL(join(projectDir, 'server.mjs')).href);

      const first = await start(0); // OS-assigned port, held open on purpose
      t.after(() => first.close());
      const hunted = await start(first.port); // no explicit PORT -> falls forward
      t.after(() => hunted.close());
      assert.notEqual(hunted.port, first.port, `${template}: expected a port beyond busy ${first.port}`);
      const health = await fetch(`http://127.0.0.1:${hunted.port}/api/health`);
      assert.equal(health.status, 200);

      process.env.PORT = String(first.port); // explicit PORT -> readable error, no raw stack
      await assert.rejects(start(), /Port \d+ is already in use/);
      delete process.env.PORT;

      // retries exhausted (zero allowed here) takes the same friendly exit,
      // naming the port that finally refused — not just the first busy one
      await assert.rejects(start(first.port, 0), new RegExp(`Port ${first.port} is already in use`));
    }
  } finally {
    if (previousPort === undefined) delete process.env.PORT;
    else process.env.PORT = previousPort;
  }
});

// The first-trial crash this branch kills, end to end: `npm start` with an
// explicit busy PORT must exit non-zero with the one-line message only —
// no unhandled EADDRINUSE stack, no EventEmitter internals on stderr.
test('npm start on a busy explicit PORT exits cleanly with the one-line error', async (t) => {
  const previousPort = process.env.PORT;
  delete process.env.PORT;
  try {
    for (const template of ['web', 'api']) {
      await t.test(template, async () => {
        const projectDir = await scaffold(t, { template });
        const { start } = await import(pathToFileURL(join(projectDir, 'server.mjs')).href);
        const holder = await start(0); // holds a port busy for the child
        t.after(() => holder.close());

        const child = spawn(process.execPath, ['server.mjs'], {
          cwd: projectDir,
          env: { ...process.env, PORT: String(holder.port) },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let output = '';
        child.stdout.on('data', (c) => { output += c; });
        child.stderr.on('data', (c) => { output += c; });
        const code = await new Promise((resolve) => {
          const timer = setTimeout(() => { child.kill('SIGKILL'); resolve('timeout'); }, 15_000);
          child.once('exit', (c) => { clearTimeout(timer); resolve(c); });
        });
        assert.notEqual(code, 'timeout', `server never exited; output: ${output}`);
        assert.equal(code, 1, `expected exit code 1; output: ${output}`);
        assert.match(output, new RegExp(`Port ${holder.port} is already in use`));
        assert.doesNotMatch(output, /node:internal|EventEmitter|^\s+at /m);
      });
    }
  } finally {
    if (previousPort === undefined) delete process.env.PORT;
    else process.env.PORT = previousPort;
  }
});

// The static guard must check the separator boundary: a sibling directory
// sharing the `public` prefix (public-secret/) must stay unreachable. Raw
// `../` is normalized away by every spec-compliant client, so the encoded
// form (`..%2F`) is what actually reaches the server's path decode.
test('web server rejects encoded ../ traversal into sibling prefix directories', async (t) => {
  const projectDir = await scaffold(t, { template: 'web' });
  const siblingDir = join(projectDir, 'public-secret');
  await mkdir(siblingDir, { recursive: true });
  await writeFile(join(siblingDir, 'secret.txt'), 'leaked');

  const { start } = await import(pathToFileURL(join(projectDir, 'server.mjs')).href);
  const app = await start(0);
  t.after(() => app.close());
  const res = await fetch(`http://127.0.0.1:${app.port}/..%2Fpublic-secret%2Fsecret.txt`);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'bad path');
});

// ---------------------------------------------------------------------------
// Regressions for the stress-suite findings (tests/stress.test.mjs). Each one
// pins a defect the seeded stress run caught on the unfixed tree.
// ---------------------------------------------------------------------------

// Raw node:http GET: fetch/URL normalize dot segments and reject malformed
// targets client-side, so they can never send the paths these tests need.
function rawGet(port, path) {
  return new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', (err) => resolve({ status: 0, body: err.code ?? String(err) }));
    req.setTimeout(5_000, () => req.destroy(new Error('timeout')));
    req.end();
  });
}

// A foreign project for verify: files = { relPath: contents }.
async function foreignProject(t, files) {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-foreign-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(join(dir, rel, '..'), { recursive: true });
    await writeFile(join(dir, rel), text);
  }
  return dir;
}
const verifyJson = async (dir) => JSON.parse((await i2p(['verify', dir, '--json']).catch((e) => e)).stdout);
const PASSING_TEST = "import test from 'node:test';\ntest('ok', () => {});\n";

// Stress H1: api-crud and auth-local persisted with bare concurrent writeFile
// calls on one path. A burst of POSTs interleaved them into a store with
// trailing garbage — the next start quarantined it and every row was gone.
test('concurrent api-crud and auth-local writes leave complete, parseable stores', async (t) => {
  const projectDir = await scaffold(t, { feature: 'api-crud', resource: 'items' });
  await i2p(['add', 'auth-local'], { cwd: projectDir });
  const { port, stop } = await bootServer(t, projectDir);
  try {
    const base = `http://127.0.0.1:${port}`;
    const post = (path, body) => fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    }).then((r) => r.status);
    const blob = 'x'.repeat(20_000);
    const created = await Promise.all(Array.from({ length: 150 }, (_, i) => post('/api/items', { i, blob })));
    assert.ok(created.every((s) => s === 201), `statuses: ${[...new Set(created)]}`);
    const items = JSON.parse(await readFile(join(projectDir, 'data', 'items.json'), 'utf8'));
    assert.equal(items.length, 150);
    // Shrinking writes are the sharp case: an older, LONGER snapshot landing
    // over a newer, shorter one used to leave trailing garbage behind.
    const deleted = await Promise.all(items.slice(0, 75).map((item) => fetch(`${base}/api/items/${item.id}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(60_000),
    }).then((r) => r.status)));
    assert.ok(deleted.every((s) => s === 204 || s === 200), `statuses: ${[...new Set(deleted)]}`);
    const remaining = JSON.parse(await readFile(join(projectDir, 'data', 'items.json'), 'utf8'));
    assert.deepEqual(remaining.map((x) => x.id).sort(), items.slice(75).map((x) => x.id).sort());

    const registered = await Promise.all(Array.from({ length: 20 }, (_, i) => post('/api/auth/register', { username: `user${i}`, password: 'correct horse battery' })));
    assert.ok(registered.every((s) => s === 201), `statuses: ${[...new Set(registered)]}`);
    const users = JSON.parse(await readFile(join(projectDir, 'data', 'users.json'), 'utf8'));
    assert.equal(users.length, 20);
  } finally {
    await stop();
  }
});

// Stress H16 (new, Windows): the temp-file + rename persist fails with a
// transient EPERM whenever another process holds the store open — measured at
// 2 in 3 renames under a concurrent reader — so writes 500ed and a repeated
// `check` flipped to FAIL. The stores retry the rename briefly. (POSIX rename
// never fails this way; there the test simply passes.)
test('store writes survive another process reading the store file', async (t) => {
  const projectDir = await scaffold(t, { feature: 'api-crud', resource: 'items' });
  const { port, stop } = await bootServer(t, projectDir);
  const post = (i) => fetch(`http://127.0.0.1:${port}/api/items`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ i }),
    signal: AbortSignal.timeout(30_000),
  }).then((r) => r.status);
  assert.equal(await post(-1), 201); // the store file exists before the reader starts
  const reader = spawn(process.execPath, ['-e', [
    "const { readFileSync } = require('node:fs');",
    "const end = Date.now() + 60_000;",
    "while (Date.now() < end) { try { readFileSync('data/items.json'); } catch {} }",
  ].join('\n')], { cwd: projectDir, stdio: 'ignore' });
  const readerExit = new Promise((resolve) => reader.once('exit', resolve));
  try {
    const statuses = [];
    for (let i = 0; i < 60; i++) statuses.push(await post(i));
    assert.deepEqual([...new Set(statuses)], [201]);
  } finally {
    reader.kill();
    await readerExit;
    await stop();
  }
});

// Stress H3 + crash: a malformed target ("//%5c..%5c" makes new URL throw,
// "/%E0%A4%A" makes decodeURIComponent throw) escaped the handler's try as an
// unhandled rejection and killed the server; inside a route it was a 500
// leaking "URI malformed". Both templates must answer 400 and stay up.
for (const template of ['web', 'api']) {
  test(`${template} server answers malformed request paths with 400 and stays up`, async (t) => {
    const projectDir = await scaffold(t, { template, feature: 'api-crud', resource: 'items' });
    const { port, stop } = await bootServer(t, projectDir);
    try {
      for (const path of ['//%5c..%5c', '/%E0%A4%A', '/api/items/%E0%A4%A', '/api/items/%']) {
        const res = await rawGet(port, path);
        assert.equal(res.status, 400, `${path} -> ${res.status} ${res.body}`);
        assert.doesNotMatch(res.body, /URI malformed|Invalid URL/);
      }
      assert.equal((await rawGet(port, '/api/health')).status, 200, 'server died on a malformed path');
    } finally {
      await stop();
    }
  });
}

// Stress H17 (seed 4242): JSON.parse accepts nesting that JSON.stringify
// cannot write back (it recurses), so ONE anonymous POST of a 20k-deep body
// was stored by api-crud and every later GET/POST of the resource answered
// 500 "Maximum call stack size exceeded" until a restart.
for (const template of ['web', 'api']) {
  test(`${template} server rejects absurdly nested JSON before a route can store it`, async (t) => {
    const projectDir = await scaffold(t, { template, feature: 'api-crud', resource: 'items' });
    const { port, stop } = await bootServer(t, projectDir); // routes load from the project cwd
    try {
      const base = `http://127.0.0.1:${port}/api/items`;
      const post = (body) => fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      const deep = `${'{"a":'.repeat(20_000)}1${'}'.repeat(20_000)}`;
      const rejected = await post(deep);
      assert.equal(rejected.status, 400);
      assert.match((await rejected.json()).error, /nested too deeply/);
      assert.equal((await fetch(base)).status, 200, 'the resource must still list');
      assert.equal((await post(JSON.stringify({ title: 'x', nested: { ok: [1, { two: 2 }] } }))).status, 201);
      // brackets inside strings (escaped quotes too) are text, not nesting
      assert.equal((await post(JSON.stringify({ title: `\\"${'[{'.repeat(300)}` }))).status, 201);
    } finally {
      await stop();
    }
  });
}

// Stress H8: the rate-limit and cors wrappers destructured the handler
// result, so a streaming handler (returns nothing) or a contract bug threw
// "is not iterable" instead of reaching the server's own guard.
test('rate-limit and cors wrappers pass a non-array handler result through', async (t) => {
  const projectDir = await scaffold(t, { feature: 'rate-limit' });
  await i2p(['add', 'cors'], { cwd: projectDir });
  const { rateLimit } = await import(pathToFileURL(join(projectDir, 'routes', 'ratelimit.mjs')).href);
  const { cors } = await import(pathToFileURL(join(projectDir, 'routes', 'cors.mjs')).href);
  const ctx = { req: { method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } } };
  for (const returned of [undefined, 'oops']) {
    assert.equal(await rateLimit({ max: 5 })(async () => returned)(ctx), returned);
    assert.equal(await cors()(async () => returned)(ctx), returned);
  }
  const [status, , headers] = await cors()(async () => [200, { ok: true }, null])(ctx);
  assert.equal(status, 200);
  assert.equal(headers.vary, 'Origin'); // null response headers still merge
});

// Stress H9: placeholders were replaced with string replacements, one key at
// a time. `$'`/`$&` expanded (pasting the rest of the manifest into itself —
// JSON.parse died AFTER every file was written), and later keys rescanned
// earlier values (`--name "$&"` became "{{name}}").
test('new keeps --name/--idea byte-identical: no $ patterns, no placeholder rescans', async (t) => {
  const name = "$& $' {{slug}}";
  const idea = "costs $' $` $$ more {{name}} __IDEA2PROTOTYPE_CMD__";
  const projectDir = await scaffold(t, { template: 'library', name, idea });
  const marker = JSON.parse(await readFile(join(projectDir, '.idea2prototype.json'), 'utf8'));
  assert.equal(marker.name, name);
  const spec = (await readFile(join(projectDir, 'PROTOTYPE.md'), 'utf8')).replaceAll('\r\n', '\n');
  assert.ok(spec.includes(`> Idea: ${idea}\n`), spec.split('\n').slice(0, 4).join('\n'));
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS/);
});

// Stress H10: U+2028 passed the control-character guard, but JS treats it as
// a line break — inside library/index.mjs's `//` header comment it ended the
// comment, and the fresh scaffold failed its own syntax check.
test('new rejects line/paragraph separators in --idea before writing', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'i2p-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const sepChar of [String.fromCharCode(0x2028), String.fromCharCode(0x2029)]) {
    const err = await i2p(['new', 'proj', '--template', 'library', '--idea', `a${sepChar}b`], { cwd: root }).then(() => null, (e) => e);
    assert.ok(err, 'a line separator in --idea must be rejected');
    assert.match(err.stderr, /^idea2prototype: invalid --idea value/);
    assert.deepEqual(await readdir(join(root, 'proj')).catch(() => []), []);
  }
});

// Stress H12: a hand-edited marker broke the engine — a UTF-8 BOM (Windows
// editors) read as "not valid JSON", and a missing or wrong-typed features
// list crashed add with a raw TypeError from .push.
test('hand-edited markers: BOM and missing features work, a bad features type dies readably', async (t) => {
  const projectDir = await scaffold(t, {});
  const markerPath = join(projectDir, '.idea2prototype.json');
  const good = JSON.parse(await readFile(markerPath, 'utf8'));

  await writeFile(markerPath, `${String.fromCharCode(0xfeff)}${JSON.stringify(good, null, 2)}`);
  await i2p(['add', 'cors'], { cwd: projectDir });
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS/);

  const { features, ...withoutFeatures } = good;
  await writeFile(markerPath, JSON.stringify(withoutFeatures));
  await i2p(['add', 'sse'], { cwd: projectDir });
  assert.deepEqual(JSON.parse(await readFile(markerPath, 'utf8')).features.map((f) => f.name), ['sse']);

  await writeFile(markerPath, JSON.stringify({ ...good, features: 'cors' }));
  const err = await i2p(['add', 'upload'], { cwd: projectDir }).then(() => null, (e) => e);
  assert.ok(err);
  assert.match(err.stderr, /^idea2prototype: \.idea2prototype\.json "features" must be a list/);
});

// Stress H11: concurrent adds each read-modify-wrote the marker, so features
// whose files landed on disk were silently missing from features[] (4 of 8
// lost on the first stress round).
test('concurrent adds on one project are all recorded in the marker', async (t) => {
  const projectDir = await scaffold(t, {});
  const adds = [['api-crud', '--resource', 'items'], ['api-crud', '--resource', 'notes'], ['auth-local'], ['upload'], ['rate-limit'], ['cors'], ['sse'], ['worker-jobs']];
  await Promise.all(adds.map((args) => i2p(['add', ...args], { cwd: projectDir })));
  const marker = JSON.parse(await readFile(join(projectDir, '.idea2prototype.json'), 'utf8'));
  const recorded = marker.features.map((f) => (f.resource ? `${f.name}:${f.resource}` : f.name)).sort();
  assert.deepEqual(recorded, adds.map(([f, , r]) => (r ? `${f}:${r}` : f)).sort());
});

// Stress H7: two checks on one project ran the generated tests against the
// same data/*.json at once and flipped one verdict to FAIL. Runs on a project
// now take a per-project lock: a live holder is waited for, a dead one's lock
// is taken over at once.
test('check waits for a live lock holder on the same project and takes over a dead one', async (t) => {
  const projectDir = await scaffold(t, {});
  const real = realpathSync.native(projectDir);
  const key = process.platform === 'win32' ? real.toLowerCase() : real;
  const lockPath = join(tmpdir(), `idea2prototype-${createHash('sha1').update(key).digest('hex').slice(0, 16)}.lock`);
  t.after(() => rm(lockPath, { force: true }));

  await writeFile(lockPath, '2147483646'); // no such process
  await i2p(['add', 'cors'], { cwd: projectDir, timeout: 30_000 });

  // alive holder (this test process): add and check must both wait for it
  for (const args of [['add', 'sse'], ['check']]) {
    await writeFile(lockPath, String(process.pid));
    const child = spawn(process.execPath, [SCRIPT, ...args], { cwd: projectDir, stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    t.after(() => child.kill());
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !/waiting for another run/.test(stderr)) await new Promise((r) => setTimeout(r, 100));
    assert.match(stderr, /waiting for another run \(pid \d+\)/, `${args[0]} did not wait`);
    assert.equal(child.exitCode, null, `${args[0]} must wait, not run alongside the holder`);
    await rm(lockPath);
    assert.equal(await exited, 0, stdout + stderr);
  }
  const marker = JSON.parse(await readFile(join(projectDir, '.idea2prototype.json'), 'utf8'));
  assert.deepEqual(marker.features.map((f) => f.name), ['cors', 'sse']);
});

// Review of H7: pids get recycled (fast on Windows), so a crashed holder's
// lock can name a pid that is alive again — every later run then waited out
// the full timeout and died. A lock older than any real run is stale.
test('a lock far older than any run is taken over even if its pid looks alive', async (t) => {
  const projectDir = await scaffold(t, {});
  const real = realpathSync.native(projectDir);
  const key = process.platform === 'win32' ? real.toLowerCase() : real;
  const lockPath = join(tmpdir(), `idea2prototype-${createHash('sha1').update(key).digest('hex').slice(0, 16)}.lock`);
  t.after(() => rm(lockPath, { force: true }));

  const cleanEnv = { ...process.env };
  delete cleanEnv.I2P_TEST_TIMEOUT_MS;
  await writeFile(lockPath, String(process.pid)); // alive: this test process
  const old = new Date(Date.now() - 31 * 60_000);
  await utimes(lockPath, old, old);
  const { stderr } = await i2p(['add', 'cors'], { cwd: projectDir, env: cleanEnv, timeout: 20_000 });
  assert.doesNotMatch(stderr, /waiting for another run/);
  const marker = JSON.parse(await readFile(join(projectDir, '.idea2prototype.json'), 'utf8'));
  assert.deepEqual(marker.features.map((f) => f.name), ['cors']);
});

// Review of Loop F1 (Cursor Bugbot): a raised I2P_TEST_TIMEOUT_MS lets one run
// legitimately take up to 30 minutes, but every lock was stale after 30 — a
// second run then took over the lock of a live one and both ran at once. The
// stale age follows the budget now; with the default it is still 30 minutes
// (the test above).
test("a raised test budget keeps a live holder's lock from being judged stale", async (t) => {
  const projectDir = await scaffold(t, {});
  const real = realpathSync.native(projectDir);
  const key = process.platform === 'win32' ? real.toLowerCase() : real;
  const lockPath = join(tmpdir(), `idea2prototype-${createHash('sha1').update(key).digest('hex').slice(0, 16)}.lock`);
  t.after(() => rm(lockPath, { force: true }));

  await writeFile(lockPath, String(process.pid)); // alive: this test process
  const old = new Date(Date.now() - 35 * 60_000); // past the default stale age
  await utimes(lockPath, old, old);
  const child = spawn(process.execPath, [SCRIPT, 'add', 'cors'], {
    cwd: projectDir,
    env: { ...process.env, I2P_TEST_TIMEOUT_MS: '900000' }, // a 15-minute budget: runs may last 30
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  t.after(() => child.kill());
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && child.exitCode === null && !/waiting for another run/.test(stderr)) await new Promise((r) => setTimeout(r, 100));
  assert.match(stderr, /waiting for another run \(pid \d+\)/, 'a lock younger than the budget allows must be waited for, not taken over');
  assert.equal(child.exitCode, null, 'add must wait, not run alongside the holder');
  assert.equal((await stat(lockPath)).mtimeMs < Date.now() - 30 * 60_000, true, 'the holder\'s lock was rewritten');
  assert.equal(await readFile(lockPath, 'utf8'), String(process.pid), 'the holder\'s lock pid was overwritten');
  await rm(lockPath); // the holder lets go
  assert.equal(await exited, 0, stderr);
  const marker = JSON.parse(await readFile(join(projectDir, '.idea2prototype.json'), 'utf8'));
  assert.deepEqual(marker.features.map((f) => f.name), ['cors']);
});

// Review of Loop F5 (CodeRabbit Major): the holder records its own stale-age
// limit in the lock file so a default-env waiter or doctor respects a live
// raised-budget run instead of taking over or flagging it stale, while a dead
// holder still recovers immediately.
test('a live holder records its raised lock budget so default-env add and doctor respect it while dead holders recover immediately', { timeout: 60_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  const sigDir = await mkdtemp(join(tmpdir(), 'i2p-lock-sig-'));
  t.after(() => rm(sigDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const readyFile = join(sigDir, 'ready');
  const releaseFile = join(sigDir, 'release');
  t.after(() => writeFile(releaseFile, 'go').catch(() => {}));
  await writeFile(join(projectDir, 'tests', 'zz-hold.test.mjs'), [
    "import test from 'node:test';",
    "import { existsSync, writeFileSync } from 'node:fs';",
    "test('hold lock briefly', async () => {",
    "  writeFileSync(process.env.I2P_HOLD_READY, 'ready');",
    '  const stop = Date.now() + 25_000;',
    '  while (Date.now() < stop && !existsSync(process.env.I2P_HOLD_RELEASE)) {',
    '    await new Promise((r) => setTimeout(r, 50));',
    '  }',
    '});',
    '',
  ].join('\n'));

  const real = realpathSync.native(projectDir);
  const key = process.platform === 'win32' ? real.toLowerCase() : real;
  const lockPath = join(tmpdir(), `idea2prototype-${createHash('sha1').update(key).digest('hex').slice(0, 16)}.lock`);
  const metaPath = `${lockPath}.meta`;
  t.after(() => rm(lockPath, { force: true }));
  t.after(() => rm(metaPath, { force: true }));

  const cleanEnv = { ...process.env };
  delete cleanEnv.I2P_TEST_TIMEOUT_MS;
  delete cleanEnv.NODE_TEST_CONTEXT;

  const holder = spawn(process.execPath, [SCRIPT, 'check'], {
    cwd: projectDir,
    env: { ...cleanEnv, I2P_TEST_TIMEOUT_MS: '900000', I2P_HOLD_READY: readyFile, I2P_HOLD_RELEASE: releaseFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const holderExited = new Promise((resolve) => holder.once('exit', resolve));
  let holderErr = '';
  holder.stderr.on('data', (c) => { holderErr += c; });
  t.after(() => holder.kill());

  const readyDeadline = Date.now() + 25_000;
  while (Date.now() < readyDeadline && holder.exitCode === null && !existsSync(readyFile)) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(existsSync(readyFile), `holder never reached test: ${holderErr}`);
  // Lock body stays a bare PID so older pinned engines (which parse Number(seen)) still read it.
  assert.equal(await readFile(lockPath, 'utf8'), String(holder.pid));
  const holderMeta = JSON.parse(await readFile(metaPath, 'utf8'));
  assert.equal(holderMeta.pid, holder.pid);
  assert.equal(holderMeta.maxAgeMs, 2_400_000);

  const old = new Date(Date.now() - 35 * 60_000);
  await utimes(lockPath, old, old);

  const doc = await i2p(['doctor'], { cwd: projectDir, env: cleanEnv });
  assert.match(doc.stdout, new RegExp(`lock\\s+WARN\\s+active lock file \\(35m old, pid ${holder.pid}\\)`));

  const waiter = spawn(process.execPath, [SCRIPT, 'add', 'cors'], {
    cwd: projectDir,
    env: cleanEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const waiterExited = new Promise((resolve) => waiter.once('exit', resolve));
  let waiterErr = '';
  waiter.stderr.on('data', (c) => { waiterErr += c; });
  t.after(() => waiter.kill());

  const waitDeadline = Date.now() + 15_000;
  while (Date.now() < waitDeadline && waiter.exitCode === null && !/waiting for another run/.test(waiterErr)) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.match(waiterErr, new RegExp(`waiting for another run \\(pid ${holder.pid}\\)`));
  assert.equal(waiter.exitCode, null, 'default-env add must wait for a live raised-budget holder');

  await writeFile(releaseFile, 'go');
  assert.equal(await holderExited, 0, holderErr);
  assert.equal(await waiterExited, 0, waiterErr);
  assert.equal(existsSync(metaPath), false, 'lock meta sidecar must be cleaned up on release');
  const marker = JSON.parse(await readFile(join(projectDir, '.idea2prototype.json'), 'utf8'));
  assert.deepEqual(marker.features.map((f) => f.name), ['cors']);

  // A stale meta sidecar from an earlier holder must not apply to a successor lock.
  await writeFile(lockPath, String(process.pid));
  await utimes(lockPath, old, old);
  await writeFile(metaPath, JSON.stringify({ pid: process.pid, dev: '0', ino: '0', maxAgeMs: 2_400_000 }));
  const successorDoc = await i2p(['doctor'], { cwd: projectDir, env: cleanEnv });
  assert.match(successorDoc.stdout, /lock\s+WARN\s+stale lock file \(35m old, pid \d+ — exceeds 30m limit\)/);
  await rm(lockPath, { force: true });
  await rm(metaPath, { force: true });

  // Dead holder with a valid generation-matched raised budget still recovers immediately.
  await writeFile(lockPath, '2147483646');
  const deadSt = await stat(lockPath, { bigint: true });
  await writeFile(metaPath, JSON.stringify({
    pid: 2147483646,
    dev: String(deadSt.dev),
    ino: String(deadSt.ino),
    maxAgeMs: 2_400_000,
  }));
  const deadDoc = await i2p(['doctor'], { cwd: projectDir, env: cleanEnv });
  assert.match(deadDoc.stdout, /lock\s+WARN\s+stale lock file \([^)]*pid 2147483646 — pid 2147483646 dead\)/);
  const recovered = await i2p(['add', 'rate-limit'], { cwd: projectDir, env: cleanEnv, timeout: 20_000 });
  assert.doesNotMatch(recovered.stderr, /waiting for another run/);
  assert.equal(existsSync(metaPath), false);
});

// Security review of Loop F8 (Cursor Security): `.meta` lives in the shared OS
// temp dir alongside `.lock`, so it must be created exclusively (`wx`) and
// never follow symlinks or crash takeover when a non-file obstacle occupies
// `${lockPath}.meta`.
test('lock meta sidecar replaces a stale regular file and tolerates a non-file obstacle during takeover', { timeout: 60_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  const sigDir = await mkdtemp(join(tmpdir(), 'i2p-meta-sig-'));
  t.after(() => rm(sigDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const readyFile = join(sigDir, 'ready');
  const releaseFile = join(sigDir, 'release');
  t.after(() => writeFile(releaseFile, 'go').catch(() => {}));
  await writeFile(join(projectDir, 'tests', 'zz-hold.test.mjs'), [
    "import test from 'node:test';",
    "import { existsSync, writeFileSync } from 'node:fs';",
    "test('hold lock briefly', async () => {",
    "  writeFileSync(process.env.I2P_HOLD_READY, 'ready');",
    '  const stop = Date.now() + 25_000;',
    '  while (Date.now() < stop && !existsSync(process.env.I2P_HOLD_RELEASE)) {',
    '    await new Promise((r) => setTimeout(r, 50));',
    '  }',
    '});',
    '',
  ].join('\n'));

  const real = realpathSync.native(projectDir);
  const key = process.platform === 'win32' ? real.toLowerCase() : real;
  const lockPath = join(tmpdir(), `idea2prototype-${createHash('sha1').update(key).digest('hex').slice(0, 16)}.lock`);
  const metaPath = `${lockPath}.meta`;
  t.after(() => rm(lockPath, { recursive: true, force: true }));
  t.after(() => rm(metaPath, { recursive: true, force: true }));

  const cleanEnv = { ...process.env };
  delete cleanEnv.I2P_TEST_TIMEOUT_MS;
  delete cleanEnv.NODE_TEST_CONTEXT;

  // 1. Stale regular `.meta` left behind after a crash is replaced by the new holder.
  await writeFile(metaPath, JSON.stringify({ pid: 1, dev: '0', ino: '0', maxAgeMs: 2_400_000 }));
  const holder = spawn(process.execPath, [SCRIPT, 'check'], {
    cwd: projectDir,
    env: { ...cleanEnv, I2P_TEST_TIMEOUT_MS: '900000', I2P_HOLD_READY: readyFile, I2P_HOLD_RELEASE: releaseFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const holderExited = new Promise((resolve) => holder.once('exit', resolve));
  let holderErr = '';
  holder.stderr.on('data', (c) => { holderErr += c; });
  t.after(() => holder.kill());

  const readyDeadline = Date.now() + 25_000;
  while (Date.now() < readyDeadline && holder.exitCode === null && !existsSync(readyFile)) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(existsSync(readyFile), `holder never reached test: ${holderErr}`);
  const st = await stat(lockPath, { bigint: true });
  const metaSt = await lstat(metaPath, { bigint: true });
  assert.equal(metaSt.mode & 0o444n, st.mode & 0o444n, 'lock meta sidecar must match lock readability across users');
  const freshMeta = JSON.parse(await readFile(metaPath, 'utf8'));
  assert.equal(freshMeta.pid, holder.pid);
  assert.equal(freshMeta.dev, String(st.dev));
  assert.equal(freshMeta.ino, String(st.ino));
  assert.equal(freshMeta.maxAgeMs, 2_400_000);
  await writeFile(releaseFile, 'go');
  assert.equal(await holderExited, 0, holderErr);
  assert.equal(existsSync(metaPath), false);

  // 2. Non-file obstacle (directory) at `.meta` must neither break stale takeover nor be deleted.
  await writeFile(lockPath, '2147483646');
  await mkdir(metaPath);
  const { stderr } = await i2p(['add', 'cors'], { cwd: projectDir, env: cleanEnv, timeout: 20_000 });
  assert.doesNotMatch(stderr, /waiting for another run/);
  assert.equal((await lstat(metaPath)).isDirectory(), true, 'non-file .meta obstacle must not be removed');
  const marker = JSON.parse(await readFile(join(projectDir, '.idea2prototype.json'), 'utf8'));
  assert.deepEqual(marker.features.map((f) => f.name), ['cors']);
});

// Review of H3: writeLockMeta returning false at acquire used to be silent, so
// a live holder with an unrecordable `.meta` was treated as stale after the
// default 30 minutes and could be taken over. The sidecar stays best-effort;
// the holder warns once and still runs.
test('a directory at the lock meta path warns once and the run still proceeds', { timeout: 60_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  const real = realpathSync.native(projectDir);
  const key = process.platform === 'win32' ? real.toLowerCase() : real;
  const lockPath = join(tmpdir(), `idea2prototype-${createHash('sha1').update(key).digest('hex').slice(0, 16)}.lock`);
  const metaPath = `${lockPath}.meta`;
  t.after(() => rm(lockPath, { force: true }));
  t.after(() => rm(metaPath, { recursive: true, force: true }));
  await mkdir(metaPath);

  const cleanEnv = { ...process.env };
  delete cleanEnv.I2P_TEST_TIMEOUT_MS;
  delete cleanEnv.NODE_TEST_CONTEXT;

  const { stderr } = await i2p(['add', 'cors'], { cwd: projectDir, env: cleanEnv, timeout: 20_000 });
  assert.doesNotMatch(stderr, /waiting for another run/);
  assert.equal((stderr.match(/could not record/g) || []).length, 1);
  assert.equal((await lstat(metaPath)).isDirectory(), true, 'non-file .meta obstacle must not be removed');
  const marker = JSON.parse(await readFile(join(projectDir, '.idea2prototype.json'), 'utf8'));
  assert.deepEqual(marker.features.map((f) => f.name), ['cors']);
});

test('lock meta sidecar never follows a pre-planted symlink on write, read, or release', { timeout: 60_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  const victimDir = await mkdtemp(join(tmpdir(), 'i2p-meta-sym-'));
  t.after(() => rm(victimDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const canary = join(victimDir, 'canary.txt');
  await writeFile(canary, 'do-not-overwrite\n');

  const real = realpathSync.native(projectDir);
  const key = process.platform === 'win32' ? real.toLowerCase() : real;
  const lockPath = join(tmpdir(), `idea2prototype-${createHash('sha1').update(key).digest('hex').slice(0, 16)}.lock`);
  const metaPath = `${lockPath}.meta`;
  t.after(() => rm(lockPath, { force: true }));
  t.after(() => rm(metaPath, { force: true }));

  try {
    await symlink(canary, metaPath);
  } catch (err) {
    t.skip(`symlink unavailable here (${err.code})`);
    return;
  }

  const cleanEnv = { ...process.env };
  delete cleanEnv.I2P_TEST_TIMEOUT_MS;
  delete cleanEnv.NODE_TEST_CONTEXT;

  // Write + release must not follow or unlink the pre-planted symlink.
  await i2p(['check'], { cwd: projectDir, env: { ...cleanEnv, I2P_TEST_TIMEOUT_MS: '900000' } });
  assert.equal(await readFile(canary, 'utf8'), 'do-not-overwrite\n', 'symlink target must not be overwritten');
  assert.equal((await lstat(metaPath)).isSymbolicLink(), true, 'pre-planted symlink must not be unlinked');

  // Read must not follow a symlink even if its target holds valid generation-matched JSON.
  await writeFile(lockPath, String(process.pid));
  const st = await stat(lockPath, { bigint: true });
  const old = new Date(Date.now() - 35 * 60_000);
  await utimes(lockPath, old, old);
  await writeFile(canary, JSON.stringify({
    pid: process.pid,
    dev: String(st.dev),
    ino: String(st.ino),
    maxAgeMs: 2_400_000,
  }));
  const doc = await i2p(['doctor'], { cwd: projectDir, env: cleanEnv });
  assert.match(doc.stdout, /lock\s+WARN\s+stale lock file \(35m old, pid \d+ — exceeds 30m limit\)/);

  // Stale takeover must also leave the symlink untouched while recovering the dead lock.
  await writeFile(lockPath, '2147483646');
  await i2p(['add', 'cors'], { cwd: projectDir, env: cleanEnv, timeout: 20_000 });
  assert.equal((await lstat(metaPath)).isSymbolicLink(), true, 'stale takeover must not unlink a symlink .meta');
});

// Review of H7 (CodeRabbit): when the lock cannot be created at all, add used
// to run UNLOCKED and could lose marker updates. add now refuses; check/verify
// only judge, so they warn and still deliver a verdict. The throwaway data
// directory then falls back to one inside the project — never the live data/
// — and is removed afterwards.
test('an uncreatable lock makes add refuse and check warn but still judge', async (t) => {
  const projectDir = await scaffold(t, {});
  const before = await readFile(join(projectDir, '.idea2prototype.json'), 'utf8');
  const missing = join(projectDir, 'no-such-tmp');
  const env = { ...process.env, TMPDIR: missing, TEMP: missing, TMP: missing };
  await assert.rejects(i2p(['add', 'cors'], { cwd: projectDir, env }), (err) => {
    assert.match(err.stderr, /cannot create the project lock .*refusing to modify the project unlocked/);
    return true;
  });
  assert.equal(await readFile(join(projectDir, '.idea2prototype.json'), 'utf8'), before);
  const { stdout, stderr } = await i2p(['check'], { cwd: projectDir, env });
  assert.match(stderr, /cannot create the project lock .*running without it/);
  assert.match(stderr, /cannot create a throwaway data directory .*using one inside the project/);
  assert.match(stdout, /PASS/);
  const left = await readdir(projectDir);
  assert.ok(!left.includes('data'), 'check wrote the live data/');
  assert.deepEqual(left.filter((f) => f.startsWith('.idea2prototype-check-data-')), [], 'check left its throwaway data directory behind');
});

// Review of H7 (CodeRabbit): two waiters that judged the same dead lock stale
// could each delete it — the second deleting the first's fresh lock — and run
// side by side. Takeover is serialized; a crowd of adds after a crash must
// still record every feature.
test('concurrent adds after a crashed holder all take turns and are all recorded', async (t) => {
  const projectDir = await scaffold(t, {});
  const real = realpathSync.native(projectDir);
  const key = process.platform === 'win32' ? real.toLowerCase() : real;
  const lockPath = join(tmpdir(), `idea2prototype-${createHash('sha1').update(key).digest('hex').slice(0, 16)}.lock`);
  t.after(() => rm(lockPath, { force: true }));
  await writeFile(lockPath, '2147483646'); // crashed holder: no such process
  const adds = [['api-crud', '--resource', 'items'], ['api-crud', '--resource', 'notes'], ['auth-local'], ['upload'], ['rate-limit'], ['cors'], ['sse'], ['worker-jobs']];
  await Promise.all(adds.map((args) => i2p(['add', ...args], { cwd: projectDir, timeout: 60_000 })));
  const marker = JSON.parse(await readFile(join(projectDir, '.idea2prototype.json'), 'utf8'));
  assert.equal(marker.features.length, adds.length);
});

// Stress F2 on Windows CI (seed 1337): a holder released the lock between a
// waiter's failed create and its read. The failed read/stat passed for an
// empty, ancient lock, so the takeover deleted the NEXT holder's just-created
// (still empty) lock, two adds ran at once, and the marker was torn. The
// preload widens both windows (see the fixture) to make the race reproducible:
// before the fix, about 1 round in 7 lost a feature (30 rounds: <1% miss).
test('lock takeover never deletes a just-created holder under widened race windows', { timeout: 600_000 }, async (t) => {
  if (!process.allowedNodeEnvironmentFlags.has('--import')) {
    t.skip('needs node --import (Node >= 18.18)');
    return;
  }
  const preload = pathToFileURL(join(HERE, 'fixtures', 'lock-race-preload.mjs')).href;
  const resources = Array.from({ length: 8 }, (_, i) => `res${i}`);
  for (let round = 0; round < 30; round++) {
    const projectDir = await scaffold(t, {});
    await Promise.all(resources.map((r) => run(process.execPath, ['--import', preload, SCRIPT, 'add', 'api-crud', '--resource', r], { cwd: projectDir, timeout: 120_000 })));
    const marker = JSON.parse(await readFile(join(projectDir, '.idea2prototype.json'), 'utf8'));
    assert.deepEqual(marker.features.map((f) => f.resource).sort(), [...resources].sort(), `round ${round}: a concurrent add was lost`);
  }
});

// Review of S1e (security review): a lock that exists but cannot be read
// (here a directory: EISDIR) retried at once with no sleep and no deadline —
// a busy loop forever. Only a vanished lock (ENOENT) retries at once; an
// unreadable one is waited on like a live holder.
test('an unreadable lock is waited on, not spun on, and released by its removal', async (t) => {
  const projectDir = await scaffold(t, {});
  const real = realpathSync.native(projectDir);
  const key = process.platform === 'win32' ? real.toLowerCase() : real;
  const lockPath = join(tmpdir(), `idea2prototype-${createHash('sha1').update(key).digest('hex').slice(0, 16)}.lock`);
  t.after(() => rm(lockPath, { recursive: true, force: true }));
  await mkdir(lockPath);
  const child = spawn(process.execPath, [SCRIPT, 'add', 'cors'], { cwd: projectDir, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  t.after(() => child.kill());
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !/waiting for another run/.test(stderr)) await new Promise((r) => setTimeout(r, 100));
  assert.match(stderr, /waiting for another run \(pid \?\)/, 'an unreadable lock must be waited on');
  assert.equal(child.exitCode, null);
  await rm(lockPath, { recursive: true });
  assert.equal(await exited, 0, stdout + stderr);
  const marker = JSON.parse(await readFile(join(projectDir, '.idea2prototype.json'), 'utf8'));
  assert.deepEqual(marker.features.map((f) => f.name), ['cors']);
});

// Stress H5: test output was capped at 16 MiB — a chatty but PASSING suite
// was killed with ENOBUFS and judged "? failed of ?".
test('verify passes a passing suite that logs 20 MiB', async (t) => {
  const dir = await foreignProject(t, {
    'loud.test.mjs': "import test from 'node:test';\nconst line = 'x'.repeat(1023);\ntest('loud but passing', () => { for (let i = 0; i < 20 * 1024; i++) console.log(line); });\n",
  });
  const verdict = await verifyJson(dir);
  assert.equal(verdict.status, 'PASS', JSON.stringify(verdict.steps));
});

// Stress H6: the syntax step walked dot-dirs, so build caches (.next/,
// .cache/) were judged as source — 200 generated files failed a real project.
test('verify does not judge build output in dot-dirs as source', async (t) => {
  const dir = await foreignProject(t, {
    'index.mjs': 'export const ok = 1;\n',
    'index.test.mjs': PASSING_TEST,
    '.cache/x/broken.js': 'this is not javascript (\n',
    '.next/server/chunk.js': 'export default {\n',
  });
  const verdict = await verifyJson(dir);
  assert.equal(verdict.status, 'PASS', JSON.stringify(verdict.steps));
  assert.equal(verdict.steps[0].files, 2);
});

// Stress H13: a root-level test file named "--x-test.mjs" was passed bare to
// node --test, parsed as a flag ("bad option"), and failed the run.
test('verify runs a root-level dash-led test file as a file, not a flag', async (t) => {
  const dir = await foreignProject(t, { '--x-test.mjs': PASSING_TEST });
  const verdict = await verifyJson(dir);
  assert.equal(verdict.status, 'PASS', JSON.stringify(verdict.steps));
  assert.match(verdict.steps[1].detail, /1 tests passed \(1 file\)/);
});

// Stress H14: map read every *.js entry with no error handling — a dangling
// symlink killed the whole command with a raw ENOENT.
test('map skips a dangling .js symlink instead of dying', async (t) => {
  const dir = await foreignProject(t, { 'index.mjs': 'export const ok = 1;\n' });
  try {
    await symlink(join(dir, 'missing.js'), join(dir, 'dangling.js'));
  } catch (err) {
    t.skip(`symlink unavailable here (${err.code})`);
    return;
  }
  const { stdout } = await i2p(['map', dir, '--json']);
  const map = JSON.parse(stdout);
  assert.deepEqual(map.files.map((f) => f.path), ['index.mjs']);
  assert.deepEqual(map.unreadable, ['dangling.js']);
});

// Review of H14 (CodeRabbit): an unreadable ROOT was swallowed (its prefix is
// empty), so map reported "0 code files" with no hint why.
test('map reports an unreadable root instead of an empty success', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) {
    t.skip('needs POSIX permissions and a non-root user');
    return;
  }
  const dir = await foreignProject(t, { 'index.mjs': 'export const ok = 1;\n' });
  await chmod(dir, 0o000);
  let map;
  try {
    map = JSON.parse((await i2p(['map', dir, '--json'])).stdout);
  } finally {
    await chmod(dir, 0o755); // before the after-hook rm, which needs to list it
  }
  assert.deepEqual(map.unreadable, ['.']);
});

test('add validation keeps the web project green and grows test count', async (t) => {
  const projectDir = await scaffold(t, { feature: 'validation' });
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /27 tests passed/); // 3 web + 24 validation (13 flat + 11 object-form)
});

// REGRESSION: validated({ count: 'integer' }) used to import cleanly, so check
// PASSed and every request answered 400 blaming the client. The schema is
// checked when the wrapper is created, so the route fails at import and the
// syntax step names the file. A valid schema still passes check.
test('validation bad schema fails check at import and a valid schema still passes', { timeout: 180_000 }, async (t) => {
  const badDir = await scaffold(t, { feature: 'validation' });
  await mkdir(join(badDir, 'routes'), { recursive: true });
  await writeFile(join(badDir, 'routes', 'counted.mjs'), [
    "import { validated } from '../validation.mjs';",
    'export default {',
    "  path: '/api/counted',",
    "  methods: { POST: validated({ count: 'integer' })(async () => [200, { ok: true }]) },",
    '};',
    '',
  ].join('\n'));
  const report = await checkJson(badDir);
  assert.equal(report.status, 'FAIL');
  const syntax = stepNamed(report, 'syntax');
  assert.equal(syntax.status, 'fail');
  assert.equal(syntax.detail, 'route contract: routes/counted.mjs');
  assert.deepEqual(syntax.notes, [
    'routes/counted.mjs: import failed: invalid validation schema: field "count" has tag "integer" — use one of string, number, boolean, array, optionally ending in "?"',
  ]);
  assert.equal(stepNamed(report, 'tests').status, 'skip');
  assert.equal(stepNamed(report, 'boot').status, 'skip');

  const goodDir = await scaffold(t, { feature: 'validation' });
  await mkdir(join(goodDir, 'routes'), { recursive: true });
  await writeFile(join(goodDir, 'routes', 'counted.mjs'), [
    "import { validated } from '../validation.mjs';",
    'export default {',
    "  path: '/api/counted',",
    "  methods: { POST: validated({ count: 'number' })(async () => [200, { ok: true }]) },",
    '};',
    '',
  ].join('\n'));
  const { stdout } = await i2p(['check'], { cwd: goodDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /27 tests passed/); // 3 web + 24 validation (13 flat + 11 object-form)
});

test('add api-crud refuses validation as a reserved resource name (both add orders)', async (t) => {
  const bare = await scaffold(t, {});
  await assert.rejects(
    i2p(['add', 'api-crud', '--resource', 'validation'], { cwd: bare }),
    (err) => /is reserved/.test(err.stderr) && /validation/.test(err.stderr),
  );
  // the map is static, so the refusal must hold even after validation itself was added
  const withValidation = await scaffold(t, { feature: 'validation' });
  await assert.rejects(
    i2p(['add', 'api-crud', '--resource', 'validation'], { cwd: withValidation }),
    (err) => /is reserved/.test(err.stderr) && /validation/.test(err.stderr),
  );
});

test('add validation rejects cli template', async (t) => {
  const projectDir = await scaffold(t, { template: 'cli' });
  await assert.rejects(
    i2p(['add', 'validation'], { cwd: projectDir }),
    (err) => /validation applies to web\/api templates/.test(err.stderr),
  );
});

// ---------------------------------------------------------------------------
// doctor: read-only project diagnostics
// ---------------------------------------------------------------------------
// A filled spec: the skeleton's Goal and Core flows sections, with content.
const FILLED_SPEC = '# Prototype spec\n\n## Goal\n<!-- What "done" means. -->\n- A todo list someone can demo\n\n## Core flows\n1. Add a todo and see it listed\n\n## Out of scope\n-\n';

test('doctor on a clean web scaffold exits 0 with all checks present and no warn on stores/lock', async (t) => {
  const projectDir = await scaffold(t, { template: 'web', name: 'My App', idea: 'todo list' });
  await writeFile(join(projectDir, 'PROTOTYPE.md'), FILLED_SPEC);
  const { stdout } = await i2p(['doctor'], { cwd: projectDir });
  assert.match(stdout, /Idea2Prototype doctor/);
  assert.match(stdout, /node\s+PASS/);
  assert.match(stdout, /marker\s+PASS/);
  assert.match(stdout, /engine\s+PASS/);
  assert.match(stdout, /lock\s+PASS/);
  assert.match(stdout, /stores\s+PASS/);
  assert.match(stdout, /check-script\s+PASS/);
  assert.match(stdout, /gitignore\s+PASS/);
  assert.match(stdout, /spec\s+PASS/);
  assert.match(stdout, /routes-vs-manifest\s+PASS/);
  assert.match(stdout, /route-exports\s+PASS/);
  assert.doesNotMatch(stdout, /stores\s+WARN/);
  assert.doesNotMatch(stdout, /lock\s+WARN/);

  const jsonRes = await i2p(['doctor', '--json'], { cwd: projectDir });
  const doc = JSON.parse(jsonRes.stdout);
  assert.equal(doc.tool, 'idea2prototype');
  // macOS getcwd() canonicalizes /var -> /private/var, so compare real paths
  assert.equal(doc.project, realpathSync(projectDir));
  assert.ok(Array.isArray(doc.checks));
  assert.equal(doc.checks.length, 10);
  const names = doc.checks.map((c) => c.name);
  assert.deepEqual(names, ['node', 'marker', 'engine', 'lock', 'stores', 'check-script', 'gitignore', 'spec', 'routes-vs-manifest', 'route-exports']);
  assert.ok(doc.checks.every((c) => c.status === 'pass'));
});

test('doctor reports engine drift when marker version differs from running engine', async (t) => {
  const projectDir = await scaffold(t, {});
  const markerPath = join(projectDir, '.idea2prototype.json');
  const marker = JSON.parse(await readFile(markerPath, 'utf8'));
  marker.version = '0.9.0';
  await writeFile(markerPath, JSON.stringify(marker, null, 2) + '\n');

  const { stdout } = await i2p(['doctor'], { cwd: projectDir });
  assert.match(stdout, /engine\s+NOTE\s+scaffolded by v0\.9\.0, engine v/);
});

test('doctor warns on quarantined corrupt data stores and names them', async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'data'), { recursive: true });
  await writeFile(join(projectDir, 'data', 'x.json.corrupt-123'), 'broken json');

  const { stdout } = await i2p(['doctor'], { cwd: projectDir });
  assert.match(stdout, /stores\s+WARN/);
  assert.match(stdout, /x\.json\.corrupt-123/);
});

test('doctor reports a stale lock file and does not delete or acquire it', async (t) => {
  const projectDir = await scaffold(t, {});
  const real = realpathSync.native(projectDir);
  const key = process.platform === 'win32' ? real.toLowerCase() : real;
  const lockPath = join(tmpdir(), `idea2prototype-${createHash('sha1').update(key).digest('hex').slice(0, 16)}.lock`);
  t.after(() => rm(lockPath, { force: true }));

  const cleanEnv = { ...process.env };
  delete cleanEnv.I2P_TEST_TIMEOUT_MS;
  await writeFile(lockPath, String(process.pid));
  const old = new Date(Date.now() - 31 * 60_000);
  await utimes(lockPath, old, old);

  const { stdout } = await i2p(['doctor'], { cwd: projectDir, env: cleanEnv });
  assert.match(stdout, /lock\s+WARN/);
  assert.match(stdout, /stale/);
  assert.ok(existsSync(lockPath), 'doctor must not delete the lock file');
  const content = await readFile(lockPath, 'utf8');
  assert.equal(content, String(process.pid), 'doctor must not acquire or overwrite the lock');
});

// Same review as the lock takeover above: doctor judges a lock by the same
// stale age a run uses, so it must follow I2P_TEST_TIMEOUT_MS too — otherwise
// it would call a live run's lock stale and send the user to delete it.
test('doctor calls a 35-minute-old lock stale by default and active with a raised test budget', async (t) => {
  const projectDir = await scaffold(t, {});
  const real = realpathSync.native(projectDir);
  const key = process.platform === 'win32' ? real.toLowerCase() : real;
  const lockPath = join(tmpdir(), `idea2prototype-${createHash('sha1').update(key).digest('hex').slice(0, 16)}.lock`);
  t.after(() => rm(lockPath, { force: true }));

  const cleanEnv = { ...process.env };
  delete cleanEnv.I2P_TEST_TIMEOUT_MS;
  await writeFile(lockPath, String(process.pid));
  const old = new Date(Date.now() - 35 * 60_000);
  await utimes(lockPath, old, old);

  const byDefault = await i2p(['doctor'], { cwd: projectDir, env: cleanEnv });
  assert.match(byDefault.stdout, /lock\s+WARN\s+stale lock file \(35m old, pid \d+ — exceeds 30m limit\)/);
  const raised = await i2p(['doctor'], { cwd: projectDir, env: { ...cleanEnv, I2P_TEST_TIMEOUT_MS: '900000' } });
  assert.match(raised.stdout, /lock\s+WARN\s+active lock file \(35m old, pid \d+\)/);
  assert.equal(await readFile(lockPath, 'utf8'), String(process.pid), 'doctor must not touch the lock file');
});

test('doctor dies on a foreign directory without .idea2prototype.json', async (t) => {
  const emptyDir = await mkdtemp(join(tmpdir(), 'i2p-foreign-'));
  t.after(() => rm(emptyDir, { recursive: true, force: true }));

  await assert.rejects(
    i2p(['doctor'], { cwd: emptyDir }),
    (err) => /not a idea2prototype project/.test(err.stderr),
  );
});

// #102: a scaffold with --idea has no placeholder, but its Goal and Core
// flows are still the skeleton's bare "-" / "1." — and a brainstorm2idea
// handoff of an unfilled brief fills them with "TODO:" lines. Neither is a
// spec; prose and list items both are.
test('doctor notes a spec whose Goal or Core flows are still empty', async (t) => {
  const projectDir = await scaffold(t, { template: 'web', idea: 'todo list' });
  const skeleton = await i2p(['doctor'], { cwd: projectDir });
  assert.match(skeleton.stdout, /spec\s+NOTE\s+PROTOTYPE\.md Goal and Core flows are still empty/);

  const specPath = join(projectDir, 'PROTOTYPE.md');
  await writeFile(specPath, '# Spec\r\n\r\n## Goal\r\n- TODO: Define the primary user problem\r\n\r\n## Core flows\r\nSomeone adds a todo and sees it listed.\r\n');
  const todo = await i2p(['doctor'], { cwd: projectDir });
  assert.match(todo.stdout, /spec\s+NOTE\s+PROTOTYPE\.md Goal is still empty/);

  // Review (CodeRabbit): only a "TODO:" placeholder is empty — an item that
  // starts with the word is content.
  await writeFile(specPath, '# Spec\n\n## Goal\n- Todo list for shared errands\n\n## Core flows\n1. Add an errand and see it listed\n');
  const word = await i2p(['doctor', '--json'], { cwd: projectDir });
  assert.equal(JSON.parse(word.stdout).checks.find((c) => c.name === 'spec').status, 'pass');

  // Review (CodeRabbit): with both headings, the one named is the one read —
  // a filled Core flows ahead of an empty Public API is not a filled API.
  await writeFile(specPath, '# Spec\n\n## Goal\n- Slugify strings\n\n## Core flows\n1. Call slugify\n\n## Public API\n-\n');
  const both = await i2p(['doctor'], { cwd: projectDir });
  assert.match(both.stdout, /spec\s+NOTE\s+PROTOTYPE\.md Public API is still empty/);

  await writeFile(specPath, FILLED_SPEC);
  const filled = await i2p(['doctor', '--json'], { cwd: projectDir });
  assert.equal(JSON.parse(filled.stdout).checks.find((c) => c.name === 'spec').status, 'pass');

  const library = await scaffold(t, { template: 'library', idea: 'slugify strings' });
  const lib = await i2p(['doctor'], { cwd: library });
  assert.match(lib.stdout, /spec\s+NOTE\s+PROTOTYPE\.md Goal and Public API are still empty/);

  // A spec restructured without those sections is the user's: not judged.
  await writeFile(specPath, '# Spec\n\n## Story\nSomeone keeps a todo list.\n');
  const restructured = await i2p(['doctor'], { cwd: projectDir });
  assert.match(restructured.stdout, /spec\s+PASS\s+PROTOTYPE\.md present \(no Goal or Core flows section to judge\)/);
});

test('doctor reports note on untouched placeholder in PROTOTYPE.md', async (t) => {
  const projectDir = await scaffold(t, { template: 'web' });
  const { stdout } = await i2p(['doctor'], { cwd: projectDir });
  assert.match(stdout, /spec\s+NOTE/);
  assert.match(stdout, /placeholder/);
});

test('doctor reports note on unclaimed routes or removed feature files without failing', async (t) => {
  const projectDir = await scaffold(t, { feature: 'api-crud', resource: 'items' });
  await writeFile(join(projectDir, 'routes', 'custom.mjs'), 'export default [];\n');
  const { stdout } = await i2p(['doctor'], { cwd: projectDir });
  assert.match(stdout, /routes-vs-manifest\s+NOTE/);
  assert.match(stdout, /unclaimed route/);
});

test('doctor accepts target directory argument', async (t) => {
  const projectDir = await scaffold(t, { template: 'web', name: 'My App', idea: 'todo list' });
  const { stdout } = await i2p(['doctor', 'app'], { cwd: dirname(projectDir) });
  assert.match(stdout, /Idea2Prototype doctor/);
  assert.match(stdout, /node\s+PASS/);
  await assert.rejects(
    i2p(['doctor', 'nonexistent-directory-xyz'], { cwd: dirname(projectDir) }),
    (err) => /no such directory/.test(err.stderr),
  );
});

test('doctor diagnoses damaged marker feature records instead of crashing', async (t) => {
  const projectDir = await scaffold(t, { feature: 'validation' });
  const markerPath = join(projectDir, '.idea2prototype.json');
  const marker = JSON.parse(await readFile(markerPath, 'utf8'));
  marker.features.push(null, { name: 'constructor' }); // malformed + inherited-name trap
  await writeFile(markerPath, JSON.stringify(marker, null, 2));
  const { stdout } = await i2p(['doctor'], { cwd: projectDir });
  assert.match(stdout, /marker\s+WARN.*1 malformed feature record/);
  // the {name:'constructor'} entry is structurally valid but unknown — the
  // own-property lookup must ignore it, not call Object constructor's files()
  assert.match(stdout, /routes-vs-manifest\s+PASS/);
});

test('doctor warns on scripts.check that pins something other than this engine', async (t) => {
  const projectDir = await scaffold(t, {});
  const pkgPath = join(projectDir, 'package.json');
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  const bogus = [
    'npx -y some-other-package check',              // wrong package
    'npx -y @ahmed-3m/idea2prototype check',        // right package, unversioned
    'node missing-file.mjs check',                  // not this engine's script
  ];
  for (const cmd of bogus) {
    pkg.scripts.check = cmd;
    await writeFile(pkgPath, JSON.stringify(pkg, null, 2));
    const { stdout } = await i2p(['doctor'], { cwd: projectDir });
    assert.match(stdout, /check-script\s+WARN/, `must warn on: ${cmd}`);
  }
  // the real generated forms still pass
  pkg.scripts.check = `npx -y @ahmed-3m/idea2prototype@1.1.0 check`;
  await writeFile(pkgPath, JSON.stringify(pkg, null, 2));
  const { stdout } = await i2p(['doctor'], { cwd: projectDir });
  assert.match(stdout, /check-script\s+PASS.*registry/);
});

test('doctor --json carries the top-level status and reports a fresh active lock without deleting it', async (t) => {
  const projectDir = await scaffold(t, { template: 'web', name: 'My App', idea: 'todo list' });
  const clean = JSON.parse((await i2p(['doctor', '--json'], { cwd: projectDir })).stdout);
  assert.equal(clean.status, 'PASS');

  // a fresh lock held by a live pid (this test runner) is an ACTIVE warning,
  // never stale, and doctor must leave it in place
  const { createHash } = await import('node:crypto');
  const { realpathSync: rps } = await import('node:fs');
  const key = process.platform === 'win32' ? rps.native(projectDir).toLowerCase() : rps.native(projectDir);
  const lockPath = join(tmpdir(), `idea2prototype-${createHash('sha1').update(key).digest('hex').slice(0, 16)}.lock`);
  await writeFile(lockPath, String(process.pid));
  t.after(() => rm(lockPath, { force: true }));
  const { stdout } = await i2p(['doctor'], { cwd: projectDir });
  assert.match(stdout, /lock\s+WARN\s+active lock file/);
  assert.ok(existsSync(lockPath), 'doctor must not delete the lock it observed');
});

test('doctor warns when the marker features field is not a list', async (t) => {
  const projectDir = await scaffold(t, {});
  const markerPath = join(projectDir, '.idea2prototype.json');
  const marker = JSON.parse(await readFile(markerPath, 'utf8'));
  marker.features = {};
  await writeFile(markerPath, JSON.stringify(marker, null, 2));
  const { stdout } = await i2p(['doctor'], { cwd: projectDir });
  assert.match(stdout, /marker\s+WARN.*"features" is not a list/);
});

// ---------------------------------------------------------------------------
// Regressions from the 2026-12-07 review (gitignore shipping, budgets, doctor)
// ---------------------------------------------------------------------------

test('a scaffold built from the npm package shape still gets a .gitignore for every template', async (t) => {
  const holder = await mkdtemp(join(tmpdir(), 'i2p-packshape-'));
  t.after(() => rm(holder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const skill = join(holder, 'node_modules', '@ahmed-3m', 'idea2prototype', 'skills', 'idea2prototype');
  // npm pack drops every file named .gitignore. The templates ship .gitignore.tmpl
  // instead; `new` renames it. This copy is that package shape.
  await cp(join(HERE, '..', 'skills', 'idea2prototype'), skill, {
    recursive: true,
    filter: (src) => !src.endsWith('.gitignore'),
  });
  const engine = join(skill, 'scripts', 'idea2prototype.mjs');
  for (const template of ['web', 'api', 'cli', 'worker', 'library']) {
    await run(process.execPath, [engine, 'new', template, '--template', template], { cwd: holder, timeout: 60_000 });
    const text = await readFile(join(holder, template, '.gitignore'), 'utf8');
    for (const rule of ['data/', 'node_modules/', '.env', 'uploads/']) {
      assert.match(text, new RegExp(`^${rule.replace(/[./]/g, '\\$&')}$`, 'm'), `${template} .gitignore lacks ${rule}`);
    }
  }
});

test('uploads/ is ignored in an upload scaffold', async (t) => {
  const project = await scaffold(t, { feature: 'upload' });
  assert.match(await readFile(join(project, '.gitignore'), 'utf8'), /^uploads\/$/m);
});

test('check never writes the live uploads/ directory', { timeout: 180_000 }, async (t) => {
  const project = await scaffold(t, { feature: 'upload' });
  const uploads = join(project, 'uploads');
  const check = () => i2p(['check'], { cwd: project }).catch((err) => {
    throw new Error(`check failed:\n${err.stdout ?? ''}${err.stderr ?? ''}`);
  });
  await check();
  assert.ok(!existsSync(uploads), 'check created uploads/ in the project');
  // A file a demo already stored. Creating and deleting anything beside it
  // moves the folder's mtime, even when the listing ends up the same.
  await mkdir(uploads);
  await writeFile(join(uploads, 'live.txt'), 'demo file');
  const old = new Date('2020-01-01T00:00:00Z');
  await utimes(uploads, old, old);
  await check();
  assert.deepEqual(await readdir(uploads), ['live.txt']);
  assert.ok((await stat(uploads)).mtimeMs < Date.now() - 24 * 60 * 60_000, 'check wrote to the live uploads/');
});

// Run bare, the generated tests do use the project's uploads/ — and must
// remove what they stored.
test('upload generated tests, run bare, leave nothing in uploads/', async (t) => {
  const project = await scaffold(t, { feature: 'upload' });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'NODE_TEST_CONTEXT' && k !== 'I2P_DATA_DIR' && k !== 'HOST'));
  await run(process.execPath, ['--test', join('tests', 'uploads.test.mjs')], { cwd: project, env, timeout: 120_000 });
  assert.deepEqual(await readdir(join(project, 'uploads')), []);
});

test('I2P_TEST_TIMEOUT_MS rejects an invalid value and a hanging test gets a timeout verdict naming the bound that cut it', { timeout: 90_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-budget-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await writeFile(join(dir, 'a.test.mjs'), [
    "import test from 'node:test';",
    "test('hangs', () => new Promise(() => {}));",
    'setInterval(() => {}, 1000);',
    '',
  ].join('\n'));
  for (const bad of ['soon', '99']) {
    await assert.rejects(
      i2p(['verify'], { cwd: dir, env: { ...process.env, I2P_TEST_TIMEOUT_MS: bad } }),
      (err) => /I2P_TEST_TIMEOUT_MS must be a whole number of milliseconds >= 100/.test(`${err.stderr}\n${err.message}`),
      `expected a rejection for I2P_TEST_TIMEOUT_MS=${bad}`,
    );
  }
  // The same hanging test is ended by whichever bound comes first, and the
  // verdict names that bound. Node 24's runner reports the test at the budget
  // but the interval keeps the process alive, so the spawn budget — floored at
  // 10 s — is what ends the run. Node 22's runner applies --test-timeout to the
  // whole file and ends the run itself at the budget. Both are timeout
  // verdicts; "? failed of ?" and spawn plumbing are regressions (#57.3).
  for (const ms of ['100', '1000']) {
    const err = await i2p(['verify', '--json'], {
      cwd: dir,
      env: { ...process.env, I2P_TEST_TIMEOUT_MS: ms },
    }).then(() => null, (e) => e);
    assert.ok(err, `t=${ms} must fail the hanging test`);
    const tests = JSON.parse(err.stdout).steps.find((s) => s.name === 'tests');
    assert.ok(
      tests.detail === 'tests timed out after 10s — no summary produced'
        || tests.detail === `tests timed out — the runner's own timeout killed the blocked test (after ${ms}ms)`,
      `t=${ms} detail: ${tests?.detail}`,
    );
  }
});

test('a passing test that prints unknown option runs exactly once', async (t) => {
  const holder = await mkdtemp(join(tmpdir(), 'i2p-once-'));
  t.after(() => rm(holder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await i2p(['new', 'app'], { cwd: holder });
  const project = join(holder, 'app');
  const counter = join(holder, 'runs.txt');
  await writeFile(join(project, 'tests', 'zz-usage.test.mjs'), [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { appendFileSync } from 'node:fs';",
    "test('our CLI usage names the unknown option', () => {",
    "  assert.match(\"error: unknown option '--foo'\", /unknown option/);",
    "  appendFileSync(process.env.I2P_COUNTER_FILE, 'ran\\n');",
    "  console.log(\"usage: error: unknown option '--foo'\");",
    "  console.log('node: bad option: --bar');",
    '});',
    '',
  ].join('\n'));
  await i2p(['check'], { cwd: project, env: { ...process.env, I2P_COUNTER_FILE: counter } });
  const runs = (await readFile(counter, 'utf8')).match(/ran/g)?.length ?? 0;
  assert.equal(runs, 1, `test file executed ${runs}x`);
});

// Review of Loop F1 (CodeRabbit): on Node < 20.11 the bare fallback drops
// --test-timeout. When the user explicitly set I2P_TEST_TIMEOUT_MS, say so on
// stderr instead of letting them think each test is bounded by it.
test('on a Node whose test runner lacks --test-timeout, setting I2P_TEST_TIMEOUT_MS warns on stderr', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-notimeout-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await writeFile(join(dir, 'a.test.mjs'), "import test from 'node:test';\ntest('ok', () => {});\n");
  const cleanEnv = { ...process.env };
  delete cleanEnv.NODE_TEST_CONTEXT;
  delete cleanEnv.I2P_TEST_TIMEOUT_MS;
  const probe = spawnSync(process.execPath, ['--test', '--test-timeout=30000', 'a.test.mjs'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 45_000,
    env: cleanEnv,
  });
  if (probe.error) throw probe.error;
  if (probe.status === 0) {
    return t.skip('this Node supports --test-timeout');
  }
  assert.match(probe.stderr ?? '', /: bad option: --test-timeout\b/, `unexpected probe failure (status ${probe.status}): ${probe.stderr}`);
  const silent = await i2p(['verify'], { cwd: dir, env: cleanEnv });
  assert.doesNotMatch(silent.stderr, /no --test-timeout/);
  const warned = await i2p(['verify'], { cwd: dir, env: { ...cleanEnv, I2P_TEST_TIMEOUT_MS: '1000' } });
  assert.match(warned.stdout, /PASS \(2\/3 passed\)/);
  assert.match(warned.stderr, /this Node's test runner has no --test-timeout — I2P_TEST_TIMEOUT_MS sets only the whole-run budget \(10s\)/);
});

// What the tests step says when every reported test passed and a bound still
// had to end the run — one wording per bound. Node 24's runner never fires for
// a leaked handle, so the spawn budget ends the run; Node 22's runner applies
// --test-timeout to the whole file and ends it at the budget, naming the file.
const LEAK_BY_SPAWN_BUDGET = {
  detail: '1 test passed, but the run never finished — a leaked handle or a suite slower than the spawn budget',
  notes: [
    'a leaked handle (timer, socket, or server) keeps the process open after the last passing test, or the suite ran out of spawn budget',
    'the test budget is I2P_TEST_TIMEOUT_MS (whole milliseconds, minimum 100); the spawn budget scales with it',
  ],
};
// The family fixtures below use a 3000ms budget: Node 20.11-22 bound the
// whole FILE by --test-timeout from the moment it starts loading, so a budget
// near Node's own boot time can fire before any test reports and the verdict
// becomes the bare timeout — a machine that booted slowly looked like a code
// regression. 3000ms keeps boot comfortably inside the budget on loaded CI.
const LEAK_BY_RUNNER = (file) => ({
  detail: `1 test passed, but ${file} never finished — a leaked handle, a test that never settles, or a file that needs more than the budget`,
  notes: [
    'on this Node version the runner applies the budget to the whole test FILE (all of its tests together), not to one test — Node 24 and newer apply it to each test',
    'the budget is I2P_TEST_TIMEOUT_MS (whole milliseconds, minimum 100): raise it if the file is merely long, otherwise find the handle, or the test that never settles, that keeps it open',
  ],
});
const testsStep = (err) => JSON.parse(err.stdout).steps.find((s) => s.name === 'tests');

// Does this Node's runner apply --test-timeout to the whole FILE (Node
// 20.11–22) or to each test (Node 24 and newer)? Measured on the runner, not
// looked up by version: a file that spends longer than the budget before its
// only — passing — test times out only on a file-level runner.
async function runnerBoundsTheWholeFile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-runner-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await writeFile(join(dir, 'probe.test.mjs'), [
    "import test from 'node:test';",
    'await new Promise((resolve) => setTimeout(resolve, 700));',
    "test('past the budget, but instant', () => {});",
    '',
  ].join('\n'));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const res = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-timeout=300', 'probe.test.mjs'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 30_000,
    env,
  });
  const out = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  if (res.error) throw new Error(`whole-file timeout probe failed: ${res.error.message}`);
  if (/test timed out after 300ms/.test(out)) return true;
  if (res.status === 0 || /: bad option: --test-timeout\b/.test(res.stderr ?? '')) return false;
  throw new Error(`inconclusive whole-file timeout probe (status=${res.status}): ${out}`);
}

test('tests that pass and then keep the process alive are diagnosed as a leaked handle or a slow suite', { timeout: 60_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-leak-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await writeFile(join(dir, 'a.test.mjs'), [
    "import test from 'node:test';",
    "test('passes instantly', () => {});",
    'setInterval(() => {}, 1000);',
    '',
  ].join('\n'));
  const err = await i2p(['verify', '--json'], {
    cwd: dir,
    env: { ...process.env, I2P_TEST_TIMEOUT_MS: '3000' },
  }).then(() => null, (e) => e);
  assert.ok(err, 'a run that never finishes must fail');
  const step = testsStep(err);
  const got = JSON.stringify({ detail: step.detail, notes: step.notes });
  assert.ok(
    got === JSON.stringify(LEAK_BY_SPAWN_BUDGET) || got === JSON.stringify(LEAK_BY_RUNNER('a.test.mjs')),
    `unexpected verdict: ${got}`,
  );
});

// REGRESSION. Where the runner bounds the whole file, a file of healthy tests
// that together outrun the budget is cut exactly like a hung one, and was
// reported as "the runner's own timeout killed the blocked test" — pointing at
// a blocked test that does not exist.
test('a healthy test file slower than the whole-file budget is not reported as a blocked test', { timeout: 60_000 }, async (t) => {
  if (!(await runnerBoundsTheWholeFile(t))) return t.skip('this Node does not bound a test file as a whole (--test-timeout is per test, or unsupported): the file below simply passes');
  const dir = await mkdtemp(join(tmpdir(), 'i2p-longfile-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  // Each slow test fits the 3000ms budget; together they outrun it. The
  // runner's clock starts when the file starts loading, so whether the first
  // slow test has reported by the cut depends on how fast Node booted: 1 or 2.
  await writeFile(join(dir, 'a.test.mjs'), [
    "import test from 'node:test';",
    "test('instant', () => {});",
    "for (const n of [1, 2, 3]) test(`slow ${n}`, async () => { await new Promise((resolve) => setTimeout(resolve, 1500)); });",
    '',
  ].join('\n'));
  const err = await i2p(['verify', '--json'], {
    cwd: dir,
    env: { ...process.env, I2P_TEST_TIMEOUT_MS: '3000' },
  }).then(() => null, (e) => e);
  assert.ok(err, 'the file must exceed the budget');
  const step = testsStep(err);
  assert.match(
    step.detail,
    /^[12] tests? passed, but a\.test\.mjs never finished — a leaked handle, a test that never settles, or a file that needs more than the budget$/,
    `detail: ${step.detail}`,
  );
  assert.deepEqual(step.notes, LEAK_BY_RUNNER('a.test.mjs').notes);
});

// REGRESSION. The commonest way a suite both fails and hangs: a test throws
// before closing the server or timer it opened. The TAP names the failing
// test, but every run that never finishes used to get the bare timeout verdict
// ("no summary produced" where the spawn budget ends it, "the runner's own
// timeout killed the blocked test" where the runner does) and the name was
// lost with it.
test('a failing test is named even when a handle it left open keeps the run from finishing', { timeout: 60_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-failsleak-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await writeFile(join(dir, 'a.test.mjs'), [
    "import test from 'node:test';",
    "test('fails before closing its server', () => { throw new Error('boom'); });",
    'setInterval(() => {}, 1000); // the server the test never closed',
    '',
  ].join('\n'));
  const err = await i2p(['verify', '--json'], {
    cwd: dir,
    env: { ...process.env, I2P_TEST_TIMEOUT_MS: '3000' },
  }).then(() => null, (e) => e);
  assert.ok(err, 'must fail');
  const step = testsStep(err);
  // A run the runner ends prints a summary; one the spawn budget kills prints
  // none, and only the TAP lines are left to count.
  assert.match(step.detail, /^1 failed of \d+$/, `detail: ${step.detail}`);
  assert.deepEqual(step.notes, [
    // #103: the note carries the error's own message, not just the test's name
    'fails before closing its server — boom',
    'after that the run never finished: a handle (server, timer, socket) that a failing test left open keeps the process alive',
  ]);
});

// REGRESSION (Windows). A dash-led test file is passed to the runner as an
// absolute path, and the runner prints that name with its backslashes doubled
// (`D:\\tmp\\…\\-x.test.mjs`). The entry was never recognised as the file.
test('a dash-led test file is still the file when the runner times it out', { timeout: 60_000 }, async (t) => {
  if (!(await runnerBoundsTheWholeFile(t))) return t.skip('this Node does not bound a test file as a whole (--test-timeout is per test, or unsupported): nothing times out below');
  const dir = await mkdtemp(join(tmpdir(), 'i2p-dashleak-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await writeFile(join(dir, '-x.test.mjs'), [
    "import test from 'node:test';",
    "test('passes instantly', () => {});",
    'setInterval(() => {}, 1000);',
    '',
  ].join('\n'));
  const err = await i2p(['verify', '--json'], {
    cwd: dir,
    env: { ...process.env, I2P_TEST_TIMEOUT_MS: '3000' },
  }).then(() => null, (e) => e);
  assert.ok(err, 'a run that never finishes must fail');
  const step = testsStep(err);
  const got = JSON.stringify({ detail: step.detail, notes: step.notes });
  assert.equal(got, JSON.stringify(LEAK_BY_RUNNER('-x.test.mjs')));
});

// Review of Loop F4 (CodeRabbit): Node's --test-timeout rejects values above
// INT32_MAX (2147483647) with ERR_OUT_OF_RANGE, even though the spawn budget
// caps at 30 minutes. Reject out-of-range values up front with a clear message.
test('I2P_TEST_TIMEOUT_MS rejects values above the runner 32-bit timeout limit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-maxbudget-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await writeFile(join(dir, 'a.test.mjs'), "import test from 'node:test';\ntest('ok', () => {});\n");
  await assert.rejects(
    i2p(['verify'], { cwd: dir, env: { ...process.env, I2P_TEST_TIMEOUT_MS: '2147483648' } }),
    (err) => /I2P_TEST_TIMEOUT_MS must be a whole number of milliseconds >= 100 \(max 2147483647\)/.test(`${err.stderr}\n${err.message}`),
    '2147483648 must be rejected before spawning node --test',
  );
});

// Review of Loop F4 (Cursor Bugbot + CodeRabbit): matching TAP entry titles by
// endsWith misclassified a test whose title ends with a test filename as a
// file-level entry, hiding the failure behind the timeout verdict.
test('a failing test whose title ends with a test filename is still reported', { timeout: 60_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-suffixtitle-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await writeFile(join(dir, 'a.test.mjs'), [
    "import test from 'node:test';",
    "test('renders a.test.mjs', () => { throw new Error('boom'); });",
    'setInterval(() => {}, 1000);',
    '',
  ].join('\n'));
  const err = await i2p(['verify', '--json'], {
    cwd: dir,
    env: { ...process.env, I2P_TEST_TIMEOUT_MS: '3000' },
  }).then(() => null, (e) => e);
  assert.ok(err, 'must fail');
  const step = testsStep(err);
  assert.match(step.detail, /^1 failed of \d+$/, `detail: ${step.detail}`);
  assert.ok(
    step.notes.some((n) => n.startsWith('renders a.test.mjs')),
    `notes: ${JSON.stringify(step.notes)}`,
  );
});

// Review of Loop F4 (Cursor Bugbot): a top-level throw emits only a file-level
// `not ok` with failureType testCodeFailure. Filtering out all file-matching
// entries hid the crash behind a later file's timeout or leaked-handle verdict.
test('a top-level crash in one test file is not hidden when another file times out', { timeout: 60_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-topcrash-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await writeFile(join(dir, 'a-crash.test.mjs'), "throw new Error('top boom');\n");
  await writeFile(join(dir, 'b-hang.test.mjs'), [
    "import test from 'node:test';",
    "test('ok', () => {});",
    'setInterval(() => {}, 1000);',
    '',
  ].join('\n'));
  const err = await i2p(['verify', '--json'], {
    cwd: dir,
    env: { ...process.env, I2P_TEST_TIMEOUT_MS: '3000' },
  }).then(() => null, (e) => e);
  assert.ok(err, 'must fail');
  const step = testsStep(err);
  assert.match(step.detail, /^1 failed of \d+$/, `detail: ${step.detail}`);
  assert.ok(
    step.notes.some((n) => /a-crash\.test\.mjs/.test(n)),
    `expected a-crash.test.mjs in notes: ${JSON.stringify(step.notes)}`,
  );
});

// Review of Loop F4 (Cursor Bugbot): endsWith matched ba.test.mjs against the
// earlier file a.test.mjs and blamed the wrong file in the timeout verdict.
test('a file whose name ends with another test file name blames the timed-out file', { timeout: 60_000 }, async (t) => {
  if (!(await runnerBoundsTheWholeFile(t))) return t.skip('this Node does not bound a test file as a whole');
  const dir = await mkdtemp(join(tmpdir(), 'i2p-suffixfile-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await writeFile(join(dir, 'a.test.mjs'), "import test from 'node:test';\ntest('fast', () => {});\n");
  await writeFile(join(dir, 'ba.test.mjs'), [
    "import test from 'node:test';",
    "test('passes then leaks', () => {});",
    'setInterval(() => {}, 1000);',
    '',
  ].join('\n'));
  const err = await i2p(['verify', '--json'], {
    cwd: dir,
    env: { ...process.env, I2P_TEST_TIMEOUT_MS: '3000' },
  }).then(() => null, (e) => e);
  assert.ok(err, 'must fail');
  const step = testsStep(err);
  assert.match(step.detail, /^2 tests passed, but ba\.test\.mjs never finished /, `detail: ${step.detail}`);
});

test('verify returns by itself when close works but a timer stays running', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-watchdog-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await writeFile(join(dir, 'server.mjs'), [
    "import { createServer } from 'node:http';",
    'const timer = setInterval(() => {}, 1000); // close() does not clear this',
    'export async function start(port = 3000) {',
    "  const server = createServer((req, res) => res.end('{\"status\":\"ok\"}'));",
    "  await new Promise((r) => server.listen(port, '127.0.0.1', r));",
    '  return { port: server.address().port, async close() { await new Promise((r) => server.close(r)); } };',
    '}',
    '',
  ].join('\n'));
  const res = spawnSync(process.execPath, [SCRIPT, 'verify', '--json'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.ifError(res.error);
  assert.equal(JSON.parse(res.stdout).status, 'PASS');
});

// Deny directory listing only: POSIX 111 can still traverse and read known
// files; Windows (RD) is the list/read-data right. Always restored in finally.
function setDirListing(dir, locked) {
  if (process.platform === 'win32') {
    const who = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
    const args = locked ? [dir, '/deny', `${who}:(RD)`] : [dir, '/remove:d', who];
    return spawnSync('icacls', args, { encoding: 'utf8' });
  }
  return spawnSync('chmod', [locked ? '111' : '755', dir], { encoding: 'utf8' });
}

test('an unreadable nested directory still yields a PASS that mentions the skip', async (t) => {
  const project = await scaffold(t, {});
  const locked = join(project, 'locked');
  await mkdir(locked);
  await writeFile(join(locked, 'a.js'), 'const x = 1;\n');
  setDirListing(locked, true);
  try {
    let denied = false;
    try { readdirSync(locked); } catch { denied = true; }
    if (!denied) t.skip('directory listing was not denied — the permission change did not take effect');
    const { stdout } = await i2p(['check'], { cwd: project });
    assert.match(stdout, /^Idea2Prototype check — PASS /m);
    assert.match(stdout, /1 unreadable directory skipped/);
  } finally {
    setDirListing(locked, false);
  }
});

test('an unreadable project root yields a FAIL that names the root', async (t) => {
  const project = await scaffold(t, {});
  setDirListing(project, true);
  try {
    let denied = false;
    try { readdirSync(project); } catch { denied = true; }
    if (!denied) t.skip('directory listing was not denied — the permission change did not take effect');
    const res = spawnSync(process.execPath, [SCRIPT, 'check'], {
      cwd: project,
      encoding: 'utf8',
      timeout: 60_000,
    });
    const out = res.stdout ?? '';
    assert.match(out, /project root is unreadable \((?:EPERM|EACCES)\) — no files parsed/);
    assert.match(out, /^Idea2Prototype check — FAIL /m);
    assert.doesNotMatch(out, /^Idea2Prototype check — PASS /m);
    assert.match(out, /tests\s+SKIP\s+skipped \(syntax failed\)/);
    assert.match(out, /boot\s+SKIP\s+skipped \(syntax failed\)/);
  } finally {
    setDirListing(project, false);
  }
});

// Review of Loop F1 (Cursor Bugbot): an unreadable root fails the syntax step
// with zero files, and in verify mode (no marker) that zero tripped the
// "nothing to check" rule — so the verdict added "no Node project found" about
// a directory that was merely not listable. Only a root that was read and found
// empty is an empty project.
test('an unreadable foreign root is not reported as an empty project', async (t) => {
  const project = await mkdtemp(join(tmpdir(), 'i2p-unreadable-foreign-'));
  t.after(() => rm(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await writeFile(join(project, 'index.mjs'), 'export const ok = true;\n');
  setDirListing(project, true);
  try {
    let denied = false;
    try { readdirSync(project); } catch { denied = true; }
    if (!denied) return t.skip('directory listing was not denied — the permission change did not take effect');
    const res = spawnSync(process.execPath, [SCRIPT, 'verify', '--json'], {
      cwd: project,
      encoding: 'utf8',
      timeout: 60_000,
    });
    const verdict = JSON.parse(res.stdout);
    assert.equal(verdict.status, 'FAIL');
    assert.match(verdict.steps[0].detail, /project root is unreadable/);
    assert.deepEqual(verdict.steps.map((s) => s.name), ['syntax', 'tests', 'boot'], 'verify must not add a "project" step');
  } finally {
    setDirListing(project, false);
  }
});

test('doctor warns on a dead path pin and re-pins to the marker version', async (t) => {
  const projectDir = await scaffold(t, {});
  const pkgPath = join(projectDir, 'package.json');
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  const gone = join(projectDir, 'missing', 'idea2prototype.mjs');
  pkg.scripts.check = `node "${gone}" check`;
  await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  const markerPath = join(projectDir, '.idea2prototype.json');
  const marker = JSON.parse(await readFile(markerPath, 'utf8'));
  assert.match(marker.version, /^\d+\.\d+\.\d+$/);
  const { stdout } = await i2p(['doctor'], { cwd: projectDir });
  assert.match(stdout, /check-script\s+WARN\s+scripts\.check pins an engine file that no longer exists/);
  assert.match(stdout, new RegExp(`npx -y @ahmed-3m/idea2prototype@${marker.version.replace(/\./g, '\\.')} check`));
  assert.match(stdout, /@latest, to upgrade the scaffold's check/);

  marker.version = 'not-a-release';
  await writeFile(markerPath, JSON.stringify(marker, null, 2) + '\n');
  const running = /const VERSION = '([^']+)'/.exec(await readFile(SCRIPT, 'utf8'))[1];
  const again = await i2p(['doctor'], { cwd: projectDir });
  assert.match(again.stdout, new RegExp(`npx -y @ahmed-3m/idea2prototype@${running.replace(/\./g, '\\.')} check`));
  assert.doesNotMatch(again.stdout, /@not-a-release/);
  assert.match(again.stdout, /@latest, to upgrade the scaffold's check/);
});

// Review of Loop F1 (CodeRabbit): the engine pins an absolute path, but a
// hand-written relative pin (`node ./idea2prototype.mjs check`) is relative to
// the PROJECT — that is where npm runs scripts. doctor looked for it in its
// own working directory instead, so `doctor <dir>` judged the wrong file.
test('doctor resolves a relative engine pin against the project, not the caller', async (t) => {
  const projectDir = await scaffold(t, {});
  const pkgPath = join(projectDir, 'package.json');
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  pkg.scripts.check = 'node ./idea2prototype.mjs check';
  await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  const caller = await mkdtemp(join(tmpdir(), 'i2p-caller-'));
  t.after(() => rm(caller, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

  // pinned inside the project, absent from the caller's directory: alive
  const pin = join(projectDir, 'idea2prototype.mjs');
  await writeFile(pin, '// a copy of the engine\n');
  const alive = await i2p(['doctor', projectDir], { cwd: caller });
  assert.match(alive.stdout, /check-script\s+PASS\s+npm run check pinned \(engine path\)/);

  // present in the caller's directory, gone from the project: dead
  await rm(pin);
  await writeFile(join(caller, 'idea2prototype.mjs'), '// unrelated\n');
  const dead = await i2p(['doctor', projectDir], { cwd: caller });
  assert.match(dead.stdout, /check-script\s+WARN\s+scripts\.check pins an engine file that no longer exists: "\.\/idea2prototype\.mjs"/);
});

test('a job type named constructor fails as unregistered', async (t) => {
  const project = await scaffold(t, { feature: 'worker-jobs' });
  const probe = [
    "const { start } = await import('./server.mjs');",
    'const app = await start(0);',
    'try {',
    '  const base = `http://127.0.0.1:${app.port}/api/jobs`;',
    "  const res = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'constructor' }) });",
    '  let now = await res.json();',
    "  for (let i = 0; i < 100 && now.status === 'queued'; i++) {",
    '    await new Promise((r) => setTimeout(r, 50));',
    '    now = (await (await fetch(base)).json()).find((j) => j.id === now.id);',
    '  }',
    '  console.log(JSON.stringify({ status: now.status, error: now.error }));',
    '} finally { await app.close(); }',
    '',
  ].join('\n');
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', probe], { cwd: project, timeout: 30_000 });
  const job = JSON.parse(stdout.trim());
  assert.equal(job.status, 'failed');
  assert.match(job.error, /no handler registered for "constructor"/);
});

test('the worker template treats a job type named constructor as unregistered', async (t) => {
  const project = await scaffold(t, { template: 'worker' });
  // worker.mjs has no server: drive its queue API directly, with one attempt so
  // the first failure is terminal.
  const probe = [
    "const { start, reset, enqueue, list } = await import('./worker.mjs');",
    'await reset();',
    "await enqueue('constructor', { hello: 'world' });",
    'const run = await start({ maxAttempts: 1 });',
    'await run.done;',
    'const [job] = await list();',
    'console.log(JSON.stringify({ status: job.status, error: job.error }));',
    '',
  ].join('\n');
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', probe], { cwd: project, timeout: 30_000 });
  const job = JSON.parse(stdout.trim());
  assert.equal(job.status, 'failed');
  assert.match(job.error, /no handler registered for "constructor"/);
});

// Review of Loop F1 (CodeRabbit): the own-property guard also refused a
// handler that WAS registered — under the name "__proto__". `HANDLERS[type] =
// handler` rewires the prototype for that name instead of adding a property,
// so its jobs failed as unregistered. Registration now defines an own property.
test('a handler registered under __proto__ runs (worker-jobs feature)', async (t) => {
  const project = await scaffold(t, { feature: 'worker-jobs' });
  const probe = [
    "const { registerHandler } = await import('./jobs.mjs');",
    "registerHandler('__proto__', async () => ({ ran: true }));",
    "const { start } = await import('./server.mjs');",
    'const app = await start(0);',
    'try {',
    '  const base = `http://127.0.0.1:${app.port}/api/jobs`;',
    "  const res = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: '__proto__' }) });",
    '  let now = await res.json();',
    "  for (let i = 0; i < 100 && now.status === 'queued'; i++) {",
    '    await new Promise((r) => setTimeout(r, 50));',
    '    now = (await (await fetch(base)).json()).find((j) => j.id === now.id);',
    '  }',
    '  console.log(JSON.stringify({ status: now.status, result: now.result, error: now.error }));',
    '} finally { await app.close(); }',
    '',
  ].join('\n');
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', probe], { cwd: project, timeout: 30_000 });
  const job = JSON.parse(stdout.trim());
  assert.equal(job.status, 'done');
  assert.deepEqual(job.result, { ran: true });
});

test('the worker template runs a handler registered under __proto__', async (t) => {
  const project = await scaffold(t, { template: 'worker' });
  const probe = [
    "const { start, reset, enqueue, list, registerHandler } = await import('./worker.mjs');",
    'await reset();',
    "registerHandler('__proto__', async () => ({ ran: true }));",
    "await enqueue('__proto__', { hello: 'world' });",
    'const run = await start({ maxAttempts: 1 });',
    'await run.done;',
    'const [job] = await list();',
    'console.log(JSON.stringify({ status: job.status, result: job.result, error: job.error }));',
    '',
  ].join('\n');
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', probe], { cwd: project, timeout: 30_000 });
  const job = JSON.parse(stdout.trim());
  assert.equal(job.status, 'done');
  assert.deepEqual(job.result, { ran: true });
});

test('doctor warns when .gitignore is missing and passes one that omits data/', async (t) => {
  const projectDir = await scaffold(t, {});
  const ignore = join(projectDir, '.gitignore');
  await rm(ignore);
  const missing = await i2p(['doctor'], { cwd: projectDir });
  assert.match(missing.stdout, /gitignore\s+WARN\s+\.gitignore is missing/);
  assert.match(missing.stdout, /npm pack strips a file named \.gitignore/);
  await writeFile(ignore, 'node_modules/\n');
  const present = await i2p(['doctor'], { cwd: projectDir });
  assert.match(present.stdout, /gitignore\s+PASS\s+\.gitignore present/);
  assert.doesNotMatch(present.stdout, /gitignore\s+WARN/);
});

// ---------------------------------------------------------------------------
// Route contract: a bad route object fails syntax BY NAME and is skipped
// at startup, so the other routes keep serving.
// ---------------------------------------------------------------------------

async function checkJson(projectDir) {
  const err = await i2p(['check', '--json'], { cwd: projectDir }).then(() => null, (e) => e);
  assert.ok(err, 'check must exit non-zero');
  return JSON.parse(err.stdout);
}

function stepNamed(report, name) {
  const step = report.steps.find((s) => s.name === name);
  assert.ok(step, `missing step ${name}`);
  return step;
}

// Fresh child, cwd = the scaffold. Imports server.mjs, start(0), probes, closes.
async function serveProbes(projectDir, paths) {
  const script = [
    "const { start } = await import('./server.mjs');",
    'const app = await start(0);',
    'try {',
    '  const out = [];',
    `  for (const path of ${JSON.stringify(paths)}) {`,
    '    const res = await fetch(`http://127.0.0.1:${app.port}${path}`);',
    '    const text = await res.text();',
    '    let body;',
    '    try { body = JSON.parse(text); } catch { body = text; }',
    '    out.push({ path, status: res.status, body });',
    '  }',
    '  console.log(JSON.stringify(out));',
    '} finally { await app.close(); }',
  ].join('\n');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: projectDir,
    encoding: 'utf8',
    timeout: 30_000,
    env,
  });
  assert.equal(res.status, 0, `probe exited ${res.status}\nstderr: ${res.stderr}\nstdout: ${res.stdout}`);
  const probes = JSON.parse(res.stdout);
  return { probes, stderr: res.stderr ?? '' };
}

function byPath(probes) {
  return Object.fromEntries(probes.map((p) => [p.path, p]));
}

function stderrLines(stderr) {
  return stderr.split(/\r?\n/).filter((line) => line.trim() !== '');
}

// REGRESSION: a route with no path string. check names the file; the server
// still serves health and todos.
test('route contract: missing path fails syntax by name and the other routes still serve', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, { feature: 'api-crud', resource: 'todos' });
  await writeFile(
    join(projectDir, 'routes', 'bad.mjs'),
    'export default { methods: { GET: async () => [200, { bad: true }] } };\n',
  );
  const report = await checkJson(projectDir);
  assert.equal(report.status, 'FAIL');
  const syntax = stepNamed(report, 'syntax');
  assert.equal(syntax.status, 'fail');
  assert.equal(syntax.detail, 'route contract: routes/bad.mjs');
  assert.ok(syntax.notes.includes('routes/bad.mjs: skipped — route object has no path string'));
  assert.equal(stepNamed(report, 'tests').status, 'skip');
  assert.equal(stepNamed(report, 'boot').status, 'skip');

  const { probes, stderr } = await serveProbes(projectDir, ['/api/health', '/api/todos', '/api/nope']);
  const got = byPath(probes);
  assert.equal(got['/api/health'].status, 200);
  assert.equal(got['/api/todos'].status, 200);
  assert.equal(got['/api/nope'].status, 404);
  assert.deepEqual(
    stderrLines(stderr).filter((line) => line.startsWith('routes/')),
    ['routes/bad.mjs: skipped — route object has no path string'],
  );
});

// REGRESSION: a route file that throws at import. The server starts anyway.
test('route contract: a throwing route file fails syntax by name and the server still starts', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, { feature: 'api-crud', resource: 'todos' });
  await writeFile(join(projectDir, 'routes', 'broken.mjs'), "throw new Error('boom at import');\n");
  const report = await checkJson(projectDir);
  const syntax = stepNamed(report, 'syntax');
  assert.equal(syntax.status, 'fail');
  assert.equal(syntax.detail, 'route contract: routes/broken.mjs');
  assert.deepEqual(syntax.notes, ['routes/broken.mjs: import failed: boom at import']);
  assert.equal(stepNamed(report, 'tests').status, 'skip');
  assert.equal(stepNamed(report, 'boot').status, 'skip');

  const { probes, stderr } = await serveProbes(projectDir, ['/api/health', '/api/todos']);
  const got = byPath(probes);
  assert.equal(got['/api/health'].status, 200);
  assert.equal(got['/api/todos'].status, 200);
  assert.deepEqual(stderrLines(stderr), ['routes/broken.mjs: skipped — import failed: boom at import']);
});

// REGRESSION: rules 4, 6 and 7. A non-function handler drops the WHOLE route.
test('route contract: non-object, missing methods, and non-function handler are each named and skipped', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'));
  await writeFile(join(projectDir, 'routes', 'a-object.mjs'), "export default 'not a route';\n");
  await writeFile(join(projectDir, 'routes', 'b-no-methods.mjs'), "export default { path: '/api/y' };\n");
  await writeFile(
    join(projectDir, 'routes', 'c-handler.mjs'),
    "export default { path: '/api/z', methods: { GET: async () => [200, { z: 1 }], POST: 'nope' } };\n",
  );
  const report = await checkJson(projectDir);
  const syntax = stepNamed(report, 'syntax');
  assert.equal(syntax.status, 'fail');
  assert.equal(syntax.detail, 'route contract: routes/a-object.mjs, routes/b-no-methods.mjs, routes/c-handler.mjs');
  assert.deepEqual(syntax.notes, [
    'routes/a-object.mjs: skipped — route is not an object',
    'routes/b-no-methods.mjs: skipped — methods is not an object',
    'routes/c-handler.mjs: skipped — POST handler is not a function',
  ]);

  const { probes } = await serveProbes(projectDir, ['/api/z']);
  assert.equal(byPath(probes)['/api/z'].status, 404);
});

// REGRESSION: "/api/dup" and "api/dup" share matchRoute's key. The later file
// is the defect; the first declaration still serves, and the loader is silent.
test('route contract: duplicate paths fail syntax and the first declaration serves', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'));
  await writeFile(
    join(projectDir, 'routes', 'a-dup.mjs'),
    "export default { path: '/api/dup', methods: { GET: async () => [200, { who: 'a-dup' }] } };\n",
  );
  await writeFile(
    join(projectDir, 'routes', 'b-dup.mjs'),
    "export default { path: 'api/dup', methods: { GET: async () => [200, { who: 'b-dup' }] } };\n",
  );
  const report = await checkJson(projectDir);
  const syntax = stepNamed(report, 'syntax');
  assert.equal(syntax.status, 'fail');
  assert.equal(syntax.detail, 'route contract: routes/a-dup.mjs, routes/b-dup.mjs');
  assert.deepEqual(syntax.notes, ['routes/a-dup.mjs and routes/b-dup.mjs both declare "/api/dup"']);

  const { probes, stderr } = await serveProbes(projectDir, ['/api/dup']);
  assert.deepEqual(byPath(probes)['/api/dup'].body, { who: 'a-dup' });
  assert.equal(stderr.trim(), '');
});

// REGRESSION: the matcher reads every ":name" segment as one wildcard, so
// "/api/users/:id" and "/api/users/:name" compete for the same requests and
// the later file can never answer. check used to PASS both.
test('route contract: paths that differ only in a parameter name are one route to the server — the shadowed file is named', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'));
  await writeFile(
    join(projectDir, 'routes', 'a-id.mjs'),
    "export default { path: '/api/users/:id', methods: { GET: async () => [200, { who: 'id' }] } };\n",
  );
  await writeFile(
    join(projectDir, 'routes', 'b-name.mjs'),
    "export default { path: '/api/users/:name', methods: { GET: async () => [200, { who: 'name' }] } };\n",
  );
  const report = await checkJson(projectDir);
  const syntax = stepNamed(report, 'syntax');
  assert.equal(syntax.status, 'fail');
  assert.equal(syntax.detail, 'route contract: routes/b-name.mjs, routes/a-id.mjs');
  assert.deepEqual(syntax.notes, ['routes/b-name.mjs is shadowed by routes/a-id.mjs: "/api/users/:name" matches the same requests as "/api/users/:id"']);

  const { probes } = await serveProbes(projectDir, ['/api/users/42']);
  assert.deepEqual(byPath(probes)['/api/users/42'].body, { who: 'id' });
});

// REGRESSION: routes load in sorted name order and the first path match wins
// for every method. "/api/users/:id" therefore answers "/api/users/me". An
// earlier static segment does not cover a later parameter, so that file stays
// out of the notes.
test('route contract: a static path declared after a covering parameter can never fire', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'));
  await writeFile(
    join(projectDir, 'routes', 'a-users.mjs'),
    "export default { path: '/api/users/:id', methods: { GET: async () => [200, { who: 'id' }] } };\n",
  );
  await writeFile(
    join(projectDir, 'routes', 'b-me.mjs'),
    "export default { path: '/api/users/me', methods: { GET: async () => [200, { who: 'me' }] } };\n",
  );
  await writeFile(
    join(projectDir, 'routes', 'm-static.mjs'),
    "export default { path: '/api/posts/me', methods: { GET: async () => [200, { who: 'static' }] } };\n",
  );
  await writeFile(
    join(projectDir, 'routes', 'z-live.mjs'),
    "export default { path: '/api/posts/:id', methods: { GET: async () => [200, { who: 'post' }] } };\n",
  );
  const report = await checkJson(projectDir);
  assert.equal(report.status, 'FAIL');
  const syntax = stepNamed(report, 'syntax');
  assert.equal(syntax.status, 'fail');
  assert.equal(syntax.detail, 'route contract: routes/b-me.mjs, routes/a-users.mjs');
  assert.deepEqual(syntax.notes, [
    'routes/b-me.mjs is shadowed by routes/a-users.mjs: "/api/users/me" can never fire — "/api/users/:id" is loaded first and matches every request this path would',
  ]);

  const { probes } = await serveProbes(projectDir, ['/api/users/me', '/api/posts/me', '/api/posts/99']);
  const got = byPath(probes);
  assert.deepEqual(got['/api/users/me'].body, { who: 'id' });
  assert.deepEqual(got['/api/posts/me'].body, { who: 'static' });
  assert.deepEqual(got['/api/posts/99'].body, { who: 'post' });
});

// REGRESSION: one file's default array is consulted in order. The later
// static path is dead; a sibling path the earlier route does not cover still
// serves.
test('route contract: a later path in the same file is shadowed by an earlier covering route', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'));
  await writeFile(
    join(projectDir, 'routes', 'both.mjs'),
    [
      'export default [',
      "  { path: '/api/users/:id', methods: { GET: async () => [200, { who: 'id' }] } },",
      "  { path: '/api/users/me', methods: { GET: async () => [200, { who: 'me' }] } },",
      "  { path: '/api/posts/:id', methods: { GET: async () => [200, { who: 'post' }] } },",
      '];',
      '',
    ].join('\n'),
  );
  const report = await checkJson(projectDir);
  assert.equal(report.status, 'FAIL');
  const syntax = stepNamed(report, 'syntax');
  assert.equal(syntax.status, 'fail');
  assert.equal(syntax.detail, 'route contract: routes/both.mjs');
  assert.deepEqual(syntax.notes, [
    'routes/both.mjs declares "/api/users/me" after "/api/users/:id" — the later path can never fire',
  ]);

  const { probes } = await serveProbes(projectDir, ['/api/users/me', '/api/posts/99']);
  const got = byPath(probes);
  assert.deepEqual(got['/api/users/me'].body, { who: 'id' });
  assert.deepEqual(got['/api/posts/99'].body, { who: 'post' });
});

// REGRESSION: both servers answer /api/health before routes are consulted.
// A declared route with that path never sees a normal request. The note does
// not say the path can never fire — "/api/health/" still reaches a route.
test('route contract: declaring /api/health fails syntax because the server answers that path first', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'));
  await writeFile(
    join(projectDir, 'routes', 'health.mjs'),
    "export default { path: '/api/health', methods: { GET: async () => [200, { who: 'user' }] } };\n",
  );
  const report = await checkJson(projectDir);
  assert.equal(report.status, 'FAIL');
  const syntax = stepNamed(report, 'syntax');
  assert.equal(syntax.status, 'fail');
  assert.equal(syntax.detail, 'route contract: routes/health.mjs');
  assert.deepEqual(syntax.notes, [
    'routes/health.mjs declares "/api/health" — the server answers that path itself, before routes are consulted',
  ]);

  const { probes } = await serveProbes(projectDir, ['/api/health']);
  const health = byPath(probes)['/api/health'];
  assert.equal(health.status, 200);
  assert.equal(health.body.status, 'ok');
});

// REGRESSION (review round on this PR): the server's built-in answer is the
// EXACT spelling "/api/health" — no other. A trailing-slash route still
// reaches routes and runs, so the lint must not flag it.
test('route contract: a /api/health/ trailing-slash route is live and passes check', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'));
  await writeFile(
    join(projectDir, 'routes', 'health.mjs'),
    "export default { path: '/api/health/', methods: { GET: async () => [200, { who: 'user' }] } };\n",
  );
  const report = JSON.parse((await i2p(['check', '--json'], { cwd: projectDir })).stdout);
  assert.equal(report.status, 'PASS');
  assert.equal(stepNamed(report, 'syntax').status, 'pass');

  const { probes } = await serveProbes(projectDir, ['/api/health', '/api/health/']);
  const got = byPath(probes);
  assert.equal(got['/api/health'].body.status, 'ok'); // the server answers this one itself
  assert.deepEqual(got['/api/health/'].body, { who: 'user' }); // the route runs
});

// REGRESSION: the lint imports project code into the engine's own process, and
// stdout is the report. A route file that prints while loading used to make
// `check --json` unparseable — in the very case the lint exists for.
test('route contract: a route file that prints at import cannot break check --json', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'));
  await writeFile(
    join(projectDir, 'routes', 'a-chatty.mjs'),
    [
      "console.log('chatty route: loading');",
      "export default { path: '/api/chatty', methods: { GET: async () => [200, { chatty: true }] } };",
      '',
    ].join('\n'),
  );
  await writeFile(join(projectDir, 'routes', 'b-bad.mjs'), 'export default { methods: { GET: async () => [200, {}] } };\n');
  const err = await i2p(['check', '--json'], { cwd: projectDir }).then(() => null, (e) => e);
  assert.ok(err, 'check must exit non-zero');
  const syntax = stepNamed(JSON.parse(err.stdout), 'syntax'); // JSON.parse throws on a corrupted stdout
  assert.equal(syntax.status, 'fail');
  assert.equal(syntax.detail, 'route contract: routes/b-bad.mjs');
  assert.match(err.stderr, /chatty route: loading/);
});

// PIN: a module with only named exports is a helper. check PASSes — today's
// behaviour, and this passes on the unmodified code too.
test('route contract: a named-export helper still passes check', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'));
  await writeFile(join(projectDir, 'routes', 'helper.mjs'), 'export function help() { return 1; }\n');
  const { stdout } = await i2p(['check', '--json'], { cwd: projectDir });
  assert.equal(JSON.parse(stdout).status, 'PASS');
});

// REGRESSION: doctor names a helper with no default export. A scaffold whose
// route files all default-export passes route-exports (a bare `new` has no
// routes/*.mjs, so that case is 'no route files').
test('route contract: doctor warns when a route file has no default export', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'));
  await writeFile(join(projectDir, 'routes', 'helper.mjs'), 'export function help() { return 1; }\n');
  const doc = JSON.parse((await i2p(['doctor', '--json'], { cwd: projectDir })).stdout);
  assert.equal(doc.status, 'WARN');
  const check = doc.checks.find((c) => c.name === 'route-exports');
  assert.ok(check, 'route-exports check missing');
  assert.equal(check.status, 'warn');
  assert.equal(check.detail, 'routes/helper.mjs has no default export');
  assert.deepEqual(check.notes, ['a module with only named exports is a helper the loader skips']);

  const clean = await scaffold(t, { feature: 'api-crud', resource: 'todos' });
  const cleanDoc = JSON.parse((await i2p(['doctor', '--json'], { cwd: clean })).stdout);
  const cleanCheck = cleanDoc.checks.find((c) => c.name === 'route-exports');
  assert.equal(cleanCheck.status, 'pass');
  assert.equal(cleanCheck.detail, 'every route file has a default export');

  const bare = await scaffold(t, {});
  const bareDoc = JSON.parse((await i2p(['doctor', '--json'], { cwd: bare })).stdout);
  const bareCheck = bareDoc.checks.find((c) => c.name === 'route-exports');
  assert.equal(bareCheck.status, 'pass');
  assert.equal(bareCheck.detail, 'no route files');
});

// REGRESSION: `export { default } from '../lib/real.mjs'` is a real default at
// runtime, but route-exports only recognized `export default` and
// `export { x as default }`, so doctor warned "no default export". A comment,
// a string, and `export { default as foo }` still have no default export.
test('route contract: doctor accepts a re-exported default and the server serves it', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'));
  await mkdir(join(projectDir, 'lib'));
  await writeFile(
    join(projectDir, 'lib', 'real.mjs'),
    "export default { path: '/api/passed', methods: { GET: async () => [200, { who: 'passed' }] } };\n",
  );
  await writeFile(
    join(projectDir, 'routes', 'passthrough.mjs'),
    "export { default } from '../lib/real.mjs';\n",
  );
  const doc = JSON.parse((await i2p(['doctor', '--json'], { cwd: projectDir })).stdout);
  const check = doc.checks.find((c) => c.name === 'route-exports');
  assert.ok(check, 'route-exports check missing');
  assert.equal(check.status, 'pass', JSON.stringify(check));
  assert.equal(check.detail, 'every route file has a default export');

  const { probes } = await serveProbes(projectDir, ['/api/passed']);
  assert.deepEqual(byPath(probes)['/api/passed'].body, { who: 'passed' });

  await writeFile(
    join(projectDir, 'routes', 'renamed.mjs'),
    [
      "// export { default } from '../lib/real.mjs'",
      "export const example = 'export { default } from \"../lib/real.mjs\"';",
      "export { default as foo } from '../lib/real.mjs';",
      '',
    ].join('\n'),
  );
  const renamed = JSON.parse((await i2p(['doctor', '--json'], { cwd: projectDir })).stdout)
    .checks.find((c) => c.name === 'route-exports');
  assert.equal(renamed.status, 'warn');
  assert.equal(renamed.detail, 'routes/renamed.mjs has no default export');
});

// REGRESSION (review round on this PR): the re-export regex's third
// alternative used a nested quantifier that partitioned a long named-only
// specifier list exponentially — 16 specifiers ~1.6s, 18 ~3s, and 28 hangs the
// event loop so completely that not even a 2s timer can fire. One flat lazy
// scan stays linear (200 specifiers: 0ms); doctor must finish well inside
// the spawn budget.
test('route contract: doctor stays fast when a route file re-exports many named specifiers', { timeout: 60_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'));
  const decl = Array.from({ length: 28 }, (_, i) => `n${i} = ${i}`).join(', ');
  const specifiers = Array.from({ length: 28 }, (_, i) => `n${i}`).join(', ');
  await writeFile(join(projectDir, 'lib-many.mjs'), `export const ${decl};\n`);
  await writeFile(
    join(projectDir, 'routes', 'many.mjs'),
    `export { ${specifiers} } from '../lib-many.mjs';\n`,
  );
  const doc = JSON.parse((await i2p(['doctor', '--json'], { cwd: projectDir, timeout: 20_000 })).stdout);
  const check = doc.checks.find((c) => c.name === 'route-exports');
  assert.ok(check, 'route-exports check missing');
  assert.equal(check.status, 'warn');
  assert.equal(check.detail, 'routes/many.mjs has no default export');
});

// REGRESSION: the api loader is separate code. Same missing-path case, and
// GET / lists routes without the bad object.
test('route contract: the api server skips a routeless object and keeps serving', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, { template: 'api', feature: 'api-crud', resource: 'todos' });
  await writeFile(
    join(projectDir, 'routes', 'bad.mjs'),
    'export default { methods: { GET: async () => [200, { bad: true }] } };\n',
  );
  const report = await checkJson(projectDir);
  assert.equal(report.status, 'FAIL');
  const syntax = stepNamed(report, 'syntax');
  assert.equal(syntax.status, 'fail');
  assert.equal(syntax.detail, 'route contract: routes/bad.mjs');
  assert.ok(syntax.notes.includes('routes/bad.mjs: skipped — route object has no path string'));
  assert.equal(stepNamed(report, 'tests').status, 'skip');
  assert.equal(stepNamed(report, 'boot').status, 'skip');

  const { probes, stderr } = await serveProbes(projectDir, ['/api/health', '/api/todos', '/']);
  const got = byPath(probes);
  assert.equal(got['/api/health'].status, 200);
  assert.equal(got['/api/todos'].status, 200);
  assert.equal(got['/'].status, 200);
  assert.deepEqual(got['/'].body.routes, ['/api/health', '/api/todos', '/api/todos/:id']);
  assert.deepEqual(
    stderrLines(stderr).filter((line) => line.startsWith('routes/')),
    ['routes/bad.mjs: skipped — route object has no path string'],
  );
});

// PIN: a project without a marker is not judged against the route contract.
// Passes on the unmodified code too.
test('route contract: verify ignores route shape when the project has no marker', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'i2p-nomarker-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await writeFile(join(dir, 'ok.test.mjs'), "import test from 'node:test';\ntest('ok', () => {});\n");
  await mkdir(join(dir, 'routes'));
  await writeFile(join(dir, 'routes', 'odd.mjs'), "export default 'not a route';\n");
  const { stdout } = await i2p(['verify', '--json'], { cwd: dir });
  const syntax = JSON.parse(stdout).steps.find((s) => s.name === 'syntax');
  assert.equal(syntax.status, 'pass');
});

// PIN: only the server templates load routes/*.mjs. In a cli, worker or
// library project such a folder is the project's own — check must not judge
// it against the route contract, and doctor has nothing to look for there.
// On the unmodified code check passes too (there was no lint); the doctor
// half needs the route-exports check this commit adds.
test('route contract: a template without a route loader is not judged — its own routes/ folder passes check', { timeout: 180_000 }, async (t) => {
  for (const template of ['cli', 'worker', 'library']) {
    const projectDir = await scaffold(t, { template });
    await mkdir(join(projectDir, 'routes'));
    await writeFile(join(projectDir, 'routes', 'mine.mjs'), 'export const table = {};\n');
    const { stdout } = await i2p(['check', '--json'], { cwd: projectDir });
    const report = JSON.parse(stdout);
    assert.equal(report.status, 'PASS', `${template}: ${JSON.stringify(report.steps.find((s) => s.name === 'syntax'))}`);
    const check = JSON.parse((await i2p(['doctor', '--json'], { cwd: projectDir })).stdout).checks.find((c) => c.name === 'route-exports');
    assert.equal(check.status, 'pass', `${template}: ${JSON.stringify(check)}`);
    assert.equal(check.detail, 'no route loader in this template');
  }
});

// PIN: valid shapes stay green — array export, no leading slash, empty methods.
// Passes on the unmodified code too.
test('route contract: empty methods and a path without a leading slash still pass check', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'));
  await writeFile(
    join(projectDir, 'routes', 'shapes.mjs'),
    [
      'export default [',
      "  { path: 'no-leading-slash', methods: {} },",
      "  { path: '/api/fine', methods: { GET: async () => [200, { fine: true }] } },",
      '];',
      '',
    ].join('\n'),
  );
  const { stdout } = await i2p(['check', '--json'], { cwd: projectDir });
  assert.equal(JSON.parse(stdout).status, 'PASS');
});

// REGRESSION: a parse failure keeps its own detail. Notes are capped at 3,
// parse failure first, and the broken file is not imported.
test('route contract: a parse failure keeps its detail and route notes stay capped at 3', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'));
  await writeFile(join(projectDir, 'routes', 'syntax.mjs'), 'export default {\n');
  await writeFile(
    join(projectDir, 'routes', 'a-array-methods.mjs'),
    "export default { path: '/api/a', methods: [] };\n",
  );
  await writeFile(join(projectDir, 'routes', 'b-no-methods.mjs'), "export default { path: '/api/b' };\n");
  await writeFile(
    join(projectDir, 'routes', 'c-bad.mjs'),
    'export default { methods: { GET: async () => [200, {}] } };\n',
  );
  const report = await checkJson(projectDir);
  const syntax = stepNamed(report, 'syntax');
  assert.equal(syntax.status, 'fail');
  assert.match(syntax.detail, /^1\/\d+ files invalid$/);
  assert.equal(syntax.notes.length, 3);
  assert.match(syntax.notes[0], /syntax\.mjs/);
  assert.doesNotMatch(syntax.notes[0], /import failed/);
  assert.equal(syntax.notes[1], 'routes/a-array-methods.mjs: skipped — methods is not an object');
  assert.equal(syntax.notes[2], 'routes/b-no-methods.mjs: skipped — methods is not an object');
  assert.ok(!syntax.notes.some((note) => /syntax\.mjs: import failed/.test(note)));
});

// Review of Loop G1 (CodeRabbit Major): a route accessor that throws inside
// routeDefect (e.g. `get GET()`) escaped the import-only catch in both servers
// and in check. Both servers must skip it and keep serving; check must report
// the filename in a valid JSON verdict.
test('route contract: a throwing getter during validation fails check by name and both servers skip it', { timeout: 180_000 }, async (t) => {
  for (const template of ['web', 'api']) {
    const projectDir = await scaffold(t, { template });
    await mkdir(join(projectDir, 'routes'), { recursive: true });
    await writeFile(
      join(projectDir, 'routes', 'bad-getter.mjs'),
      "export default { path: '/api/bad', methods: { get GET() { throw new Error('missing configuration'); } } };\n",
    );
    await writeFile(
      join(projectDir, 'routes', 'good.mjs'),
      "export default { path: '/api/good', methods: { GET: async () => [200, { ok: true }] } };\n",
    );
    const report = await checkJson(projectDir);
    const syntax = stepNamed(report, 'syntax');
    assert.equal(syntax.status, 'fail', template);
    assert.equal(syntax.detail, 'route contract: routes/bad-getter.mjs', template);
    assert.match(syntax.notes[0], /routes\/bad-getter\.mjs: skipped — .*missing configuration/, template);

    const { port, stop } = await bootServer(t, projectDir);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/good`);
      assert.equal(res.status, 200, template);
      assert.deepEqual(await res.json(), { ok: true }, template);
    } finally {
      await stop();
    }
  }
});

// Review of Loop G1 (CodeRabbit): `export default false` or `export default null`
// has a default binding and must be rejected as not an object rather than
// treated like a named-export helper.
test('route contract: falsy default exports fail check and are skipped by the server', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'), { recursive: true });
  await writeFile(join(projectDir, 'routes', 'falsy.mjs'), 'export default false;\n');
  await writeFile(join(projectDir, 'routes', 'nullish.mjs'), 'export default null;\n');
  const report = await checkJson(projectDir);
  const syntax = stepNamed(report, 'syntax');
  assert.equal(syntax.status, 'fail');
  assert.equal(syntax.detail, 'route contract: routes/falsy.mjs, routes/nullish.mjs');
  assert.equal(syntax.notes[0], 'routes/falsy.mjs: skipped — route is not an object');
  assert.equal(syntax.notes[1], 'routes/nullish.mjs: skipped — route is not an object');

  const { probes, stderr } = await serveProbes(projectDir, ['/api/health']);
  assert.equal(byPath(probes)['/api/health'].status, 200);
  assert.match(stderr, /routes\/falsy\.mjs: skipped — route is not an object/);
  assert.match(stderr, /routes\/nullish\.mjs: skipped — route is not an object/);
});

// Review of Loop G1 (CodeRabbit): routeContractDetail scraped filenames with
// /routes\/[^\s/:]+\.mjs/g, dropping filenames that contain spaces.
test('route contract: filenames with spaces stay complete in the headline', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'), { recursive: true });
  await writeFile(
    join(projectDir, 'routes', 'old route.mjs'),
    'export default { methods: { GET: async () => [200, {}] } };\n',
  );
  const report = await checkJson(projectDir);
  const syntax = stepNamed(report, 'syntax');
  assert.equal(syntax.status, 'fail');
  assert.equal(syntax.detail, 'route contract: routes/old route.mjs');
});

// Review of Loop G1 (CodeRabbit): monkey-patching process.stdout.write without
// invoking the completion callback stalled routes that await a write callback.
test('route contract: a route that awaits stdout.write callback still passes check', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'), { recursive: true });
  await writeFile(
    join(projectDir, 'routes', 'cb.mjs'),
    [
      "await new Promise((resolve) => process.stdout.write('loaded\\n', resolve));",
      "export default { path: '/api/cb', methods: { GET: async () => [200, { ok: true }] } };",
      '',
    ].join('\n'),
  );
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  // Review of Loop G1b (CodeRabbit Major): boot also imports routes in-process,
  // so check --json must keep route stdout off stdout and stay valid JSON.
  const { stdout: jsonOut } = await i2p(['check', '--json'], { cwd: projectDir });
  assert.equal(JSON.parse(jsonOut).status, 'PASS');
});

// Review of Loop G1 (CodeRabbit Major): a route that blocks synchronously at
// import stalled an in-process import forever so check --json never returned a
// verdict. Evaluating routes in a child process lets check kill it on deadline
// and report the active route file.
test('route contract: a route that blocks synchronously at import times out cleanly and names the file', { timeout: 60_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'), { recursive: true });
  await writeFile(
    join(projectDir, 'routes', 'loop.mjs'),
    "while (true) {}\nexport default { path: '/api/loop', methods: { GET: async () => [200, {}] } };\n",
  );
  const res = spawnSync(process.execPath, [SCRIPT, 'check', '--json'], {
    cwd: projectDir,
    encoding: 'utf8',
    timeout: 25_000,
  });
  assert.ifError(res.error);
  const report = JSON.parse(res.stdout);
  const syntax = stepNamed(report, 'syntax');
  assert.equal(report.status, 'FAIL');
  assert.equal(syntax.status, 'fail');
  assert.equal(syntax.detail, 'route contract: routes/loop.mjs');
  assert.match(syntax.notes[0], /routes\/loop\.mjs: import timed out/);
});

// Review of Loop G1 (CodeRabbit): doctor's static default-export check counted
// commented-out and string-literal `export default` as real default exports.
test('route contract: doctor ignores commented-out and string-literal default exports', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'), { recursive: true });
  await writeFile(
    join(projectDir, 'routes', 'helper.mjs'),
    [
      "// export default { path: '/api/nope', methods: {} };",
      "/* export default { path: '/api/nope2', methods: {} }; */",
      "export const doc = 'export default route';",
      'export function helper() { return 1; }',
      '',
    ].join('\n'),
  );
  await writeFile(
    join(projectDir, 'routes', 'regex.mjs'),
    "const re = /'/;\nexport default { path: '/api/re', methods: { GET: async () => [200, { ok: re.test(\"'\") }] } };\n",
  );
  const check = JSON.parse((await i2p(['doctor', '--json'], { cwd: projectDir })).stdout)
    .checks.find((c) => c.name === 'route-exports');
  assert.equal(check.status, 'warn');
  assert.equal(check.detail, 'routes/helper.mjs has no default export');
});

// Review of Loop G1b/G1c (Bugbot High + Medium, CodeRabbit): a route that traps
// SIGTERM and stalls must still be killed via SIGKILL on the 15s deadline,
// earlier route findings must not be lost when a later route times out, and
// the terminal timeout reason stays within the 3-note cap even after 3 prior
// findings. The fixture also sets a 35s self-exit deadline so a regressed run
// cannot leave a stray process on POSIX.
test('route contract: a SIGTERM-ignoring hang is killed by SIGKILL and earlier findings survive timeout', { timeout: 60_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'), { recursive: true });
  await writeFile(
    join(projectDir, 'routes', 'a-bad.mjs'),
    'export default { methods: { GET: async () => [200, {}] } };\n',
  );
  await writeFile(
    join(projectDir, 'routes', 'b-bad.mjs'),
    "export default { path: '/api/b', methods: [] };\n",
  );
  await writeFile(
    join(projectDir, 'routes', 'c-bad.mjs'),
    "export default { path: '/api/c' };\n",
  );
  await writeFile(
    join(projectDir, 'routes', 'z-sigterm.mjs'),
    "process.on('SIGTERM', () => {});\nsetTimeout(() => process.exit(0), 35_000);\nawait new Promise(() => {});\nexport default { path: '/api/z', methods: { GET: async () => [200, {}] } };\n",
  );
  const res = spawnSync(process.execPath, [SCRIPT, 'check', '--json'], {
    cwd: projectDir,
    encoding: 'utf8',
    timeout: 25_000,
  });
  assert.ifError(res.error);
  const report = JSON.parse(res.stdout);
  const syntax = stepNamed(report, 'syntax');
  assert.equal(report.status, 'FAIL');
  assert.equal(syntax.status, 'fail');
  assert.equal(syntax.detail, 'route contract: routes/a-bad.mjs, routes/b-bad.mjs, routes/c-bad.mjs, routes/z-sigterm.mjs');
  assert.equal(syntax.notes.length, 3);
  assert.equal(syntax.notes[0], 'routes/a-bad.mjs: skipped — route object has no path string');
  assert.equal(syntax.notes[1], 'routes/b-bad.mjs: skipped — methods is not an object');
  assert.equal(syntax.notes[2], 'routes/z-sigterm.mjs: import timed out (combined route imports exceeded 15s)');
});

// Review of Loop G1b/G1c (Bugbot Low, CodeRabbit): regex literals containing /*
// or // (such as /\/*/ or /https?:\/\//) must not open fake comments that hide
// export default, a division expression with an identifier named `of` must not
// start a regex, and a real block comment after division is still stripped.
test('route contract: doctor handles regex literals containing /* or // before export default', { timeout: 180_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'), { recursive: true });
  await writeFile(
    join(projectDir, 'routes', 'regex-comment.mjs'),
    [
      'const re = /\\/*/;',
      'const url = /https?:\\/\\//;',
      'const cls = /[/*]/;',
      'const of = 10;',
      "const ratio = of / 2; export default { path: '/api/re', methods: { GET: async () => [200, { ok: ratio === 5 && re.test('/') && url.test('http://x') && cls.test('*') }] } };",
      '',
    ].join('\n'),
  );
  await writeFile(
    join(projectDir, 'routes', 'div-comment.mjs'),
    [
      'export const ratio = 10 / 2;',
      "/* export default { path: '/api/nope', methods: {} }; */",
      '',
    ].join('\n'),
  );
  const check = JSON.parse((await i2p(['doctor', '--json'], { cwd: projectDir })).stdout)
    .checks.find((c) => c.name === 'route-exports');
  assert.equal(check.status, 'warn');
  assert.equal(check.detail, 'routes/div-comment.mjs has no default export');
});

// Review of Loop G1c (CodeRabbit): when boot forwards process.stdout.write to
// stderr, a large write that triggers backpressure must still emit `drain` on
// process.stdout instead of hanging until the server-start timeout.
test('route contract: a route that awaits stdout drain after a large write still passes check --json', { timeout: 60_000 }, async (t) => {
  const projectDir = await scaffold(t, {});
  await mkdir(join(projectDir, 'routes'), { recursive: true });
  await writeFile(
    join(projectDir, 'routes', 'drain.mjs'),
    [
      'process.stderr.cork();',
      'setImmediate(() => process.stderr.uncork());',
      "const big = 'x'.repeat(32 * 1024) + '\\n';",
      'if (!process.stdout.write(big)) {',
      "  await new Promise((resolve) => process.stdout.once('drain', resolve));",
      '}',
      "export default { path: '/api/drain', methods: { GET: async () => [200, { ok: true }] } };",
      '',
    ].join('\n'),
  );
  const { stdout } = await i2p(['check', '--json'], { cwd: projectDir });
  assert.equal(JSON.parse(stdout).status, 'PASS');
});

// #100: the web server sends real content types for what a front-end grows
// into — a browser refuses a module script served as application/octet-stream
// — and check parses public/*.mjs as the module it always is.
test('web serves module scripts, fonts and images with real content types; check parses public/*.mjs as a module', async (t) => {
  const projectDir = await scaffold(t, { template: 'web' });
  const files = {
    'lib.mjs': ['export const answer = 42;\n', 'text/javascript; charset=utf-8'],
    'font.woff2': ['wOF2', 'font/woff2'],
    'PHOTO.JPG': ['jpg', 'image/jpeg'],
    'pic.webp': ['webp', 'image/webp'],
    'app.wasm': ['wasm', 'application/wasm'],
    'notes.txt': ['hi', 'text/plain; charset=utf-8'],
    'site.webmanifest': ['{}', 'application/manifest+json; charset=utf-8'],
    'blob.bin': ['bin', 'application/octet-stream'],
  };
  for (const [name, [body]] of Object.entries(files)) await writeFile(join(projectDir, 'public', name), body);
  const { port, stop } = await bootServer(t, projectDir);
  for (const [name, [, type]] of Object.entries(files)) {
    const res = await fetch(`http://127.0.0.1:${port}/${name}`);
    assert.equal(res.status, 200, name);
    assert.equal(res.headers.get('content-type'), type, name);
    await res.arrayBuffer();
  }
  await stop();

  // `with` is legal in a sloppy classic script and illegal in any module.
  await writeFile(join(projectDir, 'public', 'legacy.js'), 'with (Math) { max(1, 2); }\n');
  const asScript = await i2p(['check'], { cwd: projectDir });
  assert.match(asScript.stdout, /syntax\s+PASS/);
  await writeFile(join(projectDir, 'public', 'broken.mjs'), 'with (Math) { max(1, 2); }\n');
  const asModule = await i2p(['check'], { cwd: projectDir }).then(() => null, (err) => err);
  assert.ok(asModule, 'check must fail on a public/*.mjs that is not a valid module');
  assert.match(asModule.stdout, /syntax\s+FAIL/);
  assert.match(asModule.stdout, /public\/broken\.mjs: does not parse as an ES module/);
});

// #99: `node my-app/server.mjs` from the parent folder (process managers,
// Dockerfiles, IDE run configs) serves the same routes and pages and writes
// the same stores as `npm start` — paths are anchored to the project folder.
test('servers and stores resolve against the project folder, not the working directory', async (t) => {
  const projectDir = await scaffold(t, { template: 'web' });
  for (const args of [['api-crud', '--resource', 'rooms'], ['auth-local'], ['worker-jobs'], ['upload']]) {
    await i2p(['add', ...args], { cwd: projectDir });
  }
  const parent = dirname(projectDir);
  const { port, stop } = await bootServer(t, projectDir, {}, { fromParent: true });
  const base = `http://127.0.0.1:${port}`;
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  await page.text();
  const json = { 'content-type': 'application/json' };
  const room = await fetch(`${base}/api/rooms`, { method: 'POST', headers: json, body: JSON.stringify({ name: 'r1' }) });
  assert.equal(room.status, 201);
  await room.json();
  const user = await fetch(`${base}/api/auth/register`, { method: 'POST', headers: json, body: JSON.stringify({ username: 'parent-run', password: 'correct horse battery' }) });
  assert.equal(user.status, 201);
  await user.json();
  // login signs a session, which creates the HMAC key (.auth-secret)
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: json, body: JSON.stringify({ username: 'parent-run', password: 'correct horse battery' }) });
  assert.equal(login.status, 200);
  await login.json();
  const job = await fetch(`${base}/api/jobs`, { method: 'POST', headers: json, body: JSON.stringify({ type: 'echo' }) });
  assert.equal(job.status, 202);
  await job.json();
  const form = new FormData();
  form.append('file', new Blob(['from the parent folder'], { type: 'text/plain' }), 'note.txt');
  const up = await fetch(`${base}/api/uploads`, { method: 'POST', body: form });
  assert.equal(up.status, 201);
  const { url } = await up.json();
  const back = await fetch(`${base}${url}`);
  assert.equal(await back.text(), 'from the parent folder');
  await stop();

  for (const store of ['rooms.json', 'users.json', 'jobs.json', '.auth-secret']) {
    assert.ok(existsSync(join(projectDir, 'data', store)), `data/${store} must land in the project folder`);
  }
  assert.ok(existsSync(join(projectDir, 'uploads', basename(url))), 'the upload must land in the project uploads/');
  assert.deepEqual(readdirSync(parent), ['app'], 'nothing may be written beside the project');

  const api = await scaffold(t, { template: 'api', feature: 'api-crud', resource: 'notes' });
  const apiRun = await bootServer(t, api, {}, { fromParent: true });
  const note = await fetch(`http://127.0.0.1:${apiRun.port}/api/notes`, { method: 'POST', headers: json, body: JSON.stringify({ text: 'n' }) });
  assert.equal(note.status, 201);
  await note.json();
  await apiRun.stop();
  assert.ok(existsSync(join(api, 'data', 'notes.json')));
  assert.deepEqual(readdirSync(dirname(api)), ['app']);
});

// #98: `npm start` on the worker template used to empty data/jobs.json first.
// Queued jobs from an earlier run are now processed and finished ones kept;
// the demo jobs go only into an empty queue, and --reset still starts over.
test('worker npm start keeps the jobs an earlier run left in data/jobs.json', async (t) => {
  const projectDir = await scaffold(t, { template: 'worker' });
  const store = join(projectDir, 'data', 'jobs.json');
  const job = (id, type, status, attempts) => ({ id, type, payload: { from: 'earlier run' }, status, attempts, result: null, error: status === 'failed' ? 'boom' : null, createdAt: '2026-01-01T00:00:00.000Z', finishedAt: status === 'failed' ? '2026-01-01T00:00:01.000Z' : null });
  await mkdir(join(projectDir, 'data'));
  await writeFile(store, JSON.stringify([job('kept-queued', 'echo', 'queued', 0), job('kept-failed', 'fail', 'failed', 3)]));
  const env = { ...process.env };
  delete env.I2P_DATA_DIR;
  // From the parent folder too (#99): the store is the project's data/.
  const runWorker = (...args) => spawnSync(process.execPath, [join('app', 'worker.mjs'), ...args], { cwd: dirname(projectDir), env, encoding: 'utf8', timeout: 30_000 });

  const first = runWorker();
  assert.equal(first.status, 0, first.stderr);
  let jobs = JSON.parse(await readFile(store, 'utf8'));
  assert.deepEqual(jobs.map((j) => [j.id, j.status]), [['kept-queued', 'done'], ['kept-failed', 'failed']]);
  assert.deepEqual(jobs[0].result, { echoed: { from: 'earlier run' } });
  assert.match(first.stdout, /2 jobs in /);

  await rm(store);
  const fresh = runWorker();
  assert.equal(fresh.status, 0, fresh.stderr);
  jobs = JSON.parse(await readFile(store, 'utf8'));
  assert.deepEqual(jobs.map((j) => [j.type, j.status]), [['echo', 'done'], ['delay', 'done']]);

  const again = runWorker();
  assert.equal(again.status, 0, again.stderr);
  assert.equal(JSON.parse(await readFile(store, 'utf8')).length, 2, 'a non-empty queue gets no more demo jobs');

  await writeFile(store, JSON.stringify([job('old', 'echo', 'queued', 0)]));
  const reset = runWorker('--reset');
  assert.equal(reset.status, 0, reset.stderr);
  jobs = JSON.parse(await readFile(store, 'utf8'));
  assert.ok(!jobs.some((j) => j.id === 'old'), '--reset empties the queue');
  assert.deepEqual(jobs.map((j) => j.type), ['echo', 'delay']);
  assert.deepEqual(readdirSync(dirname(projectDir)), ['app']);
});

// #104: only a development checkout of this repo pins its engine path. A
// plugin install (even one cloned with its .git), a downloaded copy and an
// npm install pin registry coordinates, so a teammate or CI can run
// `npm run check`. --pin overrides the guess either way.
test('new pins the registry outside a development checkout, and --pin overrides', async (t) => {
  const PKG = '@ahmed-3m/idea2prototype';
  const version = JSON.parse(await readFile(join(HERE, '..', 'package.json'), 'utf8')).version;
  const root = await mkdtemp(join(tmpdir(), 'i2p-pin-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const install = async (repoRoot, { git }) => {
    await cp(join(HERE, '..', 'skills', 'idea2prototype'), join(repoRoot, 'skills', 'idea2prototype'), { recursive: true });
    if (git) await mkdir(join(repoRoot, '.git'), { recursive: true });
    return join(repoRoot, 'skills', 'idea2prototype', 'scripts', 'idea2prototype.mjs');
  };
  const scaffoldWith = async (engine, name, extra = []) => {
    const { stdout } = await run(process.execPath, [engine, 'new', name, '--template', 'cli', ...extra], { cwd: root, timeout: 60_000 });
    return { check: JSON.parse(await readFile(join(root, name, 'package.json'), 'utf8')).scripts.check, stdout };
  };
  const npx = `npx -y ${PKG}@${version} check`;

  const plugin = await install(join(root, 'home', '.claude', 'plugins', 'cache', 'ahmed-3m', 'idea2prototype', version), { git: true });
  const fromPlugin = await scaffoldWith(plugin, 'from-plugin');
  assert.equal(fromPlugin.check, npx);
  assert.match(fromPlugin.stdout, /via npx; --pin path for offline use/);

  const download = await install(join(root, 'download'), { git: false });
  assert.equal((await scaffoldWith(download, 'from-download')).check, npx);

  const clone = await install(join(root, 'clone'), { git: true });
  // Node runs the entry script by its real path: on macOS the temp dir is
  // a symlink (/var -> /private/var), so compare against the realpath.
  const fromClone = await scaffoldWith(clone, 'from-clone');
  assert.equal(fromClone.check, `node "${realpathSync(clone)}" check`);
  assert.doesNotMatch(fromClone.stdout, /via npx/);

  assert.equal((await scaffoldWith(plugin, 'pinned-path', ['--pin', 'path'])).check, `node "${realpathSync(plugin)}" check`);
  assert.equal((await scaffoldWith(clone, 'pinned-npx', ['--pin=npx'])).check, npx);

  const bad = await run(process.execPath, [clone, 'new', 'bad-pin', '--pin', 'git'], { cwd: root }).then(() => null, (err) => err);
  assert.ok(bad, '--pin git must be refused');
  assert.match(bad.stderr, /invalid --pin value "git"/);
  assert.ok(!existsSync(join(root, 'bad-pin')), 'a refused --pin creates nothing');
});

test('add deploy keeps the web and api projects green and auto-loads .env on start', async (t) => {
  const projectDir = await scaffold(t, { feature: 'deploy' });
  const { stdout } = await i2p(['check'], { cwd: projectDir });
  assert.match(stdout, /PASS \(3\/3 passed\)/);
  assert.match(stdout, /5 tests passed/); // 3 web + 2 deploy
  for (const name of ['Dockerfile', '.dockerignore', '.env.example', 'env.mjs']) {
    await readFile(join(projectDir, name), 'utf8');
  }

  // Write a .env with a non-default HOST (localhost) + PORT=0 so removing loadEnv()
  // fails this test instead of matching the default 127.0.0.1 bind.
  await writeFile(join(projectDir, '.env'), 'HOST=localhost\nPORT=0\n');
  const childEnv = { ...process.env };
  delete childEnv.PORT;
  delete childEnv.HOST;
  const child = spawn(process.execPath, [join(projectDir, 'server.mjs')], {
    cwd: projectDir,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let errOut = '';
  let exited = false;
  child.stderr.on('data', (chunk) => { errOut += chunk; });
  child.on('exit', () => { exited = true; });
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`server did not boot on localhost; got: ${out}\n${errOut}`)), 10_000);
      child.stdout.on('data', (chunk) => {
        out += chunk;
        const m = /http:\/\/localhost:(\d+)/.exec(out);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`exited ${code}: ${out}\n${errOut}`)); });
    });
    const { address, family } = await lookupHost('localhost');
    const status = await new Promise((resolve, reject) => {
      const req = request({ host: address, family, port, path: '/api/health', timeout: 5_000 }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('timeout', () => req.destroy(new Error('GET /api/health via localhost timed out')));
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 200);
  } finally {
    if (!exited) {
      child.kill();
      await new Promise((r) => child.once('exit', r));
    }
  }

  const apiDir = await scaffold(t, { template: 'api', feature: 'deploy' });
  const apiRes = await i2p(['check'], { cwd: apiDir });
  assert.match(apiRes.stdout, /PASS \(3\/3 passed\)/);
  assert.match(apiRes.stdout, /5 tests passed/); // 3 api + 2 deploy
});

test('add sqlite-store keeps web, api, and worker green (or refuses cleanly on unsupported Node)', async (t) => {
  const [major, minor] = process.versions.node.split('.').map(Number);
  const supported = (major === 22 && minor >= 13) || (major === 23 && minor >= 4) || major >= 24;
  if (supported) {
    for (const template of ['web', 'api', 'worker']) {
      const projectDir = await scaffold(t, { template });
      await i2p(['add', 'sqlite-store'], { cwd: projectDir });
      const { stdout } = await i2p(['check'], { cwd: projectDir });
      const expected = template === 'worker' ? /PASS \(2\/3 passed\)/ : /PASS \(3\/3 passed\)/;
      assert.match(stdout, expected, `template=${template}`);
    }
  } else {
    const projectDir = await scaffold(t, {});
    await assert.rejects(
      i2p(['add', 'sqlite-store'], { cwd: projectDir }),
      (err) => /22\.13\+/.test(err.stderr ?? ''),
    );
  }
});

test('add sqlite-store refuses Node 22.5.0 and 23.3.0 because node:sqlite is unflagged in 22.13+ and 23.4+', async (t) => {
  if (!process.allowedNodeEnvironmentFlags.has('--import')) {
    t.skip('needs node --import (Node >= 18.8)');
    return;
  }
  const projectDir = await scaffold(t, {});
  for (const ver of ['22.5.0', '23.3.0']) {
    const preloadPath = join(projectDir, `.mock-node-${ver}.mjs`);
    await writeFile(
      preloadPath,
      `Object.defineProperty(process.versions, 'node', { value: '${ver}', configurable: true });\n`,
    );
    await assert.rejects(
      run(process.execPath, ['--import', pathToFileURL(preloadPath).href, SCRIPT, 'add', 'sqlite-store'], {
        cwd: projectDir,
        timeout: 30_000,
      }),
      (err) => /22\.13\+/.test(err.stderr ?? '') && /23\.4\+/.test(err.stderr ?? '') && /unflagged/.test(err.stderr ?? ''),
      `expected refusal for Node ${ver}`,
    );
  }
});

test('add api-crud refuses reserved resource names (auth stores, sqlite, deploy)', async (t) => {
  const projectDir = await scaffold(t, {});
  // reset-tokens / revoked-sessions are the account-takeover class: a CRUD
  // resource over either file lets anonymous POSTs plant password-reset
  // tokens or un-revoke logged-out sessions.
  const cases = [
    ['reset-tokens', /auth-local/],
    ['revoked-sessions', /auth-local/],
    ['db', /sqlite-store/],
    ['env', /deploy/],
  ];
  for (const [resource, owner] of cases) {
    await assert.rejects(
      i2p(['add', 'api-crud', '--resource', resource], { cwd: projectDir }),
      (err) => /is reserved/.test(err.stderr) && owner.test(err.stderr),
      `--resource ${resource} must be refused`,
    );
  }
});
