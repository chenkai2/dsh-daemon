// issue #11 — browser restart entry (round 4 protocol).
//
// After a plugin update DSH says "restart required", but the Web GUI had no
// restart button. This file pins the delivery WITHOUT ever touching the live
// daemon:
//
//   1. POST /dsh-daemon/restart — auth:'required' + strict same-origin check,
//      writes a nonce-scoped request + status file, answers 202 first, then
//      tries the detached fast path. The REQUEST FILE is the correctness
//      backstop: the watchdog consumes it within one tick even if the spawn is
//      collateral-killed.
//   2. GET /dsh-daemon/restart-status?nonce=... — the judgeable outcome.
//   3. GET /dsh-daemon/ui — self-contained control page; its inline script is
//      executed here against a fake DOM/fetch, not just string-matched.
//   4. lib/client.js — a hand-written closure factory (no build chain) that
//      registers the Settings → General → Updates row and uses the same status
//      protocol, plus a second confirmation while turns/jobs are running.
//
// Runs the plugin IN-PROCESS against a temp HOME/DSH_HOME with a mocked ctx.
// DSH_DAEMON_TEST_SPAWN_LOG records spawn intent instead of spawning anything;
// DSH_DAEMON_TEST_FORCE_SHELL exercises the launcher ladder without executing it.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daemon-restart-'));
const home = path.join(tmp, 'home');
const dshHome = path.join(home, '.dsh');
const daemonDir = path.join(dshHome, 'daemon');
const watchdogJs = path.join(daemonDir, 'watchdog.js');
const portFile = path.join(daemonDir, '.daemon-port');
const webPidFile = path.join(daemonDir, '.dsh-web.pid');
const requestFile = path.join(daemonDir, '.daemon-restart.request');
const statusFile = path.join(daemonDir, '.daemon-restart.status');
const watchdogPidFile = path.join(daemonDir, '.dsh-watchdog.pid');
const lockFile = path.join(daemonDir, '.daemon-restart.lock');
const spawnLog = path.join(tmp, 'spawn.log');
const PORT = 3187;

let failures = 0;
function check(name, cond, extra) {
  if (cond) { console.log('  [ok]   ' + name); return; }
  failures += 1;
  console.log('  [FAIL] ' + name + (extra === undefined ? '' : '  -> ' + extra));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms) {
  const until = Date.now() + ms;
  for (;;) { if (fn()) return true; if (Date.now() > until) return false; await sleep(50); }
}

