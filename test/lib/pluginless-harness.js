// test/lib/pluginless-harness.js — shared fixture for the pluginless-health tests
//
// WHY THIS FILE EXISTS
// ====================
// `test/pluginless-health.test.js` used to hold five observation windows (G, H,
// I, J, M — one per `runWindow(...)` call) plus two follow-ups on the give-up
// state (K, L) in ONE file, serial, 802 lines, 5m57s. Every window boots the
// real generated watchdog against a fake `dsh web` and then watches it for a
// full minute, so a single file could never use more than one core while the
// whole suite waited. The split moves each window into its own file; this module
// is everything they share, so the five files stay "move, don't rewrite".
//
// NO MUTABLE PER-RUN STATE LIVES HERE
// ===================================
// The temp HOME, the fake-dsh sandbox, the marker files and the port are created
// by createSandbox() and returned on that object — one sandbox per test file
// (i.e. per process). A module-level `tmp` / `port` here would be exactly the
// bug the split is meant to allow fixing later: two of these files running at
// the same time would share a HOME, a marker file or a port. Anything exported
// below is either a constant or a pure function; the checker counts failures on
// its own instance too.
//
// WHAT THE FAKE WEB MODELS (and why every path matters)
// =====================================================
// `/health` is registered BY THIS PLUGIN (ctx.webServer.register('/health')), so
// in a profile where the plugin is not active the port answers 404 forever. A
// /health 404 alone therefore proves NOTHING: liveness needs POSITIVE evidence
// from a CORE asset — GET /manifest.webmanifest is served by
// @deepseek-ai/dsh-host-frontend-static with no cookie (no plugin involved), and
// the core auth fence answers / with 401. So the fake web answers, per path:
//
//   /health                the plugin's own route        (404 pluginless / 401 fenced / 503 broken)
//   /manifest.webmanifest  CORE static asset, no cookie  (200 = dsh web alive / 404)
//   /                      core auth fence               (401 alive / 404 not dsh)
//   everything else        FAKE_OTHER                    (200 / 404)
//
// `start` is logged from the listen callback, so a logged start implies the port
// really answers. The per-path codes ride in the environment: doLaunch() hands
// process.env to the fake `dsh web`.
//
// Incident (2026-11-10): in a fresh, empty DSH_HOME the daemon restarted a
// perfectly alive `dsh web` forever and popped one browser tab per generation.
// The watchdog counted a /health 404 as "unhealthy", walked to FAIL_THRESHOLD,
// relaunched (= new generation = new token = one more tab), and status only ever
// said "still starting" / "unhealthy" — the real cause was invisible.
//
// The plugin is loaded in DYNAMIC SANDBOX mode (`new Function('ctx','harness',
// src)`), never `require('lib/index.js')`: the static path pulls
// @deepseek-ai/dsh-tools through the committed package-lock.json, whose
// `link: true` entry is machine-local and dangles in CI. Same loader as
// test/logs-command.test.js — the pluginless-health files must run with no
// node_modules at all.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

const { pickPort } = require('./port');

// Repo root, from test/lib/.
const ROOT = path.join(__dirname, '..', '..');

// The brief's window: long enough that "it stopped restarting" is a real
// statement and not "the next restart has not come around yet" (on the broken
// build the restart period is ~17s).
const OBSERVE_MS = 60000;
// A binding anchor (the give-up line, or the 2nd start) lands in <=20s, so this
// only ever times out on a build that behaves in neither direction.
//
// SCALING UNDER `--jobs` (test/run-suite.js). The anchor is a wall-clock wait
// for another process to write a log line — a real boot, a real restart tick.
// On an idle box that is <=20s. With several files in flight on one machine the
// same boot competes for CPU, and an anchor that was merely LATE then surfaces
// as `anchored=false`, i.e. a normal FAIL that reads exactly like a real
// regression. That is the one failure mode a suite must not manufacture, so the
// budget is scaled by the concurrency the runner exported to us:
//
//     factor = min(jobs, 3)      ANCHOR_WAIT_MS = 45000 * factor
//     jobs=1 -> 45s (unchanged)   jobs=2 -> 90s   jobs>=3 -> 135s
//
// Capped at x3 on purpose: this buys tolerance for a slow boot, it does not buy
// tolerance for a build that never boots. A build that behaves in NEITHER
// direction (the real bug this anchors) still fails, one minute later.
// `DSH_TEST_JOBS` is exported by the runner to every child, serial included, so
// `jobs=1` is a value, not an absence: serial behaviour stays byte-identical and
// a stale environment cannot smuggle a scaled wait into a plain run.
const JOBS = (() => {
  const n = Number(process.env.DSH_TEST_JOBS);
  if (!Number.isFinite(n)) return 1;
  return Math.min(8, Math.max(1, Math.floor(n)));
})();
const ANCHOR_SCALE = JOBS > 1 ? Math.min(JOBS, 3) : 1;
const ANCHOR_WAIT_BASE_MS = 45000;
const ANCHOR_WAIT_MS = ANCHOR_WAIT_BASE_MS * ANCHOR_SCALE;
// Preferred port (test/lib/port.js): 3094 when it is free, an ephemeral port when
// this machine already has something there (a leftover run, another suite).
// Hard-coding it made concurrent runs collide with EADDRINUSE. pickPort claims
// every handed-out port with an exclusive lock file, so each sandbox — and each
// of the five files, including two run at the same time — gets its OWN port.
const PORT_HINT = 3094;

