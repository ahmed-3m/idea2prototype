#!/usr/bin/env node
// idea2prototype — zero-dependency prototype scaffolds + one-command verification for coding agents.
// Zero dependencies. Requires Node >= 18.17 (built-in test runner with TAP reporter).
//
// Commands:
//   idea2prototype new <dir> [--template web|api|cli|worker|library] [--name "..."] [--idea "..."] [--pin npx|path]
//   idea2prototype add <feature>     api-crud --resource <name> | auth-local | upload | rate-limit
//                                    | cors | sse | worker-jobs | validation | sqlite-store | deploy
//   idea2prototype check [dir] [--json]     syntax + tests + boot, compact verdict
//   idea2prototype doctor [dir] [--json]    read-only project diagnostics
//   idea2prototype verify [dir] [--json]    same verdict on ANY Node project
//   idea2prototype map [dir] [--json]       repo map: paths + LOC + exports
//   idea2prototype list [--json]
//
// `check` prints a compact verdict (~10 lines) so an agent never reads raw logs.
// I2P_TEST_TIMEOUT_MS (whole milliseconds, 100–2147483647; default 15000) is the
// test budget for `check` and `verify`: of one test on Node 24+, of one test
// FILE on Node 20.11–20.x and 21.2–23; on older Nodes without --test-timeout
// (Node < 20.11, 21.0–21.1) it sets only the whole-run spawn budget (which
// scales with it on all Nodes).
import { cp, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { constants as fsConstants, existsSync, lstatSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const VERSION = '1.4.0';
const PKG_NAME = '@ahmed-3m/idea2prototype';
const HERE = dirname(fileURLToPath(import.meta.url));
const TEMPLATES_DIR = join(HERE, '..', 'templates');
const FEATURES_DIR = join(TEMPLATES_DIR, 'features');
const TEXT_EXTENSIONS = new Set(['.md', '.json', '.html', '.js', '.mjs', '.css', '.txt', '.yaml', '.yml']);

const SAY = (...args) => console.log(...args);
const FAIL = (...args) => console.error(...args);

// The scaffold's `npm run check` must keep invoking the engine version that
// built it, and must work wherever the project goes: a teammate's clone, CI.
// An absolute engine path does neither — it names this machine, and an npx
// cache, npm i -g, tarball or plugin install can vanish under it (#43, #56,
// #104). So the default pin is registry coordinates (npx re-fetches the exact
// version; network on first use, cached after). The one exception is a
// development checkout of this repository, where the point is to run the
// working tree's engine. `new --pin path|npx` overrides the guess.
// The JSON.stringify wrapper keeps the command embeddable in package.json.
function engineCheckCommand(pin = defaultPin()) {
  const command = pin === 'path'
    ? `node "${fileURLToPath(import.meta.url)}" check`
    : `npx -y ${PKG_NAME}@${VERSION} check`;
  return JSON.stringify(command).slice(1, -1); // embed inside the template's JSON string value
}

// A development checkout: the repository root (three levels above this
// scripts/ folder) is a git work tree, outside node_modules and outside a
// plugin host's folder (.claude/plugins/…, .cursor/plugins/…) — a host may
// clone the marketplace with its .git, and that copy is an install.
function defaultPin() {
  const repoRoot = resolve(HERE, '..', '..', '..');
  const parts = repoRoot.split(/[\\/]+/).map((p) => p.toLowerCase());
  if (parts.includes('node_modules')) return 'npx';
  if (parts.some((p, i) => p === 'plugins' && parts.slice(0, i).some((q) => q.startsWith('.')))) return 'npx';
  return existsSync(join(repoRoot, '.git')) ? 'path' : 'npx';
}

// ---------------------------------------------------------------------------
// new
// ---------------------------------------------------------------------------
// Claim a sibling name exclusively. Non-recursive mkdir fails with EEXIST when
// the name is taken, so two creators cannot share one staging directory.
async function makeStagingDir(parent) {
  for (let i = 0; ; i++) {
    const name = `.i2p-${process.pid}-${Math.random().toString(36).slice(2)}.tmp`;
    const p = join(parent, name);
    try {
      await mkdir(p); // non-recursive: fails EEXIST on a collision
      return p;
    } catch (err) {
      if (err?.code !== 'EEXIST' || i >= 4) throw err;
    }
  }
}

async function cmdNew(rest) {
  const opts = parseFlags(rest, ['template', 'name', 'idea', 'pin']);
  const dir = opts._[0];
  if (!dir) die('usage: idea2prototype new <dir> [--template web|api|cli|worker|library] [--name "..."] [--idea "..."] [--pin npx|path]');
  if (opts.pin !== undefined && opts.pin !== 'npx' && opts.pin !== 'path') {
    die(`invalid --pin value "${opts.pin}" — use npx (portable: any machine, CI) or path (this engine file: offline, this machine only)`);
  }
  const pin = opts.pin ?? defaultPin();
  checkPositionalCount(opts, 1, 'new takes one directory name (new <dir>)');

  const template = opts.template ?? 'web';
  const templateDir = join(TEMPLATES_DIR, template);
  if (template === 'features' || !existsSync(templateDir) || !statSync(templateDir).isDirectory()) {
    die(`unknown template "${template}" — run: idea2prototype list`);
  }

  const slug = basename(resolve(dir)).toLowerCase();
  if (!/^[a-z0-9][a-z0-9-_]*$/.test(slug)) {
    die(`invalid directory name "${slug}" — use letters, digits, dashes, underscores`);
  }
  // Windows reserved device names (CON, NUL, COM1-9, ...) create directories
  // PowerShell cannot even enter. Reject on every platform so a scaffold
  // stays portable, not just usable where it was created.
  const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
  if (RESERVED.test(slug)) {
    die(`"${slug}" is a reserved Windows device name — pick a different directory name`);
  }
  if (slug.length > 200) {
    die(`directory name too long (${slug.length} chars, max 200) — nested scaffold files can exceed Windows MAX_PATH`);
  }
  // Same portability bar for every component `new` may CREATE: without this,
  // `new con/proj` scaffolds inside a reserved-name dir via the back door.
  for (const part of dir.split(/[\\/]+/).filter(Boolean).slice(0, -1)) {
    const component = part.toLowerCase();
    if (RESERVED.test(component)) {
      die(`"${part}" is a reserved Windows device name — pick a different directory name`);
    }
    if (component.length > 200) {
      die(`directory name too long (${component.length} chars, max 200) — nested scaffold files can exceed Windows MAX_PATH`);
    }
  }
  const name = (opts.name ?? basename(resolve(dir))).replace(/[<>]/g, '');
  const idea = opts.idea ?? '(describe the idea in one sentence)';
  // --name/--idea land verbatim in the JSON manifest and generated files; a
  // quote or backslash would poison the manifest AFTER all files are on disk.
  // U+2028/U+2029 are line terminators to JS: inside a template's `//`
  // comment they end the comment and the fresh scaffold fails its own syntax
  // check. Reject before writing anything.
  for (const [flag, value] of [['--name', name], ['--idea', idea]]) {
    if (/["\\\u0000-\u001f\u2028\u2029]/.test(value)) {
      die(`invalid ${flag} value — quotes, backslashes, control characters, and line/paragraph separators are not allowed`);
    }
  }

  const target = resolve(process.cwd(), dir);
  // cp(recursive) creates missing intermediate parents, so nested `new sub/proj`
  // is a supported input — create them here, where an unusable path (a file in
  // the prefix, no permissions) dies with a readable message instead of ENOENT.
  try {
    await mkdir(dirname(target), { recursive: true });
  } catch (err) {
    die(`cannot create "${dir}" — parent path does not exist or is not a directory${err?.code ? ` (${err.code})` : ''}`);
  }
  if (existsSync(target) && readdirSyncSafe(target).length > 0) {
    die(`"${target}" exists and is not empty — idea2prototype never overwrites existing files`);
  }

  // npm strips every file named `.gitignore` from the tarball, so the templates
  // keep their ignore rules as `.gitignore.tmpl` and the scaffold gets the real
  // dotfile here. Without this, npx/npm-installed scaffolds had none and
  // `git add -A` staged data/users.json and the session-signing secret.
  async function buildScaffold(dest) {
    await cp(templateDir, dest, { recursive: true });
    const ignoreTemplate = join(dest, '.gitignore.tmpl');
    if (existsSync(ignoreTemplate)) await rename(ignoreTemplate, join(dest, '.gitignore'));
    await replacePlaceholders(dest, {
      '{{name}}': name,
      '{{slug}}': slug,
      '{{idea}}': idea,
      __IDEA2PROTOTYPE_CMD__: engineCheckCommand(pin),
    });
    const markerPath = join(dest, '.idea2prototype.json');
    const marker = JSON.parse(await readFile(markerPath, 'utf8'));
    marker.createdAt = new Date().toISOString();
    await writeFile(markerPath, JSON.stringify(marker, null, 2) + '\n');
  }

  // Two concurrent `new`s into the same target both used to pass the check
  // above and interleave their copies; the build now takes the same per-path
  // lock as the project commands, keyed on the resolved target — only
  // same-target launches serialize, a live holder is waited for and a
  // crashed one taken over. A waiter re-checks under the lock and refuses
  // honestly if the winner filled the target while it waited. No `.meta`
  // sidecar: `new` holds the lock for seconds and uses the default stale
  // age a waiter already assumes when the sidecar is absent.
  await withProjectLock(target, lockWaitMs(), async (lockPath) => {
    if (existsSync(target)) {
      // The acquired lock is not user contents: with the temp dir pointed
      // at the target, the lock file lands inside the directory this run is
      // about to build. Exempt exactly that one directory entry — same
      // name, same canonical parent, a real file — never a path that merely
      // POINTS at the lock: a symlink planted while this run waited also
      // realpaths to the lock's identity, and exempting it would let the
      // build replace the user's link.
      let lockReal = null;
      try { lockReal = realpathSync.native(lockPath); } catch {}
      let realTarget = null;
      try { realTarget = realpathSync.native(target); } catch {}
      const ownLockEntry = (name) => {
        if (!lockReal || !realTarget || name !== basename(lockReal)) return false;
        if (realTarget !== dirname(lockReal)) return false;
        try { return !lstatSync(join(target, name)).isSymbolicLink(); } catch { return false; }
      };
      if (readdirSyncSafe(target).some((name) => !ownLockEntry(name))) {
        die(`"${target}" exists and is not empty — idea2prototype never overwrites existing files`);
      }
      // rename() onto an existing directory is EPERM on Windows (verified), and
      // deleting the user's empty directory is forbidden.
      await buildScaffold(target);
    } else {
      const staging = await makeStagingDir(dirname(target));
      let claimed = false;
      try {
        await buildScaffold(staging);
        if (process.platform !== 'win32') {
          // POSIX rename() silently replaces an empty target directory, so one
          // that appeared here while we built would be clobbered. Claim the
          // name first: the mkdir fails with EEXIST the moment anything else
          // got there, and the rename below can then only replace the empty
          // placeholder we just made. (Windows needs no claim — its rename
          // refuses any existing target with EPERM, verified.)
          await mkdir(target);
          claimed = true;
        }
        await rename(staging, target);
      } catch (err) {
        await rm(staging, { recursive: true, force: true }).catch(() => {});
        // rmdir removes only our empty placeholder and refuses anything anyone
        // else has put a file into — never a user's directory.
        if (claimed) await rmdir(target).catch(() => {});
        die(`could not create "${dir}" — the partial scaffold was discarded${err?.code ? ` (${err.code})` : ''}`);
      }
    }
  }, { what: `directory "${dir}"`, lockLabel: 'the new lock', meta: false });

  SAY(`prototype ready: ${slug} (${template} template, zero dependencies)`);
  SAY(`  spec:   ${join(dir, 'PROTOTYPE.md')}  <- fill Goal + Core flows before coding`);
  if (template === 'library') {
    // derive the hint from the template so it can't drift when exports change
    const tmplExports = findExports(await readFile(join(templateDir, 'index.mjs'), 'utf8'));
    const entry = join(dir, 'index.mjs').replaceAll('\\', '/'); // forward slashes: copy-pasteable JS
    SAY(`  use:    ${tmplExports.length ? `import { ${tmplExports.join(', ')} } from ` : 'import '}"${entry}"`);
  } else {
    SAY(`  run:    cd ${dir} && ${template === 'cli' ? 'node cli.mjs help' : 'npm start'}`);
  }
  SAY(`  verify: cd ${dir} && npm run check${pin === 'npx' ? `   (runs ${PKG_NAME}@${VERSION} via npx; --pin path for offline use)` : ''}`);
}

// ---------------------------------------------------------------------------
// add
// ---------------------------------------------------------------------------
const FEATURES = {
  'api-crud': {
    appliesTo: ['web', 'api'],
    files: (o) => ({
      [`routes/${o.resource}.mjs`]: 'route.tmpl.mjs',
      [`tests/${o.resource}.test.mjs`]: 'test.tmpl.mjs',
      // --ui: a minimal list/create/delete view wired to the API (#105).
      ...(o.ui ? {
        [`public/${o.resource}.html`]: 'ui.html.tmpl',
        [`public/${o.resource}-ui.js`]: 'ui-js.tmpl',
      } : {}),
    }),
    summary: (o) => [
      `routes/${o.resource}.mjs   GET (paginated ?limit=&offset= + equality filters) / POST /api/${o.resource} + GET/PUT/PATCH (shallow merge, updatedAt) /DELETE /api/${o.resource}/:id`,
      `tests/${o.resource}.test.mjs  CRUD roundtrip + validation + paging/filters + PATCH/updatedAt`,
      ...(o.ui ? [
        `public/${o.resource}.html + public/${o.resource}-ui.js   list/create/delete view wired to /api/${o.resource} — browse /${o.resource}.html`,
      ] : []),
      'compose with auth-local: wrap handlers in requireAuth — and give the tests a session (SKILL.md "Composing features")',
    ],
  },
  'auth-local': {
    appliesTo: ['web', 'api'],
    files: () => ({
      'routes/auth.mjs': 'route.tmpl.mjs',
      'tests/auth.test.mjs': 'test.tmpl.mjs',
    }),
    summary: () => [
      'routes/auth.mjs   register/login/logout/me/password/reset — async scrypt, email usernames, revoked cookies, Secure on HTTPS',
      'tests/auth.test.mjs  session, logout revocation, HTTPS Secure cookie, password change + reset flows',
      'protect routes: import { requireAuth } from "./auth.mjs"',
    ],
  },
  upload: {
    appliesTo: ['web', 'api'],
    files: () => ({
      'routes/uploads.mjs': 'route.tmpl.mjs',
      'tests/uploads.test.mjs': 'test.tmpl.mjs',
    }),
    summary: () => [
      'routes/uploads.mjs   POST /api/uploads (multipart) + GET /api/uploads/:name',
      'tests/uploads.test.mjs  upload roundtrip + validation/traversal cases',
      'files stored in uploads/ (5MB cap); zero-dependency multipart parser',
    ],
  },
  'rate-limit': {
    appliesTo: ['web', 'api'],
    files: () => ({
      'routes/ratelimit.mjs': 'route.tmpl.mjs',
      'tests/ratelimit.test.mjs': 'test.tmpl.mjs',
    }),
    summary: () => [
      'routes/ratelimit.mjs   rateLimit({ max, windowMs, keyFn }) wrapper + GET /api/ping demo',
      'tests/ratelimit.test.mjs  429 + Retry-After + header + key-isolation cases',
      'wrap handlers: methods: { GET: rateLimit({ max: 10 })(handler) }',
      'demo route: delete GET /api/ping from routes/ratelimit.mjs (and its test) when done',
    ],
  },
  cors: {
    appliesTo: ['web', 'api'],
    files: () => ({
      'routes/cors.mjs': 'route.tmpl.mjs',
      'tests/cors.test.mjs': 'test.tmpl.mjs',
    }),
    summary: () => [
      'routes/cors.mjs   cors({ origin, methods, credentials }) wrapper + GET /api/cors-ping demo',
      'tests/cors.test.mjs  preflight + allowlist reflection + demo-route cases',
      'wrap handlers: methods: { GET: cors({ origin: ["https://my.app"] })(handler) }',
      'demo route: delete GET /api/cors-ping from routes/cors.mjs (and its test) when done',
    ],
  },
  sse: {
    appliesTo: ['web', 'api'],
    files: () => ({
      'routes/sse.mjs': 'route.tmpl.mjs',
      'tests/sse.test.mjs': 'test.tmpl.mjs',
    }),
    summary: () => [
      'routes/sse.mjs   GET /api/events — Server-Sent Events stream (text/event-stream)',
      'tests/sse.test.mjs  SSE headers + first-event read + clean abort/close',
      'stream pattern: write chunks to ctx.res directly and return nothing — the server keeps the stream open',
      'demo route: delete GET /api/events from routes/sse.mjs (and its test) when done',
    ],
  },
  'worker-jobs': {
    appliesTo: ['web', 'api'],
    files: () => ({
      'jobs.mjs': 'jobs.tmpl.mjs',
      'routes/jobs.mjs': 'route.tmpl.mjs',
      'tests/jobs.test.mjs': 'test.tmpl.mjs',
    }),
    summary: () => [
      'jobs.mjs          persistent job queue: enqueue/list/registerHandler, data/jobs.json, 3 attempts',
      'routes/jobs.mjs   POST /api/jobs -> 202 + job, GET /api/jobs[?status=] — demo routes',
      'tests/jobs.test.mjs  echo done + fail retries to failed + unknown type + validation',
      'own handlers: registerHandler("email", async ({ payload }) => { ... }) in server code',
      'demo route: delete routes/jobs.mjs (and its test) when done — jobs.mjs keeps working',
    ],
  },
  validation: {
    appliesTo: ['web', 'api'],
    files: () => ({
      'validation.mjs': 'validation.tmpl.mjs',
      'tests/validation.test.mjs': 'test.tmpl.mjs',
    }),
    summary: () => [
      'validation.mjs   validate(body, schema) check + validated(schema) handler wrapper',
      'tests/validation.test.mjs  schema types + optional fields + unknown-key policy + wrapper cases',
      'object-form tags: enum / min-max (length, range) / format (email, ISO date) — #108',
      'compose: wrap handlers with requireAuth(rateLimit(...)(validated(schema)(handler)))',
      'no demo route to delete — routes/*.mjs import "../validation.mjs", root modules "./validation.mjs"',
    ],
  },
  'sqlite-store': {
    appliesTo: ['web', 'api', 'worker'],
    nodeCheck: (major, minor) => (major === 22 && minor >= 13) || (major === 23 && minor >= 4) || major >= 24,
    minNodeLabel: '22.13+ / 23.4+ / 24+',
    minNodeReason: 'node:sqlite is unflagged starting in Node 22.13 and 23.4 (23.0–23.3 still require --experimental-sqlite)',
    files: () => ({
      'db.mjs': 'db.tmpl.mjs',
      'tests/db.test.mjs': 'test.tmpl.mjs',
    }),
    summary: () => [
      'db.mjs             openDb() + collection(name) + transaction(fn) on node:sqlite (WAL mode)',
      'tests/db.test.mjs  CRUD roundtrip, persistence across reopen, and transaction rollback',
      'import from routes/: "../db.mjs" — from the project root (worker.mjs, jobs.mjs): "./db.mjs"',
    ],
  },
  deploy: {
    appliesTo: ['web', 'api'],
    files: () => ({
      Dockerfile: 'Dockerfile.tmpl',
      '.dockerignore': 'dockerignore.tmpl',
      '.env.example': 'env.example.tmpl',
      'env.mjs': 'env.tmpl.mjs',
      'tests/env.test.mjs': 'test.tmpl.mjs',
    }),
    summary: () => [
      'Dockerfile + .dockerignore + .env.example  non-root Node 22 container + /api/health check',
      'env.mjs + tests/env.test.mjs               zero-dep loadEnv() and requireEnv() helpers',
      'note: server.mjs auto-loads .env only on scaffolds from this engine version — on an older scaffold import env.mjs in server.mjs yourself',
    ],
  },
};

// api-crud resource names that would collide with another feature's data
// store, route file, or URL path — in EITHER add order, so a file-exists
// check alone can't catch them. "users" and the two auth store names are
// the dangerous ones: a CRUD resource over data/users.json serves
// auth-local's salts + hashes to anonymous GETs and lets anonymous POSTs
// plant login-capable accounts; over data/reset-tokens.json it plants
// password-reset tokens for anyone's account (account takeover), and over
// data/revoked-sessions.json it un-revokes logged-out sessions.
const RESERVED_RESOURCES = new Map([
  ['users', 'auth-local stores accounts in data/users.json'],
  ['reset-tokens', 'auth-local stores password-reset tokens in data/reset-tokens.json'],
  ['revoked-sessions', 'auth-local stores logout revocations in data/revoked-sessions.json'],
  ['auth', 'auth-local owns routes/auth.mjs and /api/auth/*'],
  ['jobs', 'worker-jobs owns data/jobs.json, routes/jobs.mjs and /api/jobs'],
  ['uploads', 'upload owns routes/uploads.mjs and /api/uploads'],
  ['events', 'sse owns /api/events'],
  ['sse', 'sse owns routes/sse.mjs'],
  ['ping', 'rate-limit owns /api/ping'],
  ['ratelimit', 'rate-limit owns routes/ratelimit.mjs'],
  ['cors', 'cors owns routes/cors.mjs'],
  ['cors-ping', 'cors owns /api/cors-ping'],
  ['health', 'the server answers /api/health itself'],
  ['validation', 'the validation feature owns validation.mjs and tests/validation.test.mjs'],
  ['db', 'sqlite-store owns db.mjs and tests/db.test.mjs'],
  ['env', 'deploy owns env.mjs and tests/env.test.mjs'],
]);

async function cmdAdd(rest) {
  const feature = rest[0]?.startsWith('--') ? undefined : rest[0];
  const opts = parseFlags(rest.slice(feature ? 1 : 0), ['resource'], ['ui']);
  checkPositionalCount(opts, 0, 'add takes one feature name (add <feature>)');
  const available = Object.keys(FEATURES).join(', ');
  if (!feature) die(`usage: idea2prototype add <feature> — available: ${available}`);
  const def = FEATURES[feature];
  if (!def) die(`unknown feature "${feature}" — available: ${available}`);
  return withProjectLock(process.cwd(), 60_000, () => addFeature(feature, def, opts), { required: true });
}

async function addFeature(feature, def, opts) {
  const marker = await loadMarker();
  // Hand-edited markers: a missing list is an empty one; anything else that
  // is not a list must die readably, not as a TypeError from .push.
  marker.features ??= [];
  if (!Array.isArray(marker.features)) {
    die('.idea2prototype.json "features" must be a list — fix it by hand or restore it from git');
  }
  if (!def.appliesTo.includes(marker.template)) {
    die(`${feature} applies to ${def.appliesTo.join('/')} templates (this project: ${marker.template})`);
  }
  if (def.nodeCheck) {
    const [curMajor, curMinor] = process.versions.node.split('.').map(Number);
    if (!def.nodeCheck(curMajor, curMinor)) {
      const reason = def.minNodeReason ? ` (${def.minNodeReason})` : '';
      die(`${feature} requires Node ${def.minNodeLabel}${reason}; current runtime is v${process.versions.node}`);
    }
  }

  // Only api-crud reads --resource. Accepting it on any other feature used to
  // echo "added <feature> resource …" and store it in the marker.
  if (feature !== 'api-crud' && opts.resource !== undefined) {
    die(`--resource applies only to api-crud (e.g. --resource todos) — ${feature} takes no options`);
  }
  // --ui is api-crud's alone too, and needs the web template: the api
  // template serves no static files, so a UI there would 404 on arrival.
  if (feature !== 'api-crud' && opts.ui !== undefined) {
    die(`--ui applies only to api-crud (e.g. api-crud --resource todos --ui) — ${feature} takes no options`);
  }

  if (feature === 'api-crud') {
    const resource = opts.resource ?? die('--resource <name> is required (e.g. --resource todos)');
    // lowercase-only is load-bearing: data/*.json and routes/*.mjs collide
    // case-insensitively on macOS/Windows filesystems, so any casing of
    // "Users" must die HERE — before the RESERVED_RESOURCES lookup below.
    if (!/^[a-z][a-z0-9-]*$/.test(resource)) {
      die(`invalid resource name "${resource}" — lowercase letters, digits, dashes`);
    }
    if (RESERVED_RESOURCES.has(resource)) {
      die(`resource name "${resource}" is reserved — ${RESERVED_RESOURCES.get(resource)}; pick another name`);
    }
    // The UI is static files — only the web template serves those.
    if (opts.ui && marker.template !== 'web') {
      die(`--ui needs the web template (this project: ${marker.template}) — the api template serves no static files`);
    }
    opts.resource = resource;
  }

  const files = def.files(opts);
  for (const dest of Object.keys(files)) {
    if (existsSync(join(process.cwd(), dest))) die(`${dest} already exists`);
  }
  for (const [dest, tmplFile] of Object.entries(files)) {
    const tmpl = await readFile(join(FEATURES_DIR, feature, tmplFile), 'utf8');
    await mkdir(dirname(join(process.cwd(), dest)), { recursive: true });
    await writeFile(
      join(process.cwd(), dest),
      // {{name}} is the project's own name from the marker — the --ui page
      // title carries it, and leaving the placeholder unreplaced shipped the
      // braces into the served page. Callbacks keep `$&` / `$'` literal.
      tmpl.replaceAll('{{resource}}', () => opts.resource ?? '').replaceAll('{{name}}', () => marker.name ?? ''),
    );
  }

  marker.features.push({
    name: feature,
    ...(opts.resource ? { resource: opts.resource } : {}),
    addedAt: new Date().toISOString(),
  });
  await writeFile(join(process.cwd(), '.idea2prototype.json'), JSON.stringify(marker, null, 2) + '\n');

  SAY(`added ${feature}${opts.resource ? ` resource "${opts.resource}"` : ''}`);
  for (const line of def.summary(opts)) SAY(`  ${line}`);
  // #106: auth-local's login is not rate-limited by default. When the two
  // features meet — in either add order — say exactly where the wrapper goes.
  if (
    (feature === 'rate-limit' && marker.features.some((f) => f.name === 'auth-local'))
    || (feature === 'auth-local' && marker.features.some((f) => f.name === 'rate-limit'))
  ) {
    SAY('  note: auth-local + rate-limit — wrap POST /api/auth/login and POST /api/auth/register with rateLimit() (login is not rate-limited by default)');
  }
  SAY(`  verify: npm run check`);
}

// ---------------------------------------------------------------------------
// check / verify — the compact verdict
// ---------------------------------------------------------------------------
async function cmdCheck(rest) {
  const opts = parseFlags(rest, [], ['json']);
  checkPositionalCount(opts, 1, 'check takes one optional directory (check [dir])');
  const target = resolveTargetDir(opts._[0]);
  await loadMarker(target); // target must be a idea2prototype project
  return withProjectLock(target, lockWaitMs(), () => runChecks(target, 'json' in opts, 'check'));
}

// A queued check/verify waits out a full run of the one ahead of it (at least
// 15 minutes, or the raised spawn-budget ceiling plus 5 minutes for syntax and
// boot). Past lockMaxAgeMs() (at least 30 minutes, or ceiling + 10 minutes) a
// lock is stale even if its pid was recycled. The lock file itself stays a bare
// PID so older pinned engines can still read it; the holder's stale-age limit
// lives in a sibling `.meta` file bound to the lock's generation (pid + dev +
// 64-bit ino) so a waiter or `doctor` with the default environment respects a
// live raised-budget run without applying an old holder's budget to a successor.
const LOCK_MAX_AGE_FLOOR_MS = 30 * 60_000;
const LOCK_MAX_AGE_CEIL_MS = 40 * 60_000; // 30m spawn-budget ceiling + 10m margin

function lockWaitMs() {
  return Math.max(15 * 60_000, spawnBudgetCap(intendedTimeoutMs()) + 5 * 60_000);
}
function lockMaxAgeMs() {
  return Math.max(LOCK_MAX_AGE_FLOOR_MS, spawnBudgetCap(intendedTimeoutMs()) + 10 * 60_000);
}

async function writeExclusive(path, data) {
  for (let attempt = 0; ; attempt++) {
    try {
      await writeFile(path, data, { flag: 'wx' });
      return;
    } catch (err) {
      // Windows: recreating a file another process just unlinked or still has
      // open fails transiently with delete-pending EPERM/EACCES/EBUSY.
      if (['EPERM', 'EACCES', 'EBUSY'].includes(err?.code) && attempt < 25) {
        await new Promise((r) => setTimeout(r, 20));
        continue;
      }
      throw err;
    }
  }
}

async function writeLockMeta(lockPath, maxAgeMs) {
  const metaPath = `${lockPath}.meta`;
  try {
    const st = await lstat(lockPath, { bigint: true });
    if (!st.isFile()) return false;
    const payload = JSON.stringify({ pid: process.pid, dev: String(st.dev), ino: String(st.ino), maxAgeMs });
    try {
      await writeExclusive(metaPath, payload);
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') return false;
      const mst = await lstat(metaPath, { bigint: true });
      if (!mst.isFile() || mst.uid !== st.uid) return false;
      await unlink(metaPath);
      await writeExclusive(metaPath, payload);
      return true;
    }
  } catch {
    return false;
  }
}

async function readLockMaxAgeMs(lockPath, st, holder) {
  if (!st || !(holder > 0)) return null;
  const metaPath = `${lockPath}.meta`;
  let fh;
  try {
    const mst = await lstat(metaPath, { bigint: true });
    if (!mst.isFile() || mst.uid !== st.uid || mst.size > 4096n) return null;
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    fh = await open(metaPath, flags);
    const fst = await fh.stat({ bigint: true });
    if (!fst.isFile() || fst.uid !== st.uid || fst.size > 4096n) return null;
    const meta = JSON.parse(await fh.readFile('utf8'));
    if (
      meta?.pid === holder
      && meta.dev === String(st.dev)
      && meta.ino === String(st.ino)
      && Number.isInteger(meta.maxAgeMs)
      && meta.maxAgeMs >= LOCK_MAX_AGE_FLOOR_MS
      && meta.maxAgeMs <= LOCK_MAX_AGE_CEIL_MS
    ) {
      return meta.maxAgeMs;
    }
  } catch {} finally {
    await fh?.close().catch(() => {});
  }
  return null;
}

// verify: run the same verdict on ANY Node project — used to judge projects
// this tool never scaffolded (benchmark control arm, external code).
async function cmdVerify(rest) {
  const opts = parseFlags(rest, [], ['json']);
  checkPositionalCount(opts, 1, 'verify takes one optional directory (verify [dir])');
  const target = resolveTargetDir(opts._[0]);
  return withProjectLock(target, lockWaitMs(), () => runChecks(target, 'json' in opts, 'verify'));
}

// ---------------------------------------------------------------------------
// doctor — read-only project diagnostics
// ---------------------------------------------------------------------------
async function cmdDoctor(rest) {
  const opts = parseFlags(rest, [], ['json']);
  checkPositionalCount(opts, 1, 'doctor takes one optional directory (doctor [dir])');
  const target = resolveTargetDir(opts._[0]);
  const marker = await loadMarker(target); // target must be a idea2prototype project
  return runDoctor(target, marker, 'json' in opts);
}

async function runDoctor(projectDir, marker, asJson) {
  const checks = [];
  checks.push(checkNode());
  checks.push(checkMarker(marker));
  checks.push(checkEngine(marker));
  checks.push(await checkLock(projectDir));
  checks.push(await checkStores(projectDir));
  checks.push(await checkCheckScript(projectDir, marker));
  checks.push(checkGitignore(projectDir));
  checks.push(await checkSpec(projectDir));
  checks.push(await checkRoutesVsManifest(projectDir, marker));
  checks.push(await checkRouteExports(projectDir, marker));

  const warnCount = checks.filter((c) => c.status === 'warn').length;
  const summary = warnCount > 0 ? 'WARN' : 'PASS';
  if (asJson) {
    SAY(JSON.stringify({
      tool: 'idea2prototype',
      version: VERSION,
      project: projectDir,
      status: summary,
      checks,
    }, null, 2));
  } else {
    const passedCount = checks.filter((c) => c.status === 'pass').length;
    SAY(``);
    SAY(`Idea2Prototype doctor — ${summary} (${passedCount}/${checks.length} passed)  [${projectDir}]`);
    for (const c of checks) {
      const icon = c.status === 'pass' ? 'PASS ' : c.status === 'warn' ? 'WARN ' : 'NOTE ';
      SAY(`  ${c.name.padEnd(18)} ${icon} ${c.detail}`);
      for (const note of c.notes ?? []) SAY(`      ${note}`);
    }
  }
  process.exitCode = 0;
}

function nodeMeetsFloor(version = process.version) {
  const match = /^v?(\d+)\.(\d+)/.exec(version);
  const major = match ? Number(match[1]) : 0;
  const minor = match ? Number(match[2]) : 0;
  return major > 18 || (major === 18 && minor >= 17);
}

function checkNode() {
  const ok = nodeMeetsFloor();
  return ok
    ? { name: 'node', status: 'pass', detail: `${process.version} (>= 18.17)` }
    : { name: 'node', status: 'warn', detail: `${process.version} is below engine floor (>= 18.17)` };
}

// Marker feature entries are hand-editable; doctor must diagnose damage,
// never crash on it. Valid: 'name' or { name, resource? } — and api-crud
// always carries its resource (add refuses to write it without one).
function validFeatureEntries(marker) {
  const features = marker.features;
  if (features === undefined || features === null) return { valid: [], malformed: 0 };
  // a present-but-non-list field is the same damage `add` dies on — diagnose,
  // never treat as an empty list
  if (!Array.isArray(features)) return { valid: [], malformed: 1, nonList: true };
  const valid = [];
  let malformed = 0;
  for (const f of features) {
    if (typeof f === 'string' && f) valid.push(f);
    else if (f && typeof f === 'object' && typeof f.name === 'string'
      && (f.name !== 'api-crud' || typeof f.resource === 'string')) valid.push(f);
    else malformed++;
  }
  return { valid, malformed };
}

function checkMarker(marker) {
  const { valid, malformed, nonList } = validFeatureEntries(marker);
  if (nonList) {
    return {
      name: 'marker',
      status: 'warn',
      detail: `"features" is not a list — fix it by hand or restore it from git`,
    };
  }
  const count = valid.length + malformed;
  let detail = `${marker.template ?? 'unknown'} template, ${count} feature${count === 1 ? '' : 's'}`;
  if (valid.length > 0) {
    const names = valid.map((f) => (typeof f === 'string' ? f : (f.resource ? `${f.name}:${f.resource}` : f.name)));
    const namesStr = names.join(', ');
    if (namesStr.length <= 40) {
      detail += ` (${namesStr})`;
    }
  }
  if (malformed > 0) {
    detail += ` — ${malformed} malformed feature record${malformed === 1 ? '' : 's'} (expect { name } entries)`;
    return { name: 'marker', status: 'warn', detail };
  }
  return { name: 'marker', status: 'pass', detail };
}

function checkEngine(marker) {
  if (marker.version === VERSION) {
    return { name: 'engine', status: 'pass', detail: `scaffold v${marker.version} matches engine v${VERSION}` };
  }
  return {
    name: 'engine',
    status: 'note',
    detail: `scaffolded by v${marker.version ?? '?'}, engine v${VERSION} — generated files may differ`,
  };
}

function projectLockPath(projectDir) {
  let real = projectDir;
  try {
    real = realpathSync.native(projectDir);
  } catch {
    // A `new` target that does not exist yet: resolve the deepest EXISTING
    // ancestor and rejoin the absent remainder, so the caller's spelling
    // cannot split the lock — the OS hands different spellings of one path
    // to different processes (macOS: /var vs /private/var in process.cwd();
    // Windows: 8.3 short names in the temp dir), and two launches that
    // spelled the same target differently keyed two locks and both ran.
    const tail = [];
    let head = projectDir;
    for (;;) {
      const parent = dirname(head);
      if (parent === head) break; // ran out of ancestors: keep the resolved spelling
      tail.unshift(basename(head));
      try {
        head = realpathSync.native(parent);
        real = tail.length ? join(head, ...tail) : head;
        break;
      } catch {
        head = parent;
      }
    }
    if (process.platform !== 'win32' && volumeCaseInsensitive(head)) {
      // Case-insensitive volumes (macOS's default) fold 'App' and 'app'
      // into one directory, so equivalent spellings of an absent target
      // must share one key; a case-sensitive volume keeps every spelling.
      real = real.toLowerCase();
    }
  }
  const key = process.platform === 'win32' ? real.toLowerCase() : real;
  return join(tmpdir(), `idea2prototype-${createHash('sha1').update(key).digest('hex').slice(0, 16)}.lock`);
}

// Probed once per run on the TARGET'S OWN volume — the temp dir where the
// lock lives can be a different volume with different rules — by trying to
// create two file names that differ only in case; EEXIST means the volume
// folded them. A probe that cannot run (an unwritable ancestor) leaves the
// case-sensitive behavior.
let caseInsensitiveVolume;
function volumeCaseInsensitive(dir) {
  if (caseInsensitiveVolume !== undefined) return caseInsensitiveVolume;
  const name = `i2p-case-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const lower = join(dir, name);
  const upper = join(dir, name.toUpperCase());
  caseInsensitiveVolume = false;
  try {
    writeFileSync(lower, 'x', { flag: 'wx' });
    writeFileSync(upper, 'x', { flag: 'wx' });
  } catch (err) {
    caseInsensitiveVolume = err?.code === 'EEXIST';
  } finally {
    try { unlinkSync(lower); } catch {}
    try { unlinkSync(upper); } catch {}
  }
  return caseInsensitiveVolume;
}

async function checkLock(projectDir) {
  const lockPath = projectLockPath(projectDir);
  let st;
  try {
    st = await stat(lockPath, { bigint: true });
  } catch (err) {
    // only a genuinely missing path means "no lock" — an unreadable one is a
    // diagnosis, not absence
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { name: 'lock', status: 'pass', detail: 'no lock file' };
    }
    return { name: 'lock', status: 'warn', detail: `lock file unreadable (${err?.code ?? err})` };
  }
  const age = Date.now() - Number(st.mtimeMs);
  const ageSec = Math.round(age / 1000);
  const ageStr = ageSec >= 60 ? `${Math.round(ageSec / 60)}m` : `${ageSec}s`;
  let holder = 0;
  try {
    holder = Number((await readFile(lockPath, 'utf8')).trim()) || 0;
  } catch {
    // exists but cannot be read: report without inferring a pid (an active
    // lock must never be judged stale on a read failure)
    return { name: 'lock', status: 'warn', detail: `lock file exists but is unreadable (${ageStr} old)` };
  }
  const maxAgeMs = (await readLockMaxAgeMs(lockPath, st, holder)) ?? lockMaxAgeMs();
  const stale = age > maxAgeMs || (holder > 0 ? !pidAlive(holder) : age > 10_000);
  if (stale) {
    const reason = age > maxAgeMs
      ? `exceeds ${Math.round(maxAgeMs / 60_000)}m limit`
      : (holder > 0 && !pidAlive(holder) ? `pid ${holder} dead` : 'empty and old');
    return {
      name: 'lock',
      status: 'warn',
      detail: `stale lock file (${ageStr} old${holder ? `, pid ${holder}` : ''} — ${reason})`,
    };
  }
  return {
    name: 'lock',
    status: 'warn',
    detail: `active lock file (${ageStr} old${holder ? `, pid ${holder}` : ''})`,
  };
}

async function checkStores(projectDir) {
  const dataDir = join(projectDir, 'data');
  let entries;
  try {
    entries = await readdir(dataDir);
  } catch (err) {
    // no data/ yet is a normal fresh scaffold; anything else is a diagnosis
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { name: 'stores', status: 'pass', detail: '0 corrupt stores quarantined' };
    }
    return { name: 'stores', status: 'warn', detail: `data/ unreadable (${err?.code ?? err})` };
  }
  const corrupt = entries.filter((name) => name.includes('.json.corrupt-')).sort();
  if (!corrupt.length) {
    return { name: 'stores', status: 'pass', detail: '0 corrupt stores quarantined' };
  }
  return {
    name: 'stores',
    status: 'warn',
    detail: `${corrupt.length} quarantined store${corrupt.length === 1 ? '' : 's'}: ${corrupt.join(', ')}`,
    notes: ['the store was quarantined on a past read; bytes preserved'],
  };
}

async function checkCheckScript(projectDir, marker) {
  const pkgPath = join(projectDir, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  } catch {
    return { name: 'check-script', status: 'warn', detail: 'package.json missing or invalid' };
  }
  const checkCmd = pkg?.scripts?.check;
  if (!checkCmd || typeof checkCmd !== 'string') {
    return { name: 'check-script', status: 'warn', detail: 'package.json scripts.check is missing' };
  }
  // The two documented pin forms, exactly: a node run of THIS engine's script
  // file, or a versioned npx of THIS package — anything else is not a pin.
  const cmd = checkCmd.trim();
  const enginePin = /^node\s+("(.+?idea2prototype\.mjs)"|(\S*idea2prototype\.mjs))\s+check$/i.exec(cmd);
  const isEnginePath = enginePin !== null;
  const isNpxRegistry = new RegExp(`^npx\\s+-y\\s+${PKG_NAME.replace(/[\/@]/g, (c) => '\\' + c)}@\\d+\\.\\d+\\.\\d+\\s+check$`).test(cmd);
  // A path pin means "the engine that built this scaffold" — re-pinning to the
  // running engine would silently upgrade it. The clone moved, the scaffold
  // reached another machine, or a versioned plugin cache was pruned, and
  // `npm run check` then dies with a raw module-not-found stack. Use the
  // marker's x.y.z version; anything else falls back to the running VERSION.
  const pinnedPath = enginePin?.[2] ?? enginePin?.[3];
  // npm runs scripts.check with cwd = projectDir, so a relative pin resolves
  // against the project, not against the caller's cwd (`doctor <dir>`).
  if (pinnedPath && !existsSync(resolve(projectDir, pinnedPath))) {
    const markerVersion = marker?.version;
    const pin = typeof markerVersion === 'string' && /^\d+\.\d+\.\d+$/.test(markerVersion) ? markerVersion : VERSION;
    return {
      name: 'check-script',
      status: 'warn',
      detail: `scripts.check pins an engine file that no longer exists: "${pinnedPath}"`,
      notes: [
        `re-pin to the registry — works on any machine: npm pkg set scripts.check="npx -y ${PKG_NAME}@${pin} check"`,
        `(or @latest, to upgrade the scaffold's check)`,
      ],
    };
  }
  if (isEnginePath || isNpxRegistry) {
    return {
      name: 'check-script',
      status: 'pass',
      detail: `npm run check pinned (${isEnginePath ? 'engine path' : 'registry'})`,
    };
  }
  return {
    name: 'check-script',
    status: 'warn',
    detail: `scripts.check is mangled: "${checkCmd}"`,
  };
}

// npm pack strips a file named `.gitignore`, so a published scaffold can arrive
// without one. Present-but-edited (even without `data/`) is the user's file:
// pass, never warn.
function checkGitignore(projectDir) {
  if (!existsSync(join(projectDir, '.gitignore'))) {
    return {
      name: 'gitignore',
      status: 'warn',
      detail: '.gitignore is missing',
      notes: ['npm pack strips a file named .gitignore, so a published scaffold can arrive without one — add data/, node_modules/, .env, and uploads/'],
    };
  }
  return { name: 'gitignore', status: 'pass', detail: '.gitignore present' };
}

async function checkSpec(projectDir) {
  const specPath = join(projectDir, 'PROTOTYPE.md');
  let content;
  try {
    content = await readFile(specPath, 'utf8');
  } catch {
    return { name: 'spec', status: 'note', detail: 'no PROTOTYPE.md spec found' };
  }
  const PLACEHOLDER = '(describe the idea in one sentence)';
  if (content.includes(PLACEHOLDER)) {
    return {
      name: 'spec',
      status: 'note',
      detail: 'PROTOTYPE.md has untouched placeholder — fill Goal and Core flows',
    };
  }
  // A fresh scaffold (and a brainstorm2idea handoff of an unfilled brief)
  // has the headings but no content: bare "-" / "1." items, HTML comments,
  // "TODO:" placeholders. Judge only sections that exist — a spec someone
  // restructured is theirs.
  const flows = /^##\s+Public API\s*$/im.test(content) ? 'Public API' : 'Core flows';
  const judged = [['Goal', 'Goal'], [flows, flows]]
    .map(([label, heading]) => ({ label, items: specSectionItems(content, heading) }))
    .filter(({ items }) => items !== null);
  const empty = judged.filter(({ items }) => items.length === 0).map(({ label }) => label);
  if (empty.length) {
    return {
      name: 'spec',
      status: 'note',
      detail: `PROTOTYPE.md ${empty.join(' and ')} ${empty.length > 1 ? 'are' : 'is'} still empty — fill ${empty.length > 1 ? 'them' : 'it'} before coding`,
    };
  }
  if (!judged.length) return { name: 'spec', status: 'pass', detail: 'PROTOTYPE.md present (no Goal or Core flows section to judge)' };
  return { name: 'spec', status: 'pass', detail: `PROTOTYPE.md ${judged.map(({ label }) => label).join(' and ')} filled` };
}

// Filled lines under "## <heading>" (heading is a regex alternation), or null
// when the section is absent. List items and prose both count; HTML comments,
// bare "-" / "1." markers, and "TODO:" placeholders do not — an item that
// merely starts with the word ("Todo list for errands") is content.
function specSectionItems(content, heading) {
  const text = content.replace(/\r\n/g, '\n').replace(/<!--[\s\S]*?-->/g, '');
  const match = new RegExp(`^##\\s+(?:${heading})\\s*$`, 'im').exec(text);
  if (!match) return null;
  const rest = text.slice(match.index + match[0].length);
  const next = rest.search(/^##\s/m);
  const body = next === -1 ? rest : rest.slice(0, next);
  return body
    .split('\n')
    .map((line) => line.trim().replace(/^(?:[-*+]|\d+[.)])(?:\s+|$)/, '').trim())
    .filter((item) => item && !/^TODO\s*:/i.test(item));
}

async function checkRoutesVsManifest(projectDir, marker) {
  const routesDir = join(projectDir, 'routes');
  let routeFiles = [];
  try {
    routeFiles = (await readdir(routesDir)).filter((f) => f.endsWith('.mjs'));
  } catch {}

  const claimedRoutes = new Set();
  const missingFiles = [];
  const { valid: features } = validFeatureEntries(marker ?? {});
  for (const f of features) {
    const featName = typeof f === 'string' ? f : f.name;
    // own-property lookup: a hand-edited entry named "constructor" must not
    // resolve to the inherited Object constructor
    const def = Object.prototype.hasOwnProperty.call(FEATURES, featName) ? FEATURES[featName] : null;
    if (!def) continue;
    const files = def.files(typeof f === 'string' ? {} : f);
    for (const rel of Object.keys(files)) {
      if (!existsSync(join(projectDir, rel))) {
        missingFiles.push(rel);
      }
      if (rel.startsWith('routes/') && rel.endsWith('.mjs')) {
        claimedRoutes.add(basename(rel));
      }
    }
  }

  const unclaimed = routeFiles.filter((f) => !claimedRoutes.has(f)).sort();
  missingFiles.sort();

  if (!unclaimed.length && !missingFiles.length) {
    return { name: 'routes-vs-manifest', status: 'pass', detail: 'routes and manifest match' };
  }

  const parts = [];
  if (unclaimed.length) {
    parts.push(`${unclaimed.length} unclaimed route${unclaimed.length === 1 ? '' : 's'} (${unclaimed.join(', ')})`);
  }
  if (missingFiles.length) {
    parts.push(`${missingFiles.length} demo/feature file${missingFiles.length === 1 ? '' : 's'} absent (${missingFiles.join(', ')})`);
  }
  return {
    name: 'routes-vs-manifest',
    status: 'note',
    detail: parts.join('; '),
  };
}

// Only the server templates load routes/*.mjs. Elsewhere such a folder is
// the project's own and is not judged against the route contract.
const hasRouteLoader = (marker) => marker?.template === 'web' || marker?.template === 'api';

// Strip comments, string literals, and regex literals before scanning for
// static `export default` so commented-out or quoted examples are not mistaken
// for real exports, while regexes like /\/*/ or /'/ never swallow later lines.
const REGEX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'instanceof', 'typeof', 'void',
  'delete', 'new', 'yield', 'await', 'else', 'do', 'export', 'default',
]);
const REGEX_BEFORE_PUNCT = new Set('({}[,:;?=!&|^~+*-/%<>'.split(''));

