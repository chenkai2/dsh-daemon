// Persisted install settings (issue #13, item 4; v0.1.36)
//
// updateConfig() existed only as constants inside the generated watchdog. The
// boot-time regenerate (after a package upgrade) called it with no overrides,
// so the values came from the dsh web process env — an owner who installed with
// `download` silently got `restart` back, and interval/quiet-window/registry/
// trusted-host/etc. reset the same way. v0.1.36 persists the RESOLVED values to
// <dshHome>/daemon/config.json and merges them as precedence #3:
//
//   request-body override > process env > config.json > built-in default
//
// This test installs with non-default values, deletes the env vars, forces the
// same regeneration registration-drift uses for F5, and asserts the generated
// script still carries them. It also proves the operational switches are never
// captured (hard exclude).
'use strict';
process.env.DSH_DAEMON_TEST_HOOK = '1';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daemon-config-'));
const home = path.join(tmp, 'home');
const dshHome = path.join(home, '.dsh');
const daemonDir = path.join(dshHome, 'daemon');
const watchdogJs = path.join(daemonDir, 'watchdog.js');
const configJson = path.join(daemonDir, 'config.json');
const watchdogLog = path.join(daemonDir, 'logs', 'watchdog.log');
const PORT = 3087;
const CLI_DIR = path.join(tmp, 'cli-dir-marker');
const EPHEMERAL_MARKER = 'EPHEMERAL-MARKER-9d3f';
const AUTH_MARKER = 'AUTH-MARKER-9d3f';

const fakeDsh = path.join(tmp, 'fake-dsh');
const fakeDshBin = path.join(fakeDsh, 'lib', 'bin.js');
fs.mkdirSync(path.dirname(fakeDshBin), { recursive: true });
fs.writeFileSync(fakeDshBin, '#!/usr/bin/env node\nconsole.log("fake dsh");\n', 'utf8');
fs.writeFileSync(path.join(fakeDsh, 'package.json'),
  JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }, null, 2), 'utf8');