const VERDICT_ALIVE_404 = 'alive but /health is 404';
const PLUGIN_NOT_ACTIVE = 'the dsh-daemon plugin is not active in the profile this daemon launches';

// The give-up line: it has to carry `/health is 404` AND `not restarting` on the
// SAME line. `not restarting` alone is not unique in this log (a pre-grace tick
// legitimately logs `dsh web still starting (Ns of Ns grace, PID …) — not
// restarting`), so both use cases (the G/J anchor and G2's assertion) look at
// the 404 line only.
const GIVE_UP_LINE_MATCH = (text) => String(text || '').split('\n')
  .some((l) => l.indexOf('/health is 404') >= 0 && l.indexOf('not restarting') >= 0);
// dsh builds with WebAuthPolicy (master after the 0.2.2-rc.3 tag) fence every
// registered route with auth 'required' by default,
// which turns our cookie-less /health probe into a 401. Restarting cannot change
// an auth policy either, so a 401 must reach the same "stop and explain" verdict
// as a 404 — this matcher is the anchor for that case (M).
const GIVE_UP_LINE_MATCH_401 = (text) => String(text || '').split('\n')
  .some((l) => l.indexOf('/health is 401') >= 0 && l.indexOf('not restarting') >= 0);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms) {
  const until = Date.now() + ms;
  for (;;) { if (fn()) return true; if (Date.now() > until) return false; await sleep(100); }
}
// Last few non-empty lines, for failure messages.
function brief(s, n = 6) {
  return String(s || '').trim().split('\n').filter(Boolean).slice(-n).join(' | ');
}
// A failed anchor under `--jobs` must SAY that its wait was scaled: otherwise a
// late boot on a loaded machine reads exactly like a real regression ("it never
// anchored"). Empty string when the wait was not scaled, so a serial failure's
// text is byte-identical to before this existed.
function anchorSuffix(anchored) {
  if (anchored || ANCHOR_SCALE === 1) return '';
  return '  anchor wait exceeded (' + Math.round(ANCHOR_WAIT_MS / 1000) + 's, scaled ×'
    + ANCHOR_SCALE + ' for jobs=' + JOBS + ')';
}
// The `Web server:` verdict lines of a status output. Both the "no `still
// starting`" and the "says the pluginless verdict" assertions have to look at
// THESE lines only: the plugin-side dsh_daemon_status also echoes the last
// watchdog log lines, and a legitimate pre-grace line ("dsh web still starting
// (4s of 8s grace, PID ...) — not restarting") is expected to stay there. The
// brief allows `still starting` anywhere in the output; only the verdict is
// constrained.
function verdictLines(text) {
  return String(text || '').split('\n').filter((l) => l.indexOf('Web server:') >= 0);
}
// The PID a status verdict names, or 0 when it names none.
function verdictPidFrom(text) {
  const line = verdictLines(text)[0] || '';
  const m = line.match(/\(PID (\d+)\)/);
  return m ? Number(m[1]) : 0;
}