function stripJsCommentsAndStrings(src) {
  let out = '';
  let regexAllowed = true;
  let pendingFor = false;
  let forParenDepth = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      if (i < src.length) out += '\n';
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      i++; // skip closing '/'
      out += ' ';
    } else if (ch === '/' && regexAllowed) {
      i++;
      let inClass = false;
      while (i < src.length && src[i] !== '\n') {
        if (src[i] === '\\' && i + 1 < src.length && src[i + 1] !== '\n') {
          i += 2;
          continue;
        }
        if (src[i] === '[') inClass = true;
        else if (src[i] === ']') inClass = false;
        else if (src[i] === '/' && !inClass) break;
        i++;
      }
      if (src[i] === '/') {
        while (i + 1 < src.length && /[a-z]/i.test(src[i + 1])) i++;
        out += ' ';
      } else if (src[i] === '\n') {
        out += '\n';
      } else {
        out += ' ';
      }
      regexAllowed = false;
      pendingFor = false;
    } else if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      while (i < src.length && src[i] !== quote && src[i] !== '\n') {
        if (src[i] === '\\') i++;
        i++;
      }
      out += src[i] === '\n' ? '\n' : ' ';
      regexAllowed = false;
      pendingFor = false;
    } else if (ch === '`') {
      i++;
      while (i < src.length && src[i] !== '`') {
        if (src[i] === '\\') i++;
        else if (src[i] === '\n') out += '\n';
        i++;
      }
      out += ' ';
      regexAllowed = false;
      pendingFor = false;
    } else if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < src.length && /[A-Za-z0-9_$]/.test(src[end])) end++;
      const word = src.slice(i, end);
      out += word;
      if (word === 'for') pendingFor = true;
      else if (word !== 'await') pendingFor = false;
      regexAllowed = word === 'of' ? forParenDepth > 0 : REGEX_KEYWORDS.has(word);
      i = end - 1;
    } else if (/[0-9]/.test(ch)) {
      let end = i + 1;
      while (end < src.length && /[0-9A-Za-z_.]/.test(src[end])) end++;
      out += src.slice(i, end);
      regexAllowed = false;
      pendingFor = false;
      i = end - 1;
    } else if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      out += ch + next;
      regexAllowed = false;
      pendingFor = false;
      i++;
    } else {
      out += ch;
      if (!/\s/.test(ch)) {
        if (ch === '(') {
          if (pendingFor) {
            forParenDepth = 1;
            pendingFor = false;
          } else if (forParenDepth > 0) {
            forParenDepth++;
          }
        } else {
          pendingFor = false;
          if (ch === ')' && forParenDepth > 0) forParenDepth--;
        }
        regexAllowed = ch !== ')' && ch !== ']' && REGEX_BEFORE_PUNCT.has(ch);
      }
    }
  }
  return out;
}

