// status must not report the on-disk package version as if it were live (issue #32)
//
// After `pnpm update` the profile has the new package, but the running dsh web
// keeps executing the OLD module until it restarts. `status` used to print only
// the on-disk version, so an upgrade that had not been activated looked live.
// Now both surfaces print installed + loaded and say a restart is what applies it.
'use strict';
process.env.DSH_DAEMON_TEST_HOOK = '1';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const ON_DISK = '9.9.9';   // installed version, deliberately not the repo's
const RUNNING = '0.1.40';  // what the "running web" claims in its marker

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daemon-statusver-'));
const home = path.join(tmp, 'home');
const dshHome = path.join(home, '.dsh');
const daemonDir = path.join(dshHome, 'daemon');
const markerPath = path.join(daemonDir, '.dsh-plugin-runtime.json');
const profilePkg = path.join(dshHome, 'profiles', 'web', 'node_modules', '@chenkai114', 'dsh-daemon', 'package.json');
const fakeDsh = path.join(tmp, 'fake-dsh');
const fakeDshBin = path.join(fakeDsh, 'lib', 'bin.js');
const PORT = 3099;

fs.mkdirSync(path.dirname(fakeDshBin), { recursive: true });
fs.writeFileSync(fakeDshBin, '#!/usr/bin/env node\nconsole.log("fake dsh");\n', 'utf8');
fs.writeFileSync(path.join(fakeDsh, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }, null, 2), 'utf8');