// ---- checker ---------------------------------------------------------------
// `[ok]` / `[FAIL]` lines plus the failure count, which decides the file's exit
// code. A FACTORY, not module state: each test file (process) owns exactly one
// checker, so the five files cannot interfere with each other's verdict.
function createChecker() {
  const state = { failures: 0 };
  return {
    get failures() { return state.failures; },
    check(name, cond, extra) {
      if (cond) { console.log('  [ok]   ' + name); return; }
      state.failures += 1;
      console.log('  [FAIL] ' + name + (extra === undefined ? '' : '  -> ' + extra));
    },
    // For the IIFE's catch: an exception is a failure of THIS file, printed in
    // the same shape so one grep finds every failure.
    unexpected(e) {
      state.failures += 1;
      console.log('  [FAIL] unexpected error: '
        + (e && e.stack ? e.stack.split('\n').slice(0, 6).join(' | ') : String(e)));
    },
  };
}

function makeCtx(registered) {
  const shell = {
    resolve(request) { return Object.assign({}, request, { workdir: process.cwd(), timeoutMs: request.timeoutMs || 30000 }); },
    async run(spec) {
      let stdout = '', stderr = '', exitCode = 0;
      try {
        stdout = execFileSync('/bin/bash', ['-c', spec.command], { encoding: 'utf8', timeout: spec.timeoutMs || 30000, stdio: ['ignore', 'pipe', 'pipe'] });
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
  const ctx = {
    shell,
    fs: fsMock,
    timer: { timeout: (ms) => sleep(ms), interval(fn, ms) { const id = setInterval(fn, ms); return () => clearInterval(id); } },
    webServer: { port: 3080, register() { return () => {}; } },
    agents: { list: () => [] },
    jobs: { list: () => [] },
    sandboxPolicy: { resolve: (r) => ({ mode: (r && r.mode) || 'danger-full-access', workspaceRoot: process.cwd() }) },
    tools: { register(def) { registered.push(def); return () => {}; } },
    get(name) { return ctx[name]; },
    on() { return () => {}; },
    effect(fn) { const r = fn(); return typeof r === 'function' ? r : () => {}; },
    provide() { return () => {}; },
    timeout: (ms) => sleep(ms),
  };
  return ctx;
}

// ---- process helpers -------------------------------------------------------
function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return false; } }
// Every scraped PID is checked against its command line before it is signalled:
// `watchdogPids()` comes out of a log file, and a recycled PID must never be
// killed.
function psCommand(pid) {
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'command='],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    return String(out || '');
  } catch (e) { return ''; }
}
async function killPids(sb, candidates, budgetMs = 15000) {
  const until = Date.now() + budgetMs;
  for (;;) {
    let lived = false;
    for (const pid of candidates()) {
      if (!pid || !alive(pid) || !sb.isOurProcess(pid)) continue;
      lived = true;
      try { process.kill(pid, 'SIGKILL'); } catch (e) { /* gone */ }
    }
    if (!lived) break;
    if (Date.now() > until) break;
    await sleep(100);
  }
}
async function reap(child, budgetMs = 5000) {
  if (!child) return;
  try { child.kill('SIGKILL'); } catch (e) { /* gone */ }
  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve(); };
    const timer = setTimeout(finish, budgetMs);
    child.once('exit', finish);
    if (child.exitCode !== null) finish();
  });
}

// ---- sandbox ---------------------------------------------------------------
// ONE SANDBOX PER PROCESS, enforced below.
//
// prepare() writes HOME / DSH_HOME / PATH / FAKE_WEB_MARKER into process.env,
// because every child the sandbox spawns (generated watchdog, fake `dsh web`,
// one-shot --status/--restart CLI) inherits the environment rather than getting
// an explicit one. That makes the ISOLATION PER PROCESS, not per object: a
// second createSandbox() in the same process would silently re-point the
// environment of everything spawned afterwards, and the two sandboxes would
// then share whichever fake web answered last. Which is exactly why the five
// pluginless-health windows are five PROCESSES.
//
// Consequence for whoever parallelises the suite (PR B): fan out with child
// processes, never worker_threads and never in-process imports of two test
// files — those share process.env and would defeat this isolation.
let sandboxCreated = false;

