// Version-consistency guard: the engine version is duplicated across in-repo
// fields (engine const, package.json, four plugin manifests, every template
// marker) plus a CHANGELOG section AND the README status line — this test turns
// that manual checklist into a failing test so drift can't ship.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readJson = async (p) => JSON.parse(await readFile(p, 'utf8'));

const engineSource = await readFile(
  join(ROOT, 'skills/idea2prototype/scripts/idea2prototype.mjs'),
  'utf8',
);
const VERSION = /const VERSION = '([^']+)'/.exec(engineSource)?.[1];

test('engine VERSION is extractable', () => {
  assert.ok(/^\d+\.\d+\.\d+$/.test(VERSION ?? ''), `got: ${VERSION}`);
});

test('package.json, plugin manifest, and template markers match the engine version', async () => {
  const packageJson = await readJson(join(ROOT, 'package.json'));
  assert.equal(packageJson.version, VERSION, 'package.json .version drifted');

  const pluginJson = await readJson(join(ROOT, '.zcode-plugin/plugin.json'));
  assert.equal(pluginJson.version, VERSION, '.zcode-plugin/plugin.json .version drifted');

  for (const manifest of ['plugin.json', '.claude-plugin/plugin.json', '.cursor-plugin/plugin.json']) {
    assert.equal((await readJson(join(ROOT, manifest))).version, VERSION, `${manifest} .version drifted`);
  }

  const templatesDir = join(ROOT, 'skills/idea2prototype/templates');
  const templates = (await readdir(templatesDir, { withFileTypes: true }))
    .filter((d) => d.isDirectory() && d.name !== 'features')
    .map((d) => d.name);
  assert.ok(templates.length >= 5, `expected >=5 templates, found: ${templates.join(', ')}`);
  for (const name of templates) {
    const marker = await readJson(join(templatesDir, name, '.idea2prototype.json'));
    assert.equal(marker.version, VERSION, `templates/${name}/.idea2prototype.json .version drifted`);
  }
});

test('CHANGELOG has a section for the current version', async () => {
  const changelog = await readFile(join(ROOT, 'CHANGELOG.md'), 'utf8');
  assert.match(changelog, new RegExp(`^## ${VERSION.replace(/\./g, '\\.')}\\s*$`, 'm'));
});

// PR #117 review (Codex P2): the password-change and reset-confirm handlers
// used to assign account.salt BEFORE awaiting scrypt, exposing a torn
// salt+old-hash pair on the shared account to any concurrent persistUsers
// (another account's register or password change) — a crash in that window
// left a login that accepted neither password. The race is timing-dependent,
// so the pin is the template text every scaffold inherits: hash into a local
// first, assign both fields together, no await between.
test('auth-local never mutates the shared account before the new hash resolves', async () => {
  const src = (await readFile(
    join(ROOT, 'skills/idea2prototype/templates/features/auth-local/route.tmpl.mjs'),
    'utf8',
  )).replaceAll('\r\n', '\n');
  assert.ok(
    !/account\.salt = salt;\s*\n\s*account\.hash = await hashPassword/.test(src),
    'account.salt must not be assigned before the hash resolves — hash into a local first',
  );
  // General invariant beyond the two canonical sites: no await may sit
  // between an account.salt assignment and the account.hash assignment that
  // pairs with it — any interleaving window there exposes a torn
  // salt+old-hash pair, whatever the surrounding local names. A salt line
  // with no hash partner within a few lines is left to the healed-count
  // assertion below, which names the canonical sites.
  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!/account\.salt\s*=/.test(lines[i]) || /account\.hash\s*=/.test(lines[i])) continue;
    for (let j = i + 1; j < lines.length; j++) {
      assert.ok(
        !/\bawait\b/.test(lines[j]),
        `auth-local template line ${j + 1}: an await between account.salt and account.hash can expose a torn pair`,
      );
      if (/account\.hash\s*=/.test(lines[j])) break;
      if (j > i + 6) break;
    }
  }
  const healed = [
    ...src.matchAll(/const salt = randomUUID\(\);\s*\n\s*const hash = await hashPassword\(\w+, salt\);\s*\n\s*account\.salt = salt;\s*\n\s*account\.hash = hash;/g),
  ];
  assert.equal(healed.length, 2, 'both password change and reset-confirm must hash before mutating the account');
});