const registered = [];
// Injected atomic-rename failure for the S6 discriminator below.
let failMv = false;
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
function makeCtx() {
  const shell = {
    resolve(request) { return Object.assign({}, request, { workdir: process.cwd(), timeoutMs: request.timeoutMs || 30000 }); },
    async run(spec) {
      if (failMv && spec.command.indexOf('mv -f ') === 0 && spec.command.indexOf('config.json') !== -1) {
        return { exitCode: 1, stdout: { text: '', truncated: false }, stderr: { text: 'injected rename failure', truncated: false } };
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
  try {
    const pids = execFileSync('/bin/bash', ['-c', "pgrep -f '" + tmp + "' 2>/dev/null"], { encoding: 'utf8' });
    for (const pid of pids.split('\n').map((s) => s.trim()).filter(Boolean)) {
      try { process.kill(Number(pid), 'SIGKILL'); } catch (e) { /* gone */ }
    }
  } catch (e) { /* nothing matched */ }
}
function forceRegenerate() {
  fs.writeFileSync(watchdogJs,
    fs.readFileSync(watchdogJs, 'utf8').replace(/const GEN_VERSION = "[^"]*"/, 'const GEN_VERSION = "0.0.0"'),
    'utf8');
}

(async () => {
  try {
    Object.assign(process.env, {
      HOME: home, DSH_HOME: dshHome, DSH_DAEMON_NO_SYSTEM: '1', DSH_DAEMON_AUTOREGEN: '0',
      DSH_DAEMON_CLI_DIR: CLI_DIR, DSH_DAEMON_DSH_BIN: fakeDshBin,
      // non-default settings that must survive the regeneration
      DSH_DAEMON_UPDATE_MODE: 'download',
      DSH_DAEMON_UPDATE_INTERVAL: '1m',
      DSH_DAEMON_QUIET_WINDOW: '7m',
      DSH_DAEMON_NPM_REGISTRY: 'https://registry.example.test',
      DSH_DAEMON_OPEN_BROWSER: '0',
      DSH_DAEMON_TRUSTED_HOST: 'cfg.example.test',
      DSH_DAEMON_STARTUP_GRACE: '90s',
      // operational switches that must NEVER be persisted
      DSH_DAEMON_ALLOW_EPHEMERAL_HOME: EPHEMERAL_MARKER,
      DSH_DAEMON_AUTH_WAIT: AUTH_MARKER,
    });
    fs.mkdirSync(home, { recursive: true });
    const plugin = require(path.join(root, 'lib', 'index.js'));
    await plugin.apply(makeCtx());
    const t = plugin.__test;
    const p = t.paths({ home, dshHome, port: PORT });
    const install = registered.find((t) => t.name === 'dsh_daemon_install');
    await install.execute({ port: PORT }, {});
    killSpawned();

    // ---- install persisted the RESOLVED values ---------------------------
    check('install 写出 config.json', fs.existsSync(configJson));
    const record = fs.existsSync(configJson) ? JSON.parse(fs.readFileSync(configJson, 'utf8')) : { settings: {} };
    const s = record.settings || {};
    check('config.json version=1 且带 updatedAt', record.version === 1 && typeof record.updatedAt === 'string');
    check('updateMode 存成 "download"', s.updateMode === 'download', JSON.stringify(s));
    check('updateIntervalMs 存成毫秒数 60000', s.updateIntervalMs === 60000, String(s.updateIntervalMs));
    check('quietWindowMs 存成毫秒数 420000', s.quietWindowMs === 420000, String(s.quietWindowMs));
    check('openBrowser 存成布尔 false', s.openBrowser === false);
    check('npmRegistry / trustedHost / startupGraceMs 都是解析后的值',
      s.npmRegistry === 'https://registry.example.test' && s.trustedHost === 'cfg.example.test' && s.startupGraceMs === 90000,
      JSON.stringify(s));
    if (process.platform !== 'win32') {
      check('S6/2 config.json 以 0600 落盘（可能含 registry 凭据）',
        (fs.statSync(configJson).mode & 0o777) === 0o600, (fs.statSync(configJson).mode & 0o777).toString(8));
    }
    check('S6/1 原子写 tmp 名字带 pid 且每次唯一', typeof t.configTmpPath === 'function' && (() => {
      const a = t.configTmpPath(p);
      const b = t.configTmpPath(p);
      return a !== b && a.indexOf('.' + process.pid + '.') !== -1 && /\.tmp$/.test(a);
    })(), typeof t.configTmpPath === 'function' ? t.configTmpPath(p) : '<missing>');
    check('S6/1 不会使用固定的 config.json.tmp', !fs.existsSync(configJson + '.tmp'));

    // ---- hard exclude: operational switches are not settings -------------
    const rawConfig = fs.existsSync(configJson) ? fs.readFileSync(configJson, 'utf8') : '';
    check('config.json 不含任何 DSH_DAEMON_* 变量名', rawConfig.indexOf('DSH_DAEMON_') === -1);
    check('DSH_DAEMON_CLI_DIR 的路径没有被持久化', rawConfig.indexOf(CLI_DIR) === -1);
    check('DSH_DAEMON_ALLOW_EPHEMERAL_HOME 的值没有被持久化', rawConfig.indexOf(EPHEMERAL_MARKER) === -1);
    check('DSH_DAEMON_AUTH_WAIT 的值没有被持久化', rawConfig.indexOf(AUTH_MARKER) === -1);
    check('config.json 里没有 NO_SYSTEM / AUTOREGEN / TEST_HOOK 键',
      ['NO_SYSTEM', 'AUTOREGEN', 'TEST_HOOK', 'ALLOW_EPHEMERAL', 'CLI_DIR', 'AUTH_WAIT'].every((k) => rawConfig.indexOf(k) === -1));

    // ---- simulate the package-upgrade regeneration: env vars are GONE ----
    for (const k of ['DSH_DAEMON_UPDATE_MODE', 'DSH_DAEMON_UPDATE_INTERVAL', 'DSH_DAEMON_QUIET_WINDOW',
      'DSH_DAEMON_NPM_REGISTRY', 'DSH_DAEMON_OPEN_BROWSER', 'DSH_DAEMON_TRUSTED_HOST', 'DSH_DAEMON_STARTUP_GRACE']) delete process.env[k];
    const ver = require(path.join(root, 'package.json')).version;
    forceRegenerate();
    process.env.DSH_DAEMON_AUTOREGEN = '1';
    await plugin.apply(makeCtx());                       // boot hook: stale => regenerate
    const regenerated = await waitFor(
      () => fs.readFileSync(watchdogJs, 'utf8').indexOf('const GEN_VERSION = "' + ver + '"') !== -1, 15000);
    killSpawned();
    let text = fs.readFileSync(watchdogJs, 'utf8');
    check('重生成完成', regenerated);
    // Red before the fix: without config.json these all came back as defaults.
    check('重生成后 UPDATE_MODE 仍是 "download"（不再回退 restart）',
      text.indexOf('const UPDATE_MODE = "download";') !== -1,
      (text.match(/const UPDATE_MODE = [^\n]*/) || ['<none>'])[0]);
    check('重生成后 UPDATE_INTERVAL_MS 仍是 60000',
      text.indexOf('const UPDATE_INTERVAL_MS = 60000;') !== -1,
      (text.match(/const UPDATE_INTERVAL_MS = [^\n]*/) || ['<none>'])[0]);
    check('重生成后 QUIET_WINDOW_MS 仍是 420000',
      text.indexOf('const QUIET_WINDOW_MS = 420000;') !== -1);
    check('重生成后 OPEN_BROWSER 仍是 0', text.indexOf('const OPEN_BROWSER = 0;') !== -1);
    check('重生成后仍带可信 Host / registry / 启动宽限期',
      text.indexOf('DSH_DAEMON_TRUSTED_HOST || "cfg.example.test"') !== -1 &&
      text.indexOf('const NPM_REGISTRY = "https://registry.example.test";') !== -1 &&
      text.indexOf('const STARTUP_GRACE_MS = 90000;') !== -1);

    // ---- S1/7: a CORRUPT config.json is salvaged, not reset to defaults --
    // A half-written file used to fall back to restart/6h and overwrite the
    // record, silently losing download/1m — the same loss S6 exists to prevent.
    fs.writeFileSync(configJson, '{"version":1,"settings":', 'utf8');
    await plugin.apply(makeCtx());
    const healedCorrupt = await waitFor(() => {
      try { return !!JSON.parse(fs.readFileSync(configJson, 'utf8')).settings; } catch (e) { return false; }
    }, 10000);
    const healedSettings = healedCorrupt ? JSON.parse(fs.readFileSync(configJson, 'utf8')).settings : {};
    check('S7-corrupt 损坏 config.json 后 boot 仍保留 download/60000',
      healedCorrupt && healedSettings.updateMode === 'download' && healedSettings.updateIntervalMs === 60000,
      JSON.stringify(healedSettings).slice(0, 200));
    const corruptLog = fs.existsSync(watchdogLog) ? fs.readFileSync(watchdogLog, 'utf8') : '';
    check('S7-corrupt 日志说明 unreadable 后从 watchdog 抢救',
      corruptLog.indexOf('config.json unreadable') !== -1 &&
      corruptLog.indexOf('config.json corrupt') !== -1,
      corruptLog.split('\n').filter((l) => l.indexOf('config.json') !== -1).slice(-3).join(' | '));

    // ---- a value that really changes logs one line ----------------------
    process.env.DSH_DAEMON_UPDATE_MODE = 'restart';
    forceRegenerate();
    await plugin.apply(makeCtx());
    const changed = await waitFor(
      () => fs.readFileSync(watchdogJs, 'utf8').indexOf('const UPDATE_MODE = "restart";') !== -1, 15000);
    killSpawned();
    text = fs.readFileSync(watchdogJs, 'utf8');
    check('显式改成 restart 后重生成写入 "restart"', changed);
    const logText = fs.existsSync(watchdogLog) ? fs.readFileSync(watchdogLog, 'utf8') : '';
    check('设置变化时 watchdog.log 记一行 `setting updateMode: download -> restart`',
      logText.indexOf('[plugin] setting updateMode: download -> restart') !== -1,
      logText.split('\n').filter((l) => l.indexOf('setting ') !== -1).slice(-3).join(' | '));

    // ---- S2: an EXPLICIT empty override clears a persisted value ----------
    // The CLI forwards every DSH_DAEMON_* from the invoking shell, including
    // empty ones. `DSH_DAEMON_TRUSTED_HOST= dsh-daemon install` must clear the
    // persisted host, not silently inherit it again.
    delete process.env.DSH_DAEMON_TRUSTED_HOST;
    delete process.env.DSH_DAEMON_NPM_REGISTRY;
    await t.doInstall(PORT, { DSH_DAEMON_TRUSTED_HOST: '', DSH_DAEMON_NPM_REGISTRY: '' });
    killSpawned();
    let cleared = JSON.parse(fs.readFileSync(configJson, 'utf8')).settings;
    check('S2 空 override 清掉持久化的 trustedHost', cleared.trustedHost === '', JSON.stringify(cleared.trustedHost));
    check('S2 空 override 把 registry 清回默认', cleared.npmRegistry === 'https://registry.npmjs.org', cleared.npmRegistry);
    let clearedText = fs.readFileSync(watchdogJs, 'utf8');
    check('S2 生成脚本里 trustedHost 已清空、registry 回默认',
      clearedText.indexOf('DSH_DAEMON_TRUSTED_HOST || ""') !== -1 &&
      clearedText.indexOf('const NPM_REGISTRY = "https://registry.npmjs.org";') !== -1);

    // A MISSING key still inherits: process env first, then config.
    process.env.DSH_DAEMON_TRUSTED_HOST = 'inherited.example.test';
    await t.doInstall(PORT, {});
    killSpawned();
    let inherited = JSON.parse(fs.readFileSync(configJson, 'utf8')).settings;
    check('S2 不传 key 时仍然继承进程 env', inherited.trustedHost === 'inherited.example.test', inherited.trustedHost);
    delete process.env.DSH_DAEMON_TRUSTED_HOST;
    await t.doInstall(PORT, {});
    killSpawned();
    inherited = JSON.parse(fs.readFileSync(configJson, 'utf8')).settings;
    check('S2 不传 key 且 env 为空时继承 config', inherited.trustedHost === 'inherited.example.test', inherited.trustedHost);

    // ---- S7: credentials in a registry URL must not reach the log ---------
    process.env.DSH_DAEMON_NPM_REGISTRY = 'https://user:tok3n@registry.example.test';
    forceRegenerate();
    await plugin.apply(makeCtx());
    await waitFor(
      () => fs.readFileSync(watchdogJs, 'utf8').indexOf('const NPM_REGISTRY = "https://user:tok3n@registry.example.test";') !== -1,
      15000);
    killSpawned();
    const redactedLog = fs.readFileSync(watchdogLog, 'utf8');
    check('S7 设置变更日志脱敏 userinfo（不含 tok3n）',
      redactedLog.indexOf('tok3n') === -1 &&
      redactedLog.indexOf('setting npmRegistry: https://registry.npmjs.org -> https://***@registry.example.test') !== -1,
      redactedLog.split('\n').filter((l) => l.indexOf('npmRegistry') !== -1).slice(-2).join(' | '));

    // ---- S1: deleting config.json is not a SILENT reset ------------------
    for (const k of ['DSH_DAEMON_UPDATE_MODE', 'DSH_DAEMON_NPM_REGISTRY', 'DSH_DAEMON_TRUSTED_HOST',
      'DSH_DAEMON_UPDATE_INTERVAL', 'DSH_DAEMON_QUIET_WINDOW', 'DSH_DAEMON_OPEN_BROWSER',
      'DSH_DAEMON_STARTUP_GRACE']) delete process.env[k];
    fs.unlinkSync(configJson);
    await plugin.apply(makeCtx());                       // script current, config missing
    const salvagedBack = await waitFor(() => fs.existsSync(configJson), 10000);
    const salvagedSettings = salvagedBack ? JSON.parse(fs.readFileSync(configJson, 'utf8')).settings : {};
    check('S1 缺失 config.json 时从旧 watchdog 抢救并回写', salvagedBack && salvagedSettings.updateMode === 'restart',
      JSON.stringify(salvagedSettings));
    check('S1 抢救写一行日志',
      fs.readFileSync(watchdogLog, 'utf8').indexOf('settings salvaged from existing watchdog (config.json missing)') !== -1);
    const tmpFiles = () => fs.readdirSync(daemonDir).filter((f) => /^config\.json\..*\.tmp$/.test(f));
    check('S6 config.json 原子写不残留 .tmp', tmpFiles().length === 0, tmpFiles().join(','));

    // ---- S6 test discriminator: when the atomic rename FAILS, the previous
    // config.json must stay byte-identical and the staged tmp must be removed.
    // A plain writeFile implementation overwrites the file here and fails.
    const beforeBuf = fs.readFileSync(configJson);
    const beforeSettings = JSON.parse(beforeBuf.toString()).settings;
    failMv = true;
    await t.persistConfig(p, Object.assign({}, beforeSettings, { updateMode: 'download', updateIntervalMs: 1234 }));
    failMv = false;
    check('S6 rename 失败时旧 config.json 逐字节未变', fs.readFileSync(configJson).equals(beforeBuf));
    check('S6 rename 失败后清理 tmp', tmpFiles().length === 0, tmpFiles().join(','));
    check('S6 rename 失败写一行日志',
      fs.readFileSync(watchdogLog, 'utf8').indexOf('could not replace config.json') !== -1);
  } finally {
    killSpawned();
    try { execFileSync('/bin/bash', ['-c', 'chmod -R u+w ' + JSON.stringify(tmp) + ' 2>/dev/null; rm -rf ' + JSON.stringify(tmp)]); } catch (e) { /* best-effort */ }
  }

  console.log('');
  if (failures > 0) { console.error('config-persistence tests FAILED (' + failures + ')'); process.exit(1); }
  console.log('config-persistence tests passed (resolved values survive regeneration, change logged, switches excluded)');
})().catch((e) => { console.error('config-persistence tests crashed: ' + (e && e.stack || e)); process.exit(1); });
