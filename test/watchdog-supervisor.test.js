// macOS watchdog supervision identity tests.
//
// TCC attributes Documents/Desktop/FDA access to the responsible process. A
// launchd-owned node has its own identity; a watchdog nohup'ed from the web
// process inherits the web's chain and later hands that identity to every web
// it launches. These tests pin the invariant that on macOS every resident
// watchdog (re)start goes through launchctl and replaces a live orphan first.
//
// Runs with a fake launchctl (DSH_DAEMON_TEST_LAUNCHCTL) so no real launchd
// job or real host daemon is ever touched.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

process.env.DSH_DAEMON_TEST_HOOK = '1';
process.env.DSH_DAEMON_AUTOREGEN = '0';
process.env.DSH_DAEMON_NO_SYSTEM = '1';
const plugin = require(path.join(__dirname, '..', 'lib', 'index.js'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daemon-supervisor-'));
const home = path.join(tmp, 'home');
const dshHome = path.join(home, '.dsh');
const daemonDir = path.join(dshHome, 'daemon');
const pidFile = path.join(daemonDir, '.dsh-watchdog.pid');
const fakeDir = path.join(tmp, 'fake-launchctl');
const fakeLog = path.join(fakeDir, 'log');
const statePid = path.join(fakeDir, 'running.pid');
const stateLoaded = path.join(fakeDir, 'loaded');
const stubPath = path.join(tmp, 'stub', 'watchdog.js');
const fakeLaunchctl = path.join(tmp, 'fake-launchctl.js');
const fakeDsh = path.join(tmp, 'fake-dsh');
const fakeDshBin = path.join(fakeDsh, 'lib', 'bin.js');
const PORT = 3197;

let failures = 0;
function check(name, cond, extra) {
  if (cond) { console.log('  [ok]   ' + name); return; }
  failures += 1;
  console.log('  [FAIL] ' + name + (extra === undefined ? '' : '  -> ' + extra));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function alive(pid) {
  if (!pid) return false;
  try {
    const st = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return !!st && !/^Z/.test(st);
  } catch (e) { return false; }
}

fs.mkdirSync(fakeDir, { recursive: true });
fs.mkdirSync(path.dirname(stubPath), { recursive: true });
fs.mkdirSync(path.dirname(fakeDshBin), { recursive: true });
fs.writeFileSync(fakeDshBin, '#!/usr/bin/env node\nconsole.log("fake dsh");\n', 'utf8');
fs.writeFileSync(path.join(fakeDsh, 'package.json'),
  JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.4' }, null, 2), 'utf8');

// Minimal stand-in for the generated watchdog: records its PID in the file
// named by the fake launchd and stays alive until killed.
fs.writeFileSync(stubPath, [
  "#!/usr/bin/env node",
  "const fs = require('fs'); const p = require('path');",
  "const f = process.env.FAKE_STUB_PIDFILE;",
  "if (f) { try { fs.mkdirSync(p.dirname(f), { recursive: true }); fs.writeFileSync(f, String(process.pid)); } catch (e) {} }",
  "setInterval(() => {}, 1000);",
  "process.on('SIGTERM', () => process.exit(0));",
  "",
].join('\n'), 'utf8');

// Fake launchctl: model loaded/running state and spawn the stub on load or
// kickstart. FAKE_LC_FAIL_LOAD / FAKE_LC_FAIL_KICKSTART exercise failures.
fs.writeFileSync(fakeLaunchctl, [
  "#!/usr/bin/env node",
  "const fs = require('fs'); const p = require('path'); const CP = require('child_process');",
  "const dir = process.env.FAKE_LC_DIR;",
  "const log = (...a) => fs.appendFileSync(p.join(dir, 'log'), a.join(' ') + '\\n');",
  "const args = process.argv.slice(2); log(args.join(' '));",
  "const statePid = p.join(dir, 'running.pid'); const loaded = p.join(dir, 'loaded');",
  "const alive = (n) => { try { const s = CP.execFileSync('/bin/ps', ['-p', String(n), '-o', 'stat='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); return !!s && !/^Z/.test(s); } catch (e) { return false; } };",
  "const readPid = () => { try { return Number(fs.readFileSync(statePid, 'utf8').trim()); } catch (e) { return 0; } };",
  "const killRunning = () => { const n = readPid(); if (n && n !== process.pid) { try { process.kill(n, 'SIGKILL'); } catch (e) {} } try { fs.unlinkSync(statePid); } catch (e) {} };",
  "const startJob = () => {",
  "  if (process.env.FAKE_LC_NO_PID === '1') return;",
  "  const child = CP.spawn(process.execPath, [process.env.FAKE_LC_STUB], { detached: true, stdio: 'ignore', env: Object.assign({}, process.env, { FAKE_STUB_PIDFILE: process.env.FAKE_LC_PIDFILE }) });",
  "  child.unref(); fs.writeFileSync(statePid, String(child.pid));",
  "};",
  "const label = args[1] || 'com.deepseek-ai.dsh-watchdog';",
  "if (args[0] === 'list') {",
  "  const n = readPid();",
  "  if (n && alive(n)) { console.log('{ \"Label\" = \"' + label + '\"; \"PID\" = ' + n + '; }'); process.exit(0); }",
  "  if (fs.existsSync(loaded)) { console.log('{ \"Label\" = \"' + label + '\"; \"LastExitStatus\" = 0; }'); process.exit(0); }",
  "  console.error('Could not find service \"' + label + '\" in domain for port'); process.exit(113);",
  "}",
  "if (args[0] === 'load') {",
  "  if (process.env.FAKE_LC_FAIL_LOAD === '1') { console.error('Bootstrap failed: 5: Input/output error'); process.exit(1); }",
  "  killRunning(); fs.writeFileSync(loaded, '1'); startJob(); process.exit(0);",
  "}",
  "if (args[0] === 'unload') { killRunning(); try { fs.unlinkSync(loaded); } catch (e) {} process.exit(0); }",
  "if (args[0] === 'kickstart') {",
  "  if (process.env.FAKE_LC_FAIL_KICKSTART === '1') { console.error('Could not find service'); process.exit(113); }",
  "  killRunning(); fs.writeFileSync(loaded, '1'); startJob(); process.exit(0);",
  "}",
  "console.error('fake launchctl: unsupported ' + args.join(' ')); process.exit(2);",
  "",
].join('\n'), 'utf8');
fs.chmodSync(fakeLaunchctl, 0o755);

Object.assign(process.env, {
  HOME: home,
  DSH_HOME: dshHome,
  DSH_DAEMON_DSH_BIN: fakeDshBin,
  DSH_DAEMON_CLI_DIR: path.join(tmp, 'bin'),
  DSH_DAEMON_TEST_LAUNCHCTL: fakeLaunchctl,
  FAKE_LC_DIR: fakeDir,
  FAKE_LC_STUB: stubPath,
  FAKE_LC_PIDFILE: pidFile,
});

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
    shell, fs: fsMock,
    timer: { timeout: (ms) => sleep(ms), interval(fn, ms) { const id = setInterval(fn, ms); return () => clearInterval(id); } },
    webServer: { port: PORT, register() { return () => {}; } },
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

function resetFake() {
  fs.mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
  for (const f of [fakeLog, statePid, stateLoaded, pidFile]) {
    try { fs.unlinkSync(f); } catch (e) { /* absent */ }
  }
}
function readFakeLog() {
  try { return fs.readFileSync(fakeLog, 'utf8'); } catch (e) { return ''; }
}
function spawnStub() {
  const child = spawn(process.execPath, [stubPath], {
    detached: true, stdio: 'ignore',
    env: Object.assign({}, process.env, { FAKE_STUB_PIDFILE: pidFile }),
  });
  child.unref();
  return child.pid;
}
function killPidFile() {
  try {
    const n = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (n) { try { process.kill(n, 'SIGKILL'); } catch (e) {} }
  } catch (e) { /* absent */ }
  try { fs.unlinkSync(pidFile); } catch (e) {}
}

(async () => {
  await plugin.apply(makeCtx());
  const t = plugin.__test;
  const p = t.paths({ home, dshHome, port: PORT });
  const full = { home, dshHome, port: PORT, nodePath: process.execPath };

  try {
    // ---- 1. registered-but-not-running job + live orphan ------------------
    resetFake();
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.writeFileSync(p.plist, t.plistContent(full, p), 'utf8');
    fs.writeFileSync(stateLoaded, '1');
    const orphan1 = spawnStub();
    await sleep(250);
    check('前提：孤儿 watchdog 存活且 pid 文件指向它',
      alive(orphan1) && Number(fs.readFileSync(pidFile, 'utf8').trim()) === orphan1);
    const r1 = await t.startWatchdogViaLaunchd(p, { reloadPlist: false });
    check('1 通过 launchd 启动成功', r1.ok && r1.mode === 'launchd' && alive(r1.pid), JSON.stringify(r1));
    check('1 孤儿 watchdog 已被替换（不是 launchd 名下）', !alive(orphan1));
    check('1 pid 文件指向 launchd 的 PID', Number(fs.readFileSync(pidFile, 'utf8').trim()) === r1.pid);
    check('1 走 kickstart -k（不是 nohup/load）',
      /kickstart -k gui\/\d+\/com\.deepseek-ai\.dsh-watchdog/.test(readFakeLog()) &&
      !/^load /m.test(readFakeLog()), readFakeLog());

    // ---- 2. re-written plist -> unload then load --------------------------
    resetFake();
    fs.writeFileSync(stateLoaded, '1');
    const orphan2 = spawnStub();
    await sleep(250);
    const r2 = await t.startWatchdogViaLaunchd(p, { reloadPlist: true });
    check('2 plist 变更后 load 成功', r2.ok && alive(r2.pid), JSON.stringify(r2));
    check('2 先 unload 再 load -w plist',
      readFakeLog().indexOf('unload ' + p.plist) !== -1 &&
      readFakeLog().indexOf('load -w ' + p.plist) !== -1, readFakeLog());
    check('2 旧孤儿被替换', !alive(orphan2));
    check('2 没有 kickstart 调用', readFakeLog().indexOf('kickstart') === -1, readFakeLog());

    // ---- 3. job not registered at all + live orphan ----------------------
    resetFake();
    try { fs.unlinkSync(stateLoaded); } catch (e) {} // absent -> list exits 113
    const orphan3 = spawnStub();
    await sleep(250);
    const r3 = await t.startWatchdogViaLaunchd(p, { reloadPlist: false });
    check('3 未注册时 load 成功', r3.ok && alive(r3.pid), JSON.stringify(r3));
    check('3 未注册路径走 load -w（不是 kickstart）',
      readFakeLog().indexOf('load -w ' + p.plist) !== -1 &&
      readFakeLog().indexOf('kickstart') === -1, readFakeLog());
    check('3 孤儿被替换', !alive(orphan3));

    // ---- 4. kickstart unavailable -> fall back to unload + load ----------
    resetFake();
    fs.writeFileSync(stateLoaded, '1');
    process.env.FAKE_LC_FAIL_KICKSTART = '1';
    const r4 = await t.startWatchdogViaLaunchd(p, { reloadPlist: false });
    delete process.env.FAKE_LC_FAIL_KICKSTART;
    check('4 kickstart 失败后回退 unload+load 成功', r4.ok && alive(r4.pid), JSON.stringify(r4));
    check('4 日志同时有 kickstart 失败尝试与 load', /kickstart/.test(readFakeLog()) && /load -w /.test(readFakeLog()), readFakeLog());

    // ---- 5. load failure is reported, not silently called success --------
    resetFake();
    fs.writeFileSync(stateLoaded, '1');
    process.env.FAKE_LC_FAIL_LOAD = '1';
    const r5 = await t.startWatchdogViaLaunchd(p, { reloadPlist: true });
    delete process.env.FAKE_LC_FAIL_LOAD;
    check('5 load 失败返回 ok=false 且 stage=load', !r5.ok && r5.stage === 'load' && /exit=1/.test(r5.reason), JSON.stringify(r5));

    // ---- 6. job runs but never reports a PID -> wait times out honestly ---
    resetFake();
    fs.writeFileSync(stateLoaded, '1');
    process.env.FAKE_LC_NO_PID = '1';
    const r6 = await t.startWatchdogViaLaunchd(p, { reloadPlist: false });
    delete process.env.FAKE_LC_NO_PID;
    check('6 无 PID 时返回 ok=false 且 stage=wait', !r6.ok && r6.stage === 'wait', JSON.stringify(r6));

    // ---- 7. plugin boot repair: current plist + orphan -> launchd takeover -
    if (process.platform !== 'darwin') {
      console.log('  [skip] 7/8 plugin boot repair/regeneration（平台不是 darwin，只跑 helper 断言）');
    } else {
      resetFake();
      process.env.DSH_DAEMON_NO_SYSTEM = '0';
      process.env.DSH_DAEMON_AUTOREGEN = '0';
      const fullCfg = { home, dshHome, port: PORT, nodePath: process.execPath };
      fs.writeFileSync(p.plist, t.plistContent(fullCfg, p), 'utf8');
      fs.writeFileSync(stateLoaded, '1');
      const orphan7 = spawnStub();
      await sleep(250);
      await t.repairRegistrationIfDrifted(fullCfg, p);
      const newPid7 = Number(fs.readFileSync(pidFile, 'utf8').trim());
      check('7 boot 自愈把孤儿 watchdog 迁回 launchd', alive(newPid7) && newPid7 !== orphan7 && !alive(orphan7),
        'old=' + orphan7 + ' new=' + newPid7);
      const wlog7 = fs.readFileSync(p.watchdogLog, 'utf8');
      check('7 boot 自愈留下 reconciled 日志', wlog7.indexOf('reconciled watchdog supervisor') !== -1, wlog7.slice(-500));
      check('7 走 kickstart 而不是 nohup', /kickstart -k /.test(readFakeLog()), readFakeLog());
      killPidFile();

      // ---- 8. package-upgrade regeneration restarts through launchd --------
      resetFake();
      process.env.DSH_DAEMON_AUTOREGEN = '1';
      fs.writeFileSync(p.plist, t.plistContent(fullCfg, p), 'utf8');
      fs.writeFileSync(path.join(daemonDir, '.daemon-port'), String(PORT));
      fs.writeFileSync(p.watchdogJs, 'const GEN_VERSION = "0.0.0";\n', 'utf8');
      fs.writeFileSync(stateLoaded, '1');
      const orphan8 = spawnStub();
      await sleep(250);
      await t.regenerateWatchdogIfStale();
      const ver = require(path.join(__dirname, '..', 'package.json')).version;
      check('8 watchdog.js 已重新生成到当前版本',
        fs.readFileSync(p.watchdogJs, 'utf8').indexOf('const GEN_VERSION = "' + ver + '"') !== -1);
      const newPid8 = Number(fs.readFileSync(pidFile, 'utf8').trim());
      check('8 重生成后 watchdog 由 launchd 启动', alive(newPid8) && newPid8 !== orphan8 && !alive(orphan8),
        'old=' + orphan8 + ' new=' + newPid8);
      const wlog8 = fs.readFileSync(p.watchdogLog, 'utf8');
      check('8 日志记录 regenerated watchdog 且没有 nohup 回退',
        wlog8.indexOf('regenerated watchdog') !== -1 && wlog8.indexOf('fell back to nohup') === -1,
        wlog8.slice(-500));
      check('8 走 kickstart 而不是 nohup', /kickstart -k /.test(readFakeLog()), readFakeLog());
      killPidFile();
    }
  } finally {
    killPidFile();
    try { execFileSync('/bin/bash', ['-c', 'chmod -R u+w ' + JSON.stringify(tmp) + ' 2>/dev/null; rm -rf ' + JSON.stringify(tmp)]); } catch (e) {}
  }

  console.log('');
  if (failures > 0) { console.error('watchdog-supervisor tests FAILED (' + failures + ')'); process.exit(1); }
  console.log('watchdog-supervisor tests passed (launchd takeover, reload, fallback, boot repair, regeneration)');
})().catch((e) => {
  console.error('watchdog-supervisor tests crashed: ' + ((e && e.stack) || e));
  try { killPidFile(); } catch (e) {}
  process.exit(1);
});
