// Linux registration drift (issue #13 item 2; review S4; v0.1.36)
//
// The macOS LaunchAgent drift path is covered by test/registration-drift.test.js
// F6/F7, but that file's block is macOS-only, so the LINUX node-gone branch had
// no coverage at all. This file runs the real repair function with a shell that
// reports `uname -s` as Linux (real bash for everything else) and asserts:
//   - a unit whose ExecStart node no longer exists is drift and is rewritten;
//   - an ExecStart node path that contains spaces (quoted or backslash-escaped)
//     is parsed correctly and does NOT cause a rewrite on every boot;
//   - a current unit without PATH gets one advisory, once (S3).
'use strict';
process.env.DSH_DAEMON_TEST_HOOK = '1';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daemon-linuxdrift-'));
const home = path.join(tmp, 'home');
const dshHome = path.join(home, '.dsh');
const fakeDsh = path.join(tmp, 'fake-dsh');
const fakeDshBin = path.join(fakeDsh, 'lib', 'bin.js');
fs.mkdirSync(path.dirname(fakeDshBin), { recursive: true });
fs.writeFileSync(fakeDshBin, '#!/usr/bin/env node\nconsole.log("fake dsh");\n', 'utf8');
fs.writeFileSync(path.join(fakeDsh, 'package.json'),
  JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }, null, 2), 'utf8');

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
      // Pretend to be Linux so repairRegistrationIfDrifted takes the systemd
      // branch on a macOS dev box too. Everything else is real bash.
      if (spec.command.trim() === 'uname -s') {
        return { exitCode: 0, stdout: { text: 'Linux\n', truncated: false }, stderr: { text: '', truncated: false } };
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
    tools: { register() { return () => {}; } },
    get(name) { return ctx[name]; },
    on() { return () => {}; },
    effect(fn) { const r = fn(); return typeof r === 'function' ? r : () => {}; },
    provide() { return () => {}; },
    timeout: (ms) => sleep(ms),
  };
  return ctx;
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
    const t = plugin.__test;
    if (!t || typeof t.repairRegistrationIfDrifted !== 'function' || typeof t.systemdExecStartArgs !== 'function') {
      throw new Error('__test must expose repairRegistrationIfDrifted/systemdExecStartArgs (DSH_DAEMON_TEST_HOOK=1)');
    }
    const full = {
      home, dshHome, nodePath: process.execPath, dshBin: fs.realpathSync(fakeDshBin),
      dshShim: fakeDshBin, port: 3092, dshVersion: '0.2.2-rc.5', pnpmBin: '',
    };
    const pp = t.paths(full);
    fs.mkdirSync(pp.unitDir, { recursive: true });
    const log = () => fs.existsSync(pp.watchdogLog) ? fs.readFileSync(pp.watchdogLog, 'utf8') : '';

    // ---- A: dead ExecStart node => drift, unit rewritten with PATH -------
    fs.writeFileSync(pp.unit,
      '[Service]\nExecStart=/nonexistent/Cellar/node/0.0.0/bin/node ' + pp.watchdogJs + '\n' +
      'Environment=DSH_HOME=' + dshHome + '\n', 'utf8');
    await t.repairRegistrationIfDrifted(full, pp);
    const rewritten = fs.readFileSync(pp.unit, 'utf8');
    const args = t.systemdExecStartArgs(rewritten);
    check('S4 失效 node 判 drift 并重写 unit',
      args && args[0] === full.nodePath && args[1] === pp.watchdogJs,
      JSON.stringify(args));
    check('S4 自愈日志记录 node path gone',
      log().indexOf('node path gone: /nonexistent/Cellar/node/0.0.0/bin/node') !== -1,
      log().split('\n').filter((l) => l.indexOf('repaired stale systemd') !== -1).slice(-1)[0]);
    check('S4 重写后的 unit 带 systemd PATH', /^Environment="?PATH=/m.test(rewritten));

    // ---- B: quoted/escaped node path with spaces must parse, not drift ---
    const spaceBin = path.join(tmp, 'My Node', 'bin');
    fs.mkdirSync(spaceBin, { recursive: true });
    const spaceNode = path.join(spaceBin, 'node');
    try { fs.unlinkSync(spaceNode); } catch (e) { /* absent */ }
    fs.symlinkSync(process.execPath, spaceNode);
    const fullSpace = Object.assign({}, full, { nodePath: spaceNode });
    const quoted = '[Service]\nExecStart="' + spaceNode + '" "' + pp.watchdogJs + '"\n' +
      'Environment="PATH=' + t.servicePath(spaceNode, home) + '"\n';
    fs.writeFileSync(pp.unit, quoted, 'utf8');
    const before = fs.readFileSync(pp.unit, 'utf8');
    await t.repairRegistrationIfDrifted(fullSpace, pp);
    check('S4 带空格的引号 node 路径不会每次 boot 误判 drift',
      fs.readFileSync(pp.unit, 'utf8') === before,
      fs.readFileSync(pp.unit, 'utf8').split('\n')[1]);
    const escaped = '[Service]\nExecStart=' + spaceNode.replace(/ /g, '\\ ') + ' ' + pp.watchdogJs + '\n' +
      'Environment="PATH=' + t.servicePath(spaceNode, home) + '"\n';
    fs.writeFileSync(pp.unit, escaped, 'utf8');
    const beforeEsc = fs.readFileSync(pp.unit, 'utf8');
    await t.repairRegistrationIfDrifted(fullSpace, pp);
    check('S4 反斜杠转义空格的 ExecStart 也能识别为当前注册',
      fs.readFileSync(pp.unit, 'utf8') === beforeEsc,
      fs.readFileSync(pp.unit, 'utf8').split('\n')[1]);

    // ---- C: current unit without PATH => one advisory, no rewrite --------
    const noPath = '[Service]\nExecStart="' + spaceNode + '" "' + pp.watchdogJs + '"\n';
    fs.writeFileSync(pp.unit, noPath, 'utf8');
    try { fs.unlinkSync(pp.pathAdvisory); } catch (e) { /* absent */ }
    const countAdvisory = () => (log().match(/registration lacks PATH \(pre-0\.1\.36\)/g) || []).length;
    const beforeAdvisory = countAdvisory();
    await t.repairRegistrationIfDrifted(fullSpace, pp);
    check('S3 Linux advisory：缺 PATH 时提示重装且不改注册',
      countAdvisory() === beforeAdvisory + 1 && fs.readFileSync(pp.unit, 'utf8') === noPath,
      'count=' + countAdvisory());
    await t.repairRegistrationIfDrifted(fullSpace, pp);
    check('S3 Linux advisory 只记一次', countAdvisory() === beforeAdvisory + 1, 'count=' + countAdvisory());
  } finally {
    try { execFileSync('/bin/bash', ['-c', 'chmod -R u+w ' + JSON.stringify(tmp) + ' 2>/dev/null; rm -rf ' + JSON.stringify(tmp)]); } catch (e) { /* best-effort */ }
  }

  console.log('');
  if (failures > 0) { console.error('registration-drift-linux tests FAILED (' + failures + ')'); process.exit(1); }
  console.log('registration-drift-linux tests passed (node-gone drift, quoted ExecStart, PATH advisory)');
})().catch((e) => { console.error('registration-drift-linux tests crashed: ' + (e && e.stack || e)); process.exit(1); });