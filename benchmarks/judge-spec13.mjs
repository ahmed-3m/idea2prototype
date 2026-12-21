// Spec-13 functional rubric judge — Team task tracker web app (projects x tasks x comments x auth).
// Rubric pre-registered in benchmarks/rubrics/spec13.md (refs #110).
// Conventions mirror judge-spec9.mjs: c5 first (NODE_TEST_CONTEXT stripped,
// 120s cap, tail diagnostics); exactly five entries via recorded flags;
// readiness short-circuit; unconditional process-tree kill on Win32 & POSIX;
// 5s/2s fetch caps; MSYS path normalization; unique per-run stamps.
// Usage: node judge-spec13.mjs <projectDir> <port> "<startCmd>" <registerPath> <loginPath> <projectsPath> <tasksPath> <commentsPath> "<testCmd>" [openStatus] [doneStatus] [updatedStatus]
import { spawn, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const [
  rawDir,
  portArg,
  startCmd,
  regArg,
  loginArg,
  projectsArg,
  tasksArg,
  commentsArg,
  testCmd,
  openStatus = 'open',
  doneStatus = 'done',
  updatedStatus = 'in-progress',
] = process.argv.slice(2);
const projectDir = resolve(rawDir ?? '.');
const port = Number(portArg);
const base = `http://127.0.0.1:${port}`;
const routePath = (p) => '/' + String(p ?? '').replace(/^\/+/, '');
const urlOf = (p) => `${base}${routePath(p)}`;
const JSON_HEADERS = { 'content-type': 'application/json' };

const results = [];
const check = (name, ok) => { results.push([name, Boolean(ok)]); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); };
const C1 = 'c1 app starts using its documented command (HTML at /)';
const C2 = 'c2 anonymous writes rejected; member auth creates project + tasks';
const C3 = 'c3 status filter + task update + comment linked to task';
const C4 = 'c4 project, updated task, and comment persist across restart + delete';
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

