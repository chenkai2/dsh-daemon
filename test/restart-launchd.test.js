// macOS GUI restart must be owned by launchd, not by the web process.
//
// issue: the Web GUI's restart press spawned the watchdog with CP.spawn() FROM
// the web process. On macOS the restarted web then inherits TCC (Full Disk
// Access / Automation) responsibility from its old parent, so the freshly
// restarted GUI came up with the wrong responsibility identity — while the
// terminal chain (Terminal -> CLI -> new web) was fine. The fix has launchd own
// the restart: launchctl submit -l com.deepseek-ai.dsh-restart-<nonce> --
// <node> <watchdog.js> --restart --from-request --nonce=<nonce>, with the
// existing native/shell ladder kept as the fallback and the request file kept
// as the backstop.
//
// WHAT THIS FILE PINS (the launchd restart contract, sections 1-6)
//   1. darwin + a working launchctl  -> spawn.mode === 'launchd:submit', and the
//      fake launchctl really received an ARGV ARRAY (never a shell string).
//   2. launchctl exits non-zero      -> honest fallback to native, with BOTH the
//      failed launchd attempt and the native attempt recorded, plus a
//      'falling back' line in watchdog.log.
//   3. an illegal nonce              -> rejected before it can enter argv; the
//      fake launchctl is never called; the native fallback still runs.
//   4. DSH_DAEMON_NO_SYSTEM=1        -> the launchd branch is skipped entirely.
//   5. DSH_DAEMON_TEST_NO_LAUNCHCTL=1 -> launchctl unavailable falls back, and
//      watchdog.log says why.
//   6. TEST_SPAWN_LOG without TEST_LAUNCHCTL -> the submit is SIMULATED
//      (simulated:true), so a test-log-only run never touches real launchctl.
//   7. source guard: spawnSync + argv array, no shell:true IN EXECUTABLE CODE
//      (comments are stripped first, and the stripper is self-tested), the label
//      prefix, the nonce regex and the three test seams.
//   8. the stale-label sweep removes a pid-less job older than 10 minutes and
//      NOTHING else (not a running job, not a fresh one, not a foreign label).
//   9. the submit spawn shape: cwd for launchctl itself (a launchd JOB always
//      starts in /, so this does not set the watchdog's cwd) and -o/-e = watchdog.log.
//  10. non-darwin (e.g. Linux) skips the branch silently, proven through a
//      SECOND plugin instance so a closure-cached platform cannot pass.
//  11. round-2 P0-1a: a submit that registered NOTHING (launchctl exit 0 is not
//      proof) falls back to native, recorded as launchd:unregistered.
//  12. round-2 P0-1b: registered but no PID within ~1.2s -> launchd:submit with
//      unverified:true and NO native fallback (two watchdogs must not race).
//  13. round-2 P0-1c: registered with a PID -> launchd:submit without unverified.
//  14. round-2 P0-2 preemption: a request the resident watchdog already consumed
//      -> resident-watchdog, no submit and no fallback.
//  15. round-2 P0-2 superseded: a record owned by a NEWER nonce -> launchd:
//      superseded, no submit and no fallback.
//  16. round-1 CR P1-1: a probe that TIMES OUT is UNKNOWN, not absent -> it must
//      be launchd:submit + unverified, never a native fallback.
//  17. a listed job that still carries an OLD nonce (repeat submit is a no-op)
//      is retried once, then honestly reported as launchd:unregistered; the
//      fallback names the path it came from (spawn.attempted).
//  18. a PID that only appears on the SECOND probe is still a verified submit.
//  19. every terminal phase of OUR nonce (healthy/settled/failed/skipped), and a
//      request file that is already gone, mean the resident watchdog owns the
//      restart: resident-watchdog, no submit, no native.
//  20. an armed request that belongs to ANOTHER nonce -> launchd:superseded.
//
// ISOLATION / SAFETY
//   * The plugin runs IN-PROCESS against a temp HOME/DSH_HOME with a mocked ctx
//     (same shapes as test/restart-entry.test.js).
//   * This file NEVER touches the host's launchd, never binds a port and never
//     spawns a real watchdog: launchctl is always either the test's own fake
//     script or a seam that says 'unavailable'. The mocked ctx.shell answers
//     every command mentioning launchctl with failure, so even a bug in the
//     plugin cannot reach the real binary from here.
//   * DSH_DAEMON_TEST_PLATFORM=darwin makes the darwin branch runnable on the
//     Linux CI runners too.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daemon-launchd-'));
const home = path.join(tmp, 'home');
const dshHome = path.join(home, '.dsh');
const daemonDir = path.join(dshHome, 'daemon');
const logDir = path.join(daemonDir, 'logs');
const watchdogJs = path.join(daemonDir, 'watchdog.js');
const watchdogLog = path.join(logDir, 'watchdog.log');
const portFile = path.join(daemonDir, '.daemon-port');
const webPidFile = path.join(daemonDir, '.dsh-web.pid');
const watchdogPidFile = path.join(daemonDir, '.dsh-watchdog.pid');
const requestFile = path.join(daemonDir, '.daemon-restart.request');
const statusFile = path.join(daemonDir, '.daemon-restart.status');
const lockFile = path.join(daemonDir, '.daemon-restart.lock');
const statusLockFile = path.join(daemonDir, '.daemon-restart.status.lock');
const spawnFile = path.join(daemonDir, '.daemon-restart.spawn');
const spawnLog = path.join(tmp, 'spawn.log');
// One file per invocation: no newline format to agree on with the fake.
const fakeDir = path.join(tmp, 'launchctl-calls');
// Per-call probe state (a counter), kept OUT of fakeDir because fakeCalls()
// JSON-parses every file in there.
const fakeStateDir = path.join(tmp, 'launchctl-state');
// Never 3080: this file must be runnable beside the running GUI.
const PORT = 3191;

let failures = 0;
function check(name, cond, extra) {
  if (cond) { console.log('  [ok]   ' + name); return; }
  failures += 1;
  console.log('  [FAIL] ' + name + (extra === undefined ? '' : '  -> ' + extra));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms) {
  const until = Date.now() + ms;
  for (;;) { if (fn()) return true; if (Date.now() > until) return false; await sleep(50); }
}