const registered = [];
let failures = 0;
function check(name, cond, extra) {
  if (cond) { console.log('  [ok]   ' + name); return; }
  failures += 1;
  console.log('  [FAIL] ' + name + (extra === undefined ? '' : '  -> ' + extra));
}
const brief = (s, n) => String(s || '').split('\n').slice(0, n || 8).join(' | ');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms) { const t0 = Date.now(); while (Date.now() - t0 < (ms || 3000)) { if (pred()) return true; await sleep(50); } return false; }
function makeCtx() {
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
    shell, fs: fsMock,
    timer: { timeout: (ms) => sleep(ms), interval() { return () => {}; } },
    webServer: { port: PORT, register() { return () => {}; } },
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
function writeMarker(version, pid, startedAt) {
  fs.mkdirSync(daemonDir, { recursive: true });
  fs.writeFileSync(markerPath, JSON.stringify({ version, pid, startedAt: startedAt || '2026-12-14T15:45:12.000Z' }) + '\n');
}

(async () => {
  try {
    Object.assign(process.env, {
      HOME: home, DSH_HOME: dshHome, DSH_DAEMON_NO_SYSTEM: '1', DSH_DAEMON_AUTOREGEN: '0',
      DSH_DAEMON_CLI_DIR: path.join(tmp, 'cli-bin'), DSH_DAEMON_DSH_BIN: fakeDshBin,
    });
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(daemonDir, '.daemon-installed'), new Date().toISOString());
    fs.writeFileSync(path.join(daemonDir, '.daemon-port'), String(PORT));
    fs.mkdirSync(path.dirname(profilePkg), { recursive: true });
    fs.writeFileSync(profilePkg, JSON.stringify({ name: '@chenkai114/dsh-daemon', version: ON_DISK }, null, 2));

    const plugin = require(path.join(root, 'lib', 'index.js'));
    await plugin.apply(makeCtx());
    const t = plugin.__test || {};
    const repoVersion = require(path.join(root, 'package.json')).version;

    // ---- 0. the boot hook recorded THIS process ---------------------------
    check('boot 写入运行时标记', await waitFor(() => fs.existsSync(markerPath), 3000), markerPath);
    const bootRec = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    check('boot 标记的本模块版本 = 包版本', bootRec.version === repoVersion, bootRec.version + ' vs ' + repoVersion);
    check('boot 标记的 pid = 本进程', bootRec.pid === process.pid, bootRec.pid);
    // Simulate an install from before the marker existed (0.1.42 and older).
    fs.unlinkSync(markerPath);

    // ---- 1. the shared formatter (inlined into the generated watchdog) -----
    const same = t.runtimeVersionLines(ON_DISK, { loaded: ON_DISK, pid: 1 });
    check('版本一致时只打印一行 Version', same.length === 1 && same[0] === '   Version: ' + ON_DISK, brief(same.join('\n')));
    const diff = t.runtimeVersionLines(ON_DISK, { loaded: RUNNING, pid: 7128, startedAt: '2026-12-14T15:45:12.000Z' });
    check('版本不一致时第一个行标注 (installed)', /^   Version: 9\.9\.9 \(installed\)$/.test(diff[0]), diff[0]);
    check('第二行给出运行中版本、PID、启动时间', /^   Loaded: {2}0\.1\.40 \(web PID 7128, started 2026-12-14T15:45:12\.000Z\)/.test(diff[1]), diff[1]);
    check('第二行明确「重启才生效」', diff[1].indexOf('restart dsh web to apply 9.9.9') >= 0, diff[1]);
    const unknown = t.runtimeVersionLines(ON_DISK, null);
    check('没有运行时记录时 Loaded 是 unknown', unknown.length === 2 && /Loaded: {2}unknown/.test(unknown[1]), unknown.join(' | '));

    // ---- 2. plugin doStatus ------------------------------------------------
    const statusTool = registered.find((x) => x.name === 'dsh_daemon_status');
    check('dsh_daemon_status 已注册', !!statusTool);
    let out = await statusTool.execute({});
    check('无标记：Version 标注 installed', out.indexOf('Version: ' + ON_DISK + ' (installed)') >= 0, brief(out));
    check('无标记：Loaded 报 unknown 而不是猜', out.indexOf('Loaded:  unknown') >= 0, brief(out));

    writeMarker(RUNNING, process.pid);
    out = await statusTool.execute({});
    check('有标记：仍打印 installed 版本', out.indexOf('Version: ' + ON_DISK + ' (installed)') >= 0, brief(out));
    check('有标记：Loaded 是 0.1.40 + 本进程 PID', out.indexOf('Loaded:  ' + RUNNING + ' (web PID ' + process.pid + ', started 2026-12-14T15:45:12.000Z)') >= 0, brief(out));
    check('有标记：提示重启后应用 9.9.9', out.indexOf('restart dsh web to apply ' + ON_DISK) >= 0, brief(out));

    writeMarker(ON_DISK, process.pid);
    out = await statusTool.execute({});
    check('标记与磁盘一致：退回单行 Version', out.indexOf('Version: ' + ON_DISK + '\n') >= 0 || /Version: 9\.9\.9(\s|$)/.test(out.replace('(installed)', 'X')), brief(out));
    check('标记与磁盘一致：不再出现 (installed)/Loaded', out.indexOf('(installed)') < 0 && out.indexOf('Loaded:') < 0, brief(out));

    writeMarker(RUNNING, 2147483646);   // no such pid
    out = await statusTool.execute({});
    check('标记里的 pid 已死：Loaded 退回 unknown', out.indexOf('Loaded:  unknown') >= 0, brief(out));

    // ---- 3. writeRuntimeMarker records THIS process ------------------------
    fs.unlinkSync(markerPath);
    const p = t.paths({ home, dshHome });
    await t.writeRuntimeMarker(p);
    const rec = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    check('writeRuntimeMarker 写入本模块加载的版本', rec.version === repoVersion, rec.version + ' vs ' + repoVersion);
    check('writeRuntimeMarker 写入本进程 pid', rec.pid === process.pid, rec.pid);
    check('writeRuntimeMarker 写入启动时间', typeof rec.startedAt === 'string' && /^\d{4}-\d\d-\d\dT/.test(rec.startedAt), rec.startedAt);

    // ---- 4. generated watchdog prints the SAME lines -----------------------
    writeMarker(RUNNING, process.pid);
    const cfg = { home, dshHome, nodePath: process.execPath, dshBin: fakeDshBin, dshShim: '', pnpmBin: '', port: PORT };
    const script = t.watchdogScript(cfg, p, { autoUpdate: false, updateMode: 'download', profile: 'web' });
    fs.mkdirSync(p.dir, { recursive: true });
    fs.mkdirSync(p.logDir, { recursive: true });
    fs.writeFileSync(p.watchdogJs, script);
    execFileSync(process.execPath, ['--check', p.watchdogJs], { stdio: 'pipe' });
    check('生成的 watchdog.js 通过 node --check', true);
    check('生成物包含运行时标记读取', script.indexOf('RUNTIME_MARKER') >= 0 && script.indexOf('readRuntimeMarker') >= 0);
    check('生成物内联了同一个 formatter', script.indexOf('runtimeVersionLines') >= 0 && script.indexOf('restart dsh web to apply') >= 0);
    const wout = execFileSync(process.execPath, [p.watchdogJs, '--status'], { encoding: 'utf8' });
    check('watchdog --status 打印 installed 版本', wout.indexOf('Version: ' + ON_DISK + ' (installed)') >= 0, brief(wout));
    check('watchdog --status 打印 Loaded 0.1.40', wout.indexOf('Loaded:  ' + RUNNING + ' (web PID ' + process.pid) >= 0, brief(wout));
    check('watchdog --status 与插件侧措辞一致', wout.indexOf('restart dsh web to apply ' + ON_DISK) >= 0, brief(wout));

    // ---- 5. uninstall removes the marker ----------------------------------
    const uninstallTool = registered.find((x) => x.name === 'dsh_daemon_uninstall');
    await uninstallTool.execute({});
    check('uninstall 清掉运行时标记', !fs.existsSync(markerPath));

    console.log('');
    if (failures) { console.log('status version: ' + failures + ' FAILED'); process.exit(1); }
    console.log('status version: all checks passed');
  } catch (e) {
    console.error('status version: ERROR ' + ((e && e.stack) || e));
    process.exit(1);
  }
})();