// ---- minimal ctx mock (same shapes as test/registration-drift.test.js) ------
function makeCtx(routes, tools, options) {
  const opts = options || {};
  const shell = {
    resolve(request) { return Object.assign({}, request, { workdir: process.cwd(), timeoutMs: request.timeoutMs || 30000 }); },
    async run(spec) {
      const command = spec.command;
      // Launcher ladder probes: let tests decide tool availability without
      // depending on the host's PATH.
      const probe = /^command -v ([a-z0-9]+) 2>\/dev\/null$/.exec(command);
      if (probe) {
        const tool = probe[1];
        const key = tool.replace(/[0-9]+$/, '').toUpperCase(); // python3 -> PYTHON
        const no = process.env['DSH_DAEMON_TEST_NO_' + key] === '1';
        const yes = process.env['DSH_DAEMON_TEST_HAS_' + key] === '1';
        if (no) return { exitCode: 1, stdout: { text: '', truncated: false }, stderr: { text: '', truncated: false } };
        if (yes) return { exitCode: 0, stdout: { text: '/usr/bin/' + tool, truncated: false }, stderr: { text: '', truncated: false } };
      }
      let stdout = '', stderr = '', exitCode = 0;
      try {
        stdout = execFileSync('/bin/bash', ['-c', command], {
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
  return {
    shell,
    fs: fsMock,
    timer: { timeout: (ms) => sleep(ms), interval(fn, ms) { const id = setInterval(fn, ms); return () => clearInterval(id); } },
    webServer: {
      port: 3080,
      register(route) { routes.set(route.path, route); return () => { routes.delete(route.path); }; },
    },
    agents: { list: () => Array.from({ length: opts.agentsRunning || 0 }, () => ({ status: 'running' })) },
    jobs: { list: () => Array.from({ length: opts.jobsRunning || 0 }, () => ({ status: 'running' })) },
    sandboxPolicy: { resolve: (r) => ({ mode: (r && r.mode) || 'danger-full-access', workspaceRoot: process.cwd() }) },
    tools: { register(def) { tools.push(def); return () => {}; } },
    get(name) { return this[name]; },
    on() { return () => {}; },
    effect(fn) { const r = fn(); return typeof r === 'function' ? r : () => {}; },
    provide() { return () => {}; },
    timeout: (ms) => sleep(ms),
  };
}

function fakeReq(method, headers) {
  return { method, headers: headers || {}, url: (headers && headers.url) || '/', on() {}, destroy() {} };
}
function fakeRes() {
  let finish = () => {};
  const done = new Promise((resolve) => { finish = resolve; });
  return {
    statusCode: 0, headers: {}, body: '', headersSent: false, done,
    writeHead(code, headers) { this.statusCode = code; this.headersSent = true; Object.assign(this.headers, headers || {}); },
    end(body) { this.body = body === undefined ? '' : String(body); finish(this); },
  };
}
async function call(route, req) {
  // A missing route (a pre-fix implementation) must fail the check readably
  // instead of crashing the whole file.
  if (!route || typeof route.handler !== 'function') {
    const res = fakeRes();
    res.writeHead(0, {});
    res.end(JSON.stringify({ ok: false, error: 'route not registered' }));
    return res.done;
  }
  const res = fakeRes();
  route.handler(req, res);
  return res.done;
}
function markerLines() {
  try {
    return fs.readFileSync(spawnLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch (e) { return []; }
}
function clearMarker() { try { fs.unlinkSync(spawnLog); } catch (e) { /* absent */ } }
function removeState() {
  for (const f of [requestFile, statusFile, lockFile]) { try { fs.unlinkSync(f); } catch (e) { /* absent */ } }
}
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; } }
function recordFor(nonce) { return markerLines().find((r) => r.nonce === nonce) || null; }
function waitForRecord(nonce, ms) { return waitFor(() => !!recordFor(nonce), ms); }

(async () => {
  try {
    Object.assign(process.env, {
      HOME: home, DSH_HOME: dshHome, DSH_DAEMON_NO_SYSTEM: '1',
      DSH_DAEMON_AUTOREGEN: '0', DSH_DAEMON_CLI_DIR: path.join(tmp, 'bin'),
      DSH_DAEMON_TEST_SPAWN_LOG: spawnLog,
      DSH_DAEMON_TEST_RESTART_DELAY_MS: '50',
    });
    fs.mkdirSync(home, { recursive: true });

    const routes = new Map();
    const tools = [];
    const plugin = require(path.join(root, 'lib', 'index.js'));
    await plugin.apply(makeCtx(routes, tools, { agentsRunning: 2, jobsRunning: 1 }));

    // ---- source-level assertions: route + protocol contract ---------------
    const src = fs.readFileSync(path.join(root, 'lib', 'index.js'), 'utf8');
    const parsed = [];
    const re = /ws\.register\(\{([\s\S]*?)\n\s*\}\)\)/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      const body = m[1];
      const p = body.match(/path:\s*'([^']+)'/);
      parsed.push({ path: p ? p[1] : '<unknown>', body });
    }
    const registerSites = (src.match(/ws\.register\(/g) || []).length;
    check('every ws.register(...) site was parsed as a route',
      parsed.length === registerSites, 'parsed=' + parsed.length + ' sites=' + registerSites);
    const routeOf = (p) => parsed.find((r) => r.path === p);
    for (const p of ['/dsh-daemon/restart', '/dsh-daemon/ui', '/dsh-daemon/restart-status']) {
      check(p + ' is declared with auth: required (never anonymous)',
        !!routeOf(p) && /auth:\s*'required'/.test(routeOf(p).body) && !/auth:\s*'anonymous'/.test(routeOf(p).body));
    }
    check('/dsh-daemon/command keeps its Origin-rejecting CSRF guard',
      !!routeOf('/dsh-daemon/command') && /req\.headers\.origin/.test(routeOf('/dsh-daemon/command').body)
      && /writeHead\(403/.test(routeOf('/dsh-daemon/command').body));
    check('the restart origin rule COMPARES Origin with Host',
      /parsed\.host\.toLowerCase\(\) === String\(host\)\.trim\(\)\.toLowerCase\(\)/.test(src));
    check('the fast path is a detached watchdog --restart with --from-request',
      /CP\.spawn\(process\.execPath, \[p\.watchdogJs, '--restart', '--from-request', '--nonce=' \+ nonce\]/.test(src)
      && /detached: true/.test(src));
    check('the launcher ladder has python3, perl and setsid before nohup',
      /start_new_session=True/.test(src) && /POSIX::setsid\(\); exec @ARGV/.test(src) && /setsid -f /.test(src)
      && /no python3\/perl\/setsid/.test(src));
    check('the response delay is 3000ms and the tool delay is 10s',
      /RESTART_RESPONSE_DELAY_MS = 3000/.test(src) && /RESTART_TOOL_DELAY_MS = 10000/.test(src));
    check('consume-then-act: the request is claimed before restartBody runs',
      /claimed = claimRestartRequest\(nonce\)[\s\S]{0,700}await restartBody\(/.test(src));
    check('the request claim is an atomic rename with a TTL file',
      /FS\.renameSync\(RESTART_REQUEST, target\)/.test(src) && /RESTART_CONSUME_TTL_MS/.test(src));
    check('the request TTL is 150s and never shorter than the 120s lock TTL',
      /RESTART_REQUEST_TTL_MS = 150000/.test(src) && /RESTART_LOCK_TTL_MS = 120000/.test(src));
    check('the nonce is validated ([A-Za-z0-9_-]{1,64}) before it enters a path',
      src.indexOf('validRestartNonce') !== -1 && src.indexOf('/^[A-Za-z0-9_-]{1,64}$/') !== -1);
    check('status writes are atomic on both sides (tmp + rename)',
      src.indexOf('writeRestartStatusAtomic') !== -1 && src.indexOf('writeRestartStatusFile') !== -1);
    check('the poll window reuses readPersistedSettings (salvage), not a raw config parse',
      /async function effectiveStartupGraceMs\(p\)[\s\S]{0,700}readPersistedSettings\(p\)/.test(src)
      && src.indexOf('settings.startupGraceMs') !== -1);
    check('status uses the same effective grace as the restart route',
      src.indexOf('const graceMs = await effectiveStartupGraceMs(p)') !== -1
      && src.indexOf('await effectiveStartupGraceMs(target.p)') !== -1);
    check('startWeb clears a request written while monitoring was paused',
      /async function startWeb\(\)[\s\S]{0,1200}clearRestartRequest\(\)/.test(src));
    check('the request carries nonce/port/at and the tick validates the port and TTL',
      /JSON\.stringify\(\{\s*nonce, port, at: Date\.now\(\), source/.test(src)
      && /req\.port && String\(req\.port\) !== String\(PORT\)/.test(src)
      && /waited > RESTART_REQUEST_TTL_MS/.test(src));
    check('restartWeb is the single restart sink (CLI, update waiter and request share it)',
      /async function restartWeb\(nonce, trigger\)/.test(src) && /acquireRestartLock\(\)/.test(src));
    check('the lock stores a pid so a killed owner does not park the daemon for the TTL',
      /String\(process\.pid\)/.test(src) && /restartLockHeld\(\)/.test(src));
    check('a judgeable result line exists',
      src.indexOf('[restart] ') !== -1 && src.indexOf('done: healthy') !== -1
      && src.indexOf('failed: unhealthy') !== -1 && src.indexOf('trigger=') !== -1);
    check('the status endpoint is read-only and exposes no paths',
      /phase: String\(st\.phase \|\| 'unknown'\)/.test(src) && !/restart-status[\s\S]{0,400}watchdogLog/.test(src));
    check('the restart tool tells the model to warn first and waits ~10s',
      tools.some((t) => t.name === 'dsh_daemon_restart'
        && /TELL THE USER/i.test(t.description) && /after ~10s/.test(t.description))
      && /RESTART_TOOL_DELAY_MS = 10000/.test(src));

    // ---- package manifest + client bundle ---------------------------------
    const pkg = require(path.join(root, 'package.json'));
    // Deliberately NOT an exact pin: the release was renumbered (0.1.37 -> 0.1.36)
    // when #13 and #11 were unified into one version, and pinning an exact string
    // makes every future bump a red test. What matters is that the feature is in a
    // version at least this new; tag/package.json equality is enforced by publish.yml.
    const semverGe = (v, min) => {
      const a = String(v).split('.').map(Number), b = String(min).split('.').map(Number);
      for (let i = 0; i < 3; i++) {
        const x = a[i] || 0, y = b[i] || 0;
        if (x !== y) return x > y;
      }
      return true;
    };
    check('package version is a semver at least 0.1.36 (no exact pin)',
      /^\d+\.\d+\.\d+$/.test(String(pkg.version)) && semverGe(pkg.version, '0.1.36'),
      'found ' + pkg.version);
    check('manifest declares dsh.client.platform = web', !!(pkg.dsh && pkg.dsh.client && pkg.dsh.client.platform === 'web'));
    check('exports keep . / ./client / ./lib/* / ./package.json',
      !!pkg.exports && pkg.exports['.'] === './lib/index.js' && pkg.exports['./client'] === './lib/client.js'
      && pkg.exports['./lib/*'] === './lib/*' && pkg.exports['./package.json'] === './package.json');

    const { createRequire } = require('node:module');
    const pkgLink = path.join(tmp, 'resolve', 'node_modules', '@chenkai114', 'dsh-daemon');
    fs.mkdirSync(path.dirname(pkgLink), { recursive: true });
    fs.symlinkSync(root, pkgLink, 'dir');
    const resolver = createRequire(path.join(tmp, 'resolve', 'entry.js'));
    const resolved = {};
    try {
      resolved.root = resolver.resolve('@chenkai114/dsh-daemon');
      resolved.pkg = resolver.resolve('@chenkai114/dsh-daemon/package.json');
      resolved.client = resolver.resolve('@chenkai114/dsh-daemon/client');
      resolved.libIndex = resolver.resolve('@chenkai114/dsh-daemon/lib/index.js');
      resolved.libClient = resolver.resolve('@chenkai114/dsh-daemon/lib/client.js');
    } catch (e) { resolved.error = e.message; }
    check('the five exported paths resolve',
      resolved.root === path.join(root, 'lib', 'index.js')
      && resolved.pkg === path.join(root, 'package.json')
      && resolved.client === path.join(root, 'lib', 'client.js')
      && resolved.libIndex === path.join(root, 'lib', 'index.js')
      && resolved.libClient === path.join(root, 'lib', 'client.js'),
      resolved.error);

    const clientPath = path.join(root, 'lib', 'client.js');
    const clientSrc = fs.readFileSync(clientPath, 'utf8');
    try { execFileSync(process.execPath, ['--check', clientPath], { stdio: 'pipe' }); check('lib/client.js passes node --check', true); }
    catch (e) { check('lib/client.js passes node --check', false, String((e && e.stderr) || e)); }
    let guardError = null;
    try { vm.runInNewContext(clientSrc, {}); } catch (e) { guardError = e; }
    try { vm.runInNewContext(clientSrc, { window: {} }); } catch (e) { guardError = guardError || e; }
    check('client bundle is a silent no-op without window or __ModuleLoader__', guardError === null, String(guardError && guardError.stack));

    let registration = null;
    // The client probes /dsh-daemon/client-info before it registers; this
    // sandbox answers "grouped slot available" so the default case below keeps
    // exercising the new-dsh path. `vm` supplies its own globals, so fetch and
    // timers must be injected explicitly.
    const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
    const groupedFetch = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, groupedSettingsSlot: true }) });
    vm.runInNewContext(clientSrc, {
      window: { __DSH_DAEMON_TEST__: true, __ModuleLoader__: { load(r) { registration = r; } } },
      fetch: groupedFetch, setTimeout, clearTimeout,
    });
    const required = [];
    const fakeReact = { createElement() { return { type: 'div' }; }, useState(v) { return [v, () => {}]; } };
    const clientExports = registration && registration.factory((name) => {
      required.push(name);
      if (name === 'react') return fakeReact;
      throw new Error('unexpected require: ' + name);
    });
    check('client bundle registers the package id and requires only react',
      !!registration && registration.id === '@chenkai114/dsh-daemon' && required.every((n) => n === 'react'));
    let prodRegistration = null;
    vm.runInNewContext(clientSrc, { window: { __ModuleLoader__: { load(r) { prodRegistration = r; } } } });
    const prodExports = prodRegistration && prodRegistration.factory((name) => { if (name === 'react') return fakeReact; throw new Error(name); });
    check('the published client bundle exposes no __test surface',
      !!prodExports && prodExports.__test === undefined && typeof prodExports.apply === 'function');

    function makeClientCtx() {
      const rows = []; const effects = []; const injected = []; let slotName = null;
      return {
        rows, effects, injected,
        slotName: () => slotName,
        ctx: {
          effect(fn) { const disposal = fn(); effects.push(disposal); return () => { if (typeof disposal === 'function') disposal(); }; },
          slots: {
            inject(name, factory) { slotName = name; injected.push(name); return factory(); },
            register(options, component) {
              if (rows.some((row) => row.options.id === options.id)) throw new Error('duplicate slot registration for ' + options.id);
              const row = { options, component }; rows.push(row);
              return () => { const at = rows.indexOf(row); if (at >= 0) rows.splice(at, 1); };
            },
          },
        },
      };
    }
    const cc = makeClientCtx();
    try { clientExports.apply(cc.ctx); } catch (e) { /* asserted below */ }
    await flush();
    check('client row mounts in settings.general.group.updates.item through ctx.effect',
      cc.slotName() === 'settings.general.group.updates.item' && cc.rows.length === 1 && cc.effects.length === 1,
      'slot=' + cc.slotName() + ' rows=' + cc.rows.length + ' effects=' + cc.effects.length);
    let hotError = null;
    try { cc.effects[0](); clientExports.apply(cc.ctx); } catch (e) { hotError = e; }
    await flush();
    check('client apply survives a hot update (old row released, new one registers)',
      hotError === null && cc.rows.length === 1 && cc.effects.length === 2, String(hotError));

    // ---- slot selection: grouped vs flat, by dsh version -------------------
    // The grouped Updates slot only exists on dsh >= 0.2.3-alpha.3. On 0.2.2 the
    // row must land in the flat General list; an unavailable/failed probe must
    // fall back to that same flat slot. Registering both would show two rows on
    // new dsh, so every case must inject EXACTLY ONE slot name.
    async function loadClient(fetchImpl, opts) {
      const o = opts || {};
      let reg = null;
      vm.runInNewContext(clientSrc, {
        window: { __DSH_DAEMON_TEST__: true, __ModuleLoader__: { load(r) { reg = r; } } },
        fetch: fetchImpl,
        setTimeout: o.setTimeout || setTimeout,
        clearTimeout: o.clearTimeout || clearTimeout,
      });
      return reg.factory((name) => { if (name === 'react') return fakeReact; throw new Error(name); });
    }
    async function applyAndCollect(fetchImpl, opts) {
      const ex = await loadClient(fetchImpl, opts);
      const c = makeClientCtx();
      let error = null;
      try { ex.apply(c.ctx); } catch (e) { error = e; }
      await flush();
      return { c, error, ex };
    }
    const t0 = clientExports.__test || {};
    const GROUP_SLOT = t0.GROUP_SLOT || 'settings.general.group.updates.item';
    const FLAT_SLOT = t0.FLAT_SLOT || 'settings.general.item';
    check('client constants name both slots and bound the probe at ~3s',
      GROUP_SLOT === 'settings.general.group.updates.item'
      && FLAT_SLOT === 'settings.general.item'
      && typeof t0.CLIENT_INFO_TIMEOUT_MS === 'number'
      && t0.CLIENT_INFO_TIMEOUT_MS >= 2500 && t0.CLIENT_INFO_TIMEOUT_MS <= 5000,
      JSON.stringify({ GROUP_SLOT, FLAT_SLOT, timeout: t0.CLIENT_INFO_TIMEOUT_MS }));

    const groupedRun = await applyAndCollect(
      () => Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, groupedSettingsSlot: true }) }));
    check('grouped dsh (>= 0.2.3-alpha.3): ONLY the grouped Updates slot is injected',
      !groupedRun.error && groupedRun.c.injected.length === 1
      && groupedRun.c.injected[0] === GROUP_SLOT && groupedRun.c.rows.length === 1
      && groupedRun.c.rows[0].options.name === GROUP_SLOT,
      JSON.stringify({ injected: groupedRun.c.injected, rows: groupedRun.c.rows.length, error: String(groupedRun.error || '') }));

    const flatRun = await applyAndCollect(
      () => Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, groupedSettingsSlot: false }) }));
    check('0.2.2 and older (groupedSettingsSlot:false): ONLY the flat General slot is injected',
      !flatRun.error && flatRun.c.injected.length === 1
      && flatRun.c.injected[0] === FLAT_SLOT && flatRun.c.rows.length === 1
      && flatRun.c.rows[0].options.name === FLAT_SLOT,
      JSON.stringify({ injected: flatRun.c.injected, rows: flatRun.c.rows.length, error: String(flatRun.error || '') }));

    const rejectRun = await applyAndCollect(() => Promise.reject(new Error('network down')));
    check('a failed probe (route missing / network error / bad JSON) falls back to the flat slot',
      !rejectRun.error && rejectRun.c.injected.length === 1 && rejectRun.c.injected[0] === FLAT_SLOT
      && rejectRun.c.rows.length === 1,
      JSON.stringify({ injected: rejectRun.c.injected, rows: rejectRun.c.rows.length, error: String(rejectRun.error || '') }));

    const slotTimeoutRun = await applyAndCollect(
      () => new Promise(() => { /* never settles */ }),
      { setTimeout: (fn) => setImmediate(fn), clearTimeout: () => {} });
    check('a probe that never answers times out into the flat slot (the row still mounts)',
      !slotTimeoutRun.error && slotTimeoutRun.c.injected.length === 1 && slotTimeoutRun.c.injected[0] === FLAT_SLOT
      && slotTimeoutRun.c.rows.length === 1,
      JSON.stringify({ injected: slotTimeoutRun.c.injected, rows: slotTimeoutRun.c.rows.length, error: String(slotTimeoutRun.error || '') }));

    // Disposal can arrive before the probe settles (client hot update / page
    // teardown). The late resolve must NOT inject a row into a dead plugin.
    let releaseProbe = null;
    const pendingExports = await loadClient(() => new Promise((resolve) => { releaseProbe = resolve; }));
    const pendingCtx = makeClientCtx();
    pendingExports.apply(pendingCtx.ctx);
    const probeStarted = typeof releaseProbe === 'function';
    if (probeStarted) pendingCtx.effects[0](); // dispose while the probe is in flight
    if (probeStarted) releaseProbe({ ok: true, json: () => Promise.resolve({ ok: true, groupedSettingsSlot: true }) });
    await flush();
    check('dispose while the probe is in flight prevents a late inject',
      probeStarted && pendingCtx.injected.length === 0 && pendingCtx.rows.length === 0,
      JSON.stringify({ started: probeStarted, injected: pendingCtx.injected, rows: pendingCtx.rows.length }));

    check('both slots are NEVER injected in any selection case',
      [groupedRun, flatRun, rejectRun, slotTimeoutRun].every((run) => {
        const n = run.c.injected.length;
        return n === 1 && !(run.c.injected.indexOf(GROUP_SLOT) !== -1 && run.c.injected.indexOf(FLAT_SLOT) !== -1);
      }));
    check('the same RestartRow component is registered in both slots',
      !!groupedRun.c.rows[0] && !!flatRun.c.rows[0]
      && String(groupedRun.c.rows[0].component) === String(flatRun.c.rows[0].component)
      && groupedRun.c.rows[0].options.id === flatRun.c.rows[0].options.id,
      'ids=' + JSON.stringify([groupedRun.c.rows[0] && groupedRun.c.rows[0].options.id, flatRun.c.rows[0] && flatRun.c.rows[0].options.id]));

    // ---- client behaviour: busy prompts, status-driven outcome ------------
    const t = clientExports.__test || {};
    check('busyCount sums running turns and jobs',
      typeof t.busyCount === 'function' && t.busyCount({ agentsRunning: 2, jobsRunning: 1 }) === 3);
    check('a busy machine gets a SECOND confirmation naming the count',
      typeof t.restartConfirmMessages === 'function'
      && t.restartConfirmMessages(0).length === 1
      && t.restartConfirmMessages(3).length === 2
      && t.restartConfirmMessages(3)[1].indexOf('3 个') !== -1);
    // Null-safe: on the pre-change code there is no `settled` plan at all, and a
    // TypeError here would abort the file instead of reporting a readable FAIL.
    const planOf = (phase, settledBy) => ((typeof t.restartOutcomePlan === 'function' ? t.restartOutcomePlan(phase, settledBy) : null) || {});
    check('the outcome plan reloads on settled, NOT on healthy (healthy is the middle rung)',
      typeof t.restartOutcomePlan === 'function'
      && planOf('settled').reload === true
      && t.restartOutcomePlan('healthy') === null
      && t.restartOutcomePlan('consumed') === null
      && planOf('failed').reload === false
      && t.restartOutcomePlan('requested') === null);
    check('the degrade rule is a bounded grace that still reloads (never hangs, never claims failure)',
      typeof t.SETTLE_GRACE_MS === 'number' && t.SETTLE_GRACE_MS > 0 && t.SETTLE_GRACE_MS <= 120000
      && planOf('degraded').reload === true && String(planOf('degraded').detail || '').indexOf('插件就绪') !== -1);
    // A restart that settled only because the bounded auth wait ran out has NOT
    // proven the GUI is usable: it must still reload (no hang, no fake failure)
    // but it must not say "done".
    check('settledBy=timeout says the plugins may still be loading, settledBy=token says done',
      typeof t.restartOutcomePlan === 'function'
      && planOf('settled', 'token').reload === true
      && String(planOf('settled', 'token').detail || '').indexOf('重启完成') !== -1
      && planOf('settled', 'timeout').reload === true
      && String(planOf('settled', 'timeout').detail || '').indexOf('重启完成') === -1
      && String(planOf('settled', 'timeout').detail || '').indexOf('可能仍在加载') !== -1);
    check('the fallback poll window is at least 8 minutes (server sends the real one)',
      typeof t.DEFAULT_POLL_TIMEOUT_MS === 'number' && t.DEFAULT_POLL_TIMEOUT_MS >= 8 * 60 * 1000);

    async function runStatusWatch(phases, opts) {
      const o = opts || {};
      let at = 0; let i = 0; const queue = []; const done = []; const updates = []; let lastPlan = null;
      t.watchRestart({ nonce: 'n1', started: 0, timeoutMs: o.timeoutMs || 600000 }, {
        now: () => at,
        setTimeout: (fn) => { queue.push(fn); },
        fetch: () => Promise.resolve({
          json: () => {
            const phase = phases[Math.min(i, phases.length - 1)];
            i += 1;
            const body = { ok: true, phase };
            if (o.settledBy) body.settledBy = o.settledBy;
            lastPlan = body;
            return Promise.resolve(body);
          },
        }),
        onUpdate: (body) => updates.push(body.phase),
        onDone: (outcome) => done.push(outcome),
      });
      // Bounded: a broken implementation that never reaches a terminal phase must
      // produce a readable failure, not an infinite queue (and JSON.stringify
      // must never receive the whole update history).
      let error = null;
      try {
        for (let step = 0; step < 500 && queue.length > 0 && done.length === 0; step++) {
          const tick = queue.shift(); at += 1000; tick();
          for (let k = 0; k < 10; k++) await Promise.resolve();
        }
      } catch (e) { error = String((e && e.message) || e); }
      return { done, updates, at, error, lastPlan };
    }
    const settledRun = await runStatusWatch(['requested', 'consumed', 'healthy', 'settled']);
    check('status flow: requested -> consumed -> healthy -> settled ends in settled (the only reload)',
      !settledRun.error && settledRun.done.length === 1 && settledRun.done[0] === 'settled'
      && settledRun.updates.indexOf('healthy') !== -1,
      JSON.stringify({ done: settledRun.done.slice(0, 3), updates: settledRun.updates.slice(0, 6), at: settledRun.at, error: settledRun.error }));
    // The whole point: `healthy` alone must NOT reload. A pre-change client ends
    // this run at the third tick with 'healthy'.
    const healthyOnlyRun = await runStatusWatch(['requested', 'consumed', 'healthy']);
    check('status flow: healthy alone keeps waiting, then degrades after the grace (still a reload)',
      !healthyOnlyRun.error && healthyOnlyRun.done.length === 1 && healthyOnlyRun.done[0] === 'degraded'
      && healthyOnlyRun.updates.indexOf('healthy') !== -1,
      JSON.stringify({ done: healthyOnlyRun.done.slice(0, 3), updates: healthyOnlyRun.updates.slice(0, 6), at: healthyOnlyRun.at, error: healthyOnlyRun.error }));
    // watchRestart must carry the settle SOURCE to the row: the row words the
    // outcome from it, so losing it would silently turn every timeout into "done".
    async function runSettledByWatch(settledBy) {
      let at = 0; const queue = []; const done = [];
      const state = { nonce: 'n2', started: 0, timeoutMs: 600000 };
      t.watchRestart(state, {
        now: () => at,
        setTimeout: (fn) => { queue.push(fn); },
        fetch: () => Promise.resolve({ json: () => Promise.resolve({ ok: true, phase: 'settled', settledBy }) }),
        onUpdate: () => {},
        onDone: (o) => done.push(o),
      });
      const first = queue.shift(); at += 1000; first();
      for (let k = 0; k < 10; k++) await Promise.resolve();
      return { done: done.slice(), settledBy: state.settledBy };
    }
    const byToken = await runSettledByWatch('token');
    const byTimeout = await runSettledByWatch('timeout');
    check('watchRestart carries settledBy through to the row (so the wording can differ)',
      byToken.done[0] === 'settled' && byToken.settledBy === 'token'
      && byTimeout.done[0] === 'settled' && byTimeout.settledBy === 'timeout',
      JSON.stringify({ byToken, byTimeout }));
    const failedRun = await runStatusWatch(['failed']);
    check('status flow: failed ends in failed (no reload)', !failedRun.error && failedRun.done[0] === 'failed',
      JSON.stringify({ done: failedRun.done.slice(0, 3), error: failedRun.error }));
    const timeoutRun = await runStatusWatch(['requested'], { timeoutMs: 2500 });
    check('status flow: a stuck request times out instead of guessing',
      !timeoutRun.error && timeoutRun.done[0] === 'timeout',
      JSON.stringify({ done: timeoutRun.done.slice(0, 3), at: timeoutRun.at, error: timeoutRun.error }));

    check('the outcome plan reports skipped (fresh generation) without reloading',
      (function () {
        const plan = typeof t.restartOutcomePlan === 'function' ? t.restartOutcomePlan('skipped') : null;
        return !!plan && plan.reload === false && plan.detail.indexOf('15 秒') !== -1;
      })());
    check('the outcome plan treats a superseded request as terminal, not success',
      (function () {
        const plan = typeof t.restartOutcomePlan === 'function' ? t.restartOutcomePlan('superseded') : null;
        return !!plan && plan.reload === false && plan.detail.indexOf('接管') !== -1;
      })());
    async function runSupersededWatch(body) {
      let at = 0; const queue = []; const done = [];
      t.watchRestart({ nonce: 'old', started: 0, timeoutMs: 600000 }, {
        now: () => at,
        setTimeout: (fn) => { queue.push(fn); },
        fetch: () => Promise.resolve({ status: 409, json: () => Promise.resolve(body || { ok: false, phase: 'mismatch' }) }),
        onUpdate: () => {},
        onDone: (o) => done.push(o),
      });
      const first = queue.shift(); at += 1000; first();
      for (let k = 0; k < 10; k++) await Promise.resolve();
      return { done, queued: queue.length };
    }
    const supersededWatch = await runSupersededWatch();
    check('status flow: a 409 nonce mismatch is terminal (superseded), not a retry loop',
      supersededWatch.done.length === 1 && supersededWatch.done[0] === 'superseded' && supersededWatch.queued === 0,
      JSON.stringify(supersededWatch));
    // Same status code, different cause: the server says the record holds NO
    // newer nonce than ours, so our own `requested` write never landed. The row
    // must degrade to a reload ("outcome unknown"), never dead-end as superseded.
    const unknownWatch = await runSupersededWatch({ ok: false, phase: 'mismatch', superseded: false });
    check('status flow: a 409 with superseded:false is UNKNOWN (reloads), not superseded',
      unknownWatch.done.length === 1 && unknownWatch.done[0] === 'unknown' && unknownWatch.queued === 0,
      JSON.stringify(unknownWatch));
    check('the outcome plan treats an unknown outcome as a reload (never a silent dead end)',
      (function () {
        const plan = typeof t.restartOutcomePlan === 'function' ? t.restartOutcomePlan('unknown') : null;
        return !!plan && plan.reload === true && plan.detail.indexOf('结果未知') !== -1;
      })());

    // ---- control-page inline script: extracted and driven for real --------
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.writeFileSync(watchdogJs, '// fake generated watchdog (never executed by this test)\nconst RESTART_REQUEST = "x";\n', 'utf8');
    fs.writeFileSync(portFile, String(PORT), 'utf8');
    fs.writeFileSync(webPidFile, '4242', 'utf8');
    fs.writeFileSync(watchdogPidFile, String(process.pid), 'utf8');
    const uiRes = await call(routes.get('/dsh-daemon/ui'), fakeReq('GET', { host: '127.0.0.1:' + PORT }));
    check('control page -> 200 HTML with CSP/frame protections',
      uiRes.statusCode === 200 && /text\/html/.test(String(uiRes.headers['content-type']))
      && uiRes.headers['x-frame-options'] === 'DENY'
      && String(uiRes.headers['content-security-policy']).indexOf("frame-ancestors 'none'") !== -1);
    check('control page has no hardcoded 127.0.0.1 and derives its entry from location',
      uiRes.body.indexOf('http://127.0.0.1') === -1 && uiRes.body.indexOf('location.origin + "/dsh-daemon/ui"') !== -1);
    fs.writeFileSync(portFile, '<img src=x onerror=alert(1)>', 'utf8');
    const escapedUi = await call(routes.get('/dsh-daemon/ui'), fakeReq('GET', { host: '127.0.0.1:' + PORT }));
    check('control page HTML-escapes interpolated values (malicious port)',
      escapedUi.body.indexOf('<img src=x') === -1 && escapedUi.body.indexOf('&lt;img src=x') !== -1);
    fs.writeFileSync(portFile, String(PORT), 'utf8');
    const pageScript = (uiRes.body.match(/<script>([\s\S]*?)<\/script>/) || [])[1] || '';

    // ---- the two copies of the outcome logic must stay in step ------------
    // They are duplicated code (client bundle vs. inline page script) and were
    // kept in sync by comments only. Pin what a one-sided edit would silently
    // change: the shared wording, the settle grace and "never reload on healthy".
    const SHARED_COPY = [
      '重启完成，正在刷新页面…',
      '已重启；插件可能仍在加载（超出等待上限），正在刷新页面…',
      '已等待 60 秒仍未收到插件就绪信号',
      '重启完成，正在等待插件就绪…',
    ];
    check('client and control page share the outcome wording (no one-sided edit)',
      SHARED_COPY.every((text) => clientSrc.indexOf(text) !== -1 && pageScript.indexOf(text) !== -1),
      'missing in ' + SHARED_COPY.filter((text) => clientSrc.indexOf(text) === -1 || pageScript.indexOf(text) === -1)
        .map((text) => JSON.stringify(text) + (clientSrc.indexOf(text) === -1 ? '(client)' : '(page)')).join(' | '));
    check('both copies use the same settle grace and neither reloads on healthy',
      typeof t.SETTLE_GRACE_MS === 'number' && t.SETTLE_GRACE_MS === 60000
      && /SETTLE_GRACE_MS\s*=\s*60000/.test(pageScript)
      && /SETTLE_GRACE_MS\s*=\s*60\s*\*\s*1000/.test(clientSrc)
      && !/phase === ['"]healthy['"][^}]{0,80}reload:\s*true/.test(clientSrc)
      && !/phase === ['"]healthy['"][^}]{0,80}reload:\s*true/.test(pageScript),
      'grace=' + t.SETTLE_GRACE_MS
      + ' page=' + /SETTLE_GRACE_MS\s*=\s*60000/.test(pageScript)
      + ' client=' + /SETTLE_GRACE_MS\s*=\s*60\s*\*\s*1000/.test(clientSrc));

    function makeElement() {
      return { textContent: '', disabled: false, listeners: {}, addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); } };
    }
    async function runPage(pageOpts) {
      const elements = { go: makeElement(), msg: makeElement(), entry: makeElement() };
      if (!pageScript) {
        return { elements, reloads: 0, confirmations: [], calls: [], msg: '', error: 'page script missing' };
      }
      const timers = []; const confirmations = []; const calls = [];
      let reloads = 0; let clock = 0; let statusIndex = 0; let confirmIndex = 0;
      const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
      const sandbox = {
        document: { getElementById: (id) => elements[id] },
        window: { location: { origin: 'http://127.0.0.1:' + PORT } },
        location: { origin: 'http://127.0.0.1:' + PORT, reload() { reloads += 1; } },
        confirm: (msg) => { confirmations.push(msg); const v = pageOpts.confirms[confirmIndex++]; return v === undefined ? true : v; },
        fetch: (url, options) => {
          calls.push({ url, options });
          if (url.indexOf('/dsh-daemon/activity') === 0) return Promise.resolve({ json: () => Promise.resolve(pageOpts.activity) });
          if (url.indexOf('/dsh-daemon/restart') === 0 && options && options.method === 'POST') {
            return Promise.resolve({ ok: true, status: 202, json: () => Promise.resolve(pageOpts.post) });
          }
          if (url.indexOf('/dsh-daemon/restart-status') === 0) {
            if (pageOpts.status409) {
              return Promise.resolve({
                ok: false, status: 409,
                json: () => Promise.resolve(pageOpts.status409Body || { ok: false, phase: 'mismatch' }),
              });
            }
            const phase = pageOpts.phases[Math.min(statusIndex, pageOpts.phases.length - 1)];
            statusIndex += 1;
            const body = { ok: true, phase };
            if (pageOpts.settledBy) body.settledBy = pageOpts.settledBy;
            return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
          }
          return Promise.reject(new Error('unexpected fetch ' + url));
        },
        setTimeout: (fn, ms) => { timers.push({ at: clock + (ms || 0), fn }); return timers.length; },
        Date: { now: () => clock },
        encodeURIComponent,
      };
      vm.runInNewContext(pageScript, sandbox);
      elements.go.listeners.click[0]();
      await flush();
      for (let step = 0; step < 200; step++) {
        if (reloads > 0) break;
        if (timers.length === 0) { await flush(); if (timers.length === 0) break; }
        timers.sort((a, b) => a.at - b.at);
        const next = timers.shift();
        clock = Math.max(clock, next.at);
        next.fn();
        await flush();
      }
      return { elements, reloads, confirmations, calls, msg: elements.msg.textContent };
    }
    const happyPage = await runPage({
      activity: { agentsRunning: 1, jobsRunning: 0 },
      post: { ok: true, nonce: 'page-nonce', pollTimeoutMs: 600000 },
      phases: ['requested', 'consumed', 'healthy', 'settled'], confirms: [true, true],
    });
    check('page: busy machine asks twice, then reloads on the nonce settled phase',
      !happyPage.error && happyPage.confirmations.length === 2 && happyPage.confirmations[1].indexOf('1 个') !== -1
      && happyPage.reloads === 1 && happyPage.elements.msg.textContent.indexOf('重启完成') !== -1,
      JSON.stringify({ confirms: happyPage.confirmations, reloads: happyPage.reloads, msg: happyPage.elements.msg.textContent }));
    check('page polls the nonce-scoped status endpoint',
      happyPage.calls.some((c) => c.url.indexOf('/dsh-daemon/restart-status?nonce=page-nonce') === 0));
    // The inline copy of the outcome logic is DUPLICATED code: `healthy` alone
    // must wait for the settle grace here too, then degrade into a reload with
    // the honest message (a pre-change page reloads on the first `healthy`).
    const healthyOnlyPage = await runPage({
      activity: { agentsRunning: 0, jobsRunning: 0 },
      post: { ok: true, nonce: 'page-healthy-only', pollTimeoutMs: 600000 },
      phases: ['requested', 'consumed', 'healthy'], confirms: [true],
    });
    check('page: healthy alone waits for the settle grace, then reloads with the degrade message',
      !healthyOnlyPage.error && healthyOnlyPage.reloads === 1
      && healthyOnlyPage.elements.msg.textContent.indexOf('插件就绪') !== -1
      && healthyOnlyPage.calls.filter((c) => c.url.indexOf('/dsh-daemon/restart-status') === 0).length >= 55,
      JSON.stringify({
        reloads: healthyOnlyPage.reloads,
        polls: healthyOnlyPage.calls.filter((c) => c.url.indexOf('/dsh-daemon/restart-status') === 0).length,
        msg: healthyOnlyPage.elements.msg.textContent,
      }));
    // A settle that only happened because the bounded auth wait expired must not
    // be displayed as "done" — the page still reloads (never hang) but says so.
    const timeoutSettledPage = await runPage({
      activity: { agentsRunning: 0, jobsRunning: 0 },
      post: { ok: true, nonce: 'page-timeout-settle', pollTimeoutMs: 600000 },
      phases: ['requested', 'consumed', 'healthy', 'settled'], settledBy: 'timeout', confirms: [true],
    });
    check('page: settledBy=timeout reloads but says the plugins may still be loading (not "done")',
      !timeoutSettledPage.error && timeoutSettledPage.reloads === 1
      && timeoutSettledPage.elements.msg.textContent.indexOf('可能仍在加载') !== -1
      && timeoutSettledPage.elements.msg.textContent.indexOf('重启完成') === -1,
      JSON.stringify({ reloads: timeoutSettledPage.reloads, msg: timeoutSettledPage.elements.msg.textContent }));
    const failedPage = await runPage({
      activity: { agentsRunning: 0, jobsRunning: 0 },
      post: { ok: true, nonce: 'page-fail', pollTimeoutMs: 600000 },
      phases: ['failed'], confirms: [true],
    });
    check('page: a failed phase reports failure and does not reload',
      !failedPage.error && failedPage.reloads === 0 && failedPage.msg.indexOf('重启失败') !== -1, failedPage.msg || failedPage.error);
    const timeoutPage = await runPage({
      activity: { agentsRunning: 0, jobsRunning: 0 },
      post: { ok: true, nonce: 'page-timeout', pollTimeoutMs: 1500 },
      phases: ['consumed'], confirms: [true],
    });
    check('page: a stuck request times out and points at dsh-daemon logs, no reload',
      !timeoutPage.error && timeoutPage.reloads === 0 && timeoutPage.msg.indexOf('超时') !== -1 && timeoutPage.msg.indexOf('dsh-daemon logs') !== -1,
      timeoutPage.msg || timeoutPage.error);
    const skippedPage = await runPage({
      activity: { agentsRunning: 0, jobsRunning: 0 },
      post: { ok: true, nonce: 'page-skipped', pollTimeoutMs: 600000 },
      phases: ['skipped'], confirms: [true],
    });
    check('page: a skipped (fresh generation) phase says nothing was restarted and does not reload',
      !skippedPage.error && skippedPage.reloads === 0 && skippedPage.msg.indexOf('15 秒') !== -1,
      skippedPage.msg || skippedPage.error);
    const supersededPage = await runPage({
      activity: { agentsRunning: 0, jobsRunning: 0 },
      post: { ok: true, nonce: 'page-superseded', pollTimeoutMs: 600000 },
      phases: ['requested'], confirms: [true], status409: true,
    });
    check('page: a 409 nonce mismatch is terminal and says another restart took over',
      !supersededPage.error && supersededPage.reloads === 0 && supersededPage.msg.indexOf('接管') !== -1, supersededPage.msg || supersededPage.error);
    // `superseded:false` = the record holds no newer nonce than mine, i.e. MY
    // `requested` write never landed. That is "outcome unknown", and unknown MUST
    // still reload — a dead-end "superseded" line would never refresh and would
    // hide a restart that may well have run.
    const unknownPage = await runPage({
      activity: { agentsRunning: 0, jobsRunning: 0 },
      post: { ok: true, nonce: 'page-unknown', pollTimeoutMs: 600000 },
      phases: ['requested'], confirms: [true],
      status409: true, status409Body: { ok: false, phase: 'mismatch', superseded: false },
    });
    check('page: a 409 with superseded:false degrades to a reload (unknown), not a dead end',
      !unknownPage.error && unknownPage.reloads === 1
      && unknownPage.msg.indexOf('结果未知') !== -1 && unknownPage.msg.indexOf('接管') === -1,
      JSON.stringify({ reloads: unknownPage.reloads, msg: unknownPage.msg, error: unknownPage.error }));
    const degradedPage = await runPage({
      activity: { agentsRunning: 0, jobsRunning: 0 },
      post: { ok: true, nonce: 'page-degraded', pollTimeoutMs: 1500, fallback: false },
      phases: ['requested'], confirms: [true],
    });
    check('page: a pre-protocol watchdog times out with a dsh_daemon_reinstall hint',
      !degradedPage.error && degradedPage.reloads === 0 && degradedPage.msg.indexOf('dsh_daemon_reinstall') !== -1, degradedPage.msg || degradedPage.error);
    const cancelledPage = await runPage({
      activity: { agentsRunning: 4, jobsRunning: 0 },
      post: { ok: true, nonce: 'page-cancel', pollTimeoutMs: 600000 },
      phases: ['healthy'], confirms: [true, false],
    });
    check('page: declining the second (busy) confirmation sends no restart request',
      !cancelledPage.error && cancelledPage.reloads === 0 && !cancelledPage.calls.some((c) => c.options && c.options.method === 'POST'),
      JSON.stringify(cancelledPage.calls.map((c) => c.url)));

    // ---- route behaviour --------------------------------------------------
    removeState();
    clearMarker();
    let res = await call(routes.get('/dsh-daemon/restart'),
      fakeReq('POST', { host: '127.0.0.1:' + PORT, origin: 'http://127.0.0.1:' + PORT }));
    let body = JSON.parse(res.body || '{}');
    check('same-origin POST -> 202 "requested" with a nonce', res.statusCode === 202 && body.requested === true
      && typeof body.nonce === 'string' && body.nonce.length > 0, res.body);
    check('202 reports busy counters and the grace-derived poll window',
      body.busy && body.busy.agentsRunning === 2 && body.busy.jobsRunning === 1
      && body.pollTimeoutMs >= 8 * 60 * 1000, JSON.stringify(body.busy));
    const armed = readJson(requestFile);
    const st0 = readJson(statusFile);
    check('the request file is armed with nonce/port/source',
      !!armed && armed.nonce === body.nonce && String(armed.port) === String(PORT) && armed.source === 'web',
      JSON.stringify(armed));
    check('the status file starts as requested with the same nonce',
      !!st0 && st0.nonce === body.nonce && st0.phase === 'requested', JSON.stringify(st0));
    check('the fast path is attempted and recorded', await waitForRecord(body.nonce, 5000));
    const spawnRec = recordFor(body.nonce) || {};
    check('spawn argv carries --from-request and the nonce',
      spawnRec.mode === 'native' && Array.isArray(spawnRec.argv)
      && spawnRec.argv.indexOf('--restart') !== -1 && spawnRec.argv.indexOf('--from-request') !== -1
      && spawnRec.argv.some((a) => a === '--nonce=' + body.nonce), JSON.stringify(spawnRec));
    const spawnRecorded = await waitFor(() => {
      const s = readJson(statusFile);
      return !!s && s.nonce === body.nonce && !!s.spawn;
    }, 3000);
    check('the spawn result is recorded in the status file',
      spawnRecorded && ((readJson(statusFile) || {}).spawn || {}).ok === true,
      JSON.stringify(readJson(statusFile)));

    check('one nonce is shared by status/request/spawn-argv/status-update',
      (st0 || {}).nonce === body.nonce && (armed || {}).nonce === body.nonce
      && spawnRec.argv.some((a) => a === '--nonce=' + body.nonce)
      && (readJson(statusFile) || {}).nonce === body.nonce,
      JSON.stringify({ status: (st0 || {}).nonce, request: (armed || {}).nonce, argv: spawnRec.argv, updated: (readJson(statusFile) || {}).nonce }));

    const statusGet = await call(routes.get('/dsh-daemon/restart-status'),
      fakeReq('GET', { host: '127.0.0.1:' + PORT, url: '/dsh-daemon/restart-status?nonce=' + encodeURIComponent(body.nonce) }));
    const statusBody = JSON.parse(statusGet.body || '{}');
    check('GET restart-status returns this nonce phase', statusGet.statusCode === 200
      && statusBody.nonce === body.nonce && statusBody.phase === 'requested', statusGet.body);
    const statusWrong = await call(routes.get('/dsh-daemon/restart-status'),
      fakeReq('GET', { host: '127.0.0.1:' + PORT, url: '/dsh-daemon/restart-status?nonce=someone-else' }));
    check('a wrong nonce does not leak another restart status', statusWrong.statusCode === 409);

    clearMarker();
    res = await call(routes.get('/dsh-daemon/restart'),
      fakeReq('POST', { host: '127.0.0.1:' + PORT, origin: 'https://evil.example' }));
    check('cross-site Origin -> 403 and no new request file',
      res.statusCode === 403 && ((readJson(requestFile) || {}).nonce === body.nonce));

    res = await call(routes.get('/dsh-daemon/restart'), fakeReq('GET', { host: '127.0.0.1:' + PORT }));
    check('GET on the restart route -> 405', res.statusCode === 405);

    // ---- lock freshness precheck (item 4) --------------------------------
    removeState();
    clearMarker();
    const busyLock = await call(routes.get('/dsh-daemon/restart'), fakeReq('POST', { host: '127.0.0.1:' + PORT }));
    check('202 before lock tests', busyLock.statusCode === 202);
    await waitForRecord(JSON.parse(busyLock.body).nonce, 3000);
    removeState();
    clearMarker();
    fs.writeFileSync(lockFile, String(Date.now()) + ':' + String(process.pid), 'utf8');
    res = await call(routes.get('/dsh-daemon/restart'), fakeReq('POST', { host: '127.0.0.1:' + PORT }));
    body = JSON.parse(res.body || '{}');
    check('a fresh live lock -> 409 "in progress"', res.statusCode === 409 && /in progress/.test(String(body.error)), res.body);
    check('a fresh lock writes NO request file', !fs.existsSync(requestFile));
    await sleep(200);
    check('a fresh lock spawns nothing', markerLines().length === 0);

    fs.writeFileSync(lockFile, String(Date.now() - 200000) + ':' + String(process.pid), 'utf8');
    res = await call(routes.get('/dsh-daemon/restart'), fakeReq('POST', { host: '127.0.0.1:' + PORT }));
    check('a stale lock (>120s) is allowed through', res.statusCode === 202, res.body);
    await waitForRecord(JSON.parse(res.body).nonce, 3000);

    // ---- `healthy` is IN FLIGHT, `settled` is finished -------------------
    // The readiness gate keeps the record on `healthy` for up to the watchdog's
    // bounded auth wait (~20s), so the in-progress guard must cover it too:
    // accepting a second press there either kills a GUI that is seconds from
    // ready (>=15s) or writes `skipped` while the first caller sees a nonce
    // mismatch (<15s) — and then NEITHER page reloads.
    removeState(); clearMarker();
    fs.writeFileSync(statusFile, JSON.stringify({
      nonce: 'inflight', phase: 'healthy', at: new Date().toISOString(), port: PORT, gen: Date.now(),
    }), 'utf8');
    res = await call(routes.get('/dsh-daemon/restart'), fakeReq('POST', { host: '127.0.0.1:' + PORT }));
    body = JSON.parse(res.body || '{}');
    check('phase healthy counts as in progress: 409 + remaining time, no request file',
      res.statusCode === 409 && /in progress/.test(String(body.error)) && /healthy/.test(String(body.error))
      && body.retryAfterMs > 0 && !fs.existsSync(requestFile) && !fs.existsSync(lockFile),
      res.body);
    removeState(); clearMarker();
    fs.writeFileSync(statusFile, JSON.stringify({
      nonce: 'done', phase: 'settled', settledBy: 'token', at: new Date().toISOString(), port: PORT,
    }), 'utf8');
    res = await call(routes.get('/dsh-daemon/restart'), fakeReq('POST', { host: '127.0.0.1:' + PORT }));
    check('a settled record does not block the next press', res.statusCode === 202, res.body);
    await waitForRecord(JSON.parse(res.body || '{}').nonce, 6000);

    // ---- the poll window derives from the CONFIGURED startup grace --------
    removeState(); clearMarker();
    process.env.DSH_DAEMON_STARTUP_GRACE = '12m';
    res = await call(routes.get('/dsh-daemon/restart'), fakeReq('POST', { host: '127.0.0.1:' + PORT }));
    body = JSON.parse(res.body || '{}');
    check('a 12m startup grace yields a poll window >= grace + 2m (not a hardcoded 8m)',
      res.statusCode === 202 && body.pollTimeoutMs >= 12 * 60 * 1000 + 2 * 60 * 1000,
      String(body.pollTimeoutMs));
    delete process.env.DSH_DAEMON_STARTUP_GRACE;
    await waitForRecord(body.nonce, 3000);

    // ---- pre-protocol watchdog: no fallback, but do not block the fast path --
    removeState(); clearMarker();
    fs.writeFileSync(watchdogJs, '// old generated watchdog without the request protocol\n', 'utf8');
    res = await call(routes.get('/dsh-daemon/restart'), fakeReq('POST', { host: '127.0.0.1:' + PORT }));
    body = JSON.parse(res.body || '{}');
    check('an old watchdog yields 202 with fallback:false and a reinstall hint',
      res.statusCode === 202 && body.fallback === false && /dsh_daemon_reinstall/.test(String(body.message)),
      res.body);
    check('the degradation is written to the watchdog log',
      await waitFor(() => { try { return fs.readFileSync(path.join(daemonDir, 'logs', 'watchdog.log'), 'utf8').indexOf('DEGRADED') !== -1; } catch (e) { return false; } }, 3000));
    await waitForRecord(body.nonce, 3000);
    fs.writeFileSync(watchdogJs, '// fake generated watchdog\nconst RESTART_REQUEST = "x";\n', 'utf8');

    // ---- grace may live ONLY in config.json (after #15) ------------------
    removeState(); clearMarker();
    delete process.env.DSH_DAEMON_STARTUP_GRACE;
    fs.writeFileSync(path.join(daemonDir, 'config.json'), JSON.stringify({ settings: { startupGraceMs: 600000 } }), 'utf8');
    res = await call(routes.get('/dsh-daemon/restart'), fakeReq('POST', { host: '127.0.0.1:' + PORT }));
    body = JSON.parse(res.body || '{}');
    check('a config.json-only 10m grace yields a poll window >= 12m',
      res.statusCode === 202 && body.pollTimeoutMs >= 12 * 60 * 1000, String(body.pollTimeoutMs));
    fs.unlinkSync(path.join(daemonDir, 'config.json'));
    await waitForRecord(body.nonce, 3000);

    // ---- corrupt config.json: salvage the real grace from the old watchdog --
    removeState(); clearMarker();
    delete process.env.DSH_DAEMON_STARTUP_GRACE;
    fs.writeFileSync(path.join(daemonDir, 'config.json'), '{ this is not json', 'utf8');
    fs.writeFileSync(watchdogJs, '// old generated watchdog\nconst STARTUP_GRACE_MS = 600000;\nconst RESTART_REQUEST = "x";\n', 'utf8');
    res = await call(routes.get('/dsh-daemon/restart'), fakeReq('POST', { host: '127.0.0.1:' + PORT }));
    body = JSON.parse(res.body || '{}');
    check('a corrupt config.json salvages the 10m grace from watchdog.js (>= 12m poll)',
      res.statusCode === 202 && body.pollTimeoutMs >= 12 * 60 * 1000, String(body.pollTimeoutMs));
    fs.unlinkSync(path.join(daemonDir, 'config.json'));
    fs.writeFileSync(watchdogJs, '// fake generated watchdog\nconst RESTART_REQUEST = "x";\n', 'utf8');
    await waitForRecord(body.nonce, 3000);

    // ---- not installed / paused ------------------------------------------
    removeState(); clearMarker();
    fs.unlinkSync(watchdogJs);
    res = await call(routes.get('/dsh-daemon/restart'), fakeReq('POST', { host: '127.0.0.1:' + PORT }));
    check('not installed -> 409 + dsh_daemon_install and no request file',
      res.statusCode === 409 && JSON.parse(res.body).action === 'dsh_daemon_install' && !fs.existsSync(requestFile));
    fs.writeFileSync(watchdogJs, '// fake generated watchdog\nconst RESTART_REQUEST = "x";\n', 'utf8');
    fs.writeFileSync(path.join(daemonDir, '.daemon-stopped'), 'stopped', 'utf8');
    res = await call(routes.get('/dsh-daemon/restart'), fakeReq('POST', { host: '127.0.0.1:' + PORT }));
    check('paused monitoring -> 409 + dsh_daemon_start',
      res.statusCode === 409 && JSON.parse(res.body).action === 'dsh_daemon_start');
    fs.unlinkSync(path.join(daemonDir, '.daemon-stopped'));

    // ---- watchdog process liveness (installed != running) ----------------
    removeState(); clearMarker();
    fs.writeFileSync(watchdogPidFile, '999999', 'utf8');
    res = await call(routes.get('/dsh-daemon/restart'), fakeReq('POST', { host: '127.0.0.1:' + PORT }));
    body = JSON.parse(res.body || '{}');
    check('a dead watchdog -> 409 + dsh_daemon_start (no 202, no 8-minute wait)',
      res.statusCode === 409 && body.action === 'dsh_daemon_start' && /watchdog/.test(String(body.error))
      && !fs.existsSync(requestFile), res.body);
    fs.writeFileSync(watchdogPidFile, '', 'utf8');
    res = await call(routes.get('/dsh-daemon/restart'), fakeReq('POST', { host: '127.0.0.1:' + PORT }));
    check('a missing watchdog pid is treated the same way', res.statusCode === 409 && !fs.existsSync(requestFile));
    fs.writeFileSync(watchdogPidFile, String(process.pid), 'utf8');

    // ---- launcher ladder (item 3) ----------------------------------------
    // Record one REAL native fast path first, then keep appending the ladder
    // cases (do NOT clear the marker): the final assertion must cover both.
    removeState(); clearMarker();
    res = await call(routes.get('/dsh-daemon/restart'), fakeReq('POST', { host: '127.0.0.1:' + PORT }));
    body = JSON.parse(res.body || '{}');
    await waitForRecord(body.nonce, 3000);
    const nativeRec = recordFor(body.nonce) || {};
    check('native fast path is recorded before the ladder',
      nativeRec.mode === 'native' && Array.isArray(nativeRec.argv) && nativeRec.argv.indexOf('--from-request') !== -1,
      JSON.stringify(nativeRec));

    // Each case: a clean slate, forced shell, scripted tool availability.
    async function runLadder(env, expect) {
      removeState();
      Object.assign(process.env, { DSH_DAEMON_TEST_FORCE_SHELL: '1', DSH_DAEMON_TEST_HAS_PYTHON: '1', DSH_DAEMON_TEST_HAS_PERL: '1', DSH_DAEMON_TEST_HAS_SETSID: '1' }, env);

      res = await call(routes.get('/dsh-daemon/restart'), fakeReq('POST', { host: '127.0.0.1:' + PORT }));
      const nonce = res.statusCode === 202 ? JSON.parse(res.body).nonce : '';
      const ok = res.statusCode === 202 && await waitForRecord(nonce, 3000);
      const rec = recordFor(nonce) || {};
      check('ladder selects ' + expect.launcher + ' when python/perl/setsid=' + JSON.stringify(env),
        ok && rec.mode === 'shell' && rec.launcher === expect.launcher
        && (expect.fragment ? rec.command.indexOf(expect.fragment) !== -1 : true)
        && (expect.warned === undefined || rec.warned === expect.warned),
        JSON.stringify(rec));
      for (const k of ['DSH_DAEMON_TEST_HAS_PYTHON', 'DSH_DAEMON_TEST_HAS_PERL', 'DSH_DAEMON_TEST_HAS_SETSID', 'DSH_DAEMON_TEST_NO_PYTHON', 'DSH_DAEMON_TEST_NO_PERL', 'DSH_DAEMON_TEST_NO_SETSID']) delete process.env[k];
    }
    await runLadder({}, { launcher: 'python3', fragment: 'start_new_session=True' });
    await runLadder({ DSH_DAEMON_TEST_NO_PYTHON: '1' }, { launcher: 'perl', fragment: 'POSIX::setsid()' });
    await runLadder({ DSH_DAEMON_TEST_NO_PYTHON: '1', DSH_DAEMON_TEST_NO_PERL: '1' }, { launcher: 'setsid', fragment: 'setsid -f' });
    await runLadder({ DSH_DAEMON_TEST_NO_PYTHON: '1', DSH_DAEMON_TEST_NO_PERL: '1', DSH_DAEMON_TEST_NO_SETSID: '1' },
      { launcher: 'nohup', fragment: 'nohup', warned: true });
    delete process.env.DSH_DAEMON_TEST_FORCE_SHELL;

    const records = markerLines();
    check('the spawn log proves BOTH paths: native fast path + every launcher level',
      records.length >= 5
      && records.some((r) => r.mode === 'native' && Array.isArray(r.argv) && r.argv.indexOf('--from-request') !== -1)
      && ['python3', 'perl', 'setsid', 'nohup'].every((l) => records.some((r) => r.mode === 'shell' && r.launcher === l))
      && records.every((r) => r.mode === 'native' || r.mode === 'shell'),
      JSON.stringify(records.map((r) => r.mode + ':' + (r.launcher || 'native'))));
  } finally {
    try { execFileSync('/bin/bash', ['-c', 'rm -rf ' + JSON.stringify(tmp)]); } catch (e) { /* best-effort */ }
  }

  console.log('');
  if (failures > 0) { console.error('restart-entry tests FAILED (' + failures + ')'); process.exit(1); }
  console.log('restart-entry tests passed (request/status protocol, launcher ladder, control page, client row)');
})().catch((e) => { console.error('restart-entry tests crashed: ' + (e && e.stack || e)); process.exit(1); });
