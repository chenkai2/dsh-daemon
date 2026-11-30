// Request-file fallback + single-consumption (round 4, issue #11).
//
// The route writes `.daemon-restart.request`; the generated watchdog must pick
// it up on its next tick even when the fast-path spawn was collateral-killed
// (nohup cannot escape the shell runtime's kill(-pgid)). This file runs the
// REAL generated watchdog against a fake dsh web, so it pins the behaviour, not
// a string:
//
//   - one request => exactly one restart, request consumed, status healthy,
//     a judgeable `[restart] done: healthy ... trigger=request-file` line;
//   - a fresh lock owned by a DEAD pid (spawn killed after taking the lock)
//     must be reclaimed on the next tick => exactly one more restart, no loop;
//   - stale requests (TTL) and requests for another port are dropped.
//
// It never touches ~/.dsh or the live daemon: everything lives in a mkdtemp
// sandbox on its own port.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { pickPort } = require('./lib/port');

const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daemon-restart-req-'));
const home = path.join(tmp, 'home');
const dshHome = path.join(home, '.dsh');
const daemonDir = path.join(dshHome, 'daemon');
const logDir = path.join(daemonDir, 'logs');
const watchdogJs = path.join(daemonDir, 'watchdog.js');
const watchdogLog = path.join(logDir, 'watchdog.log');
const requestFile = path.join(daemonDir, '.daemon-restart.request');
const statusFile = path.join(daemonDir, '.daemon-restart.status');
const lockFile = path.join(daemonDir, '.daemon-restart.lock');
const watchdogPidFile = path.join(daemonDir, '.dsh-watchdog.pid');
const webPidFile = path.join(daemonDir, '.dsh-web.pid');
const webMarker = path.join(tmp, 'fake-web.events');
const fakeDir = path.join(tmp, 'fake-dsh');
const fakeBin = path.join(fakeDir, 'lib', 'bin.js');
const binDir = path.join(tmp, 'bin');
let PORT = 0;
const PORT_HINT = 3191;

let failures = 0;
function check(name, cond, extra) {
  if (cond) { console.log('  [ok]   ' + name); return; }
  failures += 1;
  console.log('  [FAIL] ' + name + (extra === undefined ? '' : '  -> ' + extra));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms) {
  const until = Date.now() + ms;
  for (;;) { if (fn()) return true; if (Date.now() > until) return false; await sleep(100); }
}
function logText() { try { return fs.readFileSync(watchdogLog, 'utf8'); } catch (e) { return ''; } }
function starts() {
  try { return fs.readFileSync(webMarker, 'utf8').split('\n').filter((l) => l.indexOf('start ') === 0).length; }
  catch (e) { return 0; }
}
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; } }

