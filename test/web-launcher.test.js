#!/usr/bin/env node
'use strict';

// The win32 web launcher — and the bug it exists for.
//
// REGRESSION (two Windows machines, dsh-daemon 0.1.42, `status` forever said
// `Web auth URL: ⏳ not captured yet`, while `Web server: ✅ healthy … up 1d`):
// the daemon launched dsh web with
//   Start-Process … -WindowStyle Hidden -RedirectStandardOutput <dsh-web.log>
// PowerShell implements -RedirectStandardOutput as an ANONYMOUS PIPE it pumps
// itself, and that wrapper exits as soon as Start-Process returns (there is no
// -Wait). The pipe's read end dies with it, so everything dsh web writes after
// that moment is dropped. dsh web prints its launch-token line
// (`dsh web: http://…?token=…`) only AFTER the plugin loader settles — long
// after the wrapper is gone — so the token never reached dsh-web.log, and
// `.web-auth-url` was never written. macOS/Linux append the child's stdout
// with a real file handle, which is why only Windows lost it.
//
// The fix is a generated launcher (webLauncherSource) that opens the log
// itself, spawns dsh web with that handle as stdout+stderr, writes the PID
// file and exits. This test pins the load-bearing property with a REAL child
// process, no mocks: output printed AFTER the launcher process is gone must
// still land in the log — which is exactly what a pipe pump cannot do.
//
// The launcher is plain node:fs / node:child_process, so it runs here; only
// the hidden console (Start-Process) is Windows-specific.
process.env.DSH_DAEMON_TEST_HOOK = '1';

const assert = require('node:assert');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const plugin = require('../lib/index.js');
const { webLauncherSource, extractTokenUrl } = plugin.__test;

const PORT = 3080;
const TOKEN_LINE = 'dsh web: http://127.0.0.1:' + PORT + '/?token=after-launcher';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daemon-launcher-'));
const logPath = path.join(tmp, 'dsh-web.log');
const pidPath = path.join(tmp, 'dsh-web.pid');
const triggerPath = path.join(tmp, 'trigger');
const childPath = path.join(tmp, 'fake-dsh-web.js');
const launcherPath = path.join(tmp, 'dsh-web-launch.js');
const failLog = path.join(tmp, 'fail.log');
const failPid = path.join(tmp, 'fail.pid');
const failLauncher = path.join(tmp, 'fail-launch.js');

function cleanup() {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

try {
  // The fake dsh web: prints once immediately, then waits for the trigger file
  // BEFORE printing its launch-token line. The trigger is created by this test
  // only after the launcher process has exited, so the token line is provably
  // written after the launcher is gone (no timing race).
  fs.writeFileSync(childPath, [
    "'use strict';",
    'const FS = require(\'fs\');',
    'const TRIGGER = ' + JSON.stringify(triggerPath) + ';',
    'console.log(\'dsh web: listening on 127.0.0.1\');',
    'const t0 = Date.now();',
    '(function wait() {',
    '  if (FS.existsSync(TRIGGER)) {',
    '    console.log(' + JSON.stringify(TOKEN_LINE) + ');',
    '    process.exit(0);',
    '  }',
    '  if (Date.now() - t0 > 15000) process.exit(2);',
    '  setTimeout(wait, 25);',
    '})();',
    '',
  ].join('\n'));

  fs.writeFileSync(launcherPath, webLauncherSource({
    node: process.execPath,
    args: [childPath],
    log: logPath,
    pid: pidPath,
    cwd: tmp,
  }));

  // ---- 1. the launcher hands over and exits by itself -------------------
  const startedAt = Date.now();
  const run = cp.spawnSync(process.execPath, [launcherPath], { encoding: 'utf8', timeout: 20000 });
  const launcherMs = Date.now() - startedAt;
  assert.strictEqual(run.status, 0,
    'the launcher must exit 0 after spawning dsh web (stdout: ' + run.stdout + ' stderr: ' + run.stderr + ')');
  assert.ok(launcherMs < 15000, 'the launcher must not wait for dsh web, took ' + launcherMs + 'ms');

  // ---- 2. it recorded the child PID itself ------------------------------
  const pidText = fs.readFileSync(pidPath, 'utf8').trim();
  assert.ok(/^\d+$/.test(pidText),
    'the launcher must write the child PID to the pid file itself (Start-Process -PassThru is gone), got ' + JSON.stringify(pidText));
  let childAlive = true;
  try { process.kill(Number(pidText), 0); } catch (e) { childAlive = false; }
  assert.ok(childAlive, 'the spawned dsh web must still be running after the launcher exits');

  // ---- 3. output written AFTER the launcher exited reaches the log ------
  // With the old Start-Process -RedirectStandardOutput arrangement this line
  // was silently dropped: the pumping wrapper was already gone.
  fs.writeFileSync(triggerPath, 'go\n');
  const deadline = Date.now() + 15000;
  let logText = '';
  while (Date.now() < deadline) {
    logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
    if (logText.includes('token=after-launcher')) break;
    cp.execFileSync(process.execPath, ['-e', 'setTimeout(()=>{},50)']);
  }
  assert.ok(logText.includes('dsh web: listening on 127.0.0.1'),
    'the log must contain output from the child: ' + JSON.stringify(logText));
  assert.ok(logText.includes('token=after-launcher'),
    'output printed AFTER the launcher exited must still reach dsh-web.log '
      + '(a PowerShell -RedirectStandardOutput pipe drops it — the Windows auth bug): ' + JSON.stringify(logText));

  // ---- 4. the daemon's own extractor sees it ---------------------------
  const url = extractTokenUrl(logText.split('\n').filter((l) => l.includes('dsh web:')).pop(), PORT);
  assert.strictEqual(url, 'http://127.0.0.1:' + PORT + '/?token=after-launcher',
    'extractTokenUrl must recover the launch-token URL from the launcher-written log');

  // ---- 5. a spawn failure is reported in the log, not lost -------------
  fs.writeFileSync(failLauncher, webLauncherSource({
    node: path.join(tmp, 'no-such-node-binary'),
    args: [childPath],
    log: failLog,
    pid: failPid,
    cwd: tmp,
  }));
  const failRun = cp.spawnSync(process.execPath, [failLauncher], { encoding: 'utf8', timeout: 20000 });
  assert.notStrictEqual(failRun.status, 0, 'a launcher that cannot start dsh web must exit non-zero');
  const failText = fs.existsSync(failLog) ? fs.readFileSync(failLog, 'utf8') : '';
  assert.ok(failText.includes('cannot start dsh web'),
    'the launcher must report a spawn failure into the web log: ' + JSON.stringify(failText));
  assert.ok(!fs.existsSync(failPid), 'a failed spawn must not leave a pid file behind');

  console.log('web-launcher tests passed (handover, pid file, post-exit output, extractor, failure path)');
} finally {
  cleanup();
}