// Per-file fixture: temp HOME, fake `dsh` package, fake browser openers, marker
// files, and the helpers that read them. Everything mutable hangs off the
// returned object; nothing here is shared between files or processes.
function createSandbox() {
  if (sandboxCreated) {
    throw new Error('test/lib/pluginless-harness.js: one sandbox per process. '
      + 'prepare() points HOME/DSH_HOME/PATH/FAKE_WEB_MARKER at the sandbox for every child it spawns, '
      + 'so a second sandbox would silently re-point this process\'s children at it. '
      + 'Run each window in its own process (see the header: PR B must use child processes, not worker_threads).');
  }
  sandboxCreated = true;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daemon-pluginless-'));
  const home = path.join(tmp, 'home');
  const dshHome = path.join(home, '.dsh');
  const daemonDir = path.join(dshHome, 'daemon');
  const logDir = path.join(daemonDir, 'logs');
  const watchdogJs = path.join(daemonDir, 'watchdog.js');
  const watchdogLog = path.join(logDir, 'watchdog.log');
  const webMarker = path.join(tmp, 'fake-web.events');
  const openMarker = path.join(tmp, 'browser-opens.log');
  const pluginlessState = path.join(daemonDir, '.daemon-pluginless');

  const sb = {
    tmp, home, dshHome, daemonDir, logDir,
    watchdogJs, watchdogLog, webMarker, openMarker, pluginlessState,
    // Both are per-sandbox: `port` is only set by prepare(), and `resident` is
    // the watchdog this sandbox currently supervises (null between windows).
    // The hint is the old hard-coded 3094; pickPort() falls back to an ephemeral
    // port when this machine already uses it, and its lock file makes the
    // hand-out exclusive across processes, so two files running at the same
    // time get two different ports (measured: 3094 and 64600).
    portHint: PORT_HINT,
    port: 0,
    resident: null,
    fakeDir: path.join(tmp, 'fake-dsh'),
  };

  sb.daemonFile = (name) => path.join(daemonDir, name);
  sb.readDaemon = (name) => { try { return fs.readFileSync(sb.daemonFile(name), 'utf8'); } catch (e) { return ''; } };
  sb.pidFromFile = (name) => Number(sb.readDaemon(name).trim()) || 0;
  sb.webEvents = () => {
    try { return fs.readFileSync(webMarker, 'utf8').trim().split('\n').filter(Boolean); } catch (e) { return []; }
  };
  sb.starts = () => sb.webEvents().filter((l) => l.startsWith('start '));
  sb.opens = () => {
    try { return fs.readFileSync(openMarker, 'utf8').trim().split('\n').filter(Boolean); } catch (e) { return []; }
  };
  sb.logText = () => { try { return fs.readFileSync(watchdogLog, 'utf8'); } catch (e) { return ''; } };
  // Last few log lines, for the evidence block a failing file prints.
  sb.logTail = (n) => String(sb.logText() || '<empty>').trim().split('\n').slice(-(n === undefined ? 16 : n)).join('\n');
  sb.watchdogPids = () => {
    const out = [];
    const re = /watchdog started \(PID (\d+)/g;
    const text = sb.logText();
    for (let m = re.exec(text); m; m = re.exec(text)) out.push(Number(m[1]));
    return out;
  };
  sb.readPluginless = () => {
    try { return JSON.parse(fs.readFileSync(pluginlessState, 'utf8')); } catch (e) { return null; }
  };
  sb.isOurProcess = (pid) => {
    const cmd = psCommand(pid);
    return cmd !== '' && cmd.indexOf(tmp) !== -1;
  };

  // Teardown order is part of the contract these tests exist for: a surviving
  // nohup watchdog keeps relaunching the web, and one generation = one more tab.
  // Watchdogs first, then the fake web, the sandbox directory last.
  sb.watchdogCandidates = () => {
    const out = sb.watchdogPids().slice();
    const tracked = sb.pidFromFile('.dsh-watchdog.pid');
    if (tracked) out.push(tracked);
    return out;
  };
  sb.webCandidates = () => {
    const out = [];
    const tracked = sb.pidFromFile('.dsh-web.pid');
    if (tracked) out.push(tracked);
    for (const line of sb.webEvents()) out.push(Number(line.split(/\s+/)[1]));
    return out;
  };
  sb.killWatchdogs = async () => {
    await killPids(sb, sb.watchdogCandidates);
    try { fs.unlinkSync(sb.daemonFile('.dsh-watchdog.pid')); } catch (e) { /* absent */ }
  };
  sb.killWebs = async () => {
    await killPids(sb, sb.webCandidates);
    for (const file of ['.dsh-web.pid', '.dsh-web.started']) {
      try { fs.unlinkSync(sb.daemonFile(file)); } catch (e) { /* absent */ }
    }
  };
  sb.reapResident = async () => { await reap(sb.resident); sb.resident = null; };

  // Spawn the generated watchdog as the resident supervisor for one case. The
  // case's per-path status codes ride along in the environment: doLaunch() hands
  // process.env to the fake `dsh web`.
  sb.startResident = () => {
    const child = spawn(process.execPath, [watchdogJs], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.streamed = '';
    child.stdout.on('data', (d) => { child.streamed += d; });
    child.stderr.on('data', (d) => { child.streamed += d; });
    return child;
  };

  // Run the generated watchdog in a one-shot CLI mode, as the `dsh-daemon`
  // wrapper does: `node watchdog.js --status`.
  sb.runCli = (args, capMs) => new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [watchdogJs].concat(args), {
      env: process.env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '', timedOut = false;
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch (e) { /* gone */ } }, capMs);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, out, err, timedOut, ms: Date.now() - t0 });
    });
  });

  // Probe one path on the fake web. Returns the HTTP status, or 0 when nothing
  // answered (which also distinguishes "listening but 404" from "port dead").
  sb.probeStatus = async (p) => {
    try {
      const res = await fetch('http://127.0.0.1:' + sb.port + p, { signal: AbortSignal.timeout(5000) });
      return res.status;
    } catch (e) { return 0; }
  };

  // ---- fake `dsh` package + fake browser openers ---------------------------
  const fakeDir = sb.fakeDir;
  const fakeBin = path.join(fakeDir, 'lib', 'bin.js');
  fs.mkdirSync(path.dirname(fakeBin), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(fakeDir, 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.1' })); // token-auth capable
  fs.writeFileSync(fakeBin, [
    "#!/usr/bin/env node",
    "'use strict';",
    "const FS = require('node:fs');",
    "const HTTP = require('node:http');",
    "const args = process.argv.slice(2);",
    "if (args[0] !== 'web') process.exit(0);",
    "const port = Number(args[args.indexOf('--port') + 1]);",
    "const num = (k, d) => { const v = Number(process.env[k]); return Number.isFinite(v) && v > 0 ? v : d; };",
    "const healthCode = num('FAKE_HEALTH', 404);",
    "const manifestCode = num('FAKE_MANIFEST', 200);",
    "const rootCode = num('FAKE_ROOT', 401);",
    "const otherCode = num('FAKE_OTHER', 200);",
    "const log = (ev) => { try { FS.appendFileSync(process.env.FAKE_WEB_MARKER, ev + ' ' + process.pid + '\\n'); } catch (e) {} };",
    "const token = 'tok_' + process.pid + '_' + Math.random().toString(36).slice(2, 12);",
    "const server = HTTP.createServer((req, res) => {",
    "  if (req.url === '/health') { res.writeHead(healthCode, { 'content-type': 'application/json' }); res.end('{\"ok\":false,\"code\":' + healthCode + '}'); return; }",
    "  if (req.url === '/manifest.webmanifest') { res.writeHead(manifestCode, { 'content-type': 'application/manifest+json' }); res.end('{\"name\":\"DeepSeek Harness\"}'); return; }",
    "  if (req.url === '/' || req.url === '/index.html') { res.writeHead(rootCode, { 'content-type': 'text/plain' }); res.end(rootCode === 401 ? 'Unauthorized' : 'x'); return; }",
    "  res.writeHead(otherCode); res.end('ok');",
    "});",
    "server.listen(port, '127.0.0.1', () => {",
    "  log('start');",
    "  setTimeout(() => { console.log('dsh web: http://127.0.0.1:' + port + '/?token=' + token); }, Number(process.env.FAKE_TOKEN_DELAY_MS || 3000));",
    "});",
    "process.on('SIGTERM', () => { log('sigterm'); process.exit(0); });",
  ].join('\n') + '\n');
  fs.chmodSync(fakeBin, 0o755);
  fs.symlinkSync(fakeBin, path.join(tmp, 'bin', 'dsh'));
  // Fake browser opener: openBrowser() spawns `open` on darwin and `xdg-open` on
  // linux, so BOTH names must be shadowed inside tmp/bin. Faking only `open` made
  // every open-count assertion vacuous on linux CI — the positive one went red
  // and the negative ones passed for the wrong reason (v0.1.30 publish attempt).
  const openerScript = '#!/bin/sh\necho "$*" >> ' + JSON.stringify(openMarker) + '\n';
  for (const name of ['open', 'xdg-open']) {
    const p = path.join(tmp, 'bin', name);
    fs.writeFileSync(p, openerScript);
    fs.chmodSync(p, 0o755);
  }

  // ---- lifecycle ----------------------------------------------------------
  // Claim this file's port and aim the whole child tree at the temp HOME. Every
  // spawned watchdog / fake web / one-shot CLI inherits process.env, so this is
  // the single place the sandbox is wired.
  sb.prepare = async () => {
    sb.port = await pickPort(sb.portHint);
    Object.assign(process.env, {
      HOME: home, DSH_HOME: dshHome,
      DSH_DAEMON_NO_SYSTEM: '1', DSH_DAEMON_AUTOREGEN: '0',
      DSH_DAEMON_CLI_DIR: path.join(tmp, 'bin'),
      DSH_DAEMON_AUTO_UPDATE: '0',
      // Baked into the generated watchdog (envVal() at install time).
      DSH_DAEMON_HEALTH_INTERVAL: '1s',
      DSH_DAEMON_STARTUP_GRACE: '8s',
      FAKE_WEB_MARKER: webMarker,
      PATH: path.join(tmp, 'bin') + path.delimiter + process.env.PATH,
    });
    // A headless/SSH environment would silently skip openBrowser and make the
    // tab-count assertion meaningless.
    delete process.env.SSH_CONNECTION;
    delete process.env.SSH_TTY;
    delete process.env.DSH_DAEMON_OPEN_BROWSER;
    delete process.env.DSH_WEB_PORT;
    fs.mkdirSync(home, { recursive: true });
    return sb.port;
  };

  // Dynamic sandbox loading — see the header. Anything wired into test:ci (the
  // publish gate) must not depend on @deepseek-ai/dsh-tools.
  sb.loadPlugin = () => {
    const registered = [];
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'index.js'), 'utf8');
    const mockHarness = {
      defineTool(def) {
        if (!def || typeof def.execute !== 'function') throw new Error('bad tool def');
        if (!def.output || typeof def.output.render !== 'function') throw new Error('bad output');
        return def;
      },
      registerTool(ctx2, def) { registered.push(def); return () => {}; },
    };
    const pluginCtx = makeCtx(registered);
    const plugin = new Function('ctx', 'harness', src)(pluginCtx, mockHarness);
    return { registered, pluginCtx, plugin };
  };

  // The whole prologue every file needs: wire the sandbox, load the plugin,
  // install (which generates the REAL watchdog and launches generation 1), and
  // leave no supervisor of the install's own behind — two watchdogs would race
  // launches and pollute the window's start counts. The assertions about this
  // prologue live in ONE file (see pluginless-health-giveup-404.test.js) so the
  // suite's check set does not multiply by five.
  sb.boot = async () => {
    await sb.prepare();
    const loaded = sb.loadPlugin();
    await loaded.plugin.apply(loaded.pluginCtx);
    const install = loaded.registered.find((t) => t.name === 'dsh_daemon_install');
    const statusTool = loaded.registered.find((t) => t.name === 'dsh_daemon_status');
    const installOut = install ? await install.execute({ port: sb.port }, {}) : null;
    const baselineStarted = install ? await waitFor(() => sb.starts().length >= 1, 30000) : false;
    // From here every generation is launched by the watchdog the test spawns,
    // so each window owns its start count. The install-spawned supervisor must
    // go first — two watchdogs would race launches and pollute the counts.
    await sb.killWatchdogs();
    await sb.killWebs();
    return {
      registered: loaded.registered, install, statusTool,
      plugin: loaded.plugin, installOut, baselineStarted,
    };
  };

  // Teardown: watchdog -> web -> directory (same order and reasons as above).
  // Only ever the private mkdtemp sandbox — never a real ~/.dsh.
  // NOTE: this REMOVES the sandbox, including watchdog.log. Read anything you
  // want to report with captureEvidence() BEFORE calling it, or a failing file
  // prints an empty evidence block.
  sb.dispose = async () => {
    await sb.reapResident();
    await sb.killWatchdogs();
    await sb.killWebs();
    if (tmp.indexOf(os.tmpdir()) === 0 && tmp.indexOf('dsh-daemon-pluginless-') !== -1) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }
  };

  return sb;
}

