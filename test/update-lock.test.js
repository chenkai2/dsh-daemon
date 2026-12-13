// update-lock tests (v0.1.40)
//
// The bug: `checkUpdate()` decided with `FS.existsSync(UPDATE_LOCK)` only, and
// the `finally` that unlinks the lock does not run after SIGKILL, a machine
// sleep/shutdown mid-update, or the CLI being reaped by its own 180s budget.
// One interrupted update therefore made every later `dsh-daemon update --apply`
// answer "another update is in progress" forever; the only escape was deleting
// ~/.dsh/daemon/.daemon-update.lock by hand.
//
// These tests render the REAL generated watchdog (watchdogScript + node:check),
// drive the SAME CLI branch `update --apply` uses, and point the registry at a
// local HTTP server plus a fake pnpm — no real network, no real update, and no
// spawned web server. Each case is red against the pre-fix template:
//   * existsSync-only + no reclaim      => stale lock stays "locked"
//   * no owner/age diagnostics          => locked state has no lockOwner
//   * unlink in finally without comparing the token => another owner's lock is
//     deleted
//   * no child timeout                  => a pnpm that never exits holds forever
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync, spawn, spawnSync } = require('node:child_process');

process.env.DSH_DAEMON_TEST_HOOK = '1';
const root = path.join(__dirname, '..');
const pluginPath = path.join(root, 'lib', 'index.js');
delete require.cache[require.resolve(pluginPath)];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-update-lock-'));
const home = path.join(tmp, 'home');
const dshHome = path.join(home, '.dsh');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  const ctx = {
    shell,
    fs: {
      async resolve(p) { return { path: p }; },
      async writeText() { return { version: 'v1' }; },
      async readText() { return ''; },
      async stat() { return undefined; },
      async listDir() { return []; },
    },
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

let failures = 0;
function check(name, cond, extra) {
  if (cond) { console.log('  [ok]   ' + name); return; }
  failures += 1;
  console.log('  [FAIL] ' + name + (extra === undefined ? '' : '  -> ' + extra));
}

const LOCAL = '0.1.30';
const LATEST = '0.1.40';

(async () => {
  let server = null;
  try {
    fs.mkdirSync(home, { recursive: true });
    Object.assign(process.env, { HOME: home, DSH_HOME: dshHome, DSH_DAEMON_AUTOREGEN: '0' });
    const plugin = require(pluginPath);
    await plugin.apply(makeCtx());
    const t = plugin.__test;
    if (!t || typeof t.watchdogScript !== 'function') throw new Error('watchdogScript not exposed (DSH_DAEMON_TEST_HOOK)');

    // ---- fake registry (local only; the CLI must never reach npmjs) --------
    const registryPort = await new Promise((resolve, reject) => {
      server = http.createServer((req, res) => {
        if (req.url && req.url.endsWith('/@chenkai114/dsh-daemon/latest')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ version: LATEST, dsh: { requires: { dsh: '>=0.1.0 <0.3.0' } } }));
          return;
        }
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('nope');
      });
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });

    // ---- fake pnpm (records argv, optionally mutates the fake profile) -----
    const profilePkg = path.join(dshHome, 'profiles', 'web', 'node_modules', '@chenkai114', 'dsh-daemon', 'package.json');
    fs.mkdirSync(path.dirname(profilePkg), { recursive: true });
    const fakeDsh = path.join(tmp, 'fake-dsh');
    fs.mkdirSync(path.join(fakeDsh, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(fakeDsh, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.1' }));
    fs.writeFileSync(path.join(fakeDsh, 'lib', 'bin.js'), '#!/usr/bin/env node\n');
    const fakePnpm = path.join(tmp, 'fake-pnpm');
    fs.writeFileSync(fakePnpm, [
      '#!/bin/sh',
      'echo "$*" >> ' + JSON.stringify(path.join(tmp, 'pnpm-calls.log')),
      'if [ -n "$FAKE_REPLACE_LOCK" ]; then',
      '  printf "%s" "424242:1700000000000" > "$FAKE_LOCK_PATH"',
      'fi',
      'if [ -n "$FAKE_APPLY_VERSION" ]; then',
      '  ' + JSON.stringify(process.execPath) + ' -e "const fs=require(\'fs\');const p=process.argv[1];const j=JSON.parse(fs.readFileSync(p,\'utf8\'));j.version=process.argv[2];fs.writeFileSync(p,JSON.stringify(j));" ' + JSON.stringify(profilePkg) + ' "$FAKE_APPLY_VERSION"',
      'fi',
      'if [ -n "$FAKE_SLEEP_FOREVER" ]; then',
      '  echo $$ > ' + JSON.stringify(path.join(tmp, 'pnpm-child.pid')),
      '  sleep 300',
      'fi',
      'exit 0',
      '',
    ].join('\n'));
    fs.chmodSync(fakePnpm, 0o755);

    const cfg = {
      home, dshHome,
      nodePath: process.execPath,
      dshBin: path.join(fakeDsh, 'lib', 'bin.js'),
      dshShim: '',
      pnpmBin: fakePnpm,
      port: 3099,
    };
    const p = t.paths(cfg);
    fs.mkdirSync(p.dir, { recursive: true });
    fs.mkdirSync(p.logDir, { recursive: true });
    // Real generated artifact: if the template concatenation broke, this throws
    // or node --check fails before any behavioural assertion runs.
    const script = t.watchdogScript(cfg, p, {
      autoUpdate: false,
      updateMode: 'download',
      npmRegistry: 'http://127.0.0.1:' + registryPort,
      profile: 'web',
    });
    fs.writeFileSync(p.watchdogJs, script);
    execFileSync(process.execPath, ['--check', p.watchdogJs], { stdio: 'pipe' });
    check('生成的 watchdog.js 通过 node --check', true);
    fs.writeFileSync(p.installed, new Date().toISOString());

    function resetUpdate(version) {
      fs.mkdirSync(path.dirname(profilePkg), { recursive: true });
      fs.writeFileSync(profilePkg, JSON.stringify({ name: '@chenkai114/dsh-daemon', version: version || LOCAL }));
      for (const f of [p.updateLock, p.updatePending, p.updateCheck, p.noPm]) {
        try { fs.unlinkSync(f); } catch (e) { /* absent */ }
      }
      try { fs.unlinkSync(p.watchdogLog); } catch (e) { /* absent */ }
      try { fs.unlinkSync(path.join(tmp, 'pnpm-child.pid')); } catch (e) { /* absent */ }
    }
    function cliEnv(extra) {
      return Object.assign({}, process.env, {
        HOME: home,
        DSH_HOME: dshHome,
        DSH_DAEMON_PROFILE: 'web',
        DSH_DAEMON_AUTOREGEN: '0',
      }, extra || {});
    }
    // ASYNC on purpose: the fake registry lives in THIS process, so a
    // spawnSync would block the event loop and deadlock the CLI's fetch. The
    // hard kill keeps a wedged child from hanging the suite.
    function runCli(args, extra) {
      return new Promise((resolve) => {
        const child = spawn(process.execPath, [p.watchdogJs].concat(args), {
          env: cliEnv(extra), stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '', err = '';
        child.stdout.on('data', (d) => { out += d.toString(); });
        child.stderr.on('data', (d) => { err += d.toString(); });
        const killer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { /* gone */ } }, 30000);
        child.on('close', (code) => { clearTimeout(killer); resolve({ code: code, out: out, err: err }); });
      });
    }
    function state() {
      try { return JSON.parse(fs.readFileSync(p.updateCheck, 'utf8')); } catch (e) { return null; }
    }
    function logText() {
      try { return fs.readFileSync(p.watchdogLog, 'utf8'); } catch (e) { return ''; }
    }
    // A child that has already exited: its pid is (practically) dead.
    const deadPid = spawnSync(process.execPath, ['-e', '0']).pid;
    void deadPid;

    // ---- 1) dead owner pid => reclaimed, update proceeds, next run clean ----
    resetUpdate(LOCAL);
    fs.writeFileSync(p.updateLock, String(deadPid) + ':' + String(Date.now() - 60000));
    let r = await runCli(['--apply-update'], { FAKE_APPLY_VERSION: LATEST });
    check('1) 陈旧锁（pid 已死）不再报 locked', state() && state().action !== 'locked',
      'action=' + (state() && state().action) + ' stderr=' + r.err.slice(0, 200));
    check('1) 陈旧锁（pid 已死）被回收', !fs.existsSync(p.updateLock));
    check('1) 记录了回收日志（含 pid）', logText().indexOf('[update] reclaimed stale lock (pid ' + deadPid + ' is gone)') !== -1,
      logText().split('\n').slice(-6).join(' | '));
    check('1) 更新真的继续了（pending-restart）', state() && state().action === 'pending-restart',
      'action=' + (state() && state().action));
    check('1) 输出不再出现 another update is in progress', r.out.indexOf('another update is in progress') === -1, r.out);
    // Second run: latest == local, so it must be up-to-date and NOT re-create
    // or re-report a lock ("not stuck").
    r = await runCli(['--apply-update'], { FAKE_APPLY_VERSION: LATEST });
    check('1) 下一次运行不再卡住（up-to-date，无锁）',
      state() && state().action === 'up-to-date' && !fs.existsSync(p.updateLock),
      'action=' + (state() && state().action) + ' lock=' + fs.existsSync(p.updateLock));

    // ---- 2) garbage payload + old mtime => reclaimed ----------------------
    resetUpdate(LOCAL);
    fs.writeFileSync(p.updateLock, 'not-a-pid:also-not-a-time');
    const old = new Date(Date.now() - 2 * 3600 * 1000);
    fs.utimesSync(p.updateLock, old, old);
    r = await runCli(['--apply-update'], { FAKE_APPLY_VERSION: LATEST });
    check('2) 内容不可解析 + 老 mtime => 回收', !fs.existsSync(p.updateLock));
    check('2) 日志说明是「不可解析 + age」', /reclaimed stale lock \(unreadable owner, age \d+m\)/.test(logText()),
      logText().split('\n').slice(-6).join(' | '));
    check('2) 回收后更新继续（不是 locked）', state() && state().action === 'pending-restart',
      'action=' + (state() && state().action));

    // ---- 2b) garbage payload + FRESH mtime => still locked (safety) -------
    resetUpdate(LOCAL);
    fs.writeFileSync(p.updateLock, 'not-a-pid:also-not-a-time');
    const now = new Date();
    fs.utimesSync(p.updateLock, now, now);
    r = await runCli(['--apply-update'], { FAKE_APPLY_VERSION: LATEST });
    check('2b) 内容坏但很新 => 仍然 locked（不猜）', state() && state().action === 'locked',
      'action=' + (state() && state().action));
    check('2b) 这个锁没有被删掉', fs.existsSync(p.updateLock));

    // ---- 3) live owner + fresh lock => locked, with owner/age diagnostics --
    resetUpdate(LOCAL);
    fs.writeFileSync(p.updateLock, String(process.pid) + ':' + String(Date.now() - 2000));
    r = await runCli(['--apply-update'], { FAKE_APPLY_VERSION: LATEST });
    const s3 = state();
    check('3) 活着的 owner + 新鲜锁 => locked', s3 && s3.action === 'locked', 'action=' + (s3 && s3.action));
    check('3) state 记录了 lockOwner', s3 && s3.lockOwner === process.pid, 'lockOwner=' + (s3 && s3.lockOwner));
    check('3) state 记录了 lockAgeMs', s3 && typeof s3.lockAgeMs === 'number' && s3.lockAgeMs >= 1000,
      'lockAgeMs=' + (s3 && s3.lockAgeMs));
    check('3) 锁没有被删掉（别人的锁）', fs.existsSync(p.updateLock));
    const st = await runCli(['--status']);
    check('3) status 输出 owner pid 与持有时间',
      st.out.indexOf('owner PID ' + process.pid) !== -1 && /held \d+s/.test(st.out),
      st.out.split('\n').filter((l) => /Update:/.test(l)).join(' | '));

    // ---- 4) owner-checked release: another owner's lock survives ----------
    resetUpdate(LOCAL);
    fs.writeFileSync(p.updateLock, String(deadPid) + ':' + String(Date.now() - 60000));
    r = await runCli(['--apply-update'], {
      FAKE_APPLY_VERSION: LATEST,
      FAKE_REPLACE_LOCK: '1',
      FAKE_LOCK_PATH: p.updateLock,
    });
    let kept = '';
    try { kept = fs.readFileSync(p.updateLock, 'utf8').trim(); } catch (e) { kept = '<deleted>'; }
    check('4) 运行中被别的 owner 换锁 => finally 不删它的锁', kept === '424242:1700000000000', 'lock=' + kept);
    check('4) 自己的更新仍然完成（pending-restart）', state() && state().action === 'pending-restart',
      'action=' + (state() && state().action));

    // ---- 5) pnpm child that never exits => timeout kills it, lock released -
    resetUpdate(LOCAL);
    fs.writeFileSync(p.updateLock, String(deadPid) + ':' + String(Date.now() - 60000));
    const t0 = Date.now();
    r = await runCli(['--apply-update'], {
      FAKE_SLEEP_FOREVER: '1',
      DSH_DAEMON_PNPM_TIMEOUT_MS: '400',
    });
    const elapsed = Date.now() - t0;
    const s5 = state();
    check('5) 永不退出的 pnpm 不会让命令挂死', elapsed < 15000, 'elapsed=' + elapsed + 'ms');
    check('5) 超时落进 status（error 带原因）', s5 && s5.action === 'error' && /did not exit|killed/.test(String(s5.error || '')),
      'action=' + (s5 && s5.action) + ' error=' + (s5 && s5.error));
    check('5) 超时后锁被释放（finally 执行了）', !fs.existsSync(p.updateLock));
    check('5) 日志记录了 kill', logText().indexOf('— killing it') !== -1,
      logText().split('\n').slice(-8).join(' | '));
    let childPid = 0;
    try { childPid = Number(fs.readFileSync(path.join(tmp, 'pnpm-child.pid'), 'utf8').trim()); } catch (e) { /* absent */ }
    let childGone = false;
    for (let i = 0; i < 20 && childPid; i++) {
      try { process.kill(childPid, 0); await sleep(100); } catch (e) { childGone = true; break; }
    }
    check('5) pnpm 子进程真的被 kill 了', !!childPid && childGone, 'childPid=' + childPid + ' gone=' + childGone);

    // ---- 6) diagnostics helper only decorates a locked state --------------
    check('6) updateLockDetail 只对 locked 生效', typeof t.updateLockDetail === 'function'
      ? t.updateLockDetail({ action: 'up-to-date' }) === ''
        && t.updateLockDetail({ action: 'locked', lockOwner: 321, lockAgeMs: 4500 }) === ' (owner PID 321, held 5s)'
      : false);
  } catch (e) {
    failures += 1;
    console.log('  [FAIL] 异常: ' + (e && e.stack ? e.stack.split('\n').slice(0, 6).join(' | ') : e));
  } finally {
    if (server) { try { server.close(); } catch (e) { /* ignore */ } }
    try { execFileSync('/bin/bash', ['-c', 'chmod -R u+w ' + JSON.stringify(tmp) + ' 2>/dev/null; rm -rf ' + JSON.stringify(tmp)]); } catch (e) { /* best-effort */ }
    console.log(failures ? `\nFAILED (${failures})` : '\nupdate-lock tests passed (reclaim ladder + owner-checked release + diagnostics + child timeout)');
    process.exit(failures ? 1 : 0);
  }
})();