// Static, like every other doctor check: a default export is text, not an
// import. A module with only named exports is a helper the loader skips.
async function checkRouteExports(projectDir, marker) {
  if (!hasRouteLoader(marker)) return { name: 'route-exports', status: 'pass', detail: 'no route loader in this template' };
  const routesDir = join(projectDir, 'routes');
  let files = [];
  try {
    files = (await readdir(routesDir)).filter((f) => f.endsWith('.mjs')).sort();
  } catch {
    files = [];
  }
  if (!files.length) return { name: 'route-exports', status: 'pass', detail: 'no route files' };
  const missing = [];
  for (const file of files) {
    let text = '';
    try {
      text = await readFile(join(routesDir, file), 'utf8');
    } catch {
      missing.push(file);
      continue;
    }
    const stripped = stripJsCommentsAndStrings(text);
    // Third alternative: `export { default }` re-exports, including default among neighbor specifiers.
    // One flat lazy scan — the trailing-`(?:…,)*` form this replaces partitioned a long
    // named-only specifier list exponentially (18 specifiers ~3s, 28 hangs the event loop).
    const hasDefault = /\bexport\s+default\b/.test(stripped) || /\bexport\s*\{[^}]*\bas\s+default\b/.test(stripped) || /\bexport\s*\{[^{}]*?\bdefault\s*(?:,|\})/.test(stripped);
    if (!hasDefault) missing.push(file);
  }
  if (!missing.length) {
    return { name: 'route-exports', status: 'pass', detail: 'every route file has a default export' };
  }
  const notes = ['a module with only named exports is a helper the loader skips'];
  if (missing.length === 1) {
    return { name: 'route-exports', status: 'warn', detail: `routes/${missing[0]} has no default export`, notes };
  }
  return {
    name: 'route-exports',
    status: 'warn',
    detail: `${missing.length} route files have no default export (${missing.join(', ')})`,
    notes,
  };
}