// ---- failure evidence ------------------------------------------------------
// The one place a failing file's on-disk evidence is captured, so the ORDER
// cannot drift per file: read first, dispose second. PR #20 review: the five
// files used to read the tail AFTER dispose(), which had already rm -rf'd the
// sandbox, so every red run printed `<empty>` and the only on-disk log was gone.
// `failures` is the caller's counter; no evidence is collected on a green run.
function captureEvidence(sb, failures) {
  if (!failures) return '';
  return sb.logTail(16);
}

// ---- one observation window ------------------------------------------------
// Kill leftovers, pick the case's per-path codes, spawn the resident watchdog,
// prove the fixture answers what the case claims, wait for the case's BINDING
// POSITIVE SIGNAL, then run the whole window out and report the deltas. Every
// negative assertion downstream is anchored on `anchored` being true, never on
// a bare sleep.
async function runWindow(sb, label, codes, anchorFn) {
  await sb.reapResident();
  await sb.killWatchdogs();
  await sb.killWebs();
  // Each window asks whether IT produces the give-up state, so start clean
  // instead of inheriting any previous verdict file.
  try { fs.unlinkSync(sb.pluginlessState); } catch (e) { /* absent */ }
  Object.assign(process.env, codes);
  const t0 = Date.now();
  const base = { starts: sb.starts().length, opens: sb.opens().length, log: sb.logText().length };
  sb.resident = sb.startResident();
  const up = await waitFor(() => sb.starts().length > base.starts, 20000);
  const probed = {
    '/health': await sb.probeStatus('/health'),
    '/manifest.webmanifest': await sb.probeStatus('/manifest.webmanifest'),
    '/': await sb.probeStatus('/'),
  };
  const anchored = await waitFor(() => anchorFn(base), ANCHOR_WAIT_MS);
  const startsAtAnchor = sb.starts().length;
  // Run the window out: "stopped restarting" must mean stopped, not "the next
  // restart has not come around yet".
  await waitFor(() => Date.now() - t0 >= OBSERVE_MS, OBSERVE_MS + 20000);
  const delta = sb.logText().slice(base.log);
  return {
    label, up, probed, anchored, startsAtAnchor, delta,
    starts: sb.starts().length - base.starts,
    opens: sb.opens().length - base.opens,
    state: sb.readPluginless(),
    stateExists: fs.existsSync(sb.pluginlessState),
    allStarts: sb.starts().length,
  };
}

