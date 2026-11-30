// `.daemon-restart.status`: phase monotonicity + the spawn-result race.
//
// The defect this file pins (#17): the fast path's `recordSpawnResult` did a
// read-modify-write of the restart status WITHOUT any lock. It read the record
// (say `phase: 'requested'`), the watchdog (another process) advanced it to
// `consumed`/`healthy`/`settled`, and then the plugin merged its `spawn` field
// into the STALE copy and wrote it back — regressing the phase. The page then
// never saw `settled` and reported a timeout (after the full 8 minute poll
// window) for a restart that had actually succeeded.
//
// The window is microseconds wide, so it cannot be hit by timing. This file
// widens it exactly where the production race lives — "another writer advances
// the record at the instant the spawn path reads it" — by running the
// concurrent writer from inside the read:
//
//   * the concurrent writer FIRST tries to take the status lock, like any
//     well-behaved writer must. If it gets it (the pre-fix code held no lock at
//     all), its advance legitimately lands INSIDE the window: exactly the
//     reported interleaving, and the pre-fix code then writes the old phase
//     back over it.
//   * if the lock is already taken (the fixed code holds it across its read),
//     the writer waits for that critical section to end and merges its advance
//     afterwards — which is what a real watchdog does, and why the ladder can
//     no longer regress.
//
// Everything runs against a temp HOME/DSH_HOME with the plugin IN-PROCESS and
// `DSH_DAEMON_TEST_SPAWN_LOG` faking the detached spawn: no live daemon, no
// ~/.dsh, no real restart.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daemon-status-race-'));
const home = path.join(tmp, 'home');
const dshHome = path.join(home, '.dsh');
const daemonDir = path.join(dshHome, 'daemon');
const watchdogJs = path.join(daemonDir, 'watchdog.js');
const portFile = path.join(daemonDir, '.daemon-port');
const watchdogPidFile = path.join(daemonDir, '.dsh-watchdog.pid');
const requestFile = path.join(daemonDir, '.daemon-restart.request');
const statusFile = path.join(daemonDir, '.daemon-restart.status');
const statusLockFile = path.join(daemonDir, '.daemon-restart.status.lock');
const spawnSidecar = path.join(daemonDir, '.daemon-restart.spawn');
const restartLockFile = path.join(daemonDir, '.daemon-restart.lock');
const spawnLog = path.join(tmp, 'spawn.log');
const PORT = 3193;

let failures = 0;
function check(name, cond, extra) {
  if (cond) { console.log('  [ok]   ' + name); return; }
  failures += 1;
  console.log('  [FAIL] ' + name + (extra === undefined ? '' : '  -> ' + extra));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms) {
  const until = Date.now() + ms;
  for (;;) { if (fn()) return true; if (Date.now() > until) return false; await sleep(10); }
}

// ---- deterministic cross-process interleave --------------------------------
const realReadFileSync = fs.readFileSync.bind(fs);
const realWriteFileSync = fs.writeFileSync.bind(fs);
// One-shot hook fired from inside the plugin's own read of the status file.
let intercept = null;
fs.readFileSync = function (file, options) {
  const out = realReadFileSync(file, options);
  const hook = intercept;
  if (hook && String(file) === statusFile) { intercept = null; hook(String(out)); }
  return out;
};

// The test's own reads must never trigger the hook.
function readStatus() {
  try { return JSON.parse(realReadFileSync(statusFile, 'utf8')); } catch (e) { return null; }
}
function writeStatusAtomic(value) {
  const tmpFile = statusFile + '.test.' + String(process.pid) + '.' + String(Date.now());
  realWriteFileSync(tmpFile, JSON.stringify(value));
  fs.renameSync(tmpFile, statusFile);
}
const PHASE_RANK = { requested: 0, consumed: 1, healthy: 2, settled: 3, failed: 3, skipped: 3 };
const TERMINAL = { settled: 1, failed: 1, skipped: 1 };
const rankOf = (phase) => (Object.prototype.hasOwnProperty.call(PHASE_RANK, phase) ? PHASE_RANK[phase] : -1);