// ---- fake launchctl --------------------------------------------------------
// A REAL executable, because the implementation is required to call it through
// spawnSync (that is what "argv array, no shell" means). It records every
// invocation and exits with the code the case needs. Absolute node shebang, so
// the fake needs no PATH (Linux CI).
//
// `listOutput` (optional) makes the fake answer `launchctl list` with that
// table and exit 0 — the stale-label sweep parses exactly this. `remove` always
// exits 0: a missing job is an error launchd itself ignores.
// spec:
//   submitExit  exit code for `submit` (default 0)
//   listAll     stdout for a bare `launchctl list` (the stale-label sweep; null = none)
//   verify      how `launchctl list <label>` answers the post-submit registration
//               probe. 'running' (default: registered, with a PID), 'no-pid'
//               (registered, not started yet), 'absent' (no such job -> exit 113
//               plus the launchd "Could not find service" note on stderr, like
//               the real launchctl), 'slow' (blocks past the caller 2s
//               probe budget -> UNKNOWN, which the caller must report as
//               unverified), 'stale-nonce' (registered, but ProgramArguments
//               still names an OLD nonce — the "repeat submit is a no-op" shape)
//               or 'pid-second' (no PID on the first probe, a PID from the
//               second on).
//   slowMs      how long 'slow' blocks (default 3000, i.e. beyond the 2s budget)
//   remove      always exits 0 (a missing job is an error launchd itself ignores)
function writeFakeLaunchctl(name, spec) {
  const opts = spec || {};
  const submitExit = opts.submitExit === undefined ? 0 : opts.submitExit;
  const listAll = opts.listAll === undefined ? null : String(opts.listAll);
  const verify = opts.verify || 'running';
  const slowMs = opts.slowMs === undefined ? 3000 : opts.slowMs;
  const src = [
    '#!' + process.execPath,
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const DIR = ' + JSON.stringify(fakeDir) + ';',
    'const STATE = ' + JSON.stringify(fakeStateDir) + ';',
    'const SUBMIT_EXIT = ' + String(submitExit) + ';',
    'const LIST_ALL = ' + JSON.stringify(listAll) + ';',
    'const VERIFY = ' + JSON.stringify(verify) + ';',
    'const SLOW_MS = ' + String(slowMs) + ';',
    'const PREFIX = ' + JSON.stringify('com.deepseek-ai.dsh-restart-') + ';',
    'const args = process.argv.slice(2);',
    'const verb = String(args[0] || "");',
    'const label = String(args[1] || "");',
    'try {',
    '  const entry = path.join(DIR, String(Date.now()) + "-" + String(process.pid) + "-" + String(Math.random()).slice(2) + ".json");',
    '  fs.writeFileSync(entry, JSON.stringify({',
    '    at: new Date().toISOString(),',
    '    argv: args,',
    '    cwd: process.cwd(),',
    '    exitCode: SUBMIT_EXIT,',
    '  }));',
    '} catch (e) { /* the recorder must never change the verdict */ }',
    '// launchctl list <label>: the round-2 registration probe. A real launchd',
    '// prints a small plist dictionary, exit 1 when the job does not exist, and',
    '// only shows "PID" once the job is actually running.',
    'if (verb === "list" && label) {',
    '  // Per-call probe counter: some shapes differ only on the SECOND call',
    '  // (a PID one poll later, or a no-op submit that keeps the OLD nonce).',
    '  const cf = path.join(STATE, "verify-count");',
    '  let callNo = 0;',
    '  try { callNo = Number(fs.readFileSync(cf, "utf8")) || 0; } catch (e) { callNo = 0; }',
    '  callNo += 1;',
    '  try { fs.writeFileSync(cf, String(callNo)); } catch (e) { /* counter is best-effort */ }',
    '  // Real launchd: for a job that does not exist, launchctl list <label>',
    '  // prints this note on STDERR and exits 113 (not 1). Only a NUMERIC status',
    '  // is authoritative; anything else is UNKNOWN.',
    '  if (VERIFY === "absent") { process.stderr.write("Could not find service " + label + " in domain for user gui: 501\\n"); process.exit(113); }',
    '  if (VERIFY === "slow") {',
    '    // Blocks well past the caller probe budget, so the caller must treat the',
    '    // answer as UNKNOWN (unverified) rather than as "not registered".',
    '    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SLOW_MS); } catch (e) { /* fall through */ }',
    '  }',
    '  const realNonce = label.indexOf(PREFIX) === 0 ? label.slice(PREFIX.length) : label;',
    '  // A PREVIOUS request nonce: a different timestamp, so it neither equals',
    '  // nor PREFIX-MATCHES the nonce submitted just now (a suffix like current',
    '  // nonce + "-old" would still satisfy a substring probe).',
    '  const staleNonce = String(Date.now() - 3600000) + "-oldjob";',
    '  const nonce = VERIFY === "stale-nonce" ? staleNonce : realNonce;',
    '  const q = String.fromCharCode(34);',
    '  const NL = String.fromCharCode(10);',
    "  const rows = ['{'];",
    "  rows.push('  ' + q + 'Label' + q + ' = ' + q + label + q + ';');",
    "  rows.push('  ' + q + 'ProgramArguments' + q + ' = (');",
    "  rows.push('    ' + q + '/usr/bin/node' + q + ',');",
    "  rows.push('    ' + q + '/daemon/watchdog.js' + q + ',');",
    "  rows.push('    ' + q + '--restart' + q + ',');",
    "  rows.push('    ' + q + '--from-request' + q + ',');",
    "  rows.push('    ' + q + '--nonce=' + nonce + q);",
    "  rows.push('  );');",
    "  const showPid = VERIFY === 'running' || (VERIFY === 'pid-second' && callNo >= 2);",
    "  if (showPid) rows.push('  ' + q + 'PID' + q + ' = 4242;');",
    "  rows.push('};');",
    '  process.stdout.write(rows.join(NL) + NL);',
    '  process.exit(0);',
    '}',
    'if (verb === "list") {',
    '  if (LIST_ALL !== null) { process.stdout.write(LIST_ALL); process.exit(0); }',
    '  process.exit(SUBMIT_EXIT);',
    '}',
    'if (verb === "remove") process.exit(0);',
    'process.exit(SUBMIT_EXIT);',
    '',
  ].join('\n');
  const file = path.join(tmp, name);
  fs.writeFileSync(file, src, 'utf8');
  fs.chmodSync(file, 0o755);
  return file;
}
const fakeOk = writeFakeLaunchctl('fake-launchctl-ok', { submitExit: 0 });
const fakeFail = writeFakeLaunchctl('fake-launchctl-fail', { submitExit: 1 });
// round-2 P0-1 shapes for the post-submit registration probe
const fakeAbsent = writeFakeLaunchctl('fake-launchctl-absent', { submitExit: 0, verify: 'absent' });
const fakeNoPid = writeFakeLaunchctl('fake-launchctl-no-pid', { submitExit: 0, verify: 'no-pid' });
// CR round-1 shapes: a probe that times out (unknown, NOT "not registered"), a
// job whose ProgramArguments still name an OLD nonce (repeat submit = no-op),
// and a PID that only shows up on the second probe.
const fakeSlow = writeFakeLaunchctl('fake-launchctl-slow', { submitExit: 0, verify: 'slow', slowMs: 3000 });
const fakeStaleNonce = writeFakeLaunchctl('fake-launchctl-stale-nonce', { submitExit: 0, verify: 'stale-nonce' });
const fakePidSecond = writeFakeLaunchctl('fake-launchctl-pid-second', { submitExit: 0, verify: 'pid-second' });

function fakeCalls() {
  let names = [];
  try { names = fs.readdirSync(fakeDir); } catch (e) { return []; }
  const out = [];
  for (const name of names.sort()) {
    try { out.push(JSON.parse(fs.readFileSync(path.join(fakeDir, name), 'utf8'))); }
    catch (e) { /* a half-written record must not hide the others */ }
  }
  return out;
}
function clearFake() {
  try { fs.rmSync(fakeDir, { recursive: true, force: true }); } catch (e) { /* absent */ }
  fs.mkdirSync(fakeDir, { recursive: true });
  try { fs.rmSync(fakeStateDir, { recursive: true, force: true }); } catch (e) { /* absent */ }
  fs.mkdirSync(fakeStateDir, { recursive: true });
}
function callsOf(verb) { return fakeCalls().filter((c) => Array.isArray(c.argv) && c.argv[0] === verb); }
function callVerbs() { return fakeCalls().map((c) => (Array.isArray(c.argv) ? String(c.argv[0]) : '')); }
function submits() { return callsOf('submit'); }