// Bring the sandbox to the give-up end state (give-up state on disk, the fake web
// still alive) without a full 60s window: K and L are about the status text and
// about the NEXT watchdog's startup decision, not about long-run stability (G and
// J cover that). The give-up line is the anchor, so nothing here bets on a sleep.
async function establishPluginless(sb) {
  await sb.reapResident();
  await sb.killWatchdogs();
  await sb.killWebs();
  try { fs.unlinkSync(sb.pluginlessState); } catch (e) { /* absent */ }
  Object.assign(process.env, { FAKE_MANIFEST: '200', FAKE_ROOT: '401', FAKE_HEALTH: '404', FAKE_OTHER: '200' });
  const base = { starts: sb.starts().length, opens: sb.opens().length, log: sb.logText().length };
  sb.resident = sb.startResident();
  const up = await waitFor(() => sb.starts().length > base.starts, 20000);
  const anchored = await waitFor(() => GIVE_UP_LINE_MATCH(sb.logText().slice(base.log)), ANCHOR_WAIT_MS);
  return { up, anchored, state: sb.readPluginless(), base };
}

// Only what the five test files actually use: the fixture factory, the window
// runner, the anchors and the small text helpers. Everything else (the port
// hint, the observation window, the mock ctx, ...) is an implementation detail
// of this module and stays private.
module.exports = {
  ANCHOR_WAIT_MS,
  ANCHOR_SCALE,
  ANCHOR_WAIT_BASE_MS,
  PLUGIN_NOT_ACTIVE,
  VERDICT_ALIVE_404,
  GIVE_UP_LINE_MATCH,
  GIVE_UP_LINE_MATCH_401,
  anchorSuffix,
  brief,
  captureEvidence,
  createChecker,
  createSandbox,
  establishPluginless,
  runWindow,
  verdictLines,
  verdictPidFrom,
  waitFor,
};
