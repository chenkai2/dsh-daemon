// registration-drift tests (v0.1.23)
//
// Comes out of a real incident: a daemon registered while DSH_HOME pointed at a
// temporary staging dir kept a LaunchAgent referencing a watchdog script under
// /tmp. Once /tmp was cleaned the registration was permanently broken, while
// `status` kept reporting the nohup-spawned watchdog as healthy.
//
// Runs the plugin IN-PROCESS against a temp HOME/DSH_HOME (so the deferred boot
// hook is observable) with DSH_DAEMON_NO_SYSTEM=1: no service manager is ever
// touched, and the watchdog the install spawns is killed before asserting.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daemon-drift-'));
const home = path.join(tmp, 'home');
const dshHome = path.join(home, '.dsh');
const daemonDir = path.join(dshHome, 'daemon');
const watchdogJs = path.join(daemonDir, 'watchdog.js');
const plist = path.join(home, 'Library', 'LaunchAgents', 'com.deepseek-ai.dsh-watchdog.plist');
const watchdogLog = path.join(daemonDir, 'logs', 'watchdog.log');
// A fake dsh CLI so this file also runs where nothing is on PATH (CI). `discover()`
// prefers DSH_DAEMON_DSH_BIN, so a realistic layout (lib/bin.js + a package.json
// with a version) exercises the same version probe, realpath and baked-path code
// as a real install. Without this the file only passed on the dev machine, which
// is exactly how its first CI run failed.
const fakeDsh = path.join(tmp, 'fake-dsh');
const fakeDshBin = path.join(fakeDsh, 'lib', 'bin.js');
fs.mkdirSync(path.dirname(fakeDshBin), { recursive: true });
fs.writeFileSync(fakeDshBin, '#!/usr/bin/env node\nconsole.log("fake dsh");\n', 'utf8');
fs.writeFileSync(path.join(fakeDsh, 'package.json'),
  JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.4' }, null, 2), 'utf8');
const IS_MAC = process.platform === 'darwin';
const TRUSTED = 'chenkai2-dsh.e.weibo.com';
// Resolved at the start of main() (test/lib/port.js): 3099 when it is free, an
// ephemeral port when this machine already has something there (a leftover run,
// another suite). Hard-coding it made concurrent runs collide with EADDRINUSE.
const { pickPort } = require('./lib/port');
let PORT = 0;
const PORT_HINT = 3099;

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

// ---- minimal ctx mock (same shapes as test/harness.js) ----------------------
function makeCtx(registered) {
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
    timer: { timeout: (ms) => sleep(ms), interval(fn, ms) { const id = setInterval(fn, ms); return () => clearInterval(id); } },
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
    const pids = execFileSync('/bin/bash', ['-c',
      "lsof -ti :" + PORT + " -sTCP:LISTEN 2>/dev/null; pgrep -f '" + tmp + "' 2>/dev/null"], { encoding: 'utf8' });
    for (const pid of pids.split('\n').map((s) => s.trim()).filter(Boolean)) {
      try { process.kill(Number(pid), 'SIGKILL'); } catch (e) { /* gone */ }
    }
  } catch (e) { /* nothing matched */ }
}

