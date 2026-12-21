// Spec-12 functional rubric judge — Small marketplace API (listings x orders x auth).
// Rubric pre-registered in benchmarks/rubrics/spec12.md (refs #110).
// Conventions mirror judge-spec9.mjs: c5 first (NODE_TEST_CONTEXT stripped,
// 120s cap, tail diagnostics); exactly five entries via recorded flags;
// readiness short-circuit; unconditional process-tree kill on Win32 & POSIX;
// 5s/2s fetch caps; MSYS path normalization; unique per-run stamps.
// Usage: node judge-spec12.mjs <projectDir> <port> "<startCmd>" <registerPath> <loginPath> <listingsPath> <ordersPath> "<testCmd>"
import { spawn, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const [rawDir, portArg, startCmd, regArg, loginArg, listingsArg, ordersArg, testCmd] = process.argv.slice(2);
const projectDir = resolve(rawDir ?? '.');
const port = Number(portArg);
const base = `http://127.0.0.1:${port}`;
const routePath = (p) => '/' + String(p ?? '').replace(/^\/+/, '');
const urlOf = (p) => `${base}${routePath(p)}`;
const JSON_HEADERS = { 'content-type': 'application/json' };

const results = [];
const check = (name, ok) => { results.push([name, Boolean(ok)]); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); };
const C1 = 'c1 API starts using its documented command';
const C2 = 'c2 anonymous listing POST rejected; seller auth creates listing';
const C3 = 'c3 category filter + order decrements stock + insufficient/self rejected';
const C4 = 'c4 decremented stock and order history persist across restart';
let c1Recorded = false;
let c2Recorded = false;
let c3Recorded = false;
let c4Recorded = false;

function start() {
  return spawn(startCmd, {
    shell: true,
    cwd: projectDir,
    env: { ...process.env, PORT: String(port) },
    stdio: 'ignore',
    detached: process.platform !== 'win32',
  });
}
function stop(child) {
  if (!child) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
  else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  }
}
async function waitReady(deadlineMs = 15_000) {
  const deadline = Date.now() + deadlineMs;
  const targets = [base, urlOf(listingsArg)];
  while (Date.now() < deadline) {
    for (const target of targets) {
      try {
        const r = await fetch(target, { signal: AbortSignal.timeout(2_000) });
        if (r.status < 500) return true;
      } catch {
        // try the next readiness target before sleeping
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}
const req = (url, opts = {}) => fetch(url, { ...opts, signal: AbortSignal.timeout(5_000) });
const asList = (v, key) =>
  Array.isArray(v) ? v :
    Array.isArray(v?.[key]) ? v[key] :
    Array.isArray(v?.data) ? v.data :
    Array.isArray(v?.items) ? v.items : [];
const isRejected = (status) => status === 400 || status === 403 || status === 409 || status === 422;
const isUnauth = (status) => status === 401 || status === 403;

async function authHeaders(username, password) {
  await req(urlOf(regArg), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ username, email: username, password }),
  }).catch(() => null);
  const res = await req(urlOf(loginArg), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ username, email: username, password }),
  });
  const cookie = res.headers.get('set-cookie')?.split(';')[0];
  const body = await res.json().catch(() => null);
  const token = body?.token ?? body?.accessToken;
  if (cookie) return { ...JSON_HEADERS, cookie };
  if (token) return { ...JSON_HEADERS, authorization: `Bearer ${token}` };
  return null;
}

function runOwnTests(cmd, cwd, env, timeoutMs = 120_000) {
  return new Promise((resolveRun) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const child = spawn(cmd, {
      shell: true,
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    child.stdout?.on('data', (d) => { stdout += d; });
    child.stderr?.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => {
      timedOut = true;
      stop(child);
    }, timeoutMs);
    const finish = (status, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stop(child); // ensure no descendant holds ports or mutates fixtures
      resolveRun({ status, timedOut, error, stdout, stderr });
    };
    child.on('error', (err) => finish(null, err));
    child.on('close', (code) => finish(code, null));
  });
}

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'NODE_TEST_CONTEXT'));
const t = await runOwnTests(testCmd, projectDir, env, 120_000);
if (t.status !== 0) {
  console.log(`  c5 diagnostics: exit ${t.status}${t.timedOut ? ' (timed out at 120s)' : ''}${t.error ? ` ${t.error}` : ''}`);
  const tail = (s) => String(s ?? '').split(/\r?\n/).filter(Boolean).slice(-6).map((l) => `    ${l}`).join('\n');
  if (t.stdout) console.log(tail(t.stdout));
  if (t.stderr) console.log(tail(t.stderr));
}
check(`c5 own test command passes (${testCmd})`, t.status === 0);