async function runChecks(projectDir, asJson, mode = 'check') {
  const marker = await readMarker(projectDir); // null for foreign projects (verify mode)
  const steps = [];
  const syntax = await stepSyntax(projectDir, marker);
  steps.push(syntax);
  // Tests and boot write to a throwaway store directory (I2P_DATA_DIR, which
  // every generated store and `upload` honor), never the live data/ or uploads/: a check
  // used to leave test accounts and jobs behind on every run, and could
  // clobber the store of an `npm start` serving a demo from the same dir.
  // Only a scaffold's stores honor I2P_DATA_DIR: a foreign project (verify)
  // keeps whatever I2P_DATA_DIR its own env configures. An unusable temp dir
  // falls back to a throwaway dir inside the project; when neither can be
  // made, the tests do not run at all rather than against the live data/.
  let dataDir = null;
  let dataDirError = null;
  if (marker) {
    try {
      dataDir = await mkdtemp(join(tmpdir(), 'idea2prototype-data-'));
    } catch (err) {
      FAIL(`idea2prototype: cannot create a throwaway data directory in ${tmpdir()} (${err?.code ?? err}) — using one inside the project`);
      try {
        dataDir = await mkdtemp(join(projectDir, '.idea2prototype-check-data-'));
      } catch (err2) {
        dataDirError = err2;
      }
    }
  }
  const runEnv = dataDir ? { I2P_DATA_DIR: dataDir } : {};
  let tests;
  let boot;
  try {
    tests = dataDirError
      ? { name: 'tests', status: 'fail', detail: `cannot create a throwaway data directory (${dataDirError?.code ?? dataDirError}) — not running tests or boot against the project's live data/` }
      : await stepTests(projectDir, syntax.status === 'pass', runEnv, marker);
    steps.push(tests);
    boot = await stepBoot(projectDir, tests, marker, runEnv);
    steps.push(boot);
  } finally {
    if (dataDir) await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }

  // An empty directory is not a project: judge mode must not hand out a
  // green verdict for a dir with nothing to check (no sources, no tests).
  // Require syntax to have passed: an unreadable root also reports 0 files,
  // and must not be misdiagnosed as an empty directory.
  if (!marker && tests.status === 'skip' && steps[0].status === 'pass' && steps[0].files === 0) {
    steps.push({ name: 'project', status: 'fail', detail: 'no Node project found (no sources parsed, no test files)' });
  }

  const failed = steps.filter((s) => s.status === 'fail');
  const summary = failed.length === 0 ? 'PASS' : 'FAIL';
  const passedCount = steps.filter((s) => s.status === 'pass').length;
  const drifted = marker?.version && marker.version !== VERSION;

  if (asJson) {
    SAY(JSON.stringify({
      tool: 'idea2prototype',
      version: VERSION,
      ...(marker ? { scaffoldVersion: marker.version } : {}),
      project: projectDir,
      status: summary,
      steps,
    }, null, 2));
  } else {
    SAY(``);
    SAY(`Idea2Prototype ${mode} — ${summary} (${passedCount}/${steps.length} passed)  [${projectDir}]`);
    for (const s of steps) {
      const icon = s.status === 'pass' ? 'PASS ' : s.status === 'fail' ? 'FAIL ' : 'SKIP ';
      SAY(`  ${s.name.padEnd(7)} ${icon} ${s.detail}`);
      for (const note of s.notes ?? []) SAY(`      ${note}`);
    }
    if (drifted) {
      SAY(`  note    scaffolded by v${marker.version}, engine v${VERSION} — generated files may differ`);
    }
  }
  process.exitCode = failed.length ? 1 : 0;
  // Boot imports the project IN THIS PROCESS and its handles are not ours to
  // close: a server that listens at import time, or one whose close() leaves a
  // timer or socket behind, keeps the loop alive after the verdict and the run
  // never returns (the spec-4/7 benchmark controls hung verify forever after
  // printing). Give libuv a moment to wind down on its own — an exit right after
  // app.close() races the handle close and aborts with a UV_HANDLE_CLOSING
  // assertion on Windows (empirically: every scaffold check failed that way) —
  // then exit if anything still holds the loop. unref(): when nothing else is
  // alive the process leaves on its own and the watchdog never fires, so a
  // clean check pays nothing.
  const watchdog = setTimeout(() => {
    if (process.stdout.writableLength) process.stdout.once('drain', () => process.exit(process.exitCode));
    else process.exit(process.exitCode);
  }, 1_500);
  watchdog.unref();
}

// The route contract (AGENTS.md rule 5): an object with a `path` string and
// a `methods` object of handler functions. Returns why a route cannot be
// served, or null when it can. Same text as the server templates — a
// project's server.mjs is user code, so the engine cannot import it.
function routeDefect(route) {
  if (!route || typeof route !== 'object' || Array.isArray(route)) return 'route is not an object';
  if (typeof route.path !== 'string') return 'route object has no path string';
  if (!route.methods || typeof route.methods !== 'object' || Array.isArray(route.methods)) return 'methods is not an object';
  for (const [method, handler] of Object.entries(route.methods)) {
    if (typeof handler !== 'function') return `${method} handler is not a function`;
  }
  return null;
}