// ---- sandbox: fake dsh web -------------------------------------------------
fs.mkdirSync(path.dirname(fakeBin), { recursive: true });
fs.mkdirSync(binDir, { recursive: true });
fs.writeFileSync(path.join(fakeDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.4' }));
fs.writeFileSync(fakeBin, [
  "#!/usr/bin/env node",
  "'use strict';",
  "const FS = require('node:fs'); const HTTP = require('node:http');",
  "const args = process.argv.slice(2); if (args[0] !== 'web') process.exit(0);",
  "const port = Number(args[args.indexOf('--port') + 1]);",
  "const log = (ev) => { try { FS.appendFileSync(process.env.FAKE_WEB_MARKER, ev + ' ' + process.pid + '\\n'); } catch (e) {} };",
  "const server = HTTP.createServer((req, res) => {",
  "  if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{\"ok\":true}'); return; }",
  "  if (req.url === '/manifest.webmanifest') { res.writeHead(200); res.end('{}'); return; }",
  "  res.writeHead(401); res.end('auth');",
  "});",
  "server.listen(port, '127.0.0.1', () => {",
  "  log('start');",
  "  setTimeout(() => { console.log('dsh web: http://127.0.0.1:' + port + '/?token=tok_' + process.pid); }, 100);",
  "});",
  "process.on('SIGTERM', () => { log('sigterm'); try { server.close(); } catch (e) {} process.exit(0); });",
].join('\n') + '\n');
fs.chmodSync(fakeBin, 0o755);
try { fs.symlinkSync(fakeBin, path.join(binDir, 'dsh')); } catch (e) { /* exists */ }

function makeCtx(registered) {
  const shell = {
    resolve(request) { return Object.assign({}, request, { workdir: process.cwd(), timeoutMs: request.timeoutMs || 30000 }); },
    async run(spec) {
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
    async readText(target) { return fs.readFileSync(target.path, 'utf8'); },
    async stat(target) { try { const s = fs.statSync(target.path); return { size: s.size, mtime: s.mtime }; } catch (e) { return undefined; } },
    async listDir(target) { return fs.readdirSync(target.path).map((n) => ({ name: n })); },
  };
  return {
    shell, fs: fsMock,
    timer: { timeout: (ms) => sleep(ms), interval(fn, ms) { const id = setInterval(fn, ms); return () => clearInterval(id); } },
    webServer: { port: PORT, register() { return () => {}; } },
    agents: { list: () => [] }, jobs: { list: () => [] },
    sandboxPolicy: { resolve: (r) => ({ mode: (r && r.mode) || 'danger-full-access', workspaceRoot: process.cwd() }) },
    tools: { register(def) { (registered || []).push(def); return () => {}; } },
    get(name) { return this[name]; }, on() { return () => {}; },
    effect(fn) { const r = fn(); return typeof r === 'function' ? r : () => {}; },
    provide() { return () => {}; }, timeout: (ms) => sleep(ms),
  };
}

let fakeWeb = null;
let resident = null;
function pidAlive(pid) {
  try { process.kill(Number(pid), 0); return true; } catch (e) { return false; }
}
// Kill only pids this test recorded (spawn handles / its own pid files), and
// verify the command line still belongs to THIS sandbox before signalling: a
// stale pid file can point at an unrelated process (pid reuse). Never scan by
// port — two concurrent worktrees would then kill each other's test servers.
// Cross-process claim: pickPort() only de-duplicates inside one process, so two
// concurrent copies could both be handed 3191 (bind -> close -> bind). The lock
// file makes the preferred port exclusive across processes; a dead owner's
// lock is reclaimed.
let portLock = '';
async function claimTestPort() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = await pickPort(attempt === 0 ? PORT_HINT : 0);
    const lock = '/tmp/dsh-daemon-restart-port-' + candidate + '.lock';
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
      return { port: candidate, lock };
    } catch (e) {
      try {
        const owner = Number(fs.readFileSync(lock, 'utf8').trim());
        if (!(owner > 0) || !pidAlive(owner)) { fs.unlinkSync(lock); attempt -= 1; }
      } catch (e2) { /* raced with the owner */ }
    }
  }
  throw new Error('could not claim a test port');
}
function killIfOurs(pid) {
  if (!(pid > 0) || !pidAlive(pid)) return false;
  try {
    const cmd = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
    if (cmd.indexOf(tmp) === -1) return false;
  } catch (e) { return false; }
  try { process.kill(pid, 'SIGKILL'); return true; } catch (e) { return false; }
}
function recordedPids() {
  const pids = [];
  for (const f of [watchdogPidFile, webPidFile]) {
    try { const n = Number(fs.readFileSync(f, 'utf8').trim()); if (n > 0) pids.push(n); } catch (e) { /* absent */ }
  }
  return pids;
}
function reap() {
  try { if (resident) resident.kill('SIGTERM'); } catch (e) { /* gone */ }
  try { if (fakeWeb) fakeWeb.kill('SIGTERM'); } catch (e) { /* gone */ }
  for (const pid of recordedPids()) killIfOurs(pid);
}