const stamp = `task-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const memberUser = `member_${stamp}@example.test`;
const pass = 'correct horse battery';
let projectId;
let taskAId;
let taskBId;
let commentId;
let child;

try {
  child = start();
  const ready = await waitReady();
  const home = ready ? await req(`${base}/`) : null;
  check(C1, home !== null && home.status === 200 && /text\/html/i.test(home.headers.get('content-type') ?? ''));
  c1Recorded = true;
  if (!ready) throw new Error('app did not become ready — skipping c2/c4 HTTP flow');

  const anonProj = await req(urlOf(projectsArg), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ name: `Anon ${stamp}` }),
  });
  const anonTask = await req(urlOf(tasksArg), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ title: `Anon task ${stamp}`, status: openStatus, priority: 'high' }),
  });
  const headers = await authHeaders(memberUser, pass);
  const pRes = headers
    ? await req(urlOf(projectsArg), { method: 'POST', headers, body: JSON.stringify({ name: `Project ${stamp}` }) })
    : null;
  const pBRes = headers
    ? await req(urlOf(projectsArg), { method: 'POST', headers, body: JSON.stringify({ name: `Control Project ${stamp}` }) })
    : null;
  const pBody = pRes && (pRes.status === 200 || pRes.status === 201) ? await pRes.json().catch(() => null) : null;
  const pBBody = pBRes && (pBRes.status === 200 || pBRes.status === 201) ? await pBRes.json().catch(() => null) : null;
  projectId = pBody?.id ?? pBody?.project?.id;
  const controlProjectId = pBBody?.id ?? pBBody?.project?.id;
  const taskProjectOf = (x) => x?.projectId ?? x?.project_id;
  const commentTaskOf = (c) => c?.taskId ?? c?.task_id;

  const tARes = headers && projectId != null
    ? await req(urlOf(tasksArg), { method: 'POST', headers, body: JSON.stringify({ projectId, title: `Task A ${stamp}`, status: openStatus, priority: 'high' }) })
    : null;
  const tBRes = headers && projectId != null
    ? await req(urlOf(tasksArg), { method: 'POST', headers, body: JSON.stringify({ projectId, title: `Task B ${stamp}`, status: doneStatus, priority: 'low' }) })
    : null;
  const tABody = tARes && (tARes.status === 200 || tARes.status === 201) ? await tARes.json().catch(() => null) : null;
  const tBBody = tBRes && (tBRes.status === 200 || tBRes.status === 201) ? await tBRes.json().catch(() => null) : null;
  taskAId = tABody?.id ?? tABody?.task?.id;
  taskBId = tBBody?.id ?? tBBody?.task?.id;
  const tListInitRes = headers ? await req(urlOf(tasksArg), { headers }) : null;
  const tListInit = tListInitRes?.status === 200 ? asList(await tListInitRes.json().catch(() => null), 'tasks') : [];
  const tAStored = tListInit.find((x) => x?.id === taskAId);
  const tBStored = tListInit.find((x) => x?.id === taskBId);
  const ctrlTasksRes = headers && controlProjectId != null
    ? await req(`${urlOf(tasksArg)}?projectId=${encodeURIComponent(controlProjectId)}`, { headers })
    : null;
  const ctrlTasks = ctrlTasksRes?.status === 200 ? asList(await ctrlTasksRes.json().catch(() => null), 'tasks') : null;
  const scopeOk = controlProjectId != null &&
    taskProjectOf(tAStored) === projectId &&
    taskProjectOf(tBStored) === projectId &&
    ctrlTasks !== null &&
    !ctrlTasks.some((x) => x?.id === taskAId || x?.id === taskBId);
  check(C2, isUnauth(anonProj.status) && isUnauth(anonTask.status) && projectId != null && taskAId != null && taskBId != null && scopeOk);
  c2Recorded = true;

  const filtRes = await req(`${urlOf(tasksArg)}?status=${encodeURIComponent(openStatus)}`, { headers: headers ?? {} });
  const filt = asList(await filtRes.json().catch(() => null), 'tasks');
  const filterOk = filtRes.status === 200 && filt.some((x) => x?.id === taskAId) && filt.every((x) => x?.status === openStatus) && !filt.some((x) => x?.id === taskBId);

  const patchRes = headers && taskAId != null
    ? await req(`${urlOf(tasksArg)}/${encodeURIComponent(taskAId)}`, { method: 'PATCH', headers, body: JSON.stringify({ status: updatedStatus }) })
    : null;
  const updOk = patchRes !== null && (patchRes.status === 200 || patchRes.status === 204);

  const cRes = headers && taskAId != null
    ? await req(urlOf(commentsArg), { method: 'POST', headers, body: JSON.stringify({ taskId: taskAId, body: `Note ${stamp}` }) })
    : null;
  const cBody = cRes && (cRes.status === 200 || cRes.status === 201) ? await cRes.json().catch(() => null) : null;
  commentId = cBody?.id ?? cBody?.comment?.id;
  const cInitRes = headers ? await req(urlOf(commentsArg), { headers }) : null;
  const cInitList = cInitRes?.status === 200 ? asList(await cInitRes.json().catch(() => null), 'comments') : [];
  const commentLinkedOk = commentId != null && cInitList.some((c) => (c?.id === commentId || c?.commentId === commentId) && commentTaskOf(c) === taskAId && commentTaskOf(c) !== taskBId);
  check(C3, filterOk && updOk && commentLinkedOk);
  c3Recorded = true;

  stop(child);
  await new Promise((r) => setTimeout(r, 500));
  child = start();
  const restarted = await waitReady();
  if (!restarted) throw new Error('app did not restart cleanly');

  const reHeaders = await authHeaders(memberUser, pass);
  const pList = reHeaders ? asList(await (await req(urlOf(projectsArg), { headers: reHeaders })).json().catch(() => null), 'projects') : [];
  const tList = reHeaders ? asList(await (await req(urlOf(tasksArg), { headers: reHeaders })).json().catch(() => null), 'tasks') : [];
  const cList = reHeaders ? asList(await (await req(urlOf(commentsArg), { headers: reHeaders })).json().catch(() => null), 'comments') : [];
  const taskAfter = tList.find((x) => x?.id === taskAId);
  const delRes = reHeaders && taskBId != null
    ? await req(`${urlOf(tasksArg)}/${encodeURIComponent(taskBId)}`, { method: 'DELETE', headers: reHeaders })
    : null;
  const delStatusOk = delRes !== null && (delRes.status === 200 || delRes.status === 204);
  const tAfterDelRes = delStatusOk && reHeaders ? await req(urlOf(tasksArg), { headers: reHeaders }) : null;
  const tAfterDel = tAfterDelRes?.status === 200 ? asList(await tAfterDelRes.json().catch(() => null), 'tasks') : null;
  const taskDeletedOk = Boolean(tAfterDel && !tAfterDel.some((x) => x?.id === taskBId));
  check(
    C4,
    pList.some((p) => p?.id === projectId) &&
      taskAfter?.status === updatedStatus &&
      taskProjectOf(taskAfter) === projectId &&
      cList.some((c) => (c?.id === commentId || c?.commentId === commentId) && commentTaskOf(c) === taskAId && commentTaskOf(c) !== taskBId) &&
      delStatusOk &&
      taskDeletedOk,
  );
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