// Evaluate routes/*.mjs in a short-lived child process so check can kill a
// route that blocks synchronously at import, route stdout never touches
// check --json (even on timeout or callback-based writes), and the parent's
// module cache stays clean. Files that already failed node --check are skipped.
async function routeContractCheck(projectDir, parseFailed) {
  let names;
  try {
    names = (await readdir(join(projectDir, 'routes'))).filter((f) => f.endsWith('.mjs')).sort();
  } catch (err) {
    // routes/ absent is KNOWABLY empty on web/api — the loader would serve
    // nothing from it — so fetch warns may fire ([] is a claim, not a guess).
    // Any other readdir failure is unknown: warns stay silent (null).
    return { notes: [], files: [], served: err?.code === 'ENOENT' ? [] : null };
  }
  names = names.filter((f) => !parseFailed.has(f));
  if (!names.length) return { notes: [], files: [], served: [] };

  const marker = `__I2P_ROUTES_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2)}__`;
  const script = `
import { writeSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const marker = ${JSON.stringify(marker)};
const names = ${JSON.stringify(names)};
${routeDefect.toString()}
const record = (fs, note) => {
  writeSync(2, '\\n' + marker + ':FINDING:' + JSON.stringify({ files: fs.map((f) => 'routes/' + f), note }) + '\\n');
};
const seen = new Map();
const served = [];
for (const file of names) {
  writeSync(2, '\\n' + marker + ':START:' + JSON.stringify(file) + '\\n');
  let mod;
  try {
    mod = await import(pathToFileURL(join(process.cwd(), 'routes', file)).href);
  } catch (err) {
    record([file], 'routes/' + file + ': import failed: ' + String(err?.message ?? err));
    continue;
  }
  if (!Object.hasOwn(mod, 'default')) continue;
  const defs = mod.default;
  for (const route of Array.isArray(defs) ? defs : [defs]) {
    try {
      const defect = routeDefect(route);
      if (defect) {
        record([file], 'routes/' + file + ': skipped — ' + defect);
        continue;
      }
      const parts = route.path.split('/').filter(Boolean);
      // Both servers answer the exact spelling "/api/health" before the
      // dispatch loop — no other spelling. A variant like "/api/health/"
      // still reaches routes and can run, so only the exact path is dead;
      // leave it out of seen so a later path is not judged against a
      // route that never runs.
      if (route.path === '/api/health') {
        record([file], 'routes/' + file + ' declares "' + route.path + '" — the server answers that path itself, before routes are consulted');
        continue;
      }
      // matchRoute reads every ":name" segment as one wildcard, so two paths
      // that differ only in a parameter's name answer the same requests.
      const key = parts.map((part) => (part.startsWith(':') ? ':' : part)).join('/');
      const prior = seen.get(key);
      if (prior) {
        if (parts.join('/') === prior.parts) {
          record(
            [prior.file, file],
            prior.file === file
              ? 'routes/' + file + ' declares "' + prior.path + '" twice'
              : 'routes/' + prior.file + ' and routes/' + file + ' both declare "' + prior.path + '"',
          );
        } else {
          record(
            [file, prior.file],
            'routes/' + file + ' is shadowed by routes/' + prior.file + ': "' + route.path + '" matches the same requests as "' + prior.path + '"',
          );
        }
        continue;
      }
      // First earlier route that matches every request this path would. A
      // ":" segment matches any one segment. Keep the filtered array:
      // ''.split('/') is [''], so rebuilding segments from the joined key
      // would invent a segment on an empty path.
      let cover = null;
      for (const candidate of seen.values()) {
        if (
          candidate.segments.length === parts.length &&
          candidate.segments.every((segment, i) => segment === parts[i] || segment.startsWith(':'))
        ) {
          cover = candidate;
          break;
        }
      }
      if (cover) {
        if (cover.file === file) {
          record(
            [file],
            'routes/' + file + ' declares "' + route.path + '" after "' + cover.path + '" — the later path can never fire',
          );
        } else {
          record(
            [file, cover.file],
            'routes/' + file + ' is shadowed by routes/' + cover.file + ': "' + route.path + '" can never fire — "' + cover.path + '" is loaded first and matches every request this path would',
          );
        }
        continue;
      }
      seen.set(key, { file, path: route.path, parts: parts.join('/'), segments: parts });
      served.push(route.path);
    } catch (err) {
      record([file], 'routes/' + file + ': skipped — ' + String(err?.message ?? err));
    }
  }
}
writeSync(2, '\\n' + marker + ':SERVED:' + JSON.stringify(served) + '\\n');
writeSync(2, '\\n' + marker + ':DONE\\n');
process.exit(0);
`;

  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: projectDir,
    encoding: 'utf8',
    timeout: 15_000,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
  });
  const childStdout = res.stdout ?? '';
  const rawStderr = (res.stderr ?? '').replaceAll('\r\n', '\n');
  let done = false;
  let lastStarted = null;
  const notes = [];
  const files = [];
  let served = []; // routes that survive to serve requests (#105 fetch-path warns)
  const seenFiles = new Set();
  const addFile = (label) => {
    if (!seenFiles.has(label)) {
      seenFiles.add(label);
      files.push(label);
    }
  };
  const forwarded = [];
  for (const line of rawStderr.split('\n')) {
    if (line.startsWith(`${marker}:START:`)) {
      try { lastStarted = JSON.parse(line.slice(marker.length + 7)); } catch {}
    } else if (line.startsWith(`${marker}:FINDING:`)) {
      try {
        const f = JSON.parse(line.slice(marker.length + 9));
        for (const label of f.files ?? []) addFile(label);
        if (f.note) notes.push(f.note);
      } catch {}
    } else if (line.startsWith(`${marker}:SERVED:`)) {
      try { served = JSON.parse(line.slice(marker.length + 8)); } catch {}
    } else if (line === `${marker}:DONE`) {
      done = true;
    } else {
      forwarded.push(line);
    }
  }
  if (childStdout) process.stderr.write(childStdout);
  const cleanStderr = forwarded.join('\n').trim();
  if (cleanStderr) process.stderr.write(`${cleanStderr}\n`);

  if (done) return { notes, files, served };
  const active = lastStarted ? `routes/${lastStarted}` : 'routes/*.mjs';
  addFile(active);
  // Keep the terminal timeout/crash reason inside stepSyntax's 3-note cap even
  // when 3+ earlier routes already emitted findings.
  if (notes.length >= 3) notes.splice(2);
  // The route scan did not finish — which paths serve is unknown, so the
  // fetch-path warn must stay silent rather than guess (null, not []).
  if (res.error?.code === 'ETIMEDOUT') {
    notes.push(`${active}: import timed out (combined route imports exceeded 15s)`);
    return { notes, files, served: null };
  }
  const reason = res.error ? String(res.error.message ?? res.error) : `exited with status ${res.status ?? res.signal ?? 'unknown'}`;
  notes.push(`${active}: import failed: ${reason}`);
  return { notes, files, served: null };
}

async function stepSyntax(projectDir, marker) {
  // A directory that cannot be read (permissions) is skipped and counted —
  // it must not abort the verdict with a raw EPERM. The project root is the
  // exception: walking nothing and reporting PASS would certify a project we
  // could not see. That failure is not part of the skipped-directory count.
  let unreadable = 0;
  const skipped = () => { unreadable += 1; };
  let rootError = null;
  const serverFiles = await collectServerFiles(projectDir, skipped, (err) => { rootError = err; });
  if (rootError) {
    return {
      name: 'syntax',
      status: 'fail',
      detail: `project root is unreadable (${rootError.code ?? rootError}) — no files parsed`,
      files: 0,
    };
  }
  const frontendFiles = await collectFrontendFiles(projectDir, skipped);
  const failures = [];
  const routeParseFailed = new Set();
  for (const file of serverFiles) {
    const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (res.status !== 0) {
      // #103: node prints the location first and the reason ("SyntaxError: …")
      // on a later line, after blank lines — carry both so the agent doesn't
      // have to re-run node --check to see the actual message.
      const text = res.stderr || res.stdout;
      const where = firstMeaningfulLine(text);
      const why = nodeErrorLine(text);
      failures.push(clippedWithReason(where, why));
      const rel = relative(projectDir, file).split(sep).join('/');
      const base = /^routes\/([^/]+\.mjs)$/.exec(rel);
      if (base) routeParseFailed.add(base[1]);
    }
  }
  for (const file of frontendFiles) {
    const source = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '');
    const isModule = file.endsWith('.mjs');
    const asModule = parseFailure(source, 'module');
    if (!asModule.clean) {
      // Same short-circuit as before: a script file gets the classic-script
      // parse too, and passes when either grammar accepts it.
      const decisive = isModule ? asModule : parseFailure(source, 'commonjs');
      if (isModule || !decisive.clean) {
        const rel = relative(projectDir, file).split(sep).join('/');
        const kind = isModule ? 'an ES module' : 'ESM or classic script';
        // The web template loads app.js as type="module", so the module
        // parse's reason is the operative one — keep it first and carry the
        // classic-script reason in parentheses when both grammars reject the
        // file with different diagnostics (#103 review round 2).
        const whys = [...new Set([asModule.why, decisive.why].filter(Boolean))];
        const why = whys.length === 2 ? `${whys[0]} — (as a classic script: ${whys[1]})` : whys[0] ?? null;
        failures.push(clippedWithReason(`${rel}: does not parse as ${kind}`, why));
      }
    }
  }
  const total = serverFiles.length + frontendFiles.length;
  let detail;
  if (failures.length) {
    detail = `${failures.length}/${total} files invalid`;
  } else if (frontendFiles.length) {
    detail = `${total} files parse clean (${serverFiles.length} server + ${frontendFiles.length} frontend)`;
  } else {
    detail = `${serverFiles.length} files parse clean`;
  }
  if (unreadable) detail += `, ${unreadable} unreadable director${unreadable === 1 ? 'y' : 'ies'} skipped`;
  // Only a project whose server loads routes/*.mjs is judged against the
  // route contract: a foreign project (no marker) keeps today's syntax step,
  // and so does a template without that loader (cli, worker, library), where
  // a routes/ folder is the project's own.
  const contract = hasRouteLoader(marker) ? await routeContractCheck(projectDir, routeParseFailed) : { notes: [], files: [], served: null };
  // #105: a literal /api/... fetch that no route serves is a WARN on the
  // passing syntax step — never a fail. !failures.length is a short-circuit:
  // the fail branch below returns parse failures only and never attaches
  // fetchWarns. Silent when the route scan could not finish (served === null).
  const fetchWarns = hasRouteLoader(marker) && !failures.length && contract.served !== null
    ? await fetchPathWarns(projectDir, frontendFiles, contract.served)
    : [];
  if (!contract.notes.length) {
    return failures.length
      ? { name: 'syntax', status: 'fail', detail, notes: failures.slice(0, 3), files: total }
      : {
          name: 'syntax',
          status: 'pass',
          detail,
          files: total,
          ...(fetchWarns.length ? { notes: fetchWarns.slice(0, 3) } : {}),
        };
  }
  if (!failures.length) {
    return {
      name: 'syntax',
      status: 'fail',
      detail: `route contract: ${contract.files.join(', ')}`,
      notes: contract.notes.slice(0, 3),
      files: total,
    };
  }
  return {
    name: 'syntax',
    status: 'fail',
    detail,
    notes: [...failures, ...contract.notes].slice(0, 3),
    files: total,
  };
}

// Browser JS can't take the plain `node --check <file>` path: an .js file
// with import/export parses as CommonJS and "fails" on Node < 22. Parse via
// stdin in BOTH modes instead — only code broken in each mode fails.
// Frontend JS is never served by node, so the only parse check available is
// asking node to check it as each grammar in turn. Returns clean plus the
// reason node printed (#103) when it does not.
function parseFailure(source, inputType) {
  const res = spawnSync(process.execPath, ['--check', `--input-type=${inputType}`], {
    input: source,
    encoding: 'utf8',
    // 16 MiB matches stepTests. The default 1 MiB ENOBUFSs on parse errors in
    // big single-line (minified) files — status becomes null; a bumped buffer
    // keeps status meaningful. No error special-case: server-file parses treat
    // a null status as failure, and so does this.
    maxBuffer: 16 * 1024 * 1024,
  });
  return res.status === 0
    ? { clean: true, why: null }
    : { clean: false, why: nodeErrorLine(res.stderr || res.stdout) };
}

// Lexical helper for fetchPathWarns: returns static quoted first-argument
// strings of bare `fetch(...)` calls while skipping comments, strings,
// templates, regex literals, property accesses (`obj.fetch(...)`), and
// concatenated paths (`fetch('/api/' /* c */ + id)`).
function scanFetchLiterals(src) {
  const found = [];
  const isLineTerm = (c) => c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029';
  const decodeJsString = (content) => {
    let out = '';
    for (let k = 0; k < content.length; k++) {
      if (content[k] !== '\\') {
        out += content[k];
        continue;
      }
      const next = content[++k];
      if (next === undefined) return null;
      if (isLineTerm(next)) {
        if (next === '\r' && content[k + 1] === '\n') k++;
        continue;
      }
      if (next === 'u') {
        if (content[k + 1] === '{') {
          const close = content.indexOf('}', k + 2);
          if (close === -1) return null;
          const hex = content.slice(k + 2, close);
          if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
          const code = parseInt(hex, 16);
          if (code > 0x10ffff) return null;
          out += String.fromCodePoint(code);
          k = close;
        } else {
          const hex = content.slice(k + 1, k + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
          out += String.fromCharCode(parseInt(hex, 16));
          k += 4;
        }
      } else if (next === 'x') {
        const hex = content.slice(k + 1, k + 3);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
        out += String.fromCharCode(parseInt(hex, 16));
        k += 2;
      } else if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else if (next === 'b') out += '\b';
      else if (next === 'f') out += '\f';
      else if (next === 'v') out += '\v';
      else if (/[0-7]/.test(next)) return null;
      else out += next;
    }
    return out;
  };
  const consumeTemplate = (pos) => {
    let k = pos;
    while (k < src.length) {
      if (src[k] === '\\') {
        k += 2;
        continue;
      }
      if (src[k] === '`') return { kind: 'end', index: k };
      if (src[k] === '$' && src[k + 1] === '{') return { kind: 'expr', index: k + 1 };
      k++;
    }
    return { kind: 'eof', index: src.length };
  };
  const skipWsAndComments = (pos) => {
    let i = pos;
    while (i < src.length) {
      const ch = src[i];
      const next = src[i + 1];
      if (/\s/.test(ch)) {
        i++;
      } else if (ch === '/' && next === '/') {
        while (i < src.length && !isLineTerm(src[i])) i++;
      } else if (ch === '/' && next === '*') {
        i += 2;
        while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
        i += 2;
      } else {
        break;
      }
    }
    return i;
  };
  let prevNonTrivia = '';
  let regexAllowed = true;
  const templateDepths = [];
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (/\s/.test(ch)) continue;
    if (ch === '/' && next === '/') {
      while (i < src.length && !isLineTerm(src[i])) i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i++;
      continue;
    }
    if (ch === '/' && regexAllowed) {
      i++;
      let inClass = false;
      while (i < src.length && !isLineTerm(src[i])) {
        if (src[i] === '\\' && i + 1 < src.length && !isLineTerm(src[i + 1])) {
          i += 2;
          continue;
        }
        if (src[i] === '[') inClass = true;
        else if (src[i] === ']') inClass = false;
        else if (src[i] === '/' && !inClass) break;
        i++;
      }
      prevNonTrivia = '/';
      regexAllowed = false;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      i++;
      while (i < src.length && src[i] !== q) {
        if (src[i] === '\\') i++;
        i++;
      }
      prevNonTrivia = q;
      regexAllowed = false;
      continue;
    }
    if (ch === '`') {
      const stop = consumeTemplate(i + 1);
      i = stop.index;
      if (stop.kind === 'expr') {
        templateDepths.push(0);
        prevNonTrivia = '{';
        regexAllowed = true;
      } else {
        prevNonTrivia = '`';
        regexAllowed = false;
      }
      continue;
    }
    if (ch === '{' && templateDepths.length > 0) {
      templateDepths[templateDepths.length - 1]++;
      prevNonTrivia = ch;
      regexAllowed = true;
      continue;
    }
    if (ch === '}' && templateDepths.length > 0) {
      if (templateDepths[templateDepths.length - 1] > 0) {
        templateDepths[templateDepths.length - 1]--;
        prevNonTrivia = ch;
        regexAllowed = true;
      } else {
        const stop = consumeTemplate(i + 1);
        i = stop.index;
        if (stop.kind === 'expr') {
          prevNonTrivia = '{';
          regexAllowed = true;
        } else {
          templateDepths.pop();
          prevNonTrivia = '`';
          regexAllowed = false;
        }
      }
      continue;
    }
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      prevNonTrivia = ch + next;
      regexAllowed = false;
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < src.length && /[A-Za-z0-9_$]/.test(src[end])) end++;
      const word = src.slice(i, end);
      if (word === 'fetch' && prevNonTrivia !== '.') {
        const paren = skipWsAndComments(end);
        if (src[paren] === '(') {
          const qPos = skipWsAndComments(paren + 1);
          const q = src[qPos];
          if (q === "'" || q === '"' || q === '`') {
            let j = qPos + 1;
            let escaped = false;
            while (j < src.length && (src[j] !== q || escaped)) {
              if (escaped) {
                escaped = false;
              } else if (src[j] === '\\') {
                escaped = true;
              }
              j++;
            }
            if (src[j] === q) {
              const after = skipWsAndComments(j + 1);
              if (src[after] !== '+' && src[after] !== '`') {
                const decoded = decodeJsString(src.slice(qPos + 1, j));
                if (decoded !== null) found.push(decoded);
              }
            }
          }
        }
      }
      prevNonTrivia = word;
      regexAllowed = REGEX_KEYWORDS.has(word);
      i = end - 1;
      continue;
    }
    prevNonTrivia = ch;
    regexAllowed = '([{:;,=!?&|+-*%^~<>'.includes(ch);
  }
  return found;
}