// A realistic concurrent writer, written out here so the test does not depend
// on the fix being present: same nonce only, forward-only on the ladder,
// terminal phases absorbing.
function advanceRecord(phase) {
  const cur = readStatus();
  if (!cur) return false;
  if (TERMINAL[cur.phase]) return false;
  if (rankOf(phase) < rankOf(cur.phase)) return false;
  const next = Object.assign({}, cur, { phase: phase, at: new Date().toISOString() });
  if (phase === 'settled') next.settledBy = 'token';
  if (phase === 'failed') next.error = 'dsh web did not become healthy after the restart';
  writeStatusAtomic(next);
  return true;
}
function tryAdvanceNow(phase) {
  let fd;
  try { fd = fs.openSync(statusLockFile, 'wx'); } catch (e) { return false; }
  try {
    try { fs.writeSync(fd, String(Date.now()) + ':' + String(process.pid)); } catch (e) { /* best effort */ }
    return advanceRecord(phase);
  } finally {
    try { fs.closeSync(fd); } catch (e) { /* already closed */ }
    try { fs.unlinkSync(statusLockFile); } catch (e) { /* already gone */ }
  }
}
async function advanceWhenFree(phase, waitMs) {
  const until = Date.now() + (waitMs || 3000);
  for (;;) {
    if (tryAdvanceNow(phase)) return true;
    if (Date.now() > until) return false;
    await sleep(2);
  }
}
// Arm the one-shot interleave for the NEXT spawn-result read.
function armAdvance(phase) {
  const state = { landedInWindow: false, done: Promise.resolve(true) };
  intercept = () => {
    if (tryAdvanceNow(phase)) { state.landedInWindow = true; return; }
    // The write side holds the status lock: the advance can only land after it.
    state.done = advanceWhenFree(phase, 3000);
  };
  return state;
}
function disarm() { intercept = null; }

