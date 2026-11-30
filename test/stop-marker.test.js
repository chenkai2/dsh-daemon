// Manual-stop marker survives reinstall (issue #13, item 5; v0.1.36)
//
// doInstall() used to `rm -f .daemon-stopped`, and `reinstall` is implemented as
// doUninstall()+doInstall(). After `dsh_daemon_stop`, a reinstall therefore
// silently resumed monitoring and could launch dsh web again, against the
// user's explicit request. Only `start` (and a full `uninstall`, which purges
// state) may clear the marker now.
'use strict';
process.env.DSH_DAEMON_TEST_HOOK = '1';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daemon-stopmarker-'));
const home = path.join(tmp, 'home');
const dshHome = path.join(home, '.dsh');
const daemonDir = path.join(dshHome, 'daemon');
const marker = path.join(daemonDir, '.daemon-stopped');
const configJson = path.join(daemonDir, 'config.json');
const PORT = 3088;

const fakeDsh = path.join(tmp, 'fake-dsh');
const fakeDshBin = path.join(fakeDsh, 'lib', 'bin.js');
fs.mkdirSync(path.dirname(fakeDshBin), { recursive: true });
fs.writeFileSync(fakeDshBin, '#!/usr/bin/env node\nconsole.log("fake dsh");\n', 'utf8');
fs.writeFileSync(path.join(fakeDsh, 'package.json'),
  JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }, null, 2), 'utf8');

const registered = [];
let failures = 0;
function check(name, cond, extra) {
  if (cond) { console.log('  [ok]   ' + name); return; }
  failures += 1;
  console.log('  [FAIL] ' + name + (extra === undefined ? '' : '  -> ' + extra));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function makeCtx() {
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
    async writeText(target, content) {
      fs.mkdirSync(path.dirname(target.path), { recursive: true });
      fs.writeFileSync(target.path, content, 'utf8');
      return { version: 'v1' };
    },
    async readText(target) { return fs.readFileSync(target.path, 'utf8'); },
    async stat(target) { try { const s = fs.statSync(target.path); return { size: s.size, mtime: s.mtime }; } catch (e) { return undefined; } },
    async listDir(target) { return fs.readdirSync(target.path).map((n) => ({ name: n })); },
  };
  const ctx = {
    shell,
    fs: fsMock,
    timer: { timeout: (ms) => sleep(ms), interval() { return () => {}; } },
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
function killSpawned() {
  try {
    const wpid = fs.readFileSync(path.join(daemonDir, '.dsh-watchdog.pid'), 'utf8').trim();
    if (wpid) process.kill(Number(wpid), 'SIGKILL');
  } catch (e) { /* gone */ }
  for (const pidFile of ['.dsh-web.pid']) {
    try {
      const pid = fs.readFileSync(path.join(daemonDir, pidFile), 'utf8').trim();
      if (pid) process.kill(Number(pid), 'SIGKILL');
    } catch (e) { /* gone */ }
  }
  try {
    const pids = execFileSync('/bin/bash', ['-c', "pgrep -f '" + tmp + "' 2>/dev/null"], { encoding: 'utf8' });
    for (const pid of pids.split('\n').map((s) => s.trim()).filter(Boolean)) {
      try { process.kill(Number(pid), 'SIGKILL'); } catch (e) { /* gone */ }
    }
  } catch (e) { /* nothing matched */ }
}

(async () => {
  try {
    Object.assign(process.env, {
      HOME: home, DSH_HOME: dshHome, DSH_DAEMON_NO_SYSTEM: '1', DSH_DAEMON_AUTOREGEN: '0',
      DSH_DAEMON_CLI_DIR: path.join(tmp, 'cli-bin'), DSH_DAEMON_DSH_BIN: fakeDshBin,
    });
    fs.mkdirSync(home, { recursive: true });
    const plugin = require(path.join(root, 'lib', 'index.js'));
    await plugin.apply(makeCtx());
    const tool = (name) => registered.find((t) => t.name === name);

    await tool('dsh_daemon_install').execute({ port: PORT }, {});
    killSpawned();
    check('install 后没有 stop 标记', !fs.existsSync(marker));
    check('install 写出 config.json（reinstall 要保留它）', fs.existsSync(configJson));

    // ---- stop: marker appears -------------------------------------------
    await tool('dsh_daemon_stop').execute({}, {});
    check('stop 写出 .daemon-stopped', fs.existsSync(marker));

    // ---- reinstall: marker must SURVIVE (this is the bug) ----------------
    const reinstallOut = await tool('dsh_daemon_reinstall').execute({ port: PORT }, {});
    killSpawned();
    check('reinstall 后 .daemon-stopped 仍然存在', fs.existsSync(marker));
    check('reinstall 输出说明监控仍暂停（stays paused）', /stays paused/.test(reinstallOut),
      reinstallOut.split('\n').filter((l) => l.indexOf('paused') !== -1).join(' | '));
    check('reinstall 输出不再自相矛盾地宣称会自动启动', /Start automatically on login/.test(reinstallOut) === false &&
      /monitoring is PAUSED/.test(reinstallOut), reinstallOut.split('\n').slice(-12).join(' | '));
    check('reinstall 的卸载阶段保留 config.json', fs.existsSync(configJson));

    // ---- start: only place that clears it (besides purge uninstall) -----
    const startOut = await tool('dsh_daemon_start').execute({}, {});
    killSpawned();
    check('start 清除 .daemon-stopped', !fs.existsSync(marker), startOut.split('\n')[0]);

    // ---- stop again, then a real uninstall purges it --------------------
    await tool('dsh_daemon_stop').execute({}, {});
    check('再次 stop 后标记存在', fs.existsSync(marker));
    await tool('dsh_daemon_uninstall').execute({}, {});
    killSpawned();
    check('uninstall(purge) 清除 .daemon-stopped', !fs.existsSync(marker));
    check('uninstall(purge) 清除 config.json', !fs.existsSync(configJson));

    // ---- S5: doUninstall() with NO argument defaults to purge -------------
    // A forgotten argument must not turn an uninstall into "keep settings".
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.writeFileSync(marker, new Date().toISOString(), 'utf8');
    fs.writeFileSync(configJson, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), settings: {} }), 'utf8');
    await plugin.__test.doUninstall();
    check('S5 doUninstall() 无参默认 purge：清掉 .daemon-stopped', !fs.existsSync(marker));
    check('S5 doUninstall() 无参默认 purge：清掉 config.json', !fs.existsSync(configJson));
  } finally {
    killSpawned();
    try { execFileSync('/bin/bash', ['-c', 'chmod -R u+w ' + JSON.stringify(tmp) + ' 2>/dev/null; rm -rf ' + JSON.stringify(tmp)]); } catch (e) { /* best-effort */ }
  }

  console.log('');
  if (failures > 0) { console.error('stop-marker tests FAILED (' + failures + ')'); process.exit(1); }
  console.log('stop-marker tests passed (stop → reinstall keeps it → start clears → uninstall purges)');
})().catch((e) => { console.error('stop-marker tests crashed: ' + (e && e.stack || e)); process.exit(1); });