(async () => {
  try {
    const claimed = await claimTestPort();
    PORT = claimed.port;
    portLock = claimed.lock;
    Object.assign(process.env, {
      HOME: home, DSH_HOME: dshHome, DSH_DAEMON_NO_SYSTEM: '1',
      DSH_DAEMON_AUTOREGEN: '0', DSH_DAEMON_CLI_DIR: binDir,
      DSH_DAEMON_DSH_BIN: fakeBin,
      DSH_DAEMON_HEALTH_INTERVAL: '1s',
      DSH_DAEMON_AUTO_UPDATE: '0',
      DSH_DAEMON_OPEN_BROWSER: '0',
      FAKE_WEB_MARKER: webMarker,
    });
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(webMarker, '');

    // ---- install through the real tool (in-process) ----------------------
    const registered = [];
    const plugin = require(path.join(root, 'lib', 'index.js'));
    await plugin.apply(makeCtx(registered));
    const install = registered.find((t) => t.name === 'dsh_daemon_install');
    check('install tool is registered', !!install);
    await install.execute({ port: PORT }, {});
    // The install starts its own watchdog/web; this test runs its own instances.
    // Wait until every install-spawned process is actually gone: a late watchdog
    // would boot after we arm the request and clear it as "left over".
    reap();
    // The installer starts the watchdog asynchronously, and that watchdog may
    // launch a web AFTER its own pid appears. Wait for the watchdog pid first,
    // then kill in rounds with a pause, so a late web pid is caught too. Only
    // pids recorded in this sandbox's pid files are ever signalled.
    await waitFor(() => fs.existsSync(watchdogPidFile), 10000);
    for (let round = 0; round < 8; round++) {
      for (const pid of recordedPids()) killIfOurs(pid);
      await sleep(400);
    }
    const settled = !recordedPids().some((pid) => pidAlive(pid));
    check('install-spawned watchdog/web processes are gone before the test instances', settled);
    await sleep(300);
    check('install generated the watchdog script', fs.existsSync(watchdogJs));
    check('the generated watchdog embeds the 1s test tick', fs.readFileSync(watchdogJs, 'utf8').indexOf('const INTERVAL_MS = 1000;') !== -1);

    // ---- pre-start a healthy fake web the watchdog will adopt ------------
    fakeWeb = spawn(process.execPath, [fakeBin, 'web', '--port', String(PORT), '--no-open'], {
      env: Object.assign({}, process.env), stdio: 'ignore', detached: true,
    });
    const markerFor = (pid) => {
      try { return fs.readFileSync(webMarker, 'utf8').split('\n').some((l) => l === 'start ' + pid); } catch (e) { return false; }
    };
    check('fake web started by the test', await waitFor(() => markerFor(fakeWeb.pid), 10000));
    fs.writeFileSync(path.join(daemonDir, '.dsh-web.pid'), String(fakeWeb.pid), 'utf8');
    // Old enough that MIN_RESTART_GAP_MS (15s) does not refuse the first restart.
    fs.writeFileSync(path.join(daemonDir, '.dsh-web.started'), String(Date.now() - 60000), 'utf8');

    const logBeforeResident = logText().length;
    resident = spawn(process.execPath, [watchdogJs], {
      env: Object.assign({}, process.env, { DSH_DAEMON_AUTH_WAIT: '1', DSH_DAEMON_OPEN_BROWSER: '0' }),
      stdio: 'ignore', detached: true,
    });
    const booted = await waitFor(() => {
      const tail = logText().slice(logBeforeResident);
      return tail.indexOf('watchdog started (PID ' + resident.pid) !== -1
        && tail.indexOf('web server already healthy') !== -1;
    }, 15000);
    check('resident watchdog boots and adopts the healthy web', booted, logText().slice(-500));

    // ---- (a) one request => exactly one restart ---------------------------
    fs.writeFileSync(path.join(daemonDir, '.dsh-web.started'), String(Date.now() - 60000), 'utf8');
    const before = starts();
    fs.writeFileSync(requestFile, JSON.stringify({ nonce: 'req1', port: PORT, at: Date.now(), source: 'test' }), 'utf8');
    const consumed = await waitFor(() => logText().indexOf('nonce=req1') !== -1, 20000);
    check('request-file trigger is consumed by a tick', consumed && logText().indexOf('trigger: request-file') !== -1,
      logText().slice(-800));
    const done1 = await waitFor(() => new RegExp('\\[restart\\] done: healthy on 127\\.0\\.0\\.1:' + PORT
      + ' \\(gen \\d+\\) trigger=request-file nonce=req1').test(logText()), 20000);
    check('the judgeable result line names this restart', done1, logText().slice(-400));
    check('the request file is consumed BEFORE the tick finishes', !fs.existsSync(requestFile));
    const st1 = await waitFor(() => { const s = readJson(statusFile); return !!s && s.nonce === 'req1' && s.phase === 'healthy'; }, 15000);
    check('status is healthy for nonce req1 and carries the new generation', st1
      && Number((readJson(statusFile) || {}).gen) > 0, JSON.stringify(readJson(statusFile)));
    check('exactly one new web generation was started', starts() === before + 1, before + ' -> ' + starts());
    const startsAfterReq1 = starts();
    await sleep(3500);
    check('later ticks do not restart again (request is gone)', starts() === startsAfterReq1, startsAfterReq1 + ' -> ' + starts());

    // ---- killed fast path: dead-owner lock must not park the daemon -------
    // The spawn was killed AFTER writing the lock but BEFORE consuming; the
    // lock is fresh yet its pid is dead, so the next tick must reclaim it,
    // consume the still-present request and restart exactly once.
    await sleep(16000); // MIN_RESTART_GAP_MS between generations
    const before2 = starts();
    fs.writeFileSync(lockFile, String(Date.now()) + ':999999', 'utf8');
    fs.writeFileSync(requestFile, JSON.stringify({ nonce: 'req2', port: PORT, at: Date.now(), source: 'test' }), 'utf8');
    // The route/tool always writes the requested status before the request.
    fs.writeFileSync(statusFile, JSON.stringify({ nonce: 'req2', phase: 'requested', at: new Date().toISOString(), port: PORT, source: 'test' }), 'utf8');
    const done2 = await waitFor(() => logText().indexOf('nonce=req2') !== -1
      && new RegExp('\\[restart\\] done: healthy on 127\\.0\\.0\\.1:' + PORT
        + ' \\(gen \\d+\\) trigger=request-file nonce=req2').test(logText()), 25000);
    check('a dead-owner lock is reclaimed and the request restarts exactly once', done2, logText().slice(-600));
    check('the killed-spawn request is gone and its status is healthy', !fs.existsSync(requestFile)
      && (readJson(statusFile) || {}).nonce === 'req2' && (readJson(statusFile) || {}).phase === 'healthy',
      JSON.stringify(readJson(statusFile)));
    check('exactly one generation for req2 (no loop)', starts() === before2 + 1, before2 + ' -> ' + starts());
    const startsAfterReq2 = starts();
    await sleep(3500);
    check('no second restart after req2', starts() === startsAfterReq2, startsAfterReq2 + ' -> ' + starts());

    // ---- `start` clears a request written while monitoring was paused ----
    fs.writeFileSync(path.join(daemonDir, '.daemon-stopped'), 'paused', 'utf8');
    const beforeStart = starts();
    fs.writeFileSync(requestFile, JSON.stringify({ nonce: 'prestart', port: PORT, at: Date.now(), source: 'test' }), 'utf8');
    execFileSync(process.execPath, [watchdogJs, '--start'], {
      env: Object.assign({}, process.env, { DSH_DAEMON_AUTH_WAIT: '1', DSH_DAEMON_OPEN_BROWSER: '0' }),
      encoding: 'utf8', timeout: 30000,
    });
    await sleep(2500);
    check('startWeb clears a paused-era request and does not mysteriously restart',
      !fs.existsSync(requestFile) && starts() === beforeStart,
      'request=' + fs.existsSync(requestFile) + ' starts=' + beforeStart + '->' + starts());
    check('the start-time clear is logged',
      await waitFor(() => logText().indexOf('cleared a request written before start') !== -1, 5000));

    // ---- stale request (TTL) and wrong-port request are dropped ----------
    fs.writeFileSync(requestFile, JSON.stringify({ nonce: 'stale', port: PORT, at: Date.now() - 700000, source: 'test' }), 'utf8');
    check('a stale request is dropped, not restarted',
      await waitFor(() => logText().indexOf('dropped a stale request') !== -1, 8000)
      && starts() === startsAfterReq2 && !fs.existsSync(requestFile));
    fs.writeFileSync(requestFile, JSON.stringify({ nonce: 'wrongport', port: 3999, at: Date.now(), source: 'test' }), 'utf8');
    check('a request for another port is dropped, not restarted',
      await waitFor(() => logText().indexOf('dropped a request for port 3999') !== -1, 8000)
      && starts() === startsAfterReq2 && !fs.existsSync(requestFile));
    // ---- a fresh (<15s) generation reports skipped, never fake-healthy ----
    fs.writeFileSync(path.join(daemonDir, '.dsh-web.started'), String(Date.now()), 'utf8');
    const beforeSkip = starts();
    fs.writeFileSync(requestFile, JSON.stringify({ nonce: 'skip1', port: PORT, at: Date.now(), source: 'test' }), 'utf8');
    fs.writeFileSync(statusFile, JSON.stringify({ nonce: 'skip1', phase: 'requested', at: new Date().toISOString(), port: PORT }), 'utf8');
    const skipped = await waitFor(() => {
      const st = readJson(statusFile);
      return !!st && st.nonce === 'skip1' && st.phase === 'skipped';
    }, 15000);
    check('a fresh (<15s) generation reports skipped, not healthy, and does not restart',
      skipped && starts() === beforeSkip && !fs.existsSync(requestFile),
      'status=' + JSON.stringify(readJson(statusFile)) + ' starts=' + beforeSkip + '->' + starts());
    check('the skipped outcome is logged honestly',
      await waitFor(() => logText().indexOf('a dsh web was launched less than 15s ago') !== -1, 5000));

    // ---- a nonce containing path separators is rejected, never renamed ----
    const beforeBad = starts();
    fs.writeFileSync(requestFile, JSON.stringify({ nonce: '../evil', port: PORT, at: Date.now(), source: 'test' }), 'utf8');
    fs.writeFileSync(statusFile, JSON.stringify({ nonce: '../evil', phase: 'requested', at: new Date().toISOString(), port: PORT }), 'utf8');
    check('an invalid nonce is rejected without restarting or escaping the state dir',
      await waitFor(() => logText().indexOf('invalid nonce') !== -1, 8000)
      && starts() === beforeBad && !fs.existsSync(requestFile)
      && !fs.existsSync(path.join(daemonDir, 'evil')) && !fs.existsSync(path.join(tmp, 'evil')));

    // ---- an aged request is NOT dropped while a live owner holds the lock --
    // pid reuse can keep a dead owner's lock "held" until its 120s TTL; a request
    // older than the old 90s TTL must survive and run once the lock is free.
    fs.writeFileSync(path.join(daemonDir, '.dsh-web.started'), String(Date.now() - 60000), 'utf8');
    await sleep(8000); // clear MIN_RESTART_GAP_MS since the last real launch
    const beforeHeld = starts();
    fs.writeFileSync(lockFile, String(Date.now()) + ':' + String(process.pid), 'utf8');
    fs.writeFileSync(requestFile, JSON.stringify({ nonce: 'held1', port: PORT, at: Date.now() - 90000, source: 'test' }), 'utf8');
    fs.writeFileSync(statusFile, JSON.stringify({ nonce: 'held1', phase: 'requested', at: new Date().toISOString(), port: PORT }), 'utf8');
    await sleep(2500);
    check('a 90s-old request is NOT dropped while a live owner holds the lock',
      fs.existsSync(requestFile) && starts() === beforeHeld,
      'request=' + fs.existsSync(requestFile) + ' starts=' + beforeHeld + '->' + starts());
    fs.unlinkSync(lockFile);
    const heldDone = await waitFor(() => /\[restart\] done: healthy .*nonce=held1/.test(logText()), 20000);
    check('after the lock is released the same request is consumed exactly once',
      heldDone && starts() === beforeHeld + 1 && !fs.existsSync(requestFile)
      && (readJson(statusFile) || {}).nonce === 'held1' && (readJson(statusFile) || {}).phase === 'healthy',
      'starts=' + beforeHeld + '->' + starts() + ' status=' + JSON.stringify(readJson(statusFile)));

  } finally {
    reap();
    if (portLock) { try { fs.unlinkSync(portLock); } catch (e) { /* gone */ } }
    try {
      execFileSync('/bin/bash', ['-c', 'chmod -R u+w ' + JSON.stringify(tmp) + ' 2>/dev/null; rm -rf ' + JSON.stringify(tmp)]);
    } catch (e) { /* best-effort */ }
  }

  console.log('');
  if (failures > 0) { console.error('restart-request tests FAILED (' + failures + ')'); process.exit(1); }
  console.log('restart-request tests passed (request consumed once, dead-owner lock reclaimed, TTL/port guards)');
})().catch((e) => { console.error('restart-request tests crashed: ' + (e && e.stack || e)); process.exit(1); });