// ---- plugin harness (same shapes as test/restart-entry.test.js) ------------
const routes = new Map();
const tools = [];
function makeCtx(routeMap, toolList, opts) {
  const routeSink = routeMap || routes;
  const toolSink = toolList || tools;
  const custom = opts || {};
  const shell = {
    resolve(request) { return Object.assign({}, request, { workdir: process.cwd(), timeoutMs: request.timeoutMs || 30000 }); },
    async run(spec) {
      // The no-node:fs instance must never execute anything: its `spawn` call
      // takes the shell-launcher ladder (there is no child_process module to
      // use), so the mock answers the `command -v` probes and records the rest.
      if (custom.noExec) {
        custom.commands.push(spec.command);
        const probe = /^command -v ([a-z0-9]+) 2>\/dev\/null$/.exec(spec.command);
        return { exitCode: 0, stdout: { text: probe ? '/usr/bin/' + probe[1] : '' }, stderr: { text: '', truncated: false } };
      }
      let stdout = '', stderr = '', exitCode = 0;
      try {
        stdout = execFileSync('/bin/bash', ['-c', spec.command], {
          encoding: 'utf8', timeout: spec.timeoutMs || 30000, stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (e) {
        exitCode = e.status === undefined ? 1 : e.status;
        stdout = e.stdout ? e.stdout.toString() : '';
        stderr = e.stderr ? e.stderr.toString() : '';
        if (exitCode === 0) exitCode = 1;
      }
      return { exitCode, stdout: { text: stdout, truncated: false }, stderr: { text: stderr, truncated: false } };
    },
  };
  const fsMock = {
    async resolve(p) { return { path: p }; },
    async writeText(target, content) { fs.mkdirSync(path.dirname(target.path), { recursive: true }); fs.writeFileSync(target.path, content, 'utf8'); return { version: 'v1' }; },
    // Deliberately routed through fs.readFileSync so the interleave hook above
    // also covers a pre-fix implementation (which reads via ctx.fs).
    async readText(target) { return fs.readFileSync(target.path, 'utf8'); },
    async stat(target) { try { const s = fs.statSync(target.path); return { size: s.size, mtime: s.mtime }; } catch (e) { return undefined; } },
    async listDir(target) { return fs.readdirSync(target.path).map((n) => ({ name: n })); },
  };
  return {
    shell, fs: fsMock,
    timer: { timeout: (ms) => sleep(ms), interval(fn, ms) { const id = setInterval(fn, ms); return () => clearInterval(id); } },
    webServer: { port: PORT, register(route) { routeSink.set(route.path, route); return () => { routeSink.delete(route.path); }; } },
    agents: { list: () => [] }, jobs: { list: () => [] },
    sandboxPolicy: { resolve: (r) => ({ mode: (r && r.mode) || 'danger-full-access', workspaceRoot: process.cwd() }) },
    tools: { register(def) { toolSink.push(def); return () => {}; } },
    get(name) { return this[name]; },
    on() { return () => {}; },
    effect(fn) { const r = fn(); return typeof r === 'function' ? r : () => {}; },
    provide() { return () => {}; },
    timeout: (ms) => sleep(ms),
  };
}
function fakeReq(method, headers) { return { method, headers: headers || {}, url: (headers && headers.url) || '/', on() {}, destroy() {} }; }
function fakeRes() {
  let finish = () => {};
  const done = new Promise((resolve) => { finish = resolve; });
  return {
    statusCode: 0, headers: {}, body: '', headersSent: false, done,
    writeHead(code, headers) { this.statusCode = code; this.headersSent = true; Object.assign(this.headers, headers || {}); },
    end(body) { this.body = body === undefined ? '' : String(body); finish(this); },
  };
}
async function call(route, req) {
  if (!route || typeof route.handler !== 'function') {
    const res = fakeRes();
    res.writeHead(0, {});
    res.end(JSON.stringify({ ok: false, error: 'route not registered' }));
    return res.done;
  }
  const res = fakeRes();
  route.handler(req, res);
  return res.done;
}
const HOST = { host: '127.0.0.1:' + PORT };
async function postRestart() {
  const res = await call(routes.get('/dsh-daemon/restart'), fakeReq('POST', HOST));
  return { res, body: JSON.parse(res.body || '{}') };
}
async function getStatus(nonce, routeMap) {
  const res = await call((routeMap || routes).get('/dsh-daemon/restart-status'),
    fakeReq('GET', { host: HOST.host, url: '/dsh-daemon/restart-status?nonce=' + encodeURIComponent(nonce) }));
  return { res, body: JSON.parse(res.body || '{}') };
}
function removeState() {
  for (const f of [statusFile, requestFile, restartLockFile, statusLockFile, spawnSidecar]) {
    try { fs.unlinkSync(f); } catch (e) { /* absent */ }
  }
}
function spawnRecords() {
  try {
    return realReadFileSync(spawnLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch (e) { return []; }
}
// Wait until the fast path has actually merged its spawn result. The assertion
// itself stays behind the checks below: a missing `spawn` (the pre-fix early
// return on a non-`requested` phase) must read as a FAIL, not as a timeout.
async function waitSpawnResult(ms) {
  await waitFor(() => {
    const st = readStatus();
    return !!(st && st.spawn);
  }, ms);
  await sleep(30);
}

(async () => {
  try {
    Object.assign(process.env, {
      HOME: home, DSH_HOME: dshHome, DSH_DAEMON_NO_SYSTEM: '1',
      DSH_DAEMON_AUTOREGEN: '0', DSH_DAEMON_CLI_DIR: path.join(tmp, 'bin'),
      DSH_DAEMON_TEST_HOOK: '1',
      DSH_DAEMON_TEST_SPAWN_LOG: spawnLog,
      DSH_DAEMON_TEST_RESTART_DELAY_MS: '120',
    });
    fs.mkdirSync(daemonDir, { recursive: true });
    // Installed-and-running preconditions of POST /dsh-daemon/restart.
    fs.writeFileSync(watchdogJs, '// fake generated watchdog\nconst RESTART_REQUEST = "x";\n', 'utf8');
    fs.writeFileSync(portFile, String(PORT), 'utf8');
    fs.writeFileSync(watchdogPidFile, String(process.pid), 'utf8');

    const plugin = require(path.join(root, 'lib', 'index.js'));
    await plugin.apply(makeCtx());
    check('the restart routes were registered', routes.has('/dsh-daemon/restart') && routes.has('/dsh-daemon/restart-status'));

    // ---- 0. the shared rules themselves, and the generated watchdog ------
    const t = plugin.__test || {};
    check('__test exposes the status merge + lock (DSH_DAEMON_TEST_HOOK=1)',
      typeof t.mergeRestartStatus === 'function' && typeof t.withRestartStatusLock === 'function');
    // Null-safe: on the pre-fix code there is no merge helper at all, and a
    // TypeError here would abort the file instead of reporting a FAIL.
    const hasMerge = typeof t.mergeRestartStatus === 'function';
    const hasLock = typeof t.withRestartStatusLock === 'function';
    const merged = (cur, patch) => {
      try { return t.mergeRestartStatus(cur, patch); } catch (e) { return undefined; }
    };
    const phaseOf = (rec) => (rec && rec.phase) || null;
    const withLock = (waitMs, body) => {
      try { return t.withRestartStatusLock(fs, statusLockFile, waitMs, body); } catch (e) { return undefined; }
    };
    check('the merge is forward-only on requested < consumed < healthy < settled',
      hasMerge
      && phaseOf(merged({ nonce: 'n', phase: 'requested' }, { phase: 'healthy' })) === 'healthy'
      && merged({ nonce: 'n', phase: 'healthy' }, { phase: 'consumed' }) === null
      && merged({ nonce: 'n', phase: 'consumed' }, { phase: 'requested' }) === null);
    check('settled/failed/skipped are absorbing for phase-bearing patches',
      hasMerge && ['settled', 'failed', 'skipped'].every((phase) => merged({ nonce: 'n', phase: phase }, { phase: 'healthy' }) === null));
    check('a phase-less diagnostic still attaches to a terminal record (it never moves the phase)',
      hasMerge && ['settled', 'failed', 'skipped'].every((phase) => {
        const out = merged({ nonce: 'n', phase: phase, gen: 1 }, { spawn: { mode: 'native', ok: true } });
        return !!out && out.phase === phase && out.gen === 1 && out.spawn.mode === 'native';
      }));
    check('another nonce owns the file (a stale flow cannot write into it)',
      hasMerge
      && merged({ nonce: 'new', phase: 'requested' }, { nonce: 'old', phase: 'settled' }) === null
      && merged({ nonce: 'new', phase: 'requested' }, { nonce: 'n2', spawn: { ok: true } }) === null
      && phaseOf(merged(null, { nonce: 'n', phase: 'requested' })) === 'requested');

    // The lock: a dead owner and a TTL-stale lock are reclaimed at once, a LIVE
    // owner is respected and the update is skipped (status is diagnostic).
    const { spawnSync } = require('node:child_process');
    const gone = spawnSync(process.execPath, ['-e', '0']);
    fs.writeFileSync(statusLockFile, String(Date.now()) + ':' + String(gone.pid), 'utf8');
    let lockStart = Date.now();
    let lockOut = withLock(500, () => 'body');
    check('a status lock whose owner pid is dead is reclaimed at once',
      hasLock && lockOut === 'body' && Date.now() - lockStart < 250, 'out=' + lockOut + ' ms=' + (Date.now() - lockStart));
    check('the status lock is removed after the body ran', !fs.existsSync(statusLockFile));
    fs.writeFileSync(statusLockFile, String(Date.now() - 10000) + ':1', 'utf8');
    lockStart = Date.now();
    lockOut = withLock(500, () => 'body');
    check('a TTL-stale status lock is reclaimed at once', hasLock && lockOut === 'body' && Date.now() - lockStart < 250,
      'out=' + lockOut + ' ms=' + (Date.now() - lockStart));
    fs.writeFileSync(statusLockFile, String(Date.now()) + ':' + String(process.pid), 'utf8');
    lockStart = Date.now();
    lockOut = withLock(60, () => 'body');
    check('a LIVE owner is not stolen, and the writer gives up instead of corrupting the record',
      hasLock && lockOut === null && Date.now() - lockStart >= 40, 'out=' + lockOut + ' ms=' + (Date.now() - lockStart));
    try { fs.unlinkSync(statusLockFile); } catch (e) { /* already gone */ }

    // Releasing must be OWNERSHIP-CHECKED. A holder that stalled past the TTL
    // has lost its lease and the reclaimer may already be inside the section; an
    // unconditional unlink there would hand the lock to the next writer while
    // the reclaimer is still writing — the two-writers-interleaving defect the
    // lock exists to prevent.
    const foreign = String(Date.now()) + ':' + String(process.pid) + ':reclaimer';
    const lease = withLock(200, () => {
      // The reclaim lands mid-section: the file now belongs to someone else.
      realWriteFileSync(statusLockFile, foreign, 'utf8');
      return 'body';
    });
    check('a holder that lost its lease does NOT delete the new owner\'s lock',
      hasLock && lease === 'body'
      && fs.existsSync(statusLockFile) && realReadFileSync(statusLockFile, 'utf8').trim() === foreign,
      'body=' + lease + ' exists=' + fs.existsSync(statusLockFile)
      + ' content=' + (function () { try { return realReadFileSync(statusLockFile, 'utf8').trim(); } catch (e) { return '<gone>'; } })());
    try { fs.unlinkSync(statusLockFile); } catch (e) { /* already gone */ }

    // The generated watchdog must parse with the new helpers inlined, and must
    // actually take the status lock (otherwise the cross-process half is moot).
    check('__test exposes watchdogScript', typeof t.watchdogScript === 'function');
    const wgCfg = { home, dshHome, nodePath: process.execPath, dshBin: '/fake/dsh/lib/bin.js', dshShim: '', port: PORT };
    const wgText = t.watchdogScript(wgCfg, t.paths(wgCfg), {});
    const wgFile = path.join(tmp, 'rendered-watchdog.js');
    realWriteFileSync(wgFile, wgText, 'utf8');
    let wgCheck = '';
    try { execFileSync(process.execPath, ['--check', wgFile], { stdio: 'pipe' }); }
    catch (e) { wgCheck = String((e && e.stderr) || e); }
    check('the rendered watchdog passes node --check with the inlined helpers', wgCheck === '', wgCheck.slice(0, 400));
    check('the rendered watchdog inlines the same merge + lock and uses them in markRestartStatus',
      wgText.indexOf('function mergeRestartStatus(') !== -1
      && wgText.indexOf('function withRestartStatusLock(') !== -1
      && /function markRestartStatus\(nonce, phase, extra\)[\s\S]{0,1200}withRestartStatusLock\(FS, RESTART_STATUS_LOCK/.test(wgText));

    // ---- 0b. the no-node:fs deployment never touches the record -----------
    // The dynamic-sandbox form of this plugin has no node:fs at all, so it can
    // take no lock. In a real-fs deployment the watchdog owns the SAME status
    // path, so an unlocked read-modify-write there would bring the regression
    // straight back. The branch must therefore keep the spawn diagnostic out of
    // the record entirely: a sidecar file, and byte-for-byte no status write.
    const dynRoutes = new Map();
    const dynCommands = [];
    const dynCtx = makeCtx(dynRoutes, [], { noExec: true, commands: dynCommands });
    const dynSrc = fs.readFileSync(path.join(root, 'lib', 'index.js'), 'utf8');
    // Thsi is exactly how test/harness.js runs DYNAMIC=1: the file is a function
    // body, so `require`, `module` and therefore node:fs are all absent.
    const dyn = new Function('ctx', 'harness', dynSrc)(dynCtx, {
      defineTool(def) { return def; },
      registerTool() { return () => {}; },
    });
    await dyn.apply(dynCtx);
    check('[no-fs] the dynamic-sandbox instance registered the restart routes',
      dynRoutes.has('/dsh-daemon/restart') && dynRoutes.has('/dsh-daemon/restart-status'));
    async function postNoFs() {
      const res = await call(dynRoutes.get('/dsh-daemon/restart'), fakeReq('POST', HOST));
      return { res, body: JSON.parse(res.body || '{}') };
    }

    removeState(); disarm();
    const noFsFirst = await postNoFs();
    check('[no-fs] the restart route still accepts the request (202 + nonce)',
      noFsFirst.res.statusCode === 202 && !!noFsFirst.body.nonce, noFsFirst.res.statusCode + ' ' + noFsFirst.res.body);
    const requestedBytes = realReadFileSync(statusFile, 'utf8');
    const sawSidecar = await waitFor(() => fs.existsSync(spawnSidecar), 4000);
    await sleep(60);
    const statusAfterNoFs = realReadFileSync(statusFile, 'utf8');
    check('[no-fs] the status record is BYTE-FOR-BYTE unchanged after the spawn result',
      sawSidecar && statusAfterNoFs === requestedBytes,
      'before=' + requestedBytes + ' after=' + statusAfterNoFs);
    let noFsSidecar = null;
    try { noFsSidecar = JSON.parse(realReadFileSync(spawnSidecar, 'utf8')); } catch (e) { /* missing */ }
    check('[no-fs] the spawn diagnostic went to the sidecar, keyed by this nonce',
      !!noFsSidecar && noFsSidecar.nonce === noFsFirst.body.nonce
      && !!noFsSidecar.spawn && noFsSidecar.spawn.ok === true, JSON.stringify(noFsSidecar));
    const noFsStatus = await getStatus(noFsFirst.body.nonce, dynRoutes);
    check('[no-fs] the status route joins the sidecar back in (same reading of the outcome)',
      noFsStatus.body.phase === 'requested' && !!noFsStatus.body.spawn && noFsStatus.body.spawn.ok === true,
      JSON.stringify(noFsStatus.body));

    // The watchdog may advance the record while the fast path is still spawning.
    removeState(); disarm();
    const noFsSecond = await postNoFs();
    check('[no-fs] the second request was accepted', noFsSecond.res.statusCode === 202, noFsSecond.res.body);
    writeStatusAtomic(Object.assign({}, readStatus() || {}, { phase: 'healthy', gen: 7 }));
    const sawSecondSidecar = await waitFor(() => {
      try { return JSON.parse(realReadFileSync(spawnSidecar, 'utf8')).nonce === noFsSecond.body.nonce; } catch (e) { return false; }
    }, 4000);
    await sleep(60);
    const noFsAdvanced = readStatus() || {};
    check('[no-fs] a watchdog advance is never rolled back by the spawn result (phase stays healthy)',
      noFsAdvanced.phase === 'healthy', JSON.stringify(noFsAdvanced));
    check('[no-fs] ...and the diagnostic still exists (advance or not)',
      sawSecondSidecar && String(noFsAdvanced.gen) === '7', 'sidecar=' + sawSecondSidecar);

    // ---- 1. the reported interleaving: a stale spawn result must not win ---
    // The watchdog advanced the record to `consumed` inside the spawn path's
    // read-modify-write window. Pre-fix the plugin then wrote its stale
    // `requested` copy back: the final phase is `requested` (red).
    for (const later of ['consumed', 'healthy']) {
      removeState(); disarm();
      const { res, body } = await postRestart();
      check('[' + later + '] the restart route accepted the request (202 + nonce)',
        res.statusCode === 202 && !!body.nonce, res.statusCode + ' ' + res.body);
      const armed = armAdvance(later);
      await waitSpawnResult(4000);
      await armed.done;
      const final = readStatus() || {};
      check('[' + later + '] the phase did NOT regress to the stale `requested`',
        final.phase === later, 'phase=' + final.phase + ' landedInWindow=' + armed.landedInWindow
        + ' record=' + JSON.stringify(final));
      check('[' + later + '] the spawn result is still recorded next to the later phase',
        !!final.spawn && typeof final.spawn.mode === 'string' && final.spawn.ok === true,
        JSON.stringify(final.spawn));
      check('[' + later + '] the status route reports the later phase for this nonce',
        (await getStatus(body.nonce)).body.phase === later);
      check('[' + later + '] the short-lived status lock was released',
        !fs.existsSync(statusLockFile));
    }

    // ---- 2. terminal states are sticky ------------------------------------
    // A late spawn result may still attach its diagnostic, but it must never
    // move (or launder) a terminal outcome.
    for (const terminal of ['settled', 'failed']) {
      removeState(); disarm();
      const { res, body } = await postRestart();
      check('[' + terminal + '] the restart route accepted the request (202 + nonce)',
        res.statusCode === 202 && !!body.nonce, res.statusCode + ' ' + res.body);
      // The flow finishes BEFORE the fast-path spawn result lands.
      const rec = readStatus() || {};
      const terminalRec = Object.assign({}, rec, {
        phase: terminal, at: new Date().toISOString(), gen: 424242,
      });
      if (terminal === 'settled') terminalRec.settledBy = 'token';
      else terminalRec.error = 'dsh web did not become healthy after the restart';
      writeStatusAtomic(terminalRec);
      await waitSpawnResult(4000);
      const final = readStatus() || {};
      check('[' + terminal + '] the terminal phase is not overwritten by the late spawn result',
        final.phase === terminal, 'phase=' + final.phase + ' record=' + JSON.stringify(final));
      check('[' + terminal + '] the terminal payload survives (no rollback of its fields)',
        terminal === 'settled'
          ? final.settledBy === 'token' && String(final.gen) === '424242'
          : final.error === 'dsh web did not become healthy after the restart' && String(final.gen) === '424242',
        JSON.stringify(final));
      check('[' + terminal + '] the late spawn result is still recorded (diagnostic, not a phase move)',
        !!final.spawn && final.spawn.ok === true, JSON.stringify(final.spawn));
    }

    // ---- 3. writers racing: monotonic, no torn JSON -----------------------
    // Ten rounds, one random later phase each, with a reader sampling the file
    // the whole time: the phase may never move backwards and every observed
    // document must parse.
    const sampler = { reading: false, errors: [] };
    const samplerTimer = setInterval(() => {
      if (sampler.reading) return;
      sampler.reading = true;
      try {
        const raw = realReadFileSync(statusFile, 'utf8');
        let parsed;
        try { parsed = JSON.parse(raw); } catch (e) { sampler.errors.push('unparsable: ' + String(raw).slice(0, 120)); parsed = null; }
        if (parsed) {
          const last = sampler.last;
          if (last && String(last.nonce) === String(parsed.nonce) && rankOf(parsed.phase) < rankOf(last.phase)) {
            sampler.errors.push('rank drop ' + last.phase + ' -> ' + parsed.phase);
          }
          sampler.last = { nonce: parsed.nonce, phase: parsed.phase };
        }
      } catch (e) { /* file momentarily absent (unlink between rounds) */ }
      sampler.reading = false;
    }, 2);
    const targets = ['consumed', 'healthy', 'settled', 'failed', 'healthy', 'consumed', 'settled', 'healthy', 'failed', 'consumed'];
    const rounds = [];
    try {
      for (let i = 0; i < targets.length; i++) {
        removeState(); disarm();
        sampler.last = null;
        const later = targets[i];
        const { res, body } = await postRestart();
        if (res.statusCode !== 202) { rounds.push({ i: i, error: res.body }); continue; }
        const armed = armAdvance(later);
        await waitSpawnResult(4000);
        await armed.done;
        const final = readStatus() || {};
        rounds.push({
          i: i, later: later, phase: final.phase, spawn: !!final.spawn,
          ok: final.phase === later && !!final.spawn && rankOf(final.phase) >= rankOf(later),
        });
      }
    } finally { clearInterval(samplerTimer); }
    const bad = rounds.filter((r) => !r.ok);
    check('ten interleaved rounds all end on the later phase with the spawn diagnostic attached',
      bad.length === 0 && rounds.length === targets.length,
      JSON.stringify(bad.length ? bad : rounds.map((r) => r.later + '->' + r.phase)));
    check('a reader sampling the file the whole time never saw invalid JSON or a phase drop',
      sampler.errors.length === 0, JSON.stringify(sampler.errors.slice(0, 3)));
    check('every round left a valid JSON document with a non-empty nonce',
      rounds.every((r) => r.phase) && !!readStatus() && !!readStatus().nonce, JSON.stringify(readStatus()));
    check('no status lock is left behind after the rounds', !fs.existsSync(statusLockFile));

    // ---- 4. missing / corrupt status file: no throw, no stuck state ------
    // ---- 3b. a dropped `requested` write must not answer 202 --------------
    // If the record cannot be written, the caller would poll a nonce the server
    // never stores, get a 409 for its own request and sit on "superseded"
    // forever. Refuse the request instead: 503, no request file, no spawn.
    removeState(); disarm();
    realWriteFileSync(statusLockFile, String(Date.now()) + ':' + String(process.pid), 'utf8');
    const spawnsBeforeRefusal = spawnRecords().length;
    const refused = await postRestart();
    check('[503] a held status lock makes the route refuse instead of lying 202',
      refused.res.statusCode === 503 && refused.body.action === 'retry'
      && /not writable/i.test(String(refused.body.error)),
      refused.res.statusCode + ' ' + refused.res.body);
    check('[503] nothing was armed: no request file and no spawn',
      !fs.existsSync(requestFile) && spawnRecords().length === spawnsBeforeRefusal,
      'request=' + fs.existsSync(requestFile) + ' spawns=' + spawnRecords().length + '/' + spawnsBeforeRefusal);
    try { fs.unlinkSync(statusLockFile); } catch (e) { /* already gone */ }

    // ---- 3c. 409 mismatch: only a genuinely NEWER record is "superseded" --
    // `superseded:false` means the record holds no newer nonce than mine, i.e.
    // my own `requested` write never landed: unknown → the client degrades with
    // a reload instead of a dead-end line that never refreshes.
    removeState();
    const askedNonce = String(Date.now()) + '-asked';
    writeStatusAtomic({
      nonce: String(Date.now() - 60000) + '-older', phase: 'healthy',
      at: new Date().toISOString(), port: PORT,
    });
    const olderOwner = await getStatus(askedNonce);
    check('[409] a record OLDER than my nonce is not reported as superseded',
      olderOwner.res.statusCode === 409 && olderOwner.body.superseded === false,
      olderOwner.res.statusCode + ' ' + olderOwner.res.body);
    writeStatusAtomic({
      nonce: String(Date.now() + 60000) + '-newer', phase: 'requested',
      at: new Date().toISOString(), port: PORT,
    });
    const newerOwner = await getStatus(askedNonce);
    check('[409] a record NEWER than my nonce is reported as superseded',
      newerOwner.res.statusCode === 409 && newerOwner.body.superseded === true,
      newerOwner.res.statusCode + ' ' + newerOwner.res.body);

    // ---- 4. missing / corrupt status file: no throw, no stuck state ------
    removeState(); disarm();
    let posted = await postRestart();
    fs.unlinkSync(statusFile); // the record vanishes before the spawn result
    await sleep(300);
    let st = await getStatus(posted.body.nonce);
    check('a missing status file at spawn time does not throw and reads as idle',
      st.res.statusCode === 200 && st.body.phase === 'idle', st.res.statusCode + ' ' + st.res.body);
    check('the plugin still accepts the next restart after the file vanished',
      (await postRestart()).res.statusCode === 202);

    removeState(); disarm();
    posted = await postRestart();
    realWriteFileSync(statusFile, '{"nonce": "' + posted.body.nonce + '", "phase": "requested", broken', 'utf8');
    await sleep(300);
    st = await getStatus(posted.body.nonce);
    check('a corrupt status file at spawn time does not throw (route answers 200)',
      st.res.statusCode === 200, st.res.statusCode + ' ' + st.res.body);
    check('a corrupt status file does not wedge the restart entry',
      (await postRestart()).res.statusCode === 202);
    check('the corrupt write left no status lock behind', !fs.existsSync(statusLockFile));

    const records = spawnRecords();
    check('the spawn-log seam proves every case really went through the spawn path',
      records.length >= 10 && records.every((r) => !!r.nonce), 'records=' + records.length);
  } finally {
    fs.readFileSync = realReadFileSync;
    try { execFileSync('/bin/bash', ['-c', 'rm -rf ' + JSON.stringify(tmp)]); } catch (e) { /* best-effort */ }
  }

  console.log('');
  if (failures > 0) { console.error('restart-status-race tests FAILED (' + failures + ')'); process.exit(1); }
  console.log('restart-status-race tests passed (phase monotonic, terminal sticky, spawn result never regresses, '
    + 'lock released only by its owner, no-fs sidecar, 503 on an unwritable record)');
})().catch((e) => { console.error('restart-status-race tests crashed: ' + (e && e.stack || e)); process.exit(1); });