// PR #117 review round 2: the async-scrypt guarantee (#106) is also a
// timing-dependent property, and a runtime probe cannot pin it — the
// generated event-loop test this replaces passed 30/30 with the sync form
// reverted, because the health probe is answered during the register
// handler's pre-scrypt awaits (body read, lock, store read) either way.
// The template text is the deterministic pin: the sync import must be gone,
// hashPassword must wrap the callback scrypt in a Promise, and every call
// site must await it.
test('auth-local hashing never blocks the event loop — scrypt stays async', async () => {
  const src = (await readFile(
    join(ROOT, 'skills/idea2prototype/templates/features/auth-local/route.tmpl.mjs'),
    'utf8',
  )).replaceAll('\r\n', '\n');
  assert.ok(!src.includes('scryptSync'), 'the sync scrypt form blocks the event loop for every register/login/reset');
  assert.ok(
    /function hashPassword\(\w+, \w+\) \{\s*\n\s*return new Promise\(\(resolve, reject\) => \{\s*\n\s*scrypt\(/.test(src),
    'hashPassword must wrap the callback scrypt in a Promise — the sync form is what #106 removed',
  );
  const unawaited = src.match(/(?<!function )(?<!await )hashPassword\(/g) ?? [];
  assert.deepEqual(unawaited, [], 'every hashPassword call site must be awaited');
});

test('README status line carries the current version', async () => {
  // v0.9.0 shipped while README still said 0.9.0's predecessor — status drift
  // is now pinned like every other version marker.
  const readme = await readFile(join(ROOT, 'README.md'), 'utf8');
  assert.match(readme, new RegExp(`\\*\\*Status:\\*\\* v${VERSION.replace(/\./g, '\\.')}\\b`));
});

test('README read-back figure quotes the sample block', async () => {
  // The "What the agent reads back" row cites the four-line verdict above it
  // as 211 characters — exact for the specimen including its 3 line breaks
  // (208 text chars), and so since the row first appeared. An audit once
  // read the figure as stale only because a CRLF checkout inflated its own
  // count; pin figure to block so an edit to either fails here instead of
  // silently staling. LF-normalize before counting — the figure must not
  // depend on the checkout's line endings.
  const readme = (await readFile(join(ROOT, 'README.md'), 'utf8')).replace(/\r\n/g, '\n');
  const block = /```text\n(Idea2Prototype check[\s\S]*?)\n```/.exec(readme);
  assert.ok(block, 'sample verdict block not found in README');
  const lines = block[1].split('\n');
  assert.equal(lines.length, 4, 'sample block must be the four advertised lines');
  const row = /four lines, (\d+) characters/.exec(readme);
  assert.ok(row, 'read-back figure row not found in README');
  assert.equal(row[1], String(block[1].length), 'read-back figure must equal the sample block including its line breaks');
});

test('every package.json files[] entry exists in the repo', async () => {
  const packageJson = await readJson(join(ROOT, 'package.json'));
  assert.ok(packageJson.files.length > 0);
  const entries = packageJson.files.filter((f) => !f.startsWith('!'));
  for (const entry of entries) {
    await assert.doesNotReject(
      () => access(join(ROOT, entry)),
      `"${entry}" is in the npm files manifest but does not exist`,
    );
  }
});

test('the npm bin target exists', async () => {
  const packageJson = await readJson(join(ROOT, 'package.json'));
  for (const target of Object.values(packageJson.bin ?? {})) {
    await assert.doesNotReject(
      () => access(join(ROOT, target)),
      `bin target "${target}" does not exist`,
    );
  }
});

test('one artifact, one name: package identity is scoped everywhere', async () => {
  // The repo package.json used to be unscoped ("idea2prototype") and
  // publish.yml renamed it at publish time — so `npm pack` / `npm i -g` from
  // a checkout produced UNSCOPED installs that the engine's registry-pin
  // check never matched (#56). The scoped name must now be the repo's real
  // name, with no publish-time rename hack to drift out of sync.
  const PKG_NAME = /const PKG_NAME = '([^']+)'/.exec(engineSource)?.[1];
  assert.ok(PKG_NAME, 'engine PKG_NAME not found');
  const packageJson = await readJson(join(ROOT, 'package.json'));
  assert.equal(packageJson.name, PKG_NAME, 'package.json name must match the engine PKG_NAME');
  assert.ok(packageJson.name.startsWith('@'), 'package name must be scoped');

  const publishYml = await readFile(join(ROOT, '.github/workflows/publish.yml'), 'utf8');
  assert.doesNotMatch(publishYml, /npm pkg set/, 'publish.yml must not rename the package at publish time');
});

test('every template ships .gitignore.tmpl and npm pack keeps every template file', async () => {
  const templatesDir = join(ROOT, 'skills/idea2prototype/templates');
  const templates = (await readdir(templatesDir, { withFileTypes: true }))
    .filter((d) => d.isDirectory() && d.name !== 'features')
    .map((d) => d.name);
  assert.ok(templates.length >= 5, `expected >=5 templates, found: ${templates.join(', ')}`);
  for (const name of templates) {
    await assert.doesNotReject(
      () => access(join(templatesDir, name, '.gitignore.tmpl')),
      `templates/${name} is missing .gitignore.tmpl`,
    );
  }

  const pack = spawnSync('npm pack --dry-run --json --ignore-scripts', {
    cwd: ROOT,
    encoding: 'utf8',
    shell: true,
    timeout: 120_000,
  });
  assert.equal(pack.status, 0, `npm pack failed: ${pack.stderr}`);
  const packed = JSON.parse(pack.stdout)[0].files.map((f) => f.path.replaceAll('\\', '/'));
  const packedSet = new Set(packed);
  for (const name of templates) {
    assert.ok(
      packedSet.has(`skills/idea2prototype/templates/${name}/.gitignore.tmpl`),
      `tarball missing templates/${name}/.gitignore.tmpl`,
    );
  }
  const stripped = packed.filter((p) => p.endsWith('/.gitignore') || p.split('/').pop() === '.gitignore');
  assert.deepEqual(stripped, [], `npm pack must not ship a file named .gitignore: ${stripped.join(', ')}`);

  const missing = [];
  const walk = async (rel) => {
    for (const entry of await readdir(join(ROOT, rel), { withFileTypes: true })) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) await walk(child);
      else if (!packedSet.has(child)) missing.push(child);
    }
  };
  await walk('skills/idea2prototype/templates');
  assert.deepEqual(missing, [], `npm would NOT publish: ${missing.join(', ')}`);
});

test('every JSON store renames through renameWithRetry', async () => {
  const stores = [
    'skills/idea2prototype/templates/worker/worker.mjs',
    'skills/idea2prototype/templates/features/api-crud/route.tmpl.mjs',
    'skills/idea2prototype/templates/features/auth-local/route.tmpl.mjs',
    'skills/idea2prototype/templates/features/worker-jobs/jobs.tmpl.mjs',
  ];
  for (const rel of stores) {
    const src = (await readFile(join(ROOT, rel), 'utf8')).replaceAll('\r\n', '\n');
    assert.match(src, /async function renameWithRetry\(/, `${rel}: renameWithRetry missing`);
    const persists = src.match(/function persist\w*\(\) \{[\s\S]*?\n\}/g) ?? [];
    assert.ok(persists.length > 0, `${rel}: no persist*() function found`);
    for (const persist of persists) {
      assert.match(persist, /renameWithRetry\(/, `${rel}: persist*() renames without the retry`);
    }
  }
});

test('routeDefect text is identical in both servers and the engine', async () => {
  const extract = (src, where) => {
    const found = /^function routeDefect\(route\) \{[\s\S]*?^\}/m.exec(src);
    assert.ok(found, `routeDefect not found in ${where}`);
    return found[0];
  };
  const web = extract(await readFile(join(ROOT, 'skills/idea2prototype/templates/web/server.mjs'), 'utf8'), 'web server');
  const api = extract(await readFile(join(ROOT, 'skills/idea2prototype/templates/api/server.mjs'), 'utf8'), 'api server');
  const engine = extract(engineSource, 'engine');
  assert.equal(web, api);
  assert.equal(api, engine);
});

test('the Claude marketplace entry version matches package.json', async () => {
  const packageJson = await readJson(join(ROOT, 'package.json'));
  const marketplace = await readJson(join(ROOT, '.claude-plugin/marketplace.json'));
  const entry = marketplace.plugins.find((p) => p.name === 'idea2prototype');
  assert.equal(entry.version, packageJson.version);
});

// Claude Code registers every .md under a plugin's agents/ as a subagent with
// all tools. The copy-paste snippets lived there and shipped as two bogus
// agents, so they moved to snippets/. A real agent would carry frontmatter.
test('agents/ holds only real agent definitions', async () => {
  const files = await readdir(join(ROOT, 'agents'), { recursive: true }).catch((err) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  for (const file of files.filter((f) => f.endsWith('.md'))) {
    assert.match(await readFile(join(ROOT, 'agents', file), 'utf8'), /^---\r?\n/, `agents/${file} has no frontmatter — copy-paste snippets belong in snippets/`);
  }
});

test('snippets, SKILL.md, README and the guide name every feature and reserved resource', async () => {
  const featureBlock = /^const FEATURES = \{([\s\S]*?)^\};/m.exec(engineSource)?.[1] ?? '';
  const features = [...featureBlock.matchAll(/^  (?:'([\w-]+)'|(\w+)): \{/gm)].map((m) => m[1] ?? m[2]);
  assert.ok(features.length >= 10, `expected >=10 features, found: ${features.join(', ')}`);
  for (const doc of ['snippets/AGENTS.md', 'snippets/CLAUDE.md', 'skills/idea2prototype/SKILL.md', 'docs/how-to-use.md']) {
    const text = await readFile(join(ROOT, doc), 'utf8');
    for (const feature of features) assert.match(text, new RegExp(`\\badd ${feature}\\b`), `${doc} does not document add ${feature}`);
  }
  const readme = await readFile(join(ROOT, 'README.md'), 'utf8');
  for (const feature of features) assert.ok(readme.includes(`| \`${feature}\` |`), `README feature table lacks ${feature}`);

  const reservedBlock = /^const RESERVED_RESOURCES = new Map\(\[([\s\S]*?)^\]\);/m.exec(engineSource)?.[1] ?? '';
  const reserved = [...reservedBlock.matchAll(/^  \['([\w-]+)'/gm)].map((m) => m[1]);
  const guide = await readFile(join(ROOT, 'docs/how-to-use.md'), 'utf8');
  const listed = /Full reserved-resource list \(engine script\): `([^`]+)`/.exec(guide)?.[1].split(', ');
  assert.deepEqual([...(listed ?? [])].sort(), reserved.sort(), 'docs/how-to-use.md reserved-resource list drifted');
});

test('plugin manifests make no token claim (tokens were never measured)', async () => {
  for (const file of ['plugin.json', '.claude-plugin/plugin.json', '.claude-plugin/marketplace.json', '.cursor-plugin/plugin.json', '.zcode-plugin/plugin.json', 'package.json']) {
    assert.doesNotMatch(await readFile(join(ROOT, file), 'utf8'), /token/i, `${file} makes a token claim`);
  }
});

test('the plugin icon is a square PNG the directory accepts', async () => {
  const { icon } = await readJson(join(ROOT, '.claude-plugin/plugin.json'));
  const png = await readFile(join(ROOT, icon));
  assert.equal(png.subarray(1, 4).toString('latin1'), 'PNG');
  const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  assert.equal(width, height);
  assert.ok(width >= 512 && width <= 2048, `icon is ${width}px`);
  assert.ok(png.length < 2 * 1024 * 1024);
});

test('publish.yml publishes nothing until its test job passes', async () => {
  const yml = (await readFile(join(ROOT, '.github/workflows/publish.yml'), 'utf8')).replaceAll('\r\n', '\n');
  const jobs = yml.slice(yml.indexOf('\njobs:\n')).split(/\n(?=  [\w-]+:\n)/).slice(1);
  const publishing = jobs.filter((job) => /npm publish/.test(job));
  assert.equal(publishing.length, 2);
  for (const job of publishing) assert.match(job, /^    needs: test$/m, `${job.split(':')[0].trim()} can publish untested code`);
  assert.match(jobs.find((job) => job.startsWith('  test:')) ?? '', /node --test tests\/engine\.test\.mjs tests\/consistency\.test\.mjs/);
});
