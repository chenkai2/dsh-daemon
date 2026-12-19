#!/usr/bin/env node
'use strict';

// Offline repair path: `dsh-daemon reinstall` must work when the web is DOWN.
//
// The bug (0.1.44, Windows): the generated wrapper routed
// install|uninstall|reinstall over HTTP to the web plugin
// (`POST /dsh-daemon/command`), so the documented repair step for "the web
// cannot start" failed with a bare `TypeError: fetch failed` exactly then. The
// same hole made a broken generated script unfixable: only the web plugin
// rewrites watchdog.js (on boot), so a web that cannot boot pins the old script
// forever (0.1.43 -> 0.1.44 needed a manual `dsh web` to break out).
//
// The wrapper now falls back to `node lib/host-cli.js <cmd>`, which boots the
// installed package without a web server and runs the tool. This test pins that
// path end-to-end: a STALE watchdog.js in a sandbox gets rewritten by
// `host-cli reinstall`, with nothing listening on the port at all.

const assert = require('node:assert');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const hostCli = path.join(root, 'lib', 'host-cli.js');
const pkgVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daemon-hostcli-'));
const home = path.join(tmp, 'home');
const daemonDir = path.join(home, '.dsh', 'daemon');
const watchdogJs = path.join(daemonDir, 'watchdog.js');
const fakeDsh = path.join(tmp, 'fake-dsh.js');
const cliDir = path.join(tmp, 'bin');

function read(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) { return ''; }
}

function cleanup() {
  for (const f of ['.dsh-watchdog.pid', '.dsh-web.pid']) {
    const pid = (read(path.join(daemonDir, f)) || '').trim();
    if (/^\d+$/.test(pid)) {
      try { process.kill(Number(pid), 'SIGKILL'); } catch (e) { /* already gone */ }
    }
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

try {
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(daemonDir, { recursive: true });
  // A dsh entry that is JavaScript (the install refuses shims) and exits at
  // once, so a watchdog started by this test can never bring up a real server.
  fs.writeFileSync(fakeDsh, 'process.exit(0);\n');
  // The script that shipped before the fix: stale generator AND no offline path.
  fs.writeFileSync(watchdogJs, "'use strict';\nconst GEN_VERSION = \"0.0.1\";\n// stale\n");
  const staleBytes = read(watchdogJs).length;

  // State that describes ONE dsh web generation. `reinstall` = uninstall(keep
  // config) + install: the token anchor and the start time must go together
  // (otherwise status reports the previous generation's age), while the
  // runtime marker must survive — the web process it names may still be running
  // and uninstall only stops the watchdog.
  const generationFiles = ['.dsh-web.started', '.dsh-web.logoffset', '.web-auth-url'];
  const runtimeMarker = path.join(daemonDir, '.dsh-plugin-runtime.json');
  fs.writeFileSync(path.join(daemonDir, '.dsh-web.started'), String(Date.now() - 3600_000));
  fs.writeFileSync(path.join(daemonDir, '.dsh-web.logoffset'), JSON.stringify({ base: 0, started: Date.now() - 3600_000 }));
  fs.writeFileSync(path.join(daemonDir, '.web-auth-url'), 'http://127.0.0.1:3080/?token=stale\n');
  fs.writeFileSync(runtimeMarker, JSON.stringify({ version: '0.0.1', pid: process.pid, startedAt: new Date().toISOString() }));

  const env = Object.assign({}, process.env, {
    HOME: home,
    DSH_HOME: path.join(home, '.dsh'),
    USERPROFILE: home,
    DSH_WEB_PORT: '3195',
    DSH_DAEMON_NO_SYSTEM: '1',
    DSH_DAEMON_AUTOREGEN: '0',
    DSH_DAEMON_DSH_BIN: fakeDsh,
    DSH_DAEMON_CLI_DIR: cliDir,
  });
  // Nothing is listening on 3195 — this is the "web is down" case by construction.
  const run = cp.spawnSync(process.execPath, [hostCli, 'reinstall', '--port', '3195'], {
    env, encoding: 'utf8', timeout: 60000,
  });
  const out = (run.stdout || '') + (run.stderr || '');

  assert.strictEqual(run.status, 0, 'host-cli reinstall must succeed with no web running; output:\n' + out);
  assert.ok(/dsh daemon|dsh_daemon|Installing|Wrote watchdog/i.test(out),
    'host-cli must print the reinstall report: ' + JSON.stringify(out.slice(0, 400)));

  const rewritten = read(watchdogJs);
  assert.ok(rewritten.length > staleBytes, 'the stale watchdog.js must be rewritten, not left at ' + staleBytes + ' bytes');
  assert.ok(new RegExp('const GEN_VERSION = "' + pkgVersion.replace(/\./g, '\\.') + '";').test(rewritten),
    'the rewritten script must carry the installed package version (got: '
      + (rewritten.match(/const GEN_VERSION = "([^"]+)"/) || [])[1] + ')');
  assert.ok(rewritten.includes('function webLauncherSource'),
    'the rewritten script must be the current template (win32 launcher included)');

  for (const name of generationFiles) {
    assert.ok(!fs.existsSync(path.join(daemonDir, name)),
      'reinstall must clear the whole generation bookkeeping, still found ' + name
        + ' (a leftover .dsh-web.started made status report the previous generation\'s uptime)');
  }
  assert.ok(fs.existsSync(runtimeMarker),
    'reinstall must keep .dsh-plugin-runtime.json: the web process it names may still be running, '
      + 'and status should report Loaded: <v> instead of degrading to unknown');

  // The wrapper must point at this offline host, on both platforms.
  const src = fs.readFileSync(path.join(root, 'lib', 'index.js'), 'utf8');
  assert.ok(src.includes("'HOSTCLI=' + JSON.stringify(hostCliPath(p))"),
    'the bash wrapper must bake the host-cli path');
  assert.ok(src.includes("'set \"HOSTCLI=' + hostCliPath(p)"),
    'the cmd wrapper must bake the host-cli path');
  assert.ok(src.includes('exec "$NODE" "$HOSTCLI" "$1"'),
    'the bash wrapper must fall back to the host CLI when the web route is unreachable');
  assert.ok(src.includes('spawnSync(process.execPath,[host,cmd]'),
    'the cmd wrapper must fall back to the host CLI when the web route is unreachable');

  console.log('host-cli tests passed (offline reinstall rewrites a stale watchdog, wrapper fallbacks)');
} finally {
  cleanup();
}