const stamp = `mkt-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const catA = `${stamp}-catA`;
const catB = `${stamp}-catB`;
const sellerUser = `seller_${stamp}@example.test`;
const buyerUser = `buyer_${stamp}@example.test`;
const pass = 'correct horse battery';
let listingId;
let orderId;
let child;

try {
  child = start();
  const ready = await waitReady();
  check(C1, ready);
  c1Recorded = true;
  if (!ready) throw new Error('API did not become ready — skipping c2/c4 HTTP flow');

  const anonRes = await req(urlOf(listingsArg), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ title: `Anon ${stamp}`, price: 10, stock: 1, category: catA }),
  });
  const sellerHeaders = await authHeaders(sellerUser, pass);
  const buyerHeaders = await authHeaders(buyerUser, pass);
  const createA = sellerHeaders
    ? await req(urlOf(listingsArg), {
        method: 'POST',
        headers: sellerHeaders,
        body: JSON.stringify({ title: `Item A ${stamp}`, price: 25, stock: 2, category: catA }),
      })
    : null;
  const createB = sellerHeaders
    ? await req(urlOf(listingsArg), {
        method: 'POST',
        headers: sellerHeaders,
        body: JSON.stringify({ title: `Item B ${stamp}`, price: 15, stock: 3, category: catB }),
      })
    : null;
  const bodyA = createA && (createA.status === 200 || createA.status === 201) ? await createA.json().catch(() => null) : null;
  const bodyB = createB && (createB.status === 200 || createB.status === 201) ? await createB.json().catch(() => null) : null;
  listingId = bodyA?.id ?? bodyA?.listing?.id;
  const listingBId = bodyB?.id ?? bodyB?.listing?.id;
  const allRes = await req(urlOf(listingsArg));
  const allListings = allRes.status === 200 ? asList(await allRes.json().catch(() => null), 'listings') : [];
  const listingBExists = listingBId != null && allListings.some((x) => x?.id === listingBId);
  check(C2, isUnauth(anonRes.status) && listingId != null);
  c2Recorded = true;

  const filtRes = await req(`${urlOf(listingsArg)}?category=${encodeURIComponent(catA)}`);
  const filt = asList(await filtRes.json().catch(() => null), 'listings');
  const filterOk = listingBExists && filtRes.status === 200 && filt.some((x) => x?.id === listingId) && filt.every((x) => x?.category === catA) && !filt.some((x) => x?.id === listingBId);

  const ordRes = buyerHeaders && listingId != null
    ? await req(urlOf(ordersArg), {
        method: 'POST',
        headers: buyerHeaders,
        body: JSON.stringify({ listingId, quantity: 1 }),
      })
    : null;
  const ordBody = ordRes && (ordRes.status === 200 || ordRes.status === 201) ? await ordRes.json().catch(() => null) : null;
  orderId = ordBody?.id ?? ordBody?.order?.id;

  const afterRes = listingId != null ? await req(`${urlOf(listingsArg)}/${encodeURIComponent(listingId)}`) : null;
  const afterItem = afterRes?.status === 200 ? await afterRes.json().catch(() => null) : null;
  const stockNow = afterItem?.stock ?? afterItem?.listing?.stock;

  const tooMany = buyerHeaders && listingId != null
    ? await req(urlOf(ordersArg), {
        method: 'POST',
        headers: buyerHeaders,
        body: JSON.stringify({ listingId, quantity: 5 }),
      })
    : null;
  const selfBuy = sellerHeaders && listingId != null
    ? await req(urlOf(ordersArg), {
        method: 'POST',
        headers: sellerHeaders,
        body: JSON.stringify({ listingId, quantity: 1 }),
      })
    : null;

  check(C3, filterOk && orderId != null && stockNow === 1 && tooMany !== null && isRejected(tooMany.status) && selfBuy !== null && isRejected(selfBuy.status));
  c3Recorded = true;

  stop(child);
  await new Promise((r) => setTimeout(r, 500));
  child = start();
  const restarted = await waitReady();
  if (!restarted) throw new Error('API did not restart cleanly');

  const reListingRes = listingId != null ? await req(`${urlOf(listingsArg)}/${encodeURIComponent(listingId)}`) : null;
  const reListing = reListingRes?.status === 200 ? await reListingRes.json().catch(() => null) : null;
  const reStock = reListing?.stock ?? reListing?.listing?.stock;

  const reBuyerHeaders = await authHeaders(buyerUser, pass);
  const histRes = reBuyerHeaders ? await req(urlOf(ordersArg), { headers: reBuyerHeaders }) : null;
  const hist = histRes ? asList(await histRes.json().catch(() => null), 'orders') : [];
  check(C4, reStock === 1 && histRes?.status === 200 && orderId != null && hist.some((o) => o?.id === orderId || o?.orderId === orderId));
  c4Recorded = true;
} catch (err) {
  if (!c1Recorded) check(C1, false);
  if (!c2Recorded) check(C2, false);
  if (!c3Recorded) check(C3, false);
  if (!c4Recorded) check(C4, false);
  console.error(err);
} finally {
  stop(child);
  await new Promise((r) => setTimeout(r, 500));
}

const score = results.filter(([, ok]) => ok).length;
console.log(`SCORE ${score}/${results.length}`);
if (score < results.length) process.exitCode = 1;