(async () => {
  try {
    PORT = await pickPort(PORT_HINT);
    Object.assign(process.env, {
      HOME: home, DSH_HOME: dshHome, DSH_DAEMON_NO_SYSTEM: '1',
      DSH_DAEMON_CLI_DIR: path.join(tmp, 'bin'), DSH_DAEMON_AUTOREGEN: '0',
      DSH_DAEMON_TRUSTED_HOST: TRUSTED,
      DSH_DAEMON_DSH_BIN: fakeDshBin,
    });
    fs.mkdirSync(home, { recursive: true });

    // ---- install through the real tool, in-process -------------------------
    const registered = [];
    const plugin = require(path.join(root, 'lib', 'index.js'));
    await plugin.apply(makeCtx(registered));                 // boot hook #1: not installed yet
    const install = registered.find((t) => t.name === 'dsh_daemon_install');
    check('注册了 dsh_daemon_install 工具', !!install);
    await install.execute({ port: PORT }, {});
    killSpawned();

    check('安装生成了 watchdog 脚本', fs.existsSync(watchdogJs));
    // Service registration is platform-specific (LaunchAgent here, a systemd unit
    // on Linux), and this file now runs in CI on ubuntu-latest. Only the macOS
    // registration assertions below are gated; the issue-#9 guard (F5/F5b) is
    // platform-independent and always runs.
    if (IS_MAC) check('安装生成了 LaunchAgent plist', fs.existsSync(plist));
    else console.log('  [skip] LaunchAgent plist（非 macOS，注册面由 systemd 承担）');
    const script = fs.readFileSync(watchdogJs, 'utf8');

    // F4: the install-time trusted host is embedded, not only read from the
    // watchdog's environment (the plugin's nohup self-start has no plist env).
    check('F4 watchdog 内嵌 DSH_DAEMON_TRUSTED_HOST 兜底值',
      script.indexOf('DSH_DAEMON_TRUSTED_HOST || "' + TRUSTED + '"') !== -1);
    check('GEN_VERSION 与 package.json 一致',
      script.indexOf('const GEN_VERSION = "' + require(path.join(root, 'package.json')).version + '"') !== -1);
    // Proves the FAKE CLI is what discover() baked — otherwise this file silently
    // depends on PATH again and only fails in CI.
    check('DSH_BIN 来自 DSH_DAEMON_DSH_BIN 假包（不依赖 PATH 上真有 dsh）',
      script.indexOf(fakeDshBin) !== -1,
      'baked=' + ((script.match(/const DSH_BIN = "([^"]*)"/) || [])[1] || '<none>'));
    if (IS_MAC) {
    check('注册指向当前 watchdog 路径（基线）',
      fs.readFileSync(plist, 'utf8').indexOf('<string>' + watchdogJs + '</string>') !== -1);

    // F3: status must call out a stale registration instead of staying green.
    fs.writeFileSync(plist, fs.readFileSync(plist, 'utf8').replace(watchdogJs, '/tmp/gone-daemon/watchdog.js'), 'utf8');
    const staleStatus = execFileSync('node', [watchdogJs, '--status'], { encoding: 'utf8' });
    check('F3 status 报 Registration stale', /Registration:\s*❌\s*stale/.test(staleStatus),
      staleStatus.split('\n').filter((l) => l.indexOf('Registration') !== -1).join(' | '));

    // F2: a later plugin boot repairs the drifted registration. NO_SYSTEM=1 keeps
    // this to file writes (no launchctl), which is exactly what users need the
    // boot hook to do for old broken installs.
    process.env.DSH_DAEMON_AUTOREGEN = '1';
    await plugin.apply(makeCtx([]));                          // boot hook #2
    const repaired = await waitFor(() => fs.existsSync(plist) &&
      fs.readFileSync(plist, 'utf8').indexOf('<string>' + watchdogJs + '</string>') !== -1, 10000);
    check('F2 自愈把注册改回当前 watchdog 路径', repaired,
      fs.readFileSync(plist, 'utf8').slice(0, 160));
    check('F2 自愈留下日志证据', (fs.existsSync(watchdogLog) ? fs.readFileSync(watchdogLog, 'utf8') : '')
      .indexOf('repaired stale LaunchAgent') !== -1);

    const healed = execFileSync('node', [watchdogJs, '--status'], { encoding: 'utf8' });
    check('F3 自愈后 status 不再报 stale', !/Registration:\s*❌\s*stale/.test(healed));

    // F6 (issue #13, item 2): ProgramArguments[0] is the node binary. A
    // `brew upgrade node` deletes the Cellar path older installs baked there;
    // the drift check used to look only at the watchdog path, so launchd was
    // left pointing at a node that no longer exists.
    const deadNode = path.join(tmp, 'Cellar', 'node', '0.0.0', 'bin', 'node');
    fs.writeFileSync(plist,
      fs.readFileSync(plist, 'utf8')
        .replace(/(<key>ProgramArguments<\/key>\s*<array>\s*<string>)[^<]*/, '$1' + deadNode),
      'utf8');
    check('F6 前提：plist 的 node 路径被改成不存在的路径',
      fs.readFileSync(plist, 'utf8').indexOf(deadNode) !== -1);
    process.env.DSH_DAEMON_AUTOREGEN = '1';
    await plugin.apply(makeCtx([]));                          // boot hook: node-path drift
    const nodeHealed = await waitFor(
      () => fs.readFileSync(plist, 'utf8').indexOf(deadNode) === -1, 10000);
    check('F6 启动自愈把失效的 node 路径换回当前 node', nodeHealed,
      fs.readFileSync(plist, 'utf8').split('\n').slice(4, 10).join(' | '));
    check('F6 自愈日志记录 node path gone',
      (fs.existsSync(watchdogLog) ? fs.readFileSync(watchdogLog, 'utf8') : '').indexOf('node path gone') !== -1);

    // F7 (S3): a pre-0.1.36 plist has no PATH. It is deliberately NOT drift
    // (rewriting could clobber a hand-edited registration), but it must be
    // visible once instead of silently staying broken.
    fs.writeFileSync(plist,
      fs.readFileSync(plist, 'utf8')
        .replace(/\n[ \t]*<key>PATH<\/key>\s*\n[ \t]*<string>[^<]*<\/string>/, ''),
      'utf8');
    check('F7 前提：plist 已去掉 PATH', fs.readFileSync(plist, 'utf8').indexOf('<key>PATH</key>') === -1);
    const noPathPlist = fs.readFileSync(plist, 'utf8');
    const advisoryCount = () => {
      const text = fs.existsSync(watchdogLog) ? fs.readFileSync(watchdogLog, 'utf8') : '';
      return (text.match(/registration lacks PATH \(pre-0\.1\.36\)/g) || []).length;
    };
    const advisoryBefore = advisoryCount();
    await plugin.apply(makeCtx([]));                          // config current, plist lacks PATH
    const advised = await waitFor(() => advisoryCount() > advisoryBefore, 10000);
    check('F7 缺 PATH 时提示重装且不改写注册', advised && fs.readFileSync(plist, 'utf8') === noPathPlist,
      fs.readFileSync(plist, 'utf8').indexOf('<key>PATH</key>') !== -1 ? 'plist was rewritten' : 'no advisory');
    await plugin.apply(makeCtx([]));
    await sleep(600);
    check('F7 advisory 只记一次', advisoryCount() === advisoryBefore + 1,
      'count=' + advisoryCount());

    // S3 follow-up: restoring PATH re-arms the advisory; removing it again must
    // speak again (the marker is cleared while PATH is present).
    const withPath = noPathPlist.replace('</dict>\n</plist>',
      '  <key>PATH</key>\n  <string>/usr/bin:/bin</string>\n</dict>\n</plist>');
    fs.writeFileSync(plist, withPath, 'utf8');
    await plugin.apply(makeCtx([]));
    const markerGone = await waitFor(
      () => !fs.existsSync(path.join(daemonDir, '.daemon-path-advisory')), 10000);
    check('F7 PATH 恢复后清除 advisory 标记', markerGone);
    fs.writeFileSync(plist, noPathPlist, 'utf8');
    await plugin.apply(makeCtx([]));
    const readvised = await waitFor(() => advisoryCount() === advisoryBefore + 2, 10000);
    check('F7 PATH 再次缺失时重新提示', readvised, 'count=' + advisoryCount());
    } else {
      console.log('  [skip] F3/F2 注册自愈（仅 macOS：断言对象是 LaunchAgent plist）');
    }

    // ---- F5 (issue #9): an upgrade-triggered regeneration must REUSE the
    // install port. discover() lets an explicit portArg win over every other
    // source (env, ctx.webServer.port, DEFAULT_PORT), and the boot hook used to
    // pass DEFAULT_PORT as a harmless-looking placeholder while computing
    // paths() — so the regenerated script baked 3080, health-checked a port the
    // user never installed on, and restarted the web forever.
    const ver = require(path.join(root, 'package.json')).version;
    fs.writeFileSync(
      path.join(daemonDir, 'watchdog.js'),
      fs.readFileSync(path.join(daemonDir, 'watchdog.js'), 'utf8')
        .replace(/const GEN_VERSION = "[^"]*"/, 'const GEN_VERSION = "0.0.0"'),
      'utf8');
    process.env.DSH_DAEMON_AUTOREGEN = '1';
    await plugin.apply(makeCtx([]));                          // boot hook #3: stale => regenerate
    const regenerated = await waitFor(
      () => fs.readFileSync(watchdogJs, 'utf8').indexOf('const GEN_VERSION = "' + ver + '"') !== -1, 15000);
    killSpawned();
    const regenText = fs.readFileSync(watchdogJs, 'utf8');
    check('F5 升级触发的重生成仍然复用安装时端口（不是 DEFAULT_PORT 3080）',
      regenerated && regenText.indexOf('const PORT = ' + PORT + ';') !== -1,
      'regenerated=' + regenerated + ' portLine=' + (regenText.match(/const PORT = \d+;/) || ['<none>'])[0]);
    check('F5b 重生成没有把 .daemon-port 改成别的端口',
      (fs.readFileSync(path.join(daemonDir, '.daemon-port'), 'utf8') || '').trim() === String(PORT),
      'portFile=' + (fs.readFileSync(path.join(daemonDir, '.daemon-port'), 'utf8') || '').trim());
  } finally {
    killSpawned();
    try { execFileSync('/bin/bash', ['-c', 'chmod -R u+w ' + JSON.stringify(tmp) + ' 2>/dev/null; rm -rf ' + JSON.stringify(tmp)]); } catch (e) { /* best-effort */ }
  }

  console.log('');
  if (failures > 0) { console.error('registration-drift tests FAILED (' + failures + ')'); process.exit(1); }
  console.log('registration-drift tests passed (F2 registration self-heal, F3 status honesty, F4 embedded trusted host, F5 install port survives regeneration)');
})().catch((e) => { console.error('registration-drift tests crashed: ' + (e && e.stack || e)); process.exit(1); });