// #105: warn — never fail — when a frontend file fetches a literal /api/...
// path that no route serves. Only static strings starting /api/ are judged:
// template literals that interpolate (`/api/x/${id}`), relative and absolute
// URLs, and non-API fetches are out of scope; a warn is a note on the passing
// syntax step, so the frontend still works while the agent is told.
async function fetchPathWarns(projectDir, frontendFiles, served) {
  const warns = [];
  const reported = new Set();
  for (const file of frontendFiles) {
    if (!file.endsWith('.js') && !file.endsWith('.mjs')) continue;
    const rel = relative(projectDir, file).split(sep).join('/');
    const source = await readFile(file, 'utf8');
    for (const raw of scanFetchLiterals(source)) {
      if (!raw.startsWith('/api/')) continue;
      if (raw.includes('${')) continue; // interpolated — cannot be resolved statically
      const path = raw.split(/[?#]/)[0];
      const dedupeKey = `${rel} ${path}`;
      if (reported.has(dedupeKey)) continue;
      if (!pathIsServed(path, served)) {
        reported.add(dedupeKey);
        warns.push(`warn: ${rel} fetches "${path}" — no route serves it (fix the path or add the route)`);
      }
    }
  }
  return warns;
}

function pathIsServed(path, served) {
  if (path === '/api/health') return true; // both servers answer it before routes
  const segments = path.split('/').filter(Boolean);
  return served.some((routePath) => {
    const route = routePath.split('/').filter(Boolean);
    // Mirror of the servers' matchRoute: a ":name" segment matches any one
    // non-empty segment.
    return route.length === segments.length
      && route.every((seg, i) => seg === segments[i] || (seg.startsWith(':') && segments[i] !== ''));
  });
}

// Test discovery for judge mode, mirroring `node --test`'s own default
// conventions: **/*.test.{js,mjs,cjs}, test.js, test-*.*, *-test.*/_*_test.*
// basenames at any depth, plus EVERY .js/.mjs/.cjs under a `test/` directory
// (any depth) — so projects this tool never scaffolded are judged by their
// real tests instead of silently passing with none found.
// Untrusted (uploads/) and generated (dist/, coverage/, data/, public/)
// trees are never entered: the syntax step already refuses to READ uploads,
// and discovery must not hand an uploaded *.test.js to `node --test` to
// EXECUTE. Dot-dirs and node_modules are skipped the same way.
const TEST_DIR_SKIP = new Set(['node_modules', 'public', 'data', 'uploads', 'dist', 'coverage']);
const TEST_BASENAME = /^(test(?:-.+)?|.+[._-]test)\.(js|mjs|cjs)$/;

async function discoverTestFiles(projectDir) {
  const found = new Set();
  const JS = /\.(js|mjs|cjs)$/;
  async function walk(dir, depth, underTestDir) {
    if (depth > 6) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || TEST_DIR_SKIP.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1, underTestDir || entry.name === 'test');
      } else if (underTestDir ? JS.test(entry.name) : TEST_BASENAME.test(entry.name)) {
        found.add(full);
      }
    }
  }
  await walk(projectDir, 0, false);
  return [...found].sort();
}

const TEST_OUTPUT_CAP = 256 * 1024 * 1024;

const MAX_TEST_TIMEOUT_MS = 2_147_483_647; // Node --test-timeout 32-bit signed int ceiling

// The test budget handed to the runner's --test-timeout: of one test on Node
// 24+, of one test FILE on Node 20.11–20.x and 21.2–23; on older Nodes without
// --test-timeout (Node < 20.11, 21.0–21.1) it falls back to bare --test, so the
// knob scales only the whole-run spawn budget. Unset keeps 15000. Judge mode
// (`verify`) meets slower suites with this knob.
function testTimeoutMs() {
  const raw = process.env.I2P_TEST_TIMEOUT_MS;
  if (raw === undefined) return 15_000;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < 100 || n > MAX_TEST_TIMEOUT_MS) {
    die(`I2P_TEST_TIMEOUT_MS must be a whole number of milliseconds >= 100 (max ${MAX_TEST_TIMEOUT_MS})`);
  }
  return n;
}

// Lenient twin of testTimeoutMs() for lock lifetimes and doctor: never dies on
// an invalid env value (stepTests owns that rejection).
function intendedTimeoutMs() {
  const raw = process.env.I2P_TEST_TIMEOUT_MS;
  const n = Number(raw);
  if (raw === undefined || !/^\d+$/.test(raw) || n < 100 || n > MAX_TEST_TIMEOUT_MS) return 15_000;
  return n;
}

// Spawn budget around the whole suite. t = test budget, n = test files.
//   cap      = min(1_800_000, max(300_000, 20 * t))   30 min ceiling; 20*t lets a
//                                                     raised budget finish a slow suite
//   budgetMs = min(cap, max(10_000, max(6 * t, 2 * t * n)))
// The 10s floor stays above node's own start-up. At the default t of 15s this
// is exactly today's min(300s, max(90s, 30s * n)).
function spawnBudgetCap(perTestMs) {
  return Math.min(1_800_000, Math.max(300_000, 20 * perTestMs));
}

function spawnBudgetMs(perTestMs, fileCount) {
  const cap = spawnBudgetCap(perTestMs);
  return Math.min(cap, Math.max(10_000, Math.max(6 * perTestMs, 2 * perTestMs * fileCount)));
}

