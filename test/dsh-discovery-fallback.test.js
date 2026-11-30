// dsh CLI discovery fallbacks (issue #13, item 1; v0.1.36)
//
// A dsh installed with a user prefix (`npm i -g --prefix ~/.local`) is invisible
// to a GUI-launched `dsh web`: ~/.local/bin is not on its PATH, and
// `npm root -g` reports Homebrew's root. Before v0.1.36 install/reinstall died
// with "dsh CLI not found on PATH", and the boot-time drift repair skipped its
// work silently (empty catch). This file runs the real plugin in-process
// against a temp HOME with a curated PATH that contains node but NO dsh, so
// only the new fallbacks can find the fake package.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');

const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daemon-discovery-'));
const home = path.join(tmp, 'home');
const dshHome = path.join(home, '.dsh');
const daemonDir = path.join(dshHome, 'daemon');
const watchdogJs = path.join(daemonDir, 'watchdog.js');
const PORT = 3086;
// Set when a check has to call the command route; filled by makeCtx().
const routes = [];

// Curated PATH: node only, no dsh/npm/pnpm. The shell mock always uses this,
// so `command -v dsh` and `npm root -g` cannot rescue the old implementation.
const binDir = path.join(tmp, 'bin');
fs.mkdirSync(binDir, { recursive: true });
fs.symlinkSync(process.execPath, path.join(binDir, 'node'));
const CURATED_PATH = [binDir, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');

function writeDshPackage(dir, version) {
  const bin = path.join(dir, 'lib', 'bin.js');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '#!/usr/bin/env node\nconsole.log("fake dsh ' + version + '");\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh', version }, null, 2), 'utf8');
  return bin;
}
// Candidate 6: ~/.local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js
const localDshBin = writeDshPackage(path.join(home, '.local', 'lib', 'node_modules', '@deepseek-ai', 'dsh'), '0.2.2-rc.5');
// Used by the command-route case: a second, different install location.
const otherDshBin = writeDshPackage(path.join(tmp, 'opt', 'other-dsh'), '0.2.2-rc.6');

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
      const env = Object.assign({}, process.env, { PATH: CURATED_PATH });
      let stdout = '', stderr = '', exitCode = 0;
      try {
        stdout = execFileSync('/bin/bash', ['-c', spec.command], {
          encoding: 'utf8', timeout: spec.timeoutMs || 30000, stdio: ['ignore', 'pipe', 'pipe'], env,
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
    webServer: {
      port: 3080,
      register(def) { routes.push(def); return () => {}; },
    },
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
const registered = [];

function killSpawned() {
  try {
    const wpid = fs.readFileSync(path.join(daemonDir, '.dsh-watchdog.pid'), 'utf8').trim();
    if (wpid) process.kill(Number(wpid), 'SIGKILL');
  } catch (e) { /* gone */ }
  try {
    const pids = execFileSync('/bin/bash', ['-c',
      "pgrep -f '" + tmp + "' 2>/dev/null"], { encoding: 'utf8' });
    for (const pid of pids.split('\n').map((s) => s.trim()).filter(Boolean)) {
      try { process.kill(Number(pid), 'SIGKILL'); } catch (e) { /* gone */ }
    }
  } catch (e) { /* nothing matched */ }
}

// POST through the captured /dsh-daemon/command handler (same shape the CLI's
// curl produces: no Origin header, JSON body).
function postCommand(body) {
  const route = routes.find((r) => r.path === '/dsh-daemon/command');
  if (!route) return Promise.reject(new Error('/dsh-daemon/command route not registered'));
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.headers = {};
    const res = {
      code: 0,
      writeHead(code) { this.code = code; },
      end(text) {
        try { resolve({ code: this.code, body: JSON.parse(text) }); } catch (e) { reject(e); }
      },
    };
    try {
      route.handler(req, res);
      req.emit('data', Buffer.from(JSON.stringify(body)));
      req.emit('end');
    } catch (e) { reject(e); }
  });
}

(async () => {
  try {
    for (const k of ['DSH_DAEMON_DSH_BIN', 'DSH_DAEMON_UPDATE_MODE', 'DSH_DAEMON_UPDATE_INTERVAL', 'DSH_DAEMON_AUTO_UPDATE']) delete process.env[k];
    Object.assign(process.env, {
      HOME: home, DSH_HOME: dshHome, DSH_DAEMON_NO_SYSTEM: '1',
      DSH_DAEMON_CLI_DIR: path.join(tmp, 'cli-bin'), DSH_DAEMON_AUTOREGEN: '0',
    });
    fs.mkdirSync(home, { recursive: true });

    const plugin = require(path.join(root, 'lib', 'index.js'));
    await plugin.apply(makeCtx());                 // registers tools + command route
    const install = registered.find((t) => t.name === 'dsh_daemon_install');
    check('注册了 dsh_daemon_install 工具', !!install);

    // ---- case 1: no override, no `dsh` on PATH, user-prefix install ------
    // Red before the fix: discover() throws 'dsh CLI not found on PATH'.
    let installError = null;
    try { await install.execute({ port: PORT }, {}); } catch (e) { installError = e; }
    check('用户前缀安装（~/.local/lib）能被 discover 回退找到，install 不抛异常',
      !installError, installError && installError.message);
    killSpawned();
    const script = fs.existsSync(watchdogJs) ? fs.readFileSync(watchdogJs, 'utf8') : '';
    check('baked DSH_BIN 就是 ~/.local/lib 里的假包（不再依赖 PATH 上有 dsh）',
      script.indexOf('const DSH_BIN = "' + fs.realpathSync(localDshBin) + '"') !== -1,
      'baked=' + ((script.match(/const DSH_BIN = "([^"]*)"/) || [])[1] || '<none>'));
    check('没有落到 npm root -g（该 PATH 下 npm 不存在）',
      script.indexOf('npm-root-marker') === -1);

    // ---- case 2: request-body DSH_DAEMON_DSH_BIN must be honored ----------
    // v0.1.33 read process.env only; the CLI forwards the invoking shell's
    // DSH_DAEMON_* through the request body, which used to be ignored for
    // discovery (issue #13, item 1.2).
    const posted = await postCommand({ cmd: 'install', port: PORT, env: { DSH_DAEMON_DSH_BIN: otherDshBin } });
    killSpawned();
    check('command 路由 install 成功', posted.code === 200 && posted.body.ok === true,
      JSON.stringify(posted.body).slice(0, 300));
    const script2 = fs.existsSync(watchdogJs) ? fs.readFileSync(watchdogJs, 'utf8') : '';
    check('请求体里的 DSH_DAEMON_DSH_BIN 覆盖进程 env（被 baked 进脚本）',
      script2.indexOf('const DSH_BIN = "' + fs.realpathSync(otherDshBin) + '"') !== -1,
      'baked=' + ((script2.match(/const DSH_BIN = "([^"]*)"/) || [])[1] || '<none>'));
  } finally {
    killSpawned();
    try { execFileSync('/bin/bash', ['-c', 'chmod -R u+w ' + JSON.stringify(tmp) + ' 2>/dev/null; rm -rf ' + JSON.stringify(tmp)]); } catch (e) { /* best-effort */ }
  }

  console.log('');
  if (failures > 0) { console.error('dsh-discovery-fallback tests FAILED (' + failures + ')'); process.exit(1); }
  console.log('dsh-discovery-fallback tests passed (~/.local user-prefix fallback + request-body override)');
})().catch((e) => { console.error('dsh-discovery-fallback tests crashed: ' + (e && e.stack || e)); process.exit(1); });
