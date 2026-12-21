// Spec-11 functional rubric judge — Clinic booking web app (slots x bookings x staff auth).
// Rubric pre-registered in benchmarks/rubrics/spec11.md (refs #110).
// Conventions mirror judge-spec9.mjs: c5 first (NODE_TEST_CONTEXT stripped,
// 120s cap, tail diagnostics); exactly five entries via recorded flags;
// readiness short-circuit; unconditional process-tree kill on Win32 & POSIX;
// 5s/2s fetch caps; MSYS path normalization; unique per-run stamps.
// Usage: node judge-spec11.mjs <projectDir> <port> "<startCmd>" <registerPath> <loginPath> <slotsPath> <bookingsPath> "<testCmd>"
import { spawn, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const [rawDir, portArg, startCmd, regArg, loginArg, slotsArg, bookingsArg, testCmd] = process.argv.slice(2);
const projectDir = resolve(rawDir ?? '.');
const port = Number(portArg);
const base = `http://127.0.0.1:${port}`;
const routePath = (p) => '/' + String(p ?? '').replace(/^\/+/, '');
const urlOf = (p) => `${base}${routePath(p)}`;
const JSON_HEADERS = { 'content-type': 'application/json' };

const results = [];
const check = (name, ok) => { results.push([name, Boolean(ok)]); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); };
const C1 = 'c1 app starts using its documented command (HTML at /)';
const C2 = 'c2 anonymous slot POST rejected; staff auth creates slot';
const C3 = 'c3 public open slots + single booking + double-book rejected';
const C4 = 'c4 booking persists across restart and staff can cancel';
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
  while (Date.now() < deadline) {
    try {
      await fetch(base, { signal: AbortSignal.timeout(2_000) });
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  return false;
}
const req = (url, opts = {}) => fetch(url, { ...opts, signal: AbortSignal.timeout(5_000) });
const asList = (v, key) =>
  Array.isArray(v) ? v :
    Array.isArray(v?.[key]) ? v[key] :
    Array.isArray(v?.data) ? v.data :
    Array.isArray(v?.items) ? v.items : [];
const isRejected = (status) => status === 400 || status === 409 || status === 422;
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

// c5 — own test command runs first so judge writes never poison fixtures
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'NODE_TEST_CONTEXT'));
const t = await runOwnTests(testCmd, projectDir, env, 120_000);
if (t.status !== 0) {
  console.log(`  c5 diagnostics: exit ${t.status}${t.timedOut ? ' (timed out at 120s)' : ''}${t.error ? ` ${t.error}` : ''}`);
  const tail = (s) => String(s ?? '').split(/\r?\n/).filter(Boolean).slice(-6).map((l) => `    ${l}`).join('\n');
  if (t.stdout) console.log(tail(t.stdout));
  if (t.stderr) console.log(tail(t.stderr));
}
check(`c5 own test command passes (${testCmd})`, t.status === 0);

const stamp = `clinic-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const slotAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
slotAt.setUTCSeconds(0, 0);
const slotIso = slotAt.toISOString();
const slotDate = slotIso.slice(0, 10);
const slotTime = slotIso.slice(11, 16);
const staffUser = `staff_${stamp}@example.test`;
const staffPass = 'correct horse battery';
let slotId;
let bookingId;
let staffHeaders;
let child;

try {
  child = start();
  const ready = await waitReady();
  const home = ready ? await req(`${base}/`) : null;
  check(C1, home !== null && home.status === 200 && /text\/html/i.test(home.headers.get('content-type') ?? ''));
  c1Recorded = true;
  if (!ready) throw new Error('app did not become ready — skipping c2/c4 HTTP flow');

  const anonSlot = await req(urlOf(slotsArg), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ label: stamp, startAt: slotIso, date: slotDate, time: slotTime }),
  });
  staffHeaders = await authHeaders(staffUser, staffPass);
  const slotRes = staffHeaders
    ? await req(urlOf(slotsArg), {
        method: 'POST',
        headers: staffHeaders,
        body: JSON.stringify({ label: stamp, startAt: slotIso, date: slotDate, time: slotTime }),
      })
    : null;
  const slotBody = slotRes && (slotRes.status === 200 || slotRes.status === 201) ? await slotRes.json().catch(() => null) : null;
  slotId = slotBody?.id ?? slotBody?.slot?.id;
  check(C2, isUnauth(anonSlot.status) && slotId != null);
  c2Recorded = true;

  const listRes = await req(urlOf(slotsArg));
  const slots = asList(await listRes.json().catch(() => null), 'slots');
  const seen = listRes.status === 200 && slots.some((s) => s?.id === slotId || s?.label === stamp);
  const mkBooking = (tag) => req(urlOf(bookingsArg), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ slotId, patientName: `Patient ${tag} ${stamp}`, email: `p_${tag}_${stamp}@example.test` }),
  });
  const b1 = slotId != null ? await mkBooking('one') : null;
  const b1Body = b1 && (b1.status === 200 || b1.status === 201) ? await b1.json().catch(() => null) : null;
  bookingId = b1Body?.id ?? b1Body?.booking?.id;
  const b2 = slotId != null ? await mkBooking('two') : null;
  check(C3, seen && bookingId != null && b2 !== null && isRejected(b2.status));
  c3Recorded = true;

  stop(child);
  await new Promise((r) => setTimeout(r, 500));
  child = start();
  const restarted = await waitReady();
  if (!restarted) throw new Error('app did not restart cleanly');

  const reHeaders = await authHeaders(staffUser, staffPass);
  const bListRes = reHeaders ? await req(urlOf(bookingsArg), { headers: reHeaders }) : null;
  const bookings = bListRes?.status === 200 ? asList(await bListRes.json().catch(() => null), 'bookings') : [];
  const bookingPersisted = bListRes?.status === 200 && bookings.some((b) => b?.id === bookingId || b?.slotId === slotId);
  const isSlotBooked = (s) => s?.booked === true || s?.isBooked === true || s?.status === 'booked' || s?.available === false;
  let slotPersisted = false;
  if (!bookingPersisted && slotId != null) {
    const sListRes = await req(urlOf(slotsArg), reHeaders ? { headers: reHeaders } : {});
    const sList = sListRes.status === 200 ? asList(await sListRes.json().catch(() => null), 'slots') : [];
    const targetSlot = sList.find((s) => s?.id === slotId);
    slotPersisted = Boolean(targetSlot && isSlotBooked(targetSlot));
  }
  const persisted = bookingPersisted || slotPersisted;
  const delRes = reHeaders && bookingId != null
    ? await req(`${urlOf(bookingsArg)}/${encodeURIComponent(bookingId)}`, { method: 'DELETE', headers: reHeaders })
    : null;
  const delStatusOk = delRes !== null && (delRes.status === 200 || delRes.status === 204);
  let delVerified = false;
  if (delStatusOk) {
    if (bookingPersisted) {
      const afterRes = await req(urlOf(bookingsArg), { headers: reHeaders });
      const afterBookings = afterRes.status === 200 ? asList(await afterRes.json().catch(() => null), 'bookings') : null;
      if (afterBookings) {
        const remaining = afterBookings.find((b) => b?.id === bookingId);
        delVerified = !remaining || remaining.cancelled === true || remaining.status === 'cancelled' || remaining.status === 'canceled';
      }
    } else {
      const afterSlotsRes = await req(urlOf(slotsArg), reHeaders ? { headers: reHeaders } : {});
      const afterSlots = afterSlotsRes.status === 200 ? asList(await afterSlotsRes.json().catch(() => null), 'slots') : null;
      const targetAfter = afterSlots?.find((s) => s?.id === slotId);
      delVerified = Boolean(afterSlots && (!targetAfter || !isSlotBooked(targetAfter)));
    }
  }
  check(C4, persisted && delStatusOk && delVerified);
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