async function stepTests(projectDir, syntaxPassed, runEnv = {}, marker = null) {
  if (!syntaxPassed) return { name: 'tests', status: 'skip', detail: 'skipped (syntax failed)', cause: 'syntax' };
  const testFiles = (await discoverTestFiles(projectDir)).map((f) => relative(projectDir, f));
  if (!testFiles.length) {
    return {
      name: 'tests',
      status: 'skip',
      detail: 'no test files found',
      cause: 'no-tests',
      notes: ['looked for node:test conventions (*.test.{js,mjs,cjs}, test-*.js, *-test.js, *_test.js, test.js, and every .js/.mjs/.cjs under a test/ directory), skipping node_modules, uploads, data, dist, coverage, public — if your tests live elsewhere, this verdict covers syntax + boot only'],
    };
  }

  // Pass explicit file paths: glob args to `node --test` are Node >= 21 only.
  // Strip NODE_TEST_CONTEXT so a check spawned from inside a test runner
  // doesn't put the child into child-reporter mode (no TAP summary).
  // A scaffold's tests fetch 127.0.0.1; a HOST the user set for `npm start`
  // (HOST=0.0.0.0, a LAN address) must not move the servers they start.
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'NODE_TEST_CONTEXT' && !(marker && k === 'HOST'))),
    ...runEnv,
  };
  // A root-level "--x-test.mjs" passed bare parses as a runner flag ("bad
  // option"). Pass dash-led paths absolute — a ./ prefix is not enough: the
  // runner normalizes it away before re-spawning the file.
  const fileArgs = testFiles.map((f) => (f.startsWith('-') ? join(projectDir, f) : f.split(sep).join('/')));
  const perTestMs = testTimeoutMs();
  // Serial execution trades wall-clock for determinism — scale the spawn
  // budget with the file count so slow-but-passing suites aren't killed.
  const spawnOpts = {
    encoding: 'utf8',
    timeout: spawnBudgetMs(perTestMs, testFiles.length),
    cwd: projectDir,
    // Chatty-but-passing suites are normal (request logs, debug prints): at
    // the old 16 MiB a 20 MiB log was killed mid-run and judged "? failed of ?".
    maxBuffer: TEST_OUTPUT_CAP,
    env,
  };
  const capture = (res) => `${res.stdout ?? ''}\n${res.stderr ?? ''}`.replaceAll('\r\n', '\n');

  // Run test files ONE AT A TIME (--test-concurrency=1, sorted order). Each
  // file is its own process; concurrent files each hold an in-memory cache
  // over the same JSON data store and lose updates against each other (the
  // spec-4 benchmark caught generated CRUD rows leaking nondeterministically).
  // Nodes lacking either runner flag (--test-concurrency: 18.19+/20.10+/21+,
  // --test-timeout: 20.11+/21.2+) take the bare fallback below — the same
  // pre-change behavior (races possible, generated tests still self-relative).
  let res = spawnSync(
    process.execPath,
    ['--test', '--test-reporter=tap', `--test-timeout=${perTestMs}`, '--test-concurrency=1', ...fileArgs],
    spawnOpts,
  );
  let out = capture(res);
  // Node < 18.19/20.11 rejects the newer runner flags and prints
  // `<path to node>: bad option: --test-timeout=…` (argv[0] — NOT `node:`) with a
  // non-zero exit. Only THAT is the fallback signal — retry bare (--test); the
  // default non-TTY reporter there is already TAP. Matching the words anywhere in
  // the output re-ran passing suites whose tests merely printed "unknown option",
  // unserialized, and judged them on that second run.
  if (res.status !== 0 && /: bad option: --test-(?:timeout|concurrency)\b/.test(res.stderr ?? '')) {
    if (process.env.I2P_TEST_TIMEOUT_MS !== undefined) {
      FAIL(`idea2prototype: this Node's test runner has no --test-timeout — I2P_TEST_TIMEOUT_MS sets only the whole-run budget (${Math.round(spawnOpts.timeout / 1000)}s)`);
    }
    res = spawnSync(process.execPath, ['--test', ...fileArgs], spawnOpts);
    out = capture(res);
  }
  // A run that never finishes is ended by one of two bounds. Node 22's runner
  // enforces --test-timeout at the FILE level (a top-level infinite loop is
  // killed by the runner itself, ~15s, "testTimeoutFailure" + "# cancelled 1",
  // clean exit); Node 24's times out the single test and stays alive, so the
  // spawn budget is what ends the run (ETIMEDOUT, no summary). Either way the
  // verdict says what the TAP reported — never "? failed of ?" or spawn plumbing.
  if (res.error?.code === 'ENOBUFS') {
    return {
      name: 'tests',
      status: 'fail',
      detail: `test output exceeded ${TEST_OUTPUT_CAP / 1024 / 1024} MiB — the run was cut off, no verdict`,
      notes: ['quiet the logging in the tests (console.log in a hot loop?) and re-run'],
    };
  }
  // Top-level `ok N - <file>` / `not ok N - <file>` lines can represent a whole
  // file (e.g. a file-level timeout on Node 20.11–23, or a top-level crash).
  // Match each discovered test file's exact relative or absolute path — never a
  // bare suffix, which collides `ba.test.mjs` with `a.test.mjs` and treats a
  // test titled "renders a.test.mjs" as a file result. The TAP reporter doubles
  // backslashes in absolute Windows paths (`D:\\tmp\\…\\-x.test.mjs`), so fold
  // those before lookup.
  const slash = (text) => text.trim().replaceAll('\\\\', '\\').replaceAll('\\', '/');
  const normPath = (text) => (process.platform === 'win32' ? slash(text).toLowerCase() : slash(text));
  const fileIndexByPath = new Map();
  let realProjectDir = projectDir;
  try { realProjectDir = realpathSync(projectDir); } catch {}
  for (let i = 0; i < testFiles.length; i++) {
    for (const candidate of [
      fileArgs[i],
      testFiles[i],
      resolve(projectDir, testFiles[i]),
      resolve(realProjectDir, testFiles[i]),
    ]) {
      fileIndexByPath.set(normPath(candidate), i);
    }
  }
  const fileIndexOf = (name) => fileIndexByPath.get(normPath(name)) ?? -1; // -1: a test
  const countTap = (re) => [...out.matchAll(re)].filter((m) => fileIndexOf(m[1]) === -1).length;
  // A `not ok` entry with the indented YAML block the TAP reporter prints
  // under it. The block says why: the test's own error, or the runner.
  const failuresTap = () => [...out.matchAll(/^not ok \d+ - (.+)\n((?: {2}[^\n]*\n)*)/gm)];
  const runnerDidIt = (block) => /^ {2}failureType: '(?:testTimeoutFailure|cancelledByParent)'$/m.test(block);
  // The first line(s) of a failing entry's own error, from the YAML block the
  // TAP reporter prints under `not ok`. Both shapes the runner uses:
  //   error: 'user not found'     (single-quoted scalar)
  //   error: |-                   (literal block, content indented 4)
  //     Expected values to be strictly equal:
  //     200 !== 401
  // assert-style messages lead with a sentence and put the values on the next
  // line, so join the first two non-empty lines (#103). A runner that prints
  // no error field leaves the note at today's name-only form.
  const failWhy = (block) => {
    // Node's TAP writer picks the quote character: plain messages arrive as
    // '…', messages containing an apostrophe as "…", and messages holding
    // both quote kinds as `…` (verified: "can't find user", `can't "open" file`).
    // U+2028/U+2029 are line terminators in JS's grammar yet arrive RAW inside
    // the quoted scalar, where `.` never matches them — the capture takes any
    // char except the real newlines instead, and the single-line note renders
    // the survivors as plain spaces (#103 review round 2).
    const scalar = /^ {2}error: (['"`])([^\n\r]*)\1\n/m.exec(block)?.[2];
    if (scalar !== undefined) return scalar.trim().replace(/[\u2028\u2029]/g, ' ') || null;
    const lit = /^ {2}error: \|-\n((?: {4}[^\n]*\n)+)/m.exec(block)?.[1];
    if (!lit) return null;
    const lines = lit.split('\n').map((l) => l.trim()).filter(Boolean);
    return lines.length ? [lines[0], lines[1]].filter(Boolean).join(' ') : null;
  };
  const passed = countTap(/^ok \d+ - (.+)$/gm);
  const failed = countTap(/^not ok \d+ - (.+)$/gm);
  // Real failures include both test failures AND top-level file crashes
  // (`failureType: 'testCodeFailure'` on the file itself) — only entries the
  // runner itself timed out or cancelled are excluded.
  const failedForReal = failuresTap().filter(([, , block]) => !runnerDidIt(block)).length;
  // The runner reports its own --test-timeout on the TEST (Node 24 and newer)
  // or on the whole FILE (Node 20.11–22: `not ok N - <file>`, even when
  // every test in it had passed — there the budget bounds all of a file's
  // tests together). Either way that is a bound that fired, not a verdict on
  // what is wrong: what the tests reported decides.
  const timedOutFiles = [
    ...new Set(failuresTap().filter(([, name, block]) => fileIndexOf(name) !== -1 && /^ {2}failureType: 'testTimeoutFailure'$/m.test(block)).map(([, name]) => fileIndexOf(name))),
  ];
  const timedOutNames = timedOutFiles.map((i) => testFiles[i].split(sep).join('/'));
  const runnerTimedOut = /test timed out after (\d+)ms/.exec(out)?.[1];
  const spawnCut = res.error?.code === 'ETIMEDOUT';
  const cut = spawnCut || timedOutFiles.length > 0;
  // Every reported test passed and a bound still had to end the run. Two
  // causes look the same from here, so name both: a leaked handle (timer,
  // socket, or server) keeps the process open after the last passing test, or
  // the suite was slower than the bound that fired.
  if (cut && passed > 0 && failed === 0 && failedForReal === 0) {
    const count = `${passed} test${passed === 1 ? '' : 's'} passed, but`;
    const more = timedOutFiles.length > 3 ? ` (+${timedOutFiles.length - 3} more)` : '';
    const [detail, notes] = spawnCut
      ? [
        `${count} the run never finished — a leaked handle or a suite slower than the spawn budget`,
        [
          'a leaked handle (timer, socket, or server) keeps the process open after the last passing test, or the suite ran out of spawn budget',
          'the test budget is I2P_TEST_TIMEOUT_MS (whole milliseconds, minimum 100); the spawn budget scales with it',
        ],
      ]
      : [
        `${count} ${timedOutNames.slice(0, 3).join(', ')}${more} never finished — a leaked handle, a test that never settles, or a file that needs more than the budget`,
        [
          'on this Node version the runner applies the budget to the whole test FILE (all of its tests together), not to one test — Node 24 and newer apply it to each test',
          'the budget is I2P_TEST_TIMEOUT_MS (whole milliseconds, minimum 100): raise it if the file is merely long, otherwise find the handle, or the test that never settles, that keeps it open',
        ],
      ];
    return { name: 'tests', status: 'fail', detail, notes };
  }
  // A failing test (or a file that crashed at top level) is the news even when
  // a bound then ended the run: a test that throws before closing its server or
  // timer leaves a failure AND an open handle behind. Only a run with nothing
  // else to report gets the bare timeout verdict — a test or file the runner
  // itself timed out or cancelled is not news, it is the timeout.
  if (failedForReal === 0 && (spawnCut || runnerTimedOut !== undefined)) {
    return {
      name: 'tests',
      status: 'fail',
      detail: spawnCut
        ? `tests timed out after ${Math.round(spawnOpts.timeout / 1000)}s — no summary produced`
        : `tests timed out — the runner's own timeout killed the blocked test (after ${runnerTimedOut}ms)`,
      notes: [
        'a test file blocked past every bound — infinite loop, hung worker, or slower than the budget?',
        ...(spawnCut || timedOutFiles.length === 0
          ? []
          : ['on this Node version the runner applies the budget to the whole test FILE, not to one test — it is I2P_TEST_TIMEOUT_MS (whole milliseconds, minimum 100)']),
      ],
    };
  }
  const counts = {};
  for (const m of out.matchAll(/^# (tests|pass|fail|skipped|cancelled) (\d+)$/gm)) counts[m[1]] = Number(m[2]);

  if (res.status === 0 && !counts.fail && !counts.cancelled) {
    const ran = counts.tests ?? testFiles.length;
    const fileWord = testFiles.length === 1 ? 'file' : 'files';
    return { name: 'tests', status: 'pass', detail: `${ran} tests passed (${testFiles.length} ${fileWord})` };
  }
  // A file the runner timed out is a bound, not a failing test.
  const notes = failuresTap()
    .filter(([, name, block]) => !(timedOutFiles.includes(fileIndexOf(name)) && runnerDidIt(block)))
    .map(([, name, block]) => {
      const why = failWhy(block);
      // #103: the note carried only the test's name — the agent had to re-run
      // the suite to see the assertion. Append the error's first line(s).
      return clippedWithReason(name, why);
    })
    .slice(0, cut ? 2 : 3);
  const runnerError = /^# (Error:.*)$/m.exec(out)?.[1];
  if (runnerError) notes.unshift(runnerError);
  if (cut) notes.push('after that the run never finished: a handle (server, timer, socket) that a failing test left open keeps the process alive');
  if (!notes.length && res.error) notes.push(String(res.error.message ?? res.error));
  if (!notes.length) notes.push(firstMeaningfulLine(out));
  // A run cut short prints no summary: count what the TAP reported before it.
  const realFailTotal = Math.max(failed, failedForReal);
  const failCount = counts.fail ?? (realFailTotal || '?');
  const ran = counts.tests ?? (passed + realFailTotal || '?');
  return {
    name: 'tests',
    status: 'fail',
    detail: `${failCount} failed of ${ran}`,
    notes,
  };
}

async function stepBoot(projectDir, testsStep, marker, runEnv = {}) {
  if (testsStep.status === 'fail') return { name: 'boot', status: 'skip', detail: 'skipped (tests failed)' };
  // A syntax failure is why nothing ran — importing broken code proves nothing.
  if (testsStep.cause === 'syntax') return { name: 'boot', status: 'skip', detail: 'skipped (syntax failed)' };
  // "No tests found" is NOT a reason to skip boot: a project without tests is
  // exactly the one whose only remaining evidence is whether it starts (a
  // server that throws in start() used to verify PASS on syntax alone).
  //
  // Boot runs in THIS process, so the project's cwd-relative paths (the
  // templates' ROOT/routes/data, a foreign readFileSync('config.json')) must
  // resolve against the project — as they do for the tests step (cwd:
  // projectDir) and for `npm start`. Otherwise `verify <dir>` from elsewhere
  // boots a different app than `verify` from inside it.
  const previousCwd = process.cwd();
  process.chdir(projectDir);
  // The tests step's env, applied in-process: the throwaway store directory,
  // and no HOST for a scaffold (the probe asks 127.0.0.1).
  const restoreEnv = overrideEnv({ ...runEnv, ...(marker ? { HOST: undefined } : {}) });
  // Keep project import/boot output off stdout so `check --json` stays valid
  // JSON, forwarding callbacks and backpressure `drain` from stderr to stdout.
  const origStdoutWrite = process.stdout.write;
  let waitingDrain = false;
  const onStderrDrain = () => {
    waitingDrain = false;
    process.stdout.emit('drain');
  };
  process.stdout.write = (chunk, ...rest) => {
    const ready = process.stderr.write(chunk, ...rest);
    if (!ready && !waitingDrain) {
      waitingDrain = true;
      process.stderr.once('drain', onStderrDrain);
    }
    return ready;
  };
  try {
    // Library projects have no server to probe — boot = import the public API.
    if (marker?.template === 'library') return await bootLibrary(projectDir);
    return await bootServer(projectDir, marker);
  } finally {
    process.stderr.off('drain', onStderrDrain);
    process.stdout.write = origStdoutWrite;
    restoreEnv();
    process.chdir(previousCwd);
  }
}

// Set (or, for undefined, delete) env vars; returns a function that puts the
// previous values back.
function overrideEnv(changes) {
  const saved = Object.fromEntries(Object.keys(changes).map((k) => [k, process.env[k]]));
  const apply = (values) => {
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  apply(changes);
  return () => apply(saved);
}

async function bootLibrary(projectDir) {
  const started = Date.now();
  try {
    const mod = await withTimeout(import(pathToFileURL(join(projectDir, 'index.mjs')).href), 15_000, 'library import');
    const names = Object.keys(mod);
    if (!names.length) return { name: 'boot', status: 'fail', detail: 'index.mjs loads but exports nothing' };
    return {
      name: 'boot',
      status: 'pass',
      detail: `index.mjs loads in ${Date.now() - started}ms — exports: ${names.join(', ')}`,
    };
  } catch (err) {
    return { name: 'boot', status: 'fail', detail: `import failed: ${String(err?.message ?? err)}` };
  }
}

async function bootServer(projectDir, marker) {
  const serverPath = join(projectDir, 'server.mjs');
  if (!existsSync(serverPath)) return { name: 'boot', status: 'skip', detail: 'no server.mjs' };

  const started = Date.now();
  let app; // closed below once started — a leaked listener hangs the process forever
  let result;
  try {
    const mod = await withTimeout(import(pathToFileURL(serverPath).href), 15_000, 'server import');
    if (typeof mod.start !== 'function') {
      return { name: 'boot', status: 'skip', detail: 'server.mjs does not export start()' };
    }
    app = await withTimeout(mod.start(0), 10_000, 'server start');
    result = await probeServer(app, marker, started);
  } catch (err) {
    result = { name: 'boot', status: 'fail', detail: String(err?.message ?? err) };
  }
  // Not a finally: a close() that throws or never settles must not replace the
  // verdict (foreign handles are untrusted) — whatever it leaves open is the
  // watchdog's business in runChecks.
  await closeApp(app);
  return result;
}

// start(0) may hand back the template contract ({ port, close() }) or, in
// foreign projects, a bare listening http.Server — read the port from either.
function appPort(app) {
  return app?.port ?? app?.address?.()?.port ?? app?.server?.address?.()?.port;
}

// Close whatever start() returned: a promise-returning close() (template
// contract) or a callback-style http.Server close(cb). Returns false when
// nothing closable came back or the close failed/hung — the caller then
// exits explicitly instead of hanging on handles it cannot reach.
async function closeApp(app) {
  if (typeof app?.close !== 'function') return false;
  try {
    app.closeAllConnections?.(); // bare http.Server: drop keep-alive sockets so close(cb) settles
    await withTimeout(new Promise((resolve, reject) => {
      const ret = app.close((err) => (err ? reject(err) : resolve()));
      if (typeof ret?.then === 'function') ret.then(resolve, reject);
    }), 5_000, 'server close');
    return true;
  } catch {
    return false;
  }
}

async function probeServer(app, marker, started) {
  const port = appPort(app);
  if (!Number.isInteger(port)) {
    return { name: 'boot', status: 'fail', detail: 'start() returned no port — expected { port, close() } or a listening http.Server' };
  }
  // redirect: 'manual' — never follow a redirect off the probe target; the
  // 3xx itself counts as serving (foreign ok-range is 200–399).
  const probe = async (path) =>
    withTimeout(fetch(`http://127.0.0.1:${port}${path}`, { redirect: 'manual' }), 10_000, `${path} request`);
  let res = await probe('/api/health');
  let detail = `GET /api/health -> ${res.status}`;
  // Foreign projects (verify mode) may not implement our template's health
  // route — a server that starts and serves its own surface still boots.
  let rootProbed = false;
  if (res.status === 404) {
    res = await probe('/');
    detail = `GET /api/health -> 404, GET / -> ${res.status}`;
    rootProbed = true;
  }
  const body = await res.json().catch(() => ({}));

  // Scaffolded projects follow the template contract (health returns
  // {"status":"ok"}); foreign projects only have to start and serve.
  const ok = marker
    ? res.status === 200 && body.status === 'ok'
    : res.status >= 200 && res.status < 400;
  if (!ok) {
    return { name: 'boot', status: 'fail', detail: `${detail} ${JSON.stringify(body)}` };
  }

  // #18: a health route alone can certify an app whose every real route
  // 500s — also probe the root. 4xx on / is legitimate (API-only projects),
  // a 5xx root is a real defect. Symmetric for scaffolded and foreign
  // projects; a request error here surfaces via bootServer's catch.
  if (!rootProbed) {
    const root = await probe('/');
    detail += `, GET / -> ${root.status}`;
    if (root.status >= 500) {
      return { name: 'boot', status: 'fail', detail: `${detail} — root serves an error` };
    }
  }
  return { name: 'boot', status: 'pass', detail: `${detail} in ${Date.now() - started}ms` };
}

// ---------------------------------------------------------------------------
// list / help
// ---------------------------------------------------------------------------
async function cmdList(rest) {
  const opts = parseFlags(rest, [], ['json']);
  checkPositionalCount(opts, 0, 'list takes no arguments');
  const templates = (await readdir(TEMPLATES_DIR, { withFileTypes: true }))
    .filter((d) => d.isDirectory() && d.name !== 'features')
    .map((d) => d.name);
  if ('json' in opts) {
    SAY(JSON.stringify({
      ok: true,
      version: VERSION,
      templates: [...templates].sort(),
      features: Object.keys(FEATURES),
    }));
    return;
  }
  SAY(`templates: ${templates.join(', ')}`);
  SAY(`features:  ${Object.entries(FEATURES).map(([name, def]) => `${name} (${def.appliesTo.join('/')})`).join(', ')}`);
}

// map — compact repo map (paths + LOC + exports) so an agent can decide what
// to read instead of loading whole files into context.
async function cmdMap(rest) {
  const opts = parseFlags(rest, [], ['json']);
  checkPositionalCount(opts, 1, 'map takes one optional directory (map [dir])');
  const asJson = 'json' in opts;
  const root = resolveTargetDir(opts._[0]);

  const SKIP = new Set(['node_modules', '.git', 'data', 'uploads', 'dist', 'coverage']);
  const code = [];
  const other = [];
  // A dangling foo.js symlink or an unreadable file/dir is skipped and
  // counted — one bad entry must not kill the map with a raw ENOENT/EACCES.
  const unreadable = [];
  async function walk(current, prefix) {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      unreadable.push(prefix || '.');
      return;
    }
    for (const entry of entries) {
      if (SKIP.has(entry.name) || entry.name.startsWith('.')) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(join(current, entry.name), rel);
      else if (/\.(mjs|js)$/.test(entry.name)) {
        let text;
        try {
          text = await readFile(join(current, entry.name), 'utf8');
        } catch {
          unreadable.push(rel);
          continue;
        }
        code.push({ path: rel, loc: text.split('\n').length, exports: findExports(text) });
      } else other.push(rel);
    }
  }
  await walk(root, '');
  code.sort((a, b) => a.path.localeCompare(b.path));
  const totalLoc = code.reduce((n, f) => n + f.loc, 0);

  if (asJson) {
    SAY(JSON.stringify({ files: code, staticAssets: other, ...(unreadable.length ? { unreadable } : {}) }, null, 2));
  } else {
    const skipped = unreadable.length ? `, ${unreadable.length} unreadable skipped` : '';
    SAY(`map — ${code.length} code files, ${totalLoc} LOC (${other.length} static files omitted${skipped})`);
    for (const f of code.slice(0, 30)) {
      const exports = f.exports.length ? `  → ${f.exports.join(', ')}` : '';
      SAY(`  ${f.path.padEnd(36)} ${String(f.loc).padStart(4)} LOC${exports}`);
    }
    if (code.length > 30) SAY(`  … +${code.length - 30} more files`);
  }
}

function findExports(text) {
  const names = new Set();
  for (const m of text.matchAll(/export\s+(?:default\s+)?(?:async\s+)?(?:function|const|let|class)\s+([A-Za-z_$][\w$]*)/g)) {
    names.add(m[1]);
  }
  for (const m of text.matchAll(/export\s*\{([^}]+)\}/g)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop();
      if (name) names.add(name);
    }
  }
  if (/export\s+default\s*[\[{(]/.test(text)) names.add('default');
  return [...names];
}

function help() {
  SAY(`idea2prototype ${VERSION} — zero-dependency prototype scaffolds + verification`);
  SAY(``);
  SAY(`  idea2prototype new <dir> [--template web|api|cli|worker|library] [--name "..."] [--idea "..."] [--pin npx|path]`);
  SAY(`  idea2prototype add <feature> [options]       api-crud --resource <n> [--ui (web: adds a wired view)] | auth-local | upload | rate-limit | cors | sse | worker-jobs | validation`);
  SAY(`  idea2prototype check [dir] [--json]            syntax + tests + boot, compact verdict`);
  SAY(`  idea2prototype doctor [dir] [--json]           read-only project diagnostics`);
  SAY(`  idea2prototype verify [dir] [--json]            same verdict on ANY Node project (judge mode)`);
  SAY(`  idea2prototype map [dir] [--json]               compact repo map: paths + LOC + exports`);
  SAY(`  idea2prototype list [--json]                    available templates and features`);
  SAY(`  idea2prototype version                          print the engine version`);
}

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------
const withTimeout = (promise, ms, label) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

function parseFlags(args, valueFlags, booleanFlags = []) {
  const out = { _: [] };
  const allowed = [
    ...valueFlags.map((f) => `--${f} <value>`),
    ...booleanFlags.map((f) => `--${f}`),
  ].join(', ') || 'none';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      // `--flag=value` is the same flag as `--flag value`, split on the first `=`.
      // Every error names `--<key>`, never the raw token. A positional that
      // contains `=` and does not start with `--` is left untouched below.
      const eq = arg.indexOf('=');
      const hasEq = eq !== -1;
      const key = hasEq ? arg.slice(2, eq) : arg.slice(2);
      const flag = `--${key}`;
      if (valueFlags.includes(key)) {
        const val = hasEq ? arg.slice(eq + 1) : args[++i];
        if (val === undefined || val === '' || val.startsWith('-')) die(`flag "${flag}" needs a value (allowed: ${allowed})`);
        out[key] = val;
      } else if (booleanFlags.includes(key)) {
        if (hasEq) die(`flag "${flag}" takes no value (allowed: ${allowed})`);
        out[key] = true;
      } else {
        die(`unknown flag "${flag}" (allowed: ${allowed})`);
      }
    } else {
      out._.push(arg);
    }
  }
  return out;
}

// Positionals beyond what a command consumes die instead of being silently
// ignored — `verify a b` that quietly ignores b is a silent wrong answer.
function checkPositionalCount(opts, max, what) {
  const extra = opts._[max];
  if (extra !== undefined) die(`unexpected argument "${extra}" — ${what}`);
}

// check/verify/map share one CLI contract: a single optional directory,
// resolved against the cwd, dying with a readable message when it isn't one.
function resolveTargetDir(dir) {
  const target = resolve(process.cwd(), dir ?? '.');
  if (!existsSync(target) || !statSync(target).isDirectory()) die(`no such directory: ${target}`);
  return target;
}

// Canonical marker reader: null when absent, unparseable, or not an object.
// A UTF-8 BOM (Windows editors add one on save) is not corruption.
async function readMarker(projectDir) {
  try {
    const marker = JSON.parse((await readFile(join(projectDir, '.idea2prototype.json'), 'utf8')).replace(/^\uFEFF/, ''));
    return marker && typeof marker === 'object' && !Array.isArray(marker) ? marker : null;
  } catch {
    return null;
  }
}

async function loadMarker(projectDir = process.cwd()) {
  const markerPath = join(projectDir, '.idea2prototype.json');
  if (!existsSync(markerPath)) {
    die(`not a idea2prototype project (no .idea2prototype.json in ${projectDir}) — run: idea2prototype new <dir>`);
  }
  const marker = await readMarker(projectDir);
  if (!marker) die('.idea2prototype.json is not a valid JSON object');
  return marker;
}

// One engine run at a time per project. Concurrent `add`s read-modify-write
// the marker (features silently dropped), and concurrent `check`s run the
// generated tests against the same data/*.json (one verdict flipped to FAIL).
// The lock lives in the OS temp dir, keyed by project path, so `verify`
// never writes into a project it is only judging. A holder that died is
// detected by pid and its lock taken over.
// `required`: commands that read-modify-write the project (add) refuse to run
// unlocked; read-only verdicts (check/verify) warn and run anyway, so a
// sandbox with an unwritable temp dir still gets a verdict.
async function withProjectLock(projectDir, waitMs, fn, { required = false, what = 'this project', lockLabel = 'the project lock', meta = true } = {}) {
  const lockPath = projectLockPath(projectDir);
  const deadline = Date.now() + waitMs;
  const ownMaxAgeMs = lockMaxAgeMs();
  let announced = false;
  let transient = 0;
  for (;;) {
    try {
      await writeFile(lockPath, String(process.pid), { flag: 'wx' });
      break;
    } catch (err) {
      // Windows: creating a file another process is deleting fails with
      // EPERM ("delete pending"), not EEXIST — measured at ~1 in 130
      // contended attempts. That is contention, not an unusable temp dir.
      if (['EPERM', 'EACCES', 'EBUSY'].includes(err?.code) && ++transient <= 50) {
        await new Promise((r) => setTimeout(r, 20));
        continue;
      }
      if (err?.code !== 'EEXIST') {
        const why = `cannot create ${lockLabel} ${lockPath} (${err?.code ?? err})`;
        if (required) die(`${why} — refusing to modify the project unlocked`);
        FAIL(`idea2prototype: ${why} — running without it`);
        return fn(lockPath);
      }
    }
    // A lock that vanished between our create and these reads was released:
    // retry the create. Never judge it — a failed read/stat must not pass for
    // an empty or ancient lock, or a takeover would delete the NEXT holder's.
    // A lock that exists but cannot be read (EACCES, EISDIR) is waited on
    // like a live holder, so the deadline still applies.
    let unreadable = false;
    const gone = (err) => {
      if (err?.code !== 'ENOENT') unreadable = true;
      return null;
    };
    const before = await stat(lockPath, { bigint: true }).catch(gone);
    const seen = await readFile(lockPath, 'utf8').catch(gone);
    if ((!before || seen === null) && !unreadable) continue;
    const holder = Number(seen);
    const maxAgeMs = (await readLockMaxAgeMs(lockPath, before, holder)) ?? ownMaxAgeMs;
    const age = before ? Date.now() - Number(before.mtimeMs) : 0;
    // An empty file is a holder between create and write — stale only if old.
    // Past maxAgeMs any lock is stale: a recycled pid can look alive.
    const stale = !unreadable && (age > maxAgeMs || (holder > 0 ? !pidAlive(holder) : age > 10_000));
    if (stale) {
      // Takeover is serialized by an exclusive claim: without it, two waiters
      // that both judged the same lock stale could each delete it — the second
      // deleting the FIRST one's fresh lock — and both would run. Under the
      // claim, the re-read sees any lock another waiter already replaced.
      const claim = `${lockPath}.takeover`;
      try {
        await writeFile(claim, String(process.pid), { flag: 'wx' });
      } catch {
        // Someone else is taking over. A claim older than any takeover means
        // its owner died mid-takeover.
        const claimAge = Date.now() - ((await stat(claim).catch(() => null))?.mtimeMs ?? Date.now());
        if (claimAge > 10_000) await rm(claim, { force: true });
        await new Promise((r) => setTimeout(r, 20));
        continue;
      }
      try {
        // Same file (inode + mtime), not just same content: a holder that was
        // just created is empty too, and must not be mistaken for the stale one.
        const now = await stat(lockPath, { bigint: true }).catch(() => null);
        const same = now && now.ino === before.ino && now.mtimeNs === before.mtimeNs;
        if (same && (await readFile(lockPath, 'utf8').catch(() => null)) === seen) {
          const mst = await lstat(`${lockPath}.meta`, { bigint: true }).catch(() => null);
          if (mst?.isFile() && mst.uid === before.uid) {
            await unlink(`${lockPath}.meta`).catch(() => {});
          }
          await rm(lockPath, { force: true });
        }
      } finally {
        await rm(claim, { force: true });
      }
      continue;
    }
    if (Date.now() > deadline) {
      die(`another idea2prototype run (pid ${holder || '?'}) is still working on ${what} — wait for it, or delete ${lockPath} if no such process exists`);
    }
    if (!announced) {
      FAIL(`idea2prototype: waiting for another run (pid ${holder || '?'}) on ${what} to finish…`);
      announced = true;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  // die() exits without unwinding finally blocks — the exit hook covers it.
  let ownMeta = false;
  const release = () => {
    if (ownMeta) {
      try {
        unlinkSync(`${lockPath}.meta`);
      } catch {}
    }
    try {
      unlinkSync(lockPath);
    } catch {}
  };
  process.once('exit', release);
  try {
    if (meta) {
      ownMeta = await writeLockMeta(lockPath, ownMaxAgeMs);
      if (!ownMeta) FAIL(`idea2prototype: could not record ${lockPath}.meta — i2p doctor and concurrent runs will treat this run as stale after the default 30 minutes and may take over the lock`);
    }
    return await fn(lockPath);
  } finally {
    process.off('exit', release);
    release();
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM'; // alive, owned by another user
  }
}

// ONE pass over each file with a replacer FUNCTION. A string replacement
// expands `$&`, `$'`, `` $` `` and `$$` (`--idea "costs $' more"` pasted the
// rest of the manifest into itself), and placeholder-by-placeholder passes
// rescan earlier values (`--name "{{slug}}"` was itself replaced).
async function replacePlaceholders(root, mapping, pattern = placeholderPattern(mapping)) {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      await replacePlaceholders(full, mapping, pattern);
      continue;
    }
    if (!TEXT_EXTENSIONS.has(extname(entry.name))) continue;
    const before = await readFile(full, 'utf8');
    const text = before.replace(pattern, (needle) => mapping[needle]);
    if (text !== before) await writeFile(full, text);
  }
}

function placeholderPattern(mapping) {
  return new RegExp(Object.keys(mapping).map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
}

// One canonical walker: collect files under root, skipping skip-set entries,
// keeping names matching keep(). File-class policies live at the call sites.
// Dot-dirs (.next, .cache, .turbo, ...) are tool output, not project source —
// test discovery already skips them; judging them failed real projects on
// hundreds of generated files and spawned one `node --check` per file.
async function collectJsFiles(root, { skip, keep, onSkip, onRootError }) {
  const out = [];
  async function walk(dir, isWalkRoot) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      // The project root is the syntax step's problem (it fails the step).
      // Every other unreadable directory — permissions, or it vanished — is
      // skipped and counted. One bad directory must not abort the verdict
      // with a raw EPERM.
      if (isWalkRoot && onRootError) {
        onRootError(err);
        return;
      }
      onSkip?.();
      return;
    }
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.')) await walk(full, false);
      } else if (keep(entry.name)) out.push(full);
    }
  }
  await walk(root, true);
  return out;
}