// ---- mocked host (same shapes as test/restart-entry.test.js) ---------------
// Every command mentioning launchctl is answered by the MOCK with a failure,
// including the availability probe. That is the hard guarantee this file can
// never reach the host's real launchd, whatever the plugin does.
const shellLaunchctl = [];
function makeCtx(routes, tools) {
  const shell = {
    resolve(request) { return Object.assign({}, request, { workdir: process.cwd(), timeoutMs: request.timeoutMs || 30000 }); },
    async run(spec) {
      const command = String(spec.command);
      if (command.indexOf('launchctl') !== -1) {
        shellLaunchctl.push(command);
        return { exitCode: 1, stdout: { text: '', truncated: false }, stderr: { text: '', truncated: false } };
      }
      // Launcher-ladder probes (python3/perl/setsid): let tests decide tool
      // availability without depending on the host's PATH.
      if (command.indexOf('command -v ') === 0 && command.slice(-12) === ' 2>/dev/null') {
        const tool = command.slice(11, -12).trim();
        const key = tool.replace(/[0-9]+/g, '').toUpperCase();
        const no = process.env['DSH_DAEMON_TEST_NO_' + key] === '1';
        const yes = process.env['DSH_DAEMON_TEST_HAS_' + key] === '1';
        if (no || !yes) {
          return { exitCode: no ? 1 : 1, stdout: { text: '', truncated: false }, stderr: { text: '', truncated: false } };
        }
        return { exitCode: 0, stdout: { text: '/usr/bin/' + tool, truncated: false }, stderr: { text: '', truncated: false } };
      }
      let stdout = '', stderr = '', exitCode = 0;
      try {
        stdout = execFileSync('/bin/bash', ['-c', command], {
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
    async writeText(target, text) {
      fs.mkdirSync(path.dirname(target.path), { recursive: true });
      fs.writeFileSync(target.path, text, 'utf8');
      return { version: 'v1' };
    },
    async readText(target) { return fs.readFileSync(target.path, 'utf8'); },
    async stat(target) { try { const s = fs.statSync(target.path); return { size: s.size, mtime: s.mtime }; } catch (e) { return undefined; } },
    async listDir(target) { return fs.readdirSync(target.path).map((n) => ({ name: n })); },
  };
  return {
    shell, fs: fsMock,
    timer: { timeout: (ms) => sleep(ms), interval(fn, ms) { const id = setInterval(fn, ms); return () => clearInterval(id); } },
    webServer: { port: PORT, register(route) { routes.set(route.path, route); return () => { routes.delete(route.path); }; } },
    agents: { list: () => [] },
    jobs: { list: () => [] },
    sandboxPolicy: { resolve: (r) => ({ mode: (r && r.mode) || 'danger-full-access', workspaceRoot: process.cwd() }) },
    tools: { register(def) { tools.push(def); return () => {}; } },
    get(name) { return this[name]; },
    on() { return () => {}; },
    effect(fn) { const r = fn(); return typeof r === 'function' ? r : () => {}; },
    provide() { return () => {}; },
    timeout: (ms) => sleep(ms),
  };
}

function fakeReq(method, headers) {
  return { method, headers: headers || {}, url: (headers && headers.url) || '/', on() {}, destroy() {} };
}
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

function spawnLines() {
  try {
    return fs.readFileSync(spawnLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch (e) { return []; }
}
function clearSpawnLog() { try { fs.unlinkSync(spawnLog); } catch (e) { /* absent */ } }
function recordsFor(nonce) { return spawnLines().filter((r) => r && String(r.nonce) === String(nonce)); }
function recordFor(nonce) { return recordsFor(nonce)[0] || null; }
function waitForRecord(nonce, ms) { return waitFor(() => !!recordFor(nonce), ms); }
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; } }
function watchdogLogText() { try { return fs.readFileSync(watchdogLog, 'utf8'); } catch (e) { return ''; } }
function logTail(text, n) { return text.split('\n').filter(Boolean).slice(-n).join(' | '); }
// Comments must be stripped before a source guard greps for an option name:
// lib/index.js legitimately documents "no shell: true" inside `//` and `/* */`
// comments, and a guard that fails on the documentation of its own rule is red
// forever (reviewer note). String literals are honoured, so a URL such as
// "http://x" is never mistaken for a comment. Both forms are covered; the
// stripper is self-tested below before it is trusted on lib/index.js.
const BT = '`';
const BACKSLASH = '\\';
// A regex may only START where an expression may start. Without that rule a
// character class such as [^"]* opens a bogus string, and every comment after
// it stops being stripped — which is how a source guard ends up red for the
// wrong reason (and could just as easily end up green for one).
const REGEX_START_CHARS = '(,=:[!&|?{};+-*%~^<>';
const REGEX_START_WORDS = ['return', 'typeof', 'instanceof', 'case', 'do', 'else',
  'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await'];
function prevTokenEnd(text) {
  let k = text.length - 1;
  while (k >= 0 && (text[k] === ' ' || text[k] === '\t' || text[k] === '\n' || text[k] === '\r')) k -= 1;
  if (k < 0) return { ch: '', word: '' };
  const ch = text[k];
  let w = k;
  while (w >= 0 && /[A-Za-z0-9_$]/.test(text[w])) w -= 1;
  return { ch: ch, word: text.slice(w + 1, k + 1) };
}
function startsRegex(text) {
  const prev = prevTokenEnd(text);
  if (prev.ch === '') return true;
  if (REGEX_START_CHARS.indexOf(prev.ch) !== -1) return true;
  return REGEX_START_WORDS.indexOf(prev.word) !== -1;
}
function stripComments(text) {
  const src = String(text);
  const NL = '\n';
  let out = '';
  let i = 0;
  let quote = '';
  while (i < src.length) {
    const ch = src[i];
    const nx = src[i + 1];
    if (quote) {
      if (ch === BACKSLASH) { out += ch + String(nx == null ? '' : nx); i += 2; continue; }
      out += ch;
      if (ch === quote) quote = '';
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === BT) { quote = ch; out += ch; i += 1; continue; }
    if (ch === '/' && nx === '/') { while (i < src.length && src[i] !== NL) i += 1; continue; }
    if (ch === '/' && nx === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    // A regex literal: copy it verbatim (quotes inside a character class must
    // not open a string), honouring [...] classes and escapes.
    if (ch === '/' && startsRegex(out)) {
      out += ch;
      i += 1;
      let inClass = false;
      while (i < src.length) {
        const c = src[i];
        if (c === BACKSLASH) { out += c + String(src[i + 1] == null ? '' : src[i + 1]); i += 2; continue; }
        out += c;
        i += 1;
        if (c === NL || c === '[') { if (c === '[') inClass = true; else break; continue; }
        if (c === ']') { inClass = false; continue; }
        if (c === '/' && !inClass) break;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}
// macOS makes /var a symlink to /private/var, so a child's process.cwd() and the
// path this file built can name the SAME directory with different prefixes.
// Comparing realpaths keeps the assertion about the directory, not the spelling.
function sameDir(a, b) {
  if (!a || !b) return false;
  try { return fs.realpathSync(String(a)) === fs.realpathSync(String(b)); }
  catch (e) { return String(a) === String(b); }
}
function removeState() {
  for (const f of [requestFile, statusFile, lockFile, statusLockFile, spawnFile]) {
    try { fs.unlinkSync(f); } catch (e) { /* absent */ }
  }
}
function clearRequestFile() { try { fs.unlinkSync(requestFile); } catch (e) { /* absent */ } }
// Arm the durable artifacts exactly as the restart route does, so a case can
// drive the internal fast path directly with a KNOWN owner of the state
// (round-2 P0-2: the claim check compares both the status record and the
// request file with this nonce).
function armRestartState(nonce, phase) {
  fs.mkdirSync(daemonDir, { recursive: true });
  const at = new Date().toISOString();
  fs.writeFileSync(statusFile,
    JSON.stringify({ nonce: nonce, phase: phase || 'requested', at: at, port: PORT, source: 'web' }), 'utf8');
  fs.writeFileSync(requestFile,
    JSON.stringify({ nonce: nonce, port: PORT, at: Date.now(), source: 'web' }), 'utf8');
}

// Per-case environment. The plugin must read these at CALL time: a cached
// platform/binary would be indistinguishable from a missing gate.
function setEnv(env) {
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = String(env[key]);
  }
}

// One restart press through the real route. The response is 202 with a nonce
// and the fast path runs DSH_DAEMON_TEST_RESTART_DELAY_MS later.
async function pressRestart(routes) {
  removeState();
  clearSpawnLog();
  clearFake();
  const res = await call(routes.get('/dsh-daemon/restart'),
    fakeReq('POST', { host: '127.0.0.1:' + PORT, origin: 'http://127.0.0.1:' + PORT }));
  let body = {};
  try { body = JSON.parse(res.body || '{}'); } catch (e) { body = {}; }
  const nonce = typeof body.nonce === 'string' ? body.nonce : '';
  const recorded = nonce ? await waitForRecord(nonce, 8000) : false;
  const statusRecorded = nonce
    ? await waitFor(() => {
      const st = readJson(statusFile);
      return !!st && String(st.nonce) === nonce && !!st.spawn;
    }, 5000)
    : false;
  const statusGet = nonce
    ? await call(routes.get('/dsh-daemon/restart-status'),
      fakeReq('GET', { host: '127.0.0.1:' + PORT, url: '/dsh-daemon/restart-status?nonce=' + encodeURIComponent(nonce) }))
    : null;
  let status = {};
  try { status = JSON.parse((statusGet && statusGet.body) || '{}'); } catch (e) { status = {}; }
  return { res, body, nonce, recorded, statusRecorded, status };
}

// mode predicates (spelled without regexes so this file stays readable)
function isLaunchd(mode) { return String(mode == null ? '' : mode).indexOf('launchd') === 0; }
function isNativeish(mode) {
  const m = String(mode == null ? '' : mode);
  return m === 'native' || m.indexOf('native') === 0 || m.indexOf('ladder:') === 0;
}
function mentions(text, words) {
  const lower = String(text || '').toLowerCase();
  return words.some((w) => lower.indexOf(w) !== -1);
}

(async () => {
  try {
    Object.assign(process.env, {
      HOME: home, DSH_HOME: dshHome,
      // Boot with the system hooks off so apply() is inert (no service manager,
      // no registration repair); each case re-arms the gates it needs.
      DSH_DAEMON_NO_SYSTEM: '1',
      DSH_DAEMON_AUTOREGEN: '0',
      DSH_DAEMON_CLI_DIR: path.join(tmp, 'bin'),
      DSH_DAEMON_TEST_SPAWN_LOG: spawnLog,
      DSH_DAEMON_TEST_RESTART_DELAY_MS: '50',
      DSH_DAEMON_TEST_HOOK: '1',
    });
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });
    fs.mkdirSync(fakeDir, { recursive: true });
    // An installed, live-looking daemon: the restart route refuses to arm a
    // request without a watchdog script and a live watchdog pid. RESTART_REQUEST
    // is the request-file protocol marker, so the route does not report DEGRADED.
    fs.writeFileSync(watchdogJs, '// fake generated watchdog (never executed by this test)' + '\n'
      + 'const RESTART_REQUEST = "x";' + '\n', 'utf8');
    fs.writeFileSync(portFile, String(PORT), 'utf8');
    fs.writeFileSync(webPidFile, '4242', 'utf8');
    fs.writeFileSync(watchdogPidFile, String(process.pid), 'utf8');

    const routes = new Map();
    const tools = [];
    const plugin = require(path.join(root, 'lib', 'index.js'));
    await plugin.apply(makeCtx(routes, tools));
    const t = plugin.__test || {};
    const src = fs.readFileSync(path.join(root, 'lib', 'index.js'), 'utf8');
    // The internal fast path, exposed by DSH_DAEMON_TEST_HOOK=1 (contract §6).
    const spawnFn = typeof t.spawnWatchdogRestart === 'function' ? t.spawnWatchdogRestart : null;

    // The state handle handed to the internal entry point in case 3, built from
    // the documented layout (the same fields paths() produces) so this case does
    // not depend on a __test.paths export.
    const p = {
      dir: daemonDir, logDir: logDir, watchdogJs: watchdogJs, watchdogLog: watchdogLog,
      portFile: portFile, restartLock: lockFile, restartRequest: requestFile,
      restartStatus: statusFile, restartStatusLock: statusLockFile, restartSpawn: spawnFile,
      stopped: path.join(daemonDir, '.daemon-stopped'),
      webPid: webPidFile, watchdogPid: watchdogPidFile,
    };

    // =====================================================================
    // 1. darwin + a WORKING launchctl: launchd owns the restart.
    // =====================================================================
    console.log('');
    console.log('[1] darwin + working launchctl -> launchd:submit');
    setEnv({
      DSH_DAEMON_TEST_PLATFORM: 'darwin',
      DSH_DAEMON_TEST_LAUNCHCTL: fakeOk,
      DSH_DAEMON_TEST_NO_LAUNCHCTL: undefined,
      DSH_DAEMON_NO_SYSTEM: '0',
      DSH_DAEMON_TEST_FORCE_SHELL: undefined,
    });
    const c1 = await pressRestart(routes);
    check('restart route answered 202 with a nonce', c1.res.statusCode === 202 && !!c1.nonce,
      c1.res.statusCode + ' ' + c1.res.body);
    check('the fast path ran and recorded this nonce', c1.recorded, JSON.stringify(spawnLines()));
    const submit1 = submits()[0] || null;
    check('the fake launchctl was really executed (not simulated)', !!submit1,
      'records: ' + JSON.stringify(fakeCalls()));
    const a1 = (submit1 && submit1.argv) || [];
    check('submit argv is an ARGV ARRAY: submit -l <label> -o <log> -e <log> --',
      a1[0] === 'submit' && a1[1] === '-l' && a1[3] === '-o' && a1[4] === p.watchdogLog
      && a1[5] === '-e' && a1[6] === p.watchdogLog && a1[7] === '--',
      JSON.stringify(a1));
    check('submit argv ends with node, watchdog.js, --restart, --from-request, --nonce=<nonce>',
      a1[8] === process.execPath && a1[9] === p.watchdogJs
      && a1[10] === '--restart' && a1[11] === '--from-request'
      && a1[12] === '--nonce=' + c1.nonce && a1.length === 13,
      JSON.stringify(a1));
    check('the label is com.deepseek-ai.dsh-restart-<nonce>',
      a1[2] === 'com.deepseek-ai.dsh-restart-' + c1.nonce, JSON.stringify(a1[2]));
    check('no argv element is a whole shell command line (no shell interpolation)',
      a1.every((arg) => typeof arg === 'string'
        && arg.indexOf('launchctl') === -1 && arg.indexOf('submit -l') === -1),
      JSON.stringify(a1));
    const rec1 = recordFor(c1.nonce) || {};
    check('spawn.log records mode launchd:submit for this nonce', rec1.mode === 'launchd:submit',
      JSON.stringify(rec1));
    check('restart-status reports spawn.mode === launchd:submit',
      c1.statusRecorded && (c1.status.spawn || {}).mode === 'launchd:submit',
      JSON.stringify({ status: c1.status, file: readJson(statusFile) }));
    // Contract §2: a successful submit returns { ok, mode:'launchd:submit', label }.
    // restart-status only mirrors mode/ok (recordSpawnResult is deliberately
    // unchanged), so the label is asserted on the call itself, not on the status
    // record.
    const directNonce = String(Date.now()) + '-direct';
    // The route's request/status still belong to c1.nonce, so this nonce must
    // own the state before the claim check runs (round-2 P0-2 would otherwise
    // — correctly — answer launchd:superseded).
    armRestartState(directNonce, 'requested');
    let direct = null;
    try { if (spawnFn) direct = await spawnFn(p, directNonce); }
    catch (e) { direct = { error: String((e && e.message) || e) }; }
    check('the submit result names the job it created: { ok, mode: launchd:submit, label }',
      !!direct && direct.ok === true && direct.mode === 'launchd:submit'
      && direct.label === 'com.deepseek-ai.dsh-restart-' + directNonce,
      JSON.stringify(direct) + ' | spawnWatchdogRestart exposed: ' + String(!!spawnFn));

    // =====================================================================
    // 2. launchctl fails -> honest fallback to native (+ a log line saying so).
    // =====================================================================
    console.log('');
    console.log('[2] launchctl exits 1 -> fallback to native');
    setEnv({ DSH_DAEMON_TEST_LAUNCHCTL: fakeFail });
    const c2 = await pressRestart(routes);
    check('restart route still answered 202', c2.res.statusCode === 202 && !!c2.nonce,
      c2.res.statusCode + ' ' + c2.res.body);
    check('the fake launchctl WAS attempted (submit was tried)', submits().length >= 1,
      JSON.stringify(fakeCalls()));
    const recs2 = recordsFor(c2.nonce);
    check('spawn.log holds an UNSUCCESSFUL launchd attempt for this nonce',
      recs2.some((r) => isLaunchd(r.mode) && r.mode !== 'launchd:submit'), JSON.stringify(recs2));
    check('spawn.log holds the native attempt too (the ladder actually ran)',
      recs2.some((r) => isNativeish(r.mode)), JSON.stringify(recs2));
    check('restart-status reports the honest final mode native',
      c2.statusRecorded && (c2.status.spawn || {}).mode === 'native',
      JSON.stringify({ status: c2.status, file: readJson(statusFile) }));
    const log2 = watchdogLogText();
    check('watchdog.log explains the launchd fallback',
      mentions(log2, ['launchd', 'launchctl']) && mentions(log2, ['fall', 'native', 'failed']),
      logTail(log2, 6));

    // =====================================================================
    // 3. an illegal nonce must be refused BEFORE it can enter argv.
    // =====================================================================
    console.log('');
    console.log('[3] illegal nonce -> rejected, never in argv');
    setEnv({ DSH_DAEMON_TEST_LAUNCHCTL: fakeOk });
    removeState();
    clearSpawnLog();
    clearFake();
    const BAD = 'bad nonce;rm -rf /';
    let badResult = null;
    let badError = null;
    if (spawnFn) {
      try { badResult = await spawnFn(p, BAD); } catch (e) { badError = e; }
    }
    check('plugin.__test.spawnWatchdogRestart is exposed under DSH_DAEMON_TEST_HOOK=1',
      !!spawnFn, 'plugin.__test keys: ' + JSON.stringify(Object.keys(t)));
    check('the illegal nonce produced no launchctl call at all', fakeCalls().length === 0,
      JSON.stringify(fakeCalls()));
    // "Never in argv" means the LAUNCHCTL argv: nothing may be handed to
    // launchctl (or to a shell) with this string in it. The untouched native
    // fallback still carries it as ONE argv element of CP.spawn(execPath, argv),
    // which is exactly the safe form asserted next.
    const leaked = spawnLines().filter((r) => isLaunchd(r.mode) && Array.isArray(r.argv)
      && JSON.stringify(r.argv).indexOf(BAD) !== -1);
    const leakedCalls = fakeCalls().filter((c) => JSON.stringify(c.argv).indexOf(BAD) !== -1);
    check('the rejected nonce never reaches a launchctl argv',
      leaked.length === 0 && leakedCalls.length === 0 && badError === null,
      JSON.stringify(leaked) + ' ' + JSON.stringify(leakedCalls) + ' ' + String(badError || ''));
    const nativeRec3 = spawnLines().filter((r) => isNativeish(r.mode))[0] || null;
    check('the native fallback keeps it as a single argv element, never a shell command string',
      !!nativeRec3 && Array.isArray(nativeRec3.argv) && nativeRec3.command === undefined,
      JSON.stringify(nativeRec3));
    check('the rejection is reported as launchd:invalid-nonce (result or spawn record)',
      !!badResult && (JSON.stringify(badResult).indexOf('launchd:invalid-nonce') !== -1
        || spawnLines().some((r) => String(r.mode || '') === 'launchd:invalid-nonce')),
      JSON.stringify(badResult) + ' | ' + JSON.stringify(spawnLines()));
    check('the fallback still ran, with an honest native/ladder mode',
      !!badResult && badResult.ok === true && isNativeish(badResult.mode),
      JSON.stringify(badResult));
    check('no launchd:submit record was written for the rejected nonce',
      !spawnLines().some((r) => r.mode === 'launchd:submit'), JSON.stringify(spawnLines()));

    // =====================================================================
    // 4. DSH_DAEMON_NO_SYSTEM=1 disables the whole launchd branch.
    // =====================================================================
    console.log('');
    console.log('[4] DSH_DAEMON_NO_SYSTEM=1 -> launchd branch skipped');
    setEnv({ DSH_DAEMON_NO_SYSTEM: '1', DSH_DAEMON_TEST_LAUNCHCTL: fakeOk });
    const c4 = await pressRestart(routes);
    check('restart still works with NO_SYSTEM=1 (native path unchanged)',
      c4.res.statusCode === 202 && c4.recorded, c4.res.statusCode + ' ' + c4.res.body);
    check('launchctl was never called with NO_SYSTEM=1', fakeCalls().length === 0,
      JSON.stringify(fakeCalls()));
    check('no launchd record was written',
      !recordsFor(c4.nonce).some((r) => isLaunchd(r.mode)), JSON.stringify(recordsFor(c4.nonce)));
    check('final mode is native/ladder (not launchd)', isNativeish((c4.status.spawn || {}).mode),
      JSON.stringify(c4.status.spawn));

    // =====================================================================
    // 5. launchctl not installed -> fallback, with the reason in the log.
    // =====================================================================
    console.log('');
    console.log('[5] launchctl unavailable -> fallback + reason');
    setEnv({
      DSH_DAEMON_NO_SYSTEM: '0',
      DSH_DAEMON_TEST_LAUNCHCTL: undefined,
      DSH_DAEMON_TEST_NO_LAUNCHCTL: '1',
    });
    // watchdog.log is shared between cases; start this one from a clean file so
    // "the reason is logged" cannot be satisfied by case 2's line.
    try { fs.unlinkSync(watchdogLog); } catch (e) { /* absent */ }
    const c5 = await pressRestart(routes);
    check('restart still works when launchctl is unavailable',
      c5.res.statusCode === 202 && c5.recorded, c5.res.statusCode + ' ' + c5.res.body);
    check('no launchd:submit was claimed', (c5.status.spawn || {}).mode !== 'launchd:submit',
      JSON.stringify(c5.status.spawn));
    check('final mode is native/ladder (honest fallback)', isNativeish((c5.status.spawn || {}).mode),
      JSON.stringify(c5.status.spawn));
    const log5 = watchdogLogText();
    check('watchdog.log says launchctl is unavailable (the reason, not only the result)',
      /launchctl/i.test(log5) && mentions(log5, ['unavailable', 'not available', 'not found', 'missing', 'fall', 'native']),
      logTail(log5, 8));

    // =====================================================================
    // 6. TEST_SPAWN_LOG without TEST_LAUNCHCTL: the submit is SIMULATED, and the
    //    host launchctl is never touched (this is the seam that keeps CI safe).
    // =====================================================================
    console.log('');
    console.log('[6] test-log only -> simulated submit, no real launchctl');
    setEnv({
      DSH_DAEMON_TEST_PLATFORM: 'darwin',
      DSH_DAEMON_TEST_LAUNCHCTL: undefined,
      DSH_DAEMON_TEST_NO_LAUNCHCTL: undefined,
      DSH_DAEMON_NO_SYSTEM: '0',
    });
    const c6 = await pressRestart(routes);
    check('restart answered 202 in the simulated case', c6.res.statusCode === 202 && !!c6.nonce,
      c6.res.statusCode + ' ' + c6.res.body);
    const rec6 = recordFor(c6.nonce) || {};
    check('the submit is recorded as launchd:submit with simulated:true',
      rec6.mode === 'launchd:submit' && rec6.simulated === true, JSON.stringify(rec6));
    check('the simulated argv is the real 13-element submit argv with the prefixed label',
      Array.isArray(rec6.argv) && rec6.argv.length === 13 && rec6.argv[0] === 'submit'
      && rec6.argv[2] === 'com.deepseek-ai.dsh-restart-' + c6.nonce, JSON.stringify(rec6.argv));
    check('no executable launchctl took part in the simulated case', fakeCalls().length === 0,
      JSON.stringify(fakeCalls()));
    check('restart-status still reports launchd:submit',
      (c6.status.spawn || {}).mode === 'launchd:submit', JSON.stringify(c6.status.spawn));

    // =====================================================================
    // 7. source guard: the shell-string mistake and the seams.
    // =====================================================================
    console.log('');
    console.log('[7] source guard');
    check('the three darwin test seams exist (platform / launchctl / no-launchctl)',
      src.indexOf('DSH_DAEMON_TEST_PLATFORM') !== -1
      && src.indexOf('DSH_DAEMON_TEST_LAUNCHCTL') !== -1
      && src.indexOf('DSH_DAEMON_TEST_NO_LAUNCHCTL') !== -1);
    // The launchd block only: a spawnSync elsewhere must not satisfy this, and
    // the block keeps the argv-array submit literal. The end anchor falls back to
    // the whole file if the comment is ever reworded.
    const blockStart = src.indexOf('dsh-restart-');
    const blockEnd = src.indexOf('// Fast path: the native detached spawn');
    const launchdBlock = (blockStart !== -1 && blockEnd > blockStart) ? src.slice(blockStart, blockEnd) : src;
    check('the launchd block submits through spawnSync with a literal argv array',
      launchdBlock !== src
      && launchdBlock.indexOf('spawnSync(') !== -1
      && (launchdBlock.indexOf("'submit'") !== -1 || launchdBlock.indexOf('"submit"') !== -1)
      && (launchdBlock.indexOf("'-l'") !== -1 || launchdBlock.indexOf('"-l"') !== -1),
      'block chars: ' + launchdBlock.length);
    // Self-test the stripper first: a guard that silently strips too much would
    // be green for the wrong reason, which is worse than being red.
    const guardSample = [
      'const kept = { shell: true };',
      '// shell: true',
      '/* shell: true */ f();',
      'g(); // shell: true',
    ].join('\n');
    const guardStripped = stripComments(guardSample);
    check('the comment stripper removes both comment forms and keeps real code',
      guardStripped.indexOf('const kept = { shell: true };') !== -1
      && guardStripped.indexOf('f();') !== -1 && guardStripped.indexOf('g();') !== -1
      && guardStripped.split('shell: true').length - 1 === 1,
      JSON.stringify(guardStripped));
    check('the comment stripper does not treat a string literal as a comment (URL case)',
      stripComments('const u = "http://x/y"; // shell: true').indexOf('http://x/y') !== -1);
    // A quote inside a regex character class must not open a string, otherwise
    // every comment after it is scanned as code (lib/index.js has both
    // /[^"]+\.js/ and /[\\/]/ shapes, and that is how this guard went red for
    // the wrong reason before the regex rule existed).
    const regexSample = 'const re = /[^"]+\.js/g; // shell: true';
    check('the comment stripper survives a regex with quotes in a character class',
      stripComments(regexSample).indexOf('shell: true') === -1
      && stripComments(regexSample).indexOf('[^"]+') !== -1);
    // The real guard, on the stripped source: no executable shell:true may exist,
    // because launchctl is never handed to a shell (argv array only).
    check('no shell:true in executable code (argv must never become a command line)',
      stripComments(src).indexOf('shell: true') === -1
      && stripComments(src).indexOf('shell:true') === -1);
    check('the label prefix com.deepseek-ai.dsh-restart- is defined',
      src.indexOf('com.deepseek-ai.dsh-restart-') !== -1);
    check('the nonce is validated against [A-Za-z0-9_-]{1,64} before use',
      src.indexOf('/^[A-Za-z0-9_-]{1,64}$/') !== -1 && src.indexOf('validRestartNonce') !== -1);
    check('the launchd modes launchd:submit and launchd:invalid-nonce are produced',
      src.indexOf('launchd:submit') !== -1 && src.indexOf('launchd:invalid-nonce') !== -1);

    // =====================================================================
    // 8. stale-label sweep: before the submit, a pid-less job older than 10
    //    minutes is removed; a RUNNING job, a fresh one and a foreign label are
    //    left alone. The sweep is best-effort by design, so it must also not
    //    disturb the submit itself.
    // =====================================================================
    console.log('');
    console.log('[8] stale-label sweep');
    const NOW = Date.now();
    const ELEVEN_MIN = 11 * 60 * 1000;
    const staleLabel = 'com.deepseek-ai.dsh-restart-' + String(NOW - ELEVEN_MIN) + '-abc';
    const liveLabel = 'com.deepseek-ai.dsh-restart-' + String(NOW - ELEVEN_MIN) + '-live';
    const recentLabel = 'com.deepseek-ai.dsh-restart-' + String(NOW - 60 * 1000) + '-new';
    const foreignLabel = 'com.example.other';
    // Real `launchctl list` columns are PID, Status, Label; "-" means the job is
    // not running, which is how a finished restart stays listed until removed.
    const listTable = [
      'PID\tStatus\tLabel',
      '-\t0\t' + staleLabel,
      '4242\t0\t' + liveLabel,
      '-\t0\t' + recentLabel,
      '-\t0\t' + foreignLabel,
      '',
    ].join('\n');
    const fakeSweep = writeFakeLaunchctl('fake-launchctl-sweep', { submitExit: 0, listAll: listTable });
    setEnv({
      DSH_DAEMON_TEST_PLATFORM: 'darwin',
      DSH_DAEMON_TEST_LAUNCHCTL: fakeSweep,
      DSH_DAEMON_TEST_NO_LAUNCHCTL: undefined,
      DSH_DAEMON_NO_SYSTEM: '0',
    });
    const c8 = await pressRestart(routes);
    const ownLabel8 = 'com.deepseek-ai.dsh-restart-' + c8.nonce;
    const removedOrder = callsOf('remove').map((c) => c.argv[1]);
    const removed8 = removedOrder.slice().sort();
    // Bare `launchctl list` only: after the submit the round-2 registration
    // probe also calls `list <label>`, which is not the sweep.
    const bareLists8 = callsOf('list').filter((c) => c.argv.length === 1);
    check('the sweep read launchctl list before submitting', bareLists8.length === 1,
      JSON.stringify(callVerbs()));
    check('exactly the stale job and its own label were removed',
      removed8.length === 2 && removed8.indexOf(staleLabel) !== -1
      && removed8.indexOf(ownLabel8) !== -1, JSON.stringify(removed8));
    check('the running job, the fresh job and the foreign label were left alone',
      removed8.indexOf(liveLabel) === -1 && removed8.indexOf(recentLabel) === -1
      && removed8.indexOf(foreignLabel) === -1, JSON.stringify(removed8));
    // Only the prefix up to the submit: after it, the round-2 registration probe
    // legitimately calls `list <label>` again.
    const verbs8 = callVerbs();
    const firstSubmit8 = verbs8.indexOf('submit');
    check('the order is list -> remove(stale) -> remove(own) -> submit',
      firstSubmit8 === 3 && verbs8.slice(0, firstSubmit8 + 1).join(',') === 'list,remove,remove,submit'
      && removedOrder[0] === staleLabel && removedOrder[1] === ownLabel8,
      JSON.stringify({ verbs: verbs8, removes: removedOrder }));
    check('the submit after the sweep still succeeded and is reported as launchd:submit',
      c8.recorded && (c8.status.spawn || {}).mode === 'launchd:submit',
      JSON.stringify({ spawn: c8.status.spawn, records: recordsFor(c8.nonce) }));

    // =====================================================================
    // 9. submit options: cwd = the daemon state dir, -o/-e = watchdog.log.
    //    PREMISE CORRECTION: the cwd given to spawnSync applies to launchctl
    //    ITSELF, not to the submitted job — launchd runs a job with cwd "/",
    //    whatever is passed. So this pins the contracted spawn shape (relative
    //    paths inside launchctl resolve against the daemon dir); it does NOT
    //    set the watchdog's working directory.
    // =====================================================================
    console.log('');
    console.log('[9] submit options (cwd, -o, -e)');
    setEnv({
      DSH_DAEMON_TEST_PLATFORM: 'darwin',
      DSH_DAEMON_TEST_LAUNCHCTL: fakeOk,
      DSH_DAEMON_TEST_NO_LAUNCHCTL: undefined,
      DSH_DAEMON_NO_SYSTEM: '0',
    });
    const c9 = await pressRestart(routes);
    const sub9 = submits()[0] || null;
    check('the fake launchctl ran with cwd = the daemon state dir (p.dir)',
      !!sub9 && sameDir(sub9.cwd, p.dir),
      JSON.stringify({ cwd: sub9 && sub9.cwd, expected: p.dir, resolved: fs.realpathSync(p.dir) }));
    check('submit sends watchdog.log as both -o (stdout) and -e (stderr)',
      !!sub9 && sub9.argv[3] === '-o' && sub9.argv[4] === p.watchdogLog
      && sub9.argv[5] === '-e' && sub9.argv[6] === p.watchdogLog,
      JSON.stringify(sub9 && sub9.argv));
    check('this press is still counted as a launchd restart',
      (c9.status.spawn || {}).mode === 'launchd:submit', JSON.stringify(c9.status.spawn));

    // =====================================================================
    // 10. non-darwin: the branch is skipped ENTIRELY and silently (Linux/Windows
    //     keep their exact pre-launchd behaviour). Run through a SECOND plugin
    //     instance: a platform decision baked into one closure would pass case 1
    //     and still be wrong here, because both gates are read at call time.
    // =====================================================================
    console.log('');
    console.log('[10] DSH_DAEMON_TEST_PLATFORM=linux -> skipped, silently');
    // Boot the second instance with the system hooks off (inert), then arm the
    // gates for the press: that is what proves they are evaluated per call.
    setEnv({ DSH_DAEMON_TEST_PLATFORM: 'linux', DSH_DAEMON_TEST_LAUNCHCTL: fakeOk, DSH_DAEMON_NO_SYSTEM: '1' });
    const routes2 = new Map();
    await plugin.apply(makeCtx(routes2, []));
    setEnv({ DSH_DAEMON_NO_SYSTEM: '0' });
    // watchdog.log is shared between cases: start this one from a clean file so
    // "no launchd line" cannot be satisfied by an earlier case's absence.
    try { fs.unlinkSync(watchdogLog); } catch (e) { /* absent */ }
    const c10 = await pressRestart(routes2);
    check('restart still works on a non-darwin platform',
      c10.res.statusCode === 202 && c10.recorded, c10.res.statusCode + ' ' + c10.res.body);
    check('launchctl was never invoked for a non-darwin platform', fakeCalls().length === 0,
      JSON.stringify(fakeCalls()));
    check('no launchd record was written for a non-darwin platform',
      !recordsFor(c10.nonce).some((r) => isLaunchd(r.mode)), JSON.stringify(recordsFor(c10.nonce)));
    check('the final mode is native (behaviour unchanged off darwin)',
      (c10.status.spawn || {}).mode === 'native', JSON.stringify(c10.status.spawn));
    const log10 = watchdogLogText();
    check('watchdog.log stays silent about launchd on a non-darwin platform',
      log10.length > 0 && !mentions(log10, ['launchd', 'launchctl']), logTail(log10, 6));

    // =====================================================================
    // 11. round-2 P0-1a: submit exits 0 but the job is NOT registered (the real
    //     launchctl does this for a nonexistent program, and a second submit of
    //     the same label is a silent no-op). Exit 0 is not proof; the only safe
    //     move is the native fallback.
    // =====================================================================
    console.log('');
    console.log('[11] submit ok but the job is unregistered -> native fallback');
    setEnv({
      DSH_DAEMON_TEST_PLATFORM: 'darwin',
      DSH_DAEMON_TEST_LAUNCHCTL: fakeAbsent,
      DSH_DAEMON_TEST_NO_LAUNCHCTL: undefined,
      DSH_DAEMON_NO_SYSTEM: '0',
    });
    try { fs.unlinkSync(watchdogLog); } catch (e) { /* absent */ }
    const c11 = await pressRestart(routes);
    const recs11 = recordsFor(c11.nonce);
    check('the submit ran, then the registration probe asked for the label',
      submits().length === 1 && callsOf('list').filter((c) => c.argv.length > 1).length >= 1,
      JSON.stringify(callVerbs()));
    check('spawn.log records launchd:unregistered for this nonce',
      recs11.some((r) => String(r.mode || '') === 'launchd:unregistered'), JSON.stringify(recs11));
    check('spawn.log also records the native fallback',
      recs11.some((r) => isNativeish(r.mode)), JSON.stringify(recs11));
    check('restart-status reports the honest final mode native',
      (c11.status.spawn || {}).mode === 'native', JSON.stringify(c11.status.spawn));
    check('the fallback names what was attempted (spawn.attempted = launchd:unregistered)',
      (c11.status.spawn || {}).attempted === 'launchd:unregistered',
      JSON.stringify(c11.status.spawn));
    check('watchdog.log explains that nothing was registered',
      mentions(watchdogLogText(), ['not registered', 'unregistered'])
      && mentions(watchdogLogText(), ['falling back', 'native']),
      logTail(watchdogLogText(), 6));

    // =====================================================================
    // 12. round-2 P0-1b: registered, but no PID within ~1.2s. "Not started
    //     yet" is NOT "failed": falling back here would race two watchdogs for
    //     one restart, so the honest answer is launchd:submit + unverified.
    // =====================================================================
    console.log('');
    console.log('[12] registered but no PID -> unverified, and NO native fallback');
    setEnv({
      DSH_DAEMON_TEST_PLATFORM: 'darwin',
      DSH_DAEMON_TEST_LAUNCHCTL: fakeNoPid,
      DSH_DAEMON_TEST_NO_LAUNCHCTL: undefined,
      DSH_DAEMON_NO_SYSTEM: '0',
    });
    try { fs.unlinkSync(watchdogLog); } catch (e) { /* absent */ }
    const c12 = await pressRestart(routes);
    const recs12 = recordsFor(c12.nonce);
    const probe12 = callsOf('list').filter((c) => c.argv.length > 1);
    check('the registration probe polled more than once for the PID', probe12.length >= 2,
      'probe calls: ' + String(probe12.length));
    check('the submit is still reported as launchd:submit',
      c12.statusRecorded && (c12.status.spawn || {}).mode === 'launchd:submit',
      JSON.stringify(c12.status.spawn));
    check('the spawn record is marked unverified', (c12.status.spawn || {}).unverified === true,
      JSON.stringify(c12.status.spawn));
    check('there is NO native fallback (two watchdogs must not race one restart)',
      !recs12.some((r) => isNativeish(r.mode)), JSON.stringify(recs12));
    check('watchdog.log says the registered job did not start in time',
      /did not start/i.test(watchdogLogText()), logTail(watchdogLogText(), 6));

    // =====================================================================
    // 13. round-2 P0-1c: registered AND running (a PID answered the probe).
    // =====================================================================
    console.log('');
    console.log('[13] registered with a PID -> launchd:submit, verified');
    setEnv({
      DSH_DAEMON_TEST_PLATFORM: 'darwin',
      DSH_DAEMON_TEST_LAUNCHCTL: fakeOk,
      DSH_DAEMON_TEST_NO_LAUNCHCTL: undefined,
      DSH_DAEMON_NO_SYSTEM: '0',
    });
    const c13 = await pressRestart(routes);
    const spawn13 = c13.status.spawn || {};
    check('a running job is reported as launchd:submit',
      c13.statusRecorded && spawn13.mode === 'launchd:submit', JSON.stringify(spawn13));
    check('a running job is NOT marked unverified',
      spawn13.unverified === undefined || spawn13.unverified === false, JSON.stringify(spawn13));
    check('a verified submit does not fall back to native',
      !recordsFor(c13.nonce).some((r) => isNativeish(r.mode)), JSON.stringify(recordsFor(c13.nonce)));

    // =====================================================================
    // 14. round-2 P0-2 (preemption): the resident watchdog ticks every ~10s and
    //     may consume the request BEFORE this delayed fast path runs. Claiming
    //     it again would start a second watchdog for one restart, so the fast
    //     path must stand down — and it must NOT fall back to native either.
    // =====================================================================
    console.log('');
    console.log('[14] resident watchdog already consumed it -> no submit, no fallback');
    setEnv({
      DSH_DAEMON_TEST_PLATFORM: 'darwin',
      DSH_DAEMON_TEST_LAUNCHCTL: fakeOk,
      DSH_DAEMON_TEST_NO_LAUNCHCTL: undefined,
      DSH_DAEMON_NO_SYSTEM: '0',
    });
    removeState();
    clearSpawnLog();
    clearFake();
    try { fs.unlinkSync(watchdogLog); } catch (e) { /* absent */ }
    const N14 = String(Date.now()) + '-pre';
    fs.writeFileSync(statusFile, JSON.stringify({
      nonce: N14, phase: 'consumed', trigger: 'request-file', at: new Date().toISOString(), port: PORT,
    }), 'utf8');
    clearRequestFile();
    let r14 = null;
    let e14 = null;
    try { if (spawnFn) r14 = await spawnFn(p, N14); } catch (e) { e14 = e; }
    check('preemption returns mode resident-watchdog',
      !!r14 && r14.mode === 'resident-watchdog',
      JSON.stringify(r14) + ' ' + String((e14 && e14.message) || ''));
    check('preemption calls launchctl zero times', fakeCalls().length === 0, JSON.stringify(fakeCalls()));
    check('preemption does not spawn a native watchdog either', spawnLines().length === 0,
      JSON.stringify(spawnLines()));
    check('watchdog.log says the resident watchdog owns this restart',
      mentions(watchdogLogText(), ['resident watchdog']), logTail(watchdogLogText(), 4));

    // =====================================================================
    // 15. round-2 P0-2 (superseded): the record belongs to a NEWER nonce, so
    //     this one has nothing left to restart. Restarting natively would fight
    //     the winner, so the answer is terminal: no submit, no fallback.
    // =====================================================================
    console.log('');
    console.log('[15] a newer restart owns the record -> launchd:superseded, no fallback');
    removeState();
    clearSpawnLog();
    clearFake();
    try { fs.unlinkSync(watchdogLog); } catch (e) { /* absent */ }
    const N15 = String(Date.now()) + '-mine';
    const OWNER15 = String(Date.now() + 30000) + '-newer';
    fs.writeFileSync(statusFile, JSON.stringify({
      nonce: OWNER15, phase: 'requested', at: new Date().toISOString(), port: PORT,
    }), 'utf8');
    fs.writeFileSync(requestFile, JSON.stringify({
      nonce: OWNER15, port: PORT, at: Date.now(), source: 'web',
    }), 'utf8');
    let r15 = null;
    let e15 = null;
    try { if (spawnFn) r15 = await spawnFn(p, N15); } catch (e) { e15 = e; }
    check('a newer owner returns launchd:superseded',
      !!r15 && r15.mode === 'launchd:superseded',
      JSON.stringify(r15) + ' ' + String((e15 && e15.message) || ''));
    check('superseded calls launchctl zero times', fakeCalls().length === 0, JSON.stringify(fakeCalls()));
    check('superseded does not spawn a native watchdog', spawnLines().length === 0,
      JSON.stringify(spawnLines()));
    check('watchdog.log says it did not fall back for a superseded nonce',
      mentions(watchdogLogText(), ['not falling back']) || mentions(watchdogLogText(), ['superseded']),
      logTail(watchdogLogText(), 4));

    // =====================================================================
    // 16. round-2 P1-1: the registration probe itself times out (it is killed at
    //     the 2s budget). A probe that could not run is UNKNOWN, never "absent":
    //     launchd may well be running the job, so the native fallback would race
    //     a second watchdog. It must be reported as launchd:submit + unverified.
    // =====================================================================
    console.log('');
    console.log('[16] probe timeout (unknown) -> unverified, NOT a native fallback');
    setEnv({
      DSH_DAEMON_TEST_PLATFORM: 'darwin',
      DSH_DAEMON_TEST_LAUNCHCTL: fakeSlow,
      DSH_DAEMON_TEST_NO_LAUNCHCTL: undefined,
      DSH_DAEMON_NO_SYSTEM: '0',
    });
    try { fs.unlinkSync(watchdogLog); } catch (e) { /* absent */ }
    const c16 = await pressRestart(routes);
    const recs16 = recordsFor(c16.nonce);
    const probes16 = callsOf('list').filter((c) => c.argv.length > 1);
    check('the probe really ran (the fake blocks past the 2s budget)', probes16.length >= 1,
      'probes: ' + String(probes16.length));
    check('a timed-out probe is launchd:submit + unverified',
      c16.statusRecorded && (c16.status.spawn || {}).mode === 'launchd:submit'
      && (c16.status.spawn || {}).unverified === true, JSON.stringify(c16.status.spawn));
    check('a timed-out probe does NOT fall back to native',
      !recs16.some((r) => isNativeish(r.mode)), JSON.stringify(recs16));
    const log16 = watchdogLogText();
    check('watchdog.log says the probe failed and the job is treated as unverified',
      mentions(log16, ['could not be verified', 'unverified'])
      && mentions(log16, ['request file', 'unverified']), logTail(log16, 5));

    // =====================================================================
    // 17. the registered job still carries the OLD nonce (a repeat submit of an
    //     existing label is a silent no-op, so what is listed belongs to the
    //     PREVIOUS request). One retry, then it is definitive absence: the
    //     native fallback is safe because nothing ran for THIS nonce.
    // =====================================================================
    console.log('');
    console.log('[17] listed job carries an OLD nonce -> retry once -> unregistered');
    setEnv({
      DSH_DAEMON_TEST_PLATFORM: 'darwin',
      DSH_DAEMON_TEST_LAUNCHCTL: fakeStaleNonce,
      DSH_DAEMON_TEST_NO_LAUNCHCTL: undefined,
      DSH_DAEMON_NO_SYSTEM: '0',
    });
    try { fs.unlinkSync(watchdogLog); } catch (e) { /* absent */ }
    const c17 = await pressRestart(routes);
    const recs17 = recordsFor(c17.nonce);
    const probes17 = callsOf('list').filter((c) => c.argv.length > 1);
    check('the stale registration is probed at least twice (one retry)', probes17.length >= 2,
      'probes: ' + String(probes17.length) + ' submits: ' + String(submits().length));
    check('spawn.log records launchd:unregistered after the retry',
      recs17.some((r) => String(r.mode || '') === 'launchd:unregistered'), JSON.stringify(recs17));
    check('spawn.log also records the native fallback',
      recs17.some((r) => isNativeish(r.mode)), JSON.stringify(recs17));
    check('restart-status reports native with attempted=launchd:unregistered',
      (c17.status.spawn || {}).mode === 'native'
      && (c17.status.spawn || {}).attempted === 'launchd:unregistered',
      JSON.stringify(c17.status.spawn));

    // =====================================================================
    // 18. the PID only appears on the SECOND probe: a job that starts one poll
    //     later must still be reported as a verified submit (no unverified).
    // =====================================================================
    console.log('');
    console.log('[18] PID appears on the second probe -> verified launchd:submit');
    setEnv({
      DSH_DAEMON_TEST_PLATFORM: 'darwin',
      DSH_DAEMON_TEST_LAUNCHCTL: fakePidSecond,
      DSH_DAEMON_TEST_NO_LAUNCHCTL: undefined,
      DSH_DAEMON_NO_SYSTEM: '0',
    });
    const c18 = await pressRestart(routes);
    const probes18 = callsOf('list').filter((c) => c.argv.length > 1);
    check('the first probe had no PID and a later one did (>= 2 probes)', probes18.length >= 2,
      'probes: ' + String(probes18.length));
    check('a PID found on a later probe is a verified launchd:submit',
      c18.statusRecorded && (c18.status.spawn || {}).mode === 'launchd:submit'
      && (c18.status.spawn || {}).unverified === undefined, JSON.stringify(c18.status.spawn));
    check('a verified submit does not fall back to native',
      !recordsFor(c18.nonce).some((r) => isNativeish(r.mode)), JSON.stringify(recordsFor(c18.nonce)));

    // =====================================================================
    // 19. preemption variants: EVERY terminal phase of OUR nonce means the
    //     resident watchdog already claimed this restart, and a missing request
    //     file with our 'requested' record means the same. All of them must
    //     stand down: no submit, no native, no launchctl call.
    // =====================================================================
    console.log('');
    console.log('[19] preemption variants: every owned phase stands down');
    setEnv({
      DSH_DAEMON_TEST_PLATFORM: 'darwin',
      DSH_DAEMON_TEST_LAUNCHCTL: fakeOk,
      DSH_DAEMON_TEST_NO_LAUNCHCTL: undefined,
      DSH_DAEMON_NO_SYSTEM: '0',
    });
    for (const phase of ['healthy', 'settled', 'failed', 'skipped']) {
      removeState();
      clearSpawnLog();
      clearFake();
      const ownedNonce = String(Date.now()) + '-' + phase;
      fs.writeFileSync(statusFile, JSON.stringify({
        nonce: ownedNonce, phase: phase, at: new Date().toISOString(), port: PORT,
      }), 'utf8');
      // The request file stays ARMED with our nonce on purpose: then the only
      // thing that can make this "resident watchdog" is the PHASE, so a phase
      // map that forgets healthy/settled/failed/skipped cannot pass by the
      // missing-file rule instead.
      fs.writeFileSync(requestFile, JSON.stringify({
        nonce: ownedNonce, port: PORT, at: Date.now(), source: 'web',
      }), 'utf8');
      let owned = null;
      try { if (spawnFn) owned = await spawnFn(p, ownedNonce); }
      catch (e) { owned = { error: String((e && e.message) || e) }; }
      check('phase=' + phase + ' of our own nonce -> resident-watchdog, no launchctl, no native',
        !!owned && owned.mode === 'resident-watchdog' && fakeCalls().length === 0 && spawnLines().length === 0,
        JSON.stringify({ result: owned, calls: fakeCalls().length, spawn: spawnLines().length }));
    }
    removeState();
    clearSpawnLog();
    clearFake();
    const N19 = String(Date.now()) + '-gone-request';
    fs.writeFileSync(statusFile, JSON.stringify({
      nonce: N19, phase: 'requested', at: new Date().toISOString(), port: PORT,
    }), 'utf8');
    clearRequestFile();
    let r19 = null;
    try { if (spawnFn) r19 = await spawnFn(p, N19); }
    catch (e) { r19 = { error: String((e && e.message) || e) }; }
    check('our nonce still requested but the request file is gone -> resident-watchdog',
      !!r19 && r19.mode === 'resident-watchdog' && fakeCalls().length === 0 && spawnLines().length === 0,
      JSON.stringify({ result: r19, calls: fakeCalls().length, spawn: spawnLines().length }));

    // =====================================================================
    // 20. the armed request belongs to ANOTHER nonce while our record is still
    //     'requested': the other restart owns it, so standing down is terminal
    //     (no submit, no native — restarting natively would fight the winner).
    // =====================================================================
    console.log('');
    console.log('[20] request owned by another nonce -> launchd:superseded');
    removeState();
    clearSpawnLog();
    clearFake();
    const N20 = String(Date.now()) + '-mine';
    const OTHER20 = String(Date.now() + 5000) + '-other';
    fs.writeFileSync(statusFile, JSON.stringify({
      nonce: N20, phase: 'requested', at: new Date().toISOString(), port: PORT,
    }), 'utf8');
    fs.writeFileSync(requestFile, JSON.stringify({
      nonce: OTHER20, port: PORT, at: Date.now(), source: 'web',
    }), 'utf8');
    let r20 = null;
    try { if (spawnFn) r20 = await spawnFn(p, N20); }
    catch (e) { r20 = { error: String((e && e.message) || e) }; }
    check('a request owned by another nonce is superseded: no launchctl call, no native spawn',
      !!r20 && r20.mode === 'launchd:superseded' && fakeCalls().length === 0 && spawnLines().length === 0,
      JSON.stringify({ result: r20, calls: fakeCalls().length, spawn: spawnLines().length }));

    // ---- the isolation guarantee: no real launchctl was ever reached --------
    // resolveLaunchctlPath() grew a fixed-path fallback (/bin/launchctl) for a
    // minimal shell, so this file's safety now rests on two invariants that
    // nothing else pins: (1) DSH_DAEMON_TEST_SPAWN_LOG stays set, which makes an
    // unfaked darwin run SIMULATED (the plan returns before any probe), and
    // (2) every TEST_LAUNCHCTL points at a fake inside this test's temp dir,
    // which resolveLaunchctlPath returns as-is without probing.
    const armedLaunchctl = String(process.env.DSH_DAEMON_TEST_LAUNCHCTL || '');
    check('the test-log seam that keeps the real launcher unreachable is still set',
      !!String(process.env.DSH_DAEMON_TEST_SPAWN_LOG || '').trim(),
      JSON.stringify({ spawnLog: process.env.DSH_DAEMON_TEST_SPAWN_LOG }));
    check('every armed launchctl is this test-s own fake (never /bin or /usr/bin)',
      !armedLaunchctl || armedLaunchctl.indexOf(tmp) === 0, armedLaunchctl || '(none)');
    check('the mocked shell never let a real launchctl through',
      shellLaunchctl.every((c) => c === 'command -v launchctl 2>/dev/null'),
      JSON.stringify(shellLaunchctl));
  } catch (e) {
    failures += 1;
    console.log('  [FAIL] unexpected error -> ' + ((e && e.stack) || String(e)));
  } finally {
    console.log('');
    if (failures) console.log('launchd restart: ' + failures + ' check(s) FAILED');
    else console.log('launchd restart: all checks passed');
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* best-effort */ }
    process.exitCode = failures ? 1 : 0;
  }
})();
