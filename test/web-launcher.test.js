#!/usr/bin/env node
'use strict';

// The win32 web launcher — and the two bugs it exists for.
//
// BUG 1 (0.1.42, two Windows machines, `status` forever said
// `Web auth URL: ⏳ not captured yet` while `Web server: ✅ healthy … up 1d`):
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
// BUG 2 (0.1.43, regression): the first launcher spawned dsh web and exited
// immediately. On Windows the hidden console belongs to that launcher process,
// so exiting destroyed the console and dsh web was terminated silently —
// empty dsh-web.log, nothing listening, while a manual `dsh web` from a
// terminal kept running fine. The launcher therefore STAYS ALIVE as the
// console anchor and exits only when dsh web does.
//
// This test pins both properties with a REAL child process, no mocks:
//   * the launcher is still alive while dsh web runs (console anchor), and
//   * output printed at any point reaches the log, because the child holds a
//     real file handle rather than a pipe,
//   * the launcher reports the child's exit and exits with it.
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return false; } };

async function waitFor(predicate, timeoutMs, stepMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() >= deadline) return null;
    await sleep(stepMs || 50);
  }
}

function readLog(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) { return ''; }
}

(async function main() {
  try {
    // The fake dsh web: prints once immediately, then waits for the trigger file
    // BEFORE printing its launch-token line. The trigger is created by this test
    // only after it has observed the launcher + child running, so the token line
    // is provably produced by a child that owns a real file handle.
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
      '  if (Date.now() - t0 > 20000) process.exit(2);',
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

    // ---- 1. the launcher starts dsh web and STAYS as the console anchor --
    const launcher = cp.spawn(process.execPath, [launcherPath], { stdio: 'ignore' });
    let launcherExited = false;
    let launcherCode = null;
    launcher.once('exit', (code) => { launcherExited = true; launcherCode = code; });

    const pidText = await waitFor(() => (fs.existsSync(pidPath) ? fs.readFileSync(pidPath, 'utf8').trim() : ''), 15000);
    assert.ok(pidText && /^\d+$/.test(pidText),
      'the launcher must write the child PID to the pid file itself (Start-Process -PassThru is gone), got ' + JSON.stringify(pidText));
    const childPid = Number(pidText);
    await waitFor(() => alive(childPid), 5000);
    assert.ok(alive(childPid), 'the spawned dsh web must be running');

    // The regression this pins: exiting here destroys the hidden console on
    // Windows and takes dsh web with it.
    await sleep(300);
    assert.ok(!launcherExited,
      'the launcher must stay alive while dsh web runs — it owns the hidden console '
        + '(exiting here killed dsh web in 0.1.43), launcher exit code=' + launcherCode);
    assert.ok(alive(childPid), 'dsh web must still be running while the launcher anchors the console');

    // ---- 2. output of the anchored child reaches the log -----------------
    fs.writeFileSync(triggerPath, 'go\n');
    const tokenSeen = await waitFor(() => readLog(logPath).includes('token=after-launcher'), 15000);
    assert.ok(tokenSeen, 'the token line must reach dsh-web.log (a PowerShell -RedirectStandardOutput pipe loses it): '
      + JSON.stringify(readLog(logPath)));

    // ---- 3. the launcher reports the exit and follows the child ----------
    const exited = await waitFor(() => launcherExited, 15000);
    assert.ok(exited, 'the launcher must exit once dsh web exits (otherwise every generation leaves a stray process)');
    assert.strictEqual(launcherCode, 0, 'the launcher should exit 0 after its child exited, got ' + launcherCode);

    const logText = readLog(logPath);
    assert.ok(logText.includes('dsh web: listening on 127.0.0.1'),
      'the log must contain output from the child: ' + JSON.stringify(logText));
    assert.ok(new RegExp('\\[launcher\\] pid ' + launcher.pid + ' starting ').test(logText),
      'the launcher must log its own pid + command, so an empty log can never be mistaken for "nothing happened": '
        + JSON.stringify(logText));
    assert.ok(/\[launcher\] dsh web exited \(code=0 signal=null\)/.test(logText),
      'the launcher must record the child exit code (that line is what identified the 0.1.43 regression): '
        + JSON.stringify(logText));

    // ---- 4. the daemon's own extractor sees the token -------------------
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
    const failText = readLog(failLog);
    assert.ok(failText.includes('cannot start dsh web'),
      'the launcher must report a spawn failure into the web log: ' + JSON.stringify(failText));
    assert.ok(!fs.existsSync(failPid), 'a failed spawn must not leave a pid file behind');

    console.log('web-launcher tests passed (console anchor, pid file, real-handle output, exit reporting, failure path)');
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* best effort */ }
  }
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