// Server code must parse under Node's own rules (node --check). public/ is
// excluded here on purpose: browser ESM in .js must not have to parse as
// CommonJS — those files get the dual-parse treatment in stepSyntax (#17).
const SERVER_SKIP = new Set(['node_modules', '.git', 'public', 'data', 'dist', 'coverage', 'uploads']);
const collectServerFiles = (root, onSkip, onRootError) =>
  collectJsFiles(root, { skip: SERVER_SKIP, keep: (name) => /\.(mjs|js)$/.test(name), onSkip, onRootError });

// public/ is browser territory: .js dual-parsed (ESM, then classic); .mjs is
// always a module, so it must parse as ESM.
const FRONTEND_SKIP = new Set(['node_modules', '.git']);
const collectFrontendFiles = async (projectDir, onSkip) => {
  const publicDir = join(projectDir, 'public');
  try {
    const info = await stat(publicDir);
    if (!info.isDirectory()) return [];
  } catch (err) {
    // A missing public/ is "no frontend files", not an unreadable directory.
    // Any other stat failure means it is there and we cannot read it.
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return [];
    onSkip?.();
    return [];
  }
  return collectJsFiles(publicDir, { skip: FRONTEND_SKIP, keep: (name) => /\.m?js$/.test(name), onSkip });
};

function readdirSyncSafe(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function firstMeaningfulLine(text) {
  if (!text) return '(no output)';
  // \r?\n: spawned stderr on Windows is CRLF, and a lone \r would end up in
  // the middle of a composed note ("file:2\r — SyntaxError: …").
  const line = text.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '(no output)';
  return line.length > 200 ? `${line.slice(0, 197)}...` : line;
}

// The one-line reason node itself printed (e.g. "SyntaxError: Unexpected end
// of input"), from a --check failure whose output puts the location (file:line)
// first and the reason on a later line, after up to two blank lines (#103).
// A file without a trailing newline makes node print the SOURCE line before
// the diagnostic, and a source line can start with an error name too — real
// diagnostics carry `Name: message`, so the colon after the name is what
// separates them (#103 review round 2).
function nodeErrorLine(text) {
  return /^ *(?:SyntaxError|ReferenceError|TypeError|RangeError|EvalError|URIError|InternalError):.*$/m
    .exec(text ?? '')?.[0]?.trim() ?? null;
}

// Notes print as single indented lines; composed notes keep the same cap
// firstMeaningfulLine applies to its own.
function clipped(text, max = 200) {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

// A location (or test name) that alone reaches the cap must not eat the error
// reason it introduces — reserve room for the why, keep a truncated head for
// context (#103 review finding: a 215-char path left a location-only note
// with the SyntaxError silently gone).
function clippedWithReason(head, why, max = 200) {
  if (!why) return clipped(head, max);
  const sep = ' — ';
  if (head.length + sep.length + why.length <= max) return head + sep + why;
  const headRoom = Math.max(head.length - (head.length + sep.length + why.length - max) - 3, 8);
  const shortHead = head.length > headRoom ? `${head.slice(0, headRoom - 3)}...` : head;
  return clipped(shortHead + sep + why, max);
}

function die(message) {
  FAIL(`idea2prototype: ${message}`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
const command = process.argv[2];
const rest = process.argv.slice(3);
// An exact `--help` / `-h` after the subcommand prints usage before parseFlags,
// so a value like `--idea=--help` is not treated as a help request.
const HELP_COMMANDS = new Set(['new', 'add', 'check', 'doctor', 'verify', 'map', 'list']);
try {
  if (!nodeMeetsFloor()) FAIL(`idea2prototype: node ${process.version} is below the engine floor (>= 18.17) — i2p doctor names this too; commands will still run`);
  if (HELP_COMMANDS.has(command) && rest.some((arg) => arg === '--help' || arg === '-h')) {
    help();
  } else switch (command) {
    case 'new': await cmdNew(rest); break;
    case 'add': await cmdAdd(rest); break;
    case 'check': await cmdCheck(rest); break;
    case 'doctor': await cmdDoctor(rest); break;
    case 'verify': await cmdVerify(rest); break;
    case 'map': await cmdMap(rest); break;
    case 'list': await cmdList(rest); break;
    case 'version': case '--version': case '-v': SAY(VERSION); break;
    case 'help': case undefined: case '--help': case '-h': help(); break;
    default: die(`unknown command "${command}" — run: idea2prototype help`);
  }
} catch (err) {
  die(String(err?.message ?? err));
}
