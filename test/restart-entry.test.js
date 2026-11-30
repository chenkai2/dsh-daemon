// issue #11 — browser restart entry.
//
// After a plugin update DSH says "restart required", but the Web GUI had no
// restart button, so users had to open a terminal and run `dsh-daemon restart`.
// This file pins the three pieces that close that gap, without ever touching a
// live server:
//
//   1. POST /dsh-daemon/restart — auth:'required' + strict same-origin check,
//      202 first, then the SAME detached `watchdog.js --restart` the CLI uses;
//      not installed / paused => 409 + actionable reason, no spawn.
//   2. GET /dsh-daemon/ui — self-contained control page, escaped interpolation.
//   3. lib/client.js — a hand-written closure factory (no build chain) that
//      registers a row in Settings → General → Updates.
//
// Runs the plugin IN-PROCESS against a temp HOME/DSH_HOME with a mocked ctx
// (same shapes as test/registration-drift.test.js) and a spawn seam
// (DSH_DAEMON_TEST_SPAWN_LOG) that records the intent instead of spawning.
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
  for (;;) { if (fn()) return true; if (Date.now() > until) return false; await sleep(100); }
}

// ---- minimal ctx mock (same shapes as test/registration-drift.test.js) ------
function makeCtx(routes, tools) {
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
  return {
    shell,
    fs: fsMock,
    timer: { timeout: (ms) => sleep(ms), interval(fn, ms) { const id = setInterval(fn, ms); return () => clearInterval(id); } },
    webServer: {
      port: 3080,
      register(route) { routes.set(route.path, route); return () => { routes.delete(route.path); }; },
    },
    agents: { list: () => [] },
    jobs: { list: () => [] },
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
  return { method, headers: headers || {}, on() {}, destroy() {} };
}
function fakeRes() {
  let finish = () => {};
  const done = new Promise((resolve) => { finish = resolve; });
  return {
    statusCode: 0, headers: {}, body: '', done,
    writeHead(code, headers) { this.statusCode = code; Object.assign(this.headers, headers || {}); },
    end(body) { this.body = body === undefined ? '' : String(body); finish(this); },
  };
}
async function call(route, req) {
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

(async () => {
  try {
    Object.assign(process.env, {
      HOME: home, DSH_HOME: dshHome, DSH_DAEMON_NO_SYSTEM: '1',
      DSH_DAEMON_AUTOREGEN: '0', DSH_DAEMON_CLI_DIR: path.join(tmp, 'bin'),
      DSH_DAEMON_TEST_SPAWN_LOG: spawnLog,
    });
    fs.mkdirSync(home, { recursive: true });

    const routes = new Map();
    const tools = [];
    const plugin = require(path.join(root, 'lib', 'index.js'));
    await plugin.apply(makeCtx(routes, tools));

    // ---- source-level assertions: the route contract ----------------------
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
      parsed.length === registerSites,
      'parsed=' + parsed.length + ' sites=' + registerSites);
    const restartRoute = parsed.find((r) => r.path === '/dsh-daemon/restart');
    const uiRoute = parsed.find((r) => r.path === '/dsh-daemon/ui');
    check('POST /dsh-daemon/restart is declared', !!restartRoute);
    check('/dsh-daemon/restart declares auth: required (never anonymous)',
      !!restartRoute && /auth:\s*'required'/.test(restartRoute.body) && !/auth:\s*'anonymous'/.test(restartRoute.body));
    check('GET /dsh-daemon/ui is declared', !!uiRoute);
    check('/dsh-daemon/ui declares auth: required (never anonymous)',
      !!uiRoute && /auth:\s*'required'/.test(uiRoute.body) && !/auth:\s*'anonymous'/.test(uiRoute.body));
    const commandRoute = parsed.find((r) => r.path === '/dsh-daemon/command');
    check('/dsh-daemon/command keeps its Origin-rejecting CSRF guard',
      !!commandRoute && /req\.headers\.origin/.test(commandRoute.body) && /writeHead\(403/.test(commandRoute.body));
    check('the restart origin rule COMPARES Origin with Host (it must not reject every Origin)',
      /parsed\.host\.toLowerCase\(\) === String\(host\)\.trim\(\)\.toLowerCase\(\)/.test(src));
    check('the restart trigger is the detached watchdog --restart (no second restart mechanism)',
      /CP\.spawn\(process\.execPath, \[p\.watchdogJs, '--restart'\]/.test(src) && /detached: true/.test(src));
    check('dynamic-sandbox fallback spawns the same watchdog through the shell service',
      /nohup ' \+ sq\(node\) \+ ' ' \+ sq\(p\.watchdogJs\) \+ ' --restart/.test(src));
    check('the response is sent before the trigger (~500ms)',
      /json\(202,/.test(src) && /RESTART_RESPONSE_DELAY_MS = 500/.test(src));
    check('async route handlers attach a catch (no floating promise)',
      /void handleDshDaemonRestart\(req, res\)\.catch\(/.test(src)
      && /void handleDshDaemonUi\(req, res\)\.catch\(/.test(src));
    check('status output points at the control page (both CLI and tool)',
      (src.match(/Restart:  \/dsh-daemon\/ui on the GUI host:port/g) || []).length === 2
      && (src.match(/\/dsh-daemon\/ui/g) || []).length >= 3,
      'statusLines=' + String((src.match(/Restart:  \/dsh-daemon\/ui/g) || []).length));
    check('a restart tool exists and warns it restarts the CURRENT session',
      tools.some((t) => t.name === 'dsh_daemon_restart' && /CURRENT session/.test(t.description) && /disconnects and reconnects/.test(t.description)));
    check('the restart tool tells the model to warn first and waits ~10s for that notice',
      tools.some((t) => t.name === 'dsh_daemon_restart'
        && /TELL THE USER/i.test(t.description) && /after ~10s/.test(t.description))
      && /RESTART_TOOL_DELAY_MS = 10000/.test(src));

    // ---- package manifest: the client row DSH needs ----------------------
    const pkg = require(path.join(root, 'package.json'));
    check('package version is 0.1.37', pkg.version === '0.1.37');
    check('manifest declares dsh.client.platform = web', !!(pkg.dsh && pkg.dsh.client && pkg.dsh.client.platform === 'web'));
    check('exports["./client"] points at lib/client.js', !!(pkg.exports && pkg.exports['./client'] === './lib/client.js'));
    check('exports["./package.json"] exists (client-modules resolves the manifest)',
      !!(pkg.exports && pkg.exports['./package.json'] === './package.json'));
    check('exports["."] keeps the host entry resolvable', !!(pkg.exports && pkg.exports['.'] === './lib/index.js'));
    // Resolve through a real node_modules tree, exactly like client-modules
    // (createRequire(baseUrl).resolve('pkg/package.json')). A missing export
    // here throws ERR_PACKAGE_PATH_NOT_EXPORTED and would fail the host fiber.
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
    } catch (e) {
      resolved.error = e.message;
    }
    check('the package root resolves through exports["."]', resolved.root === path.join(root, 'lib', 'index.js'), resolved.error || resolved.root);
    check('the manifest resolves through exports["./package.json"]', resolved.pkg === path.join(root, 'package.json'), resolved.error || resolved.pkg);
    check('the client bundle resolves through exports["./client"]', resolved.client === path.join(root, 'lib', 'client.js'), resolved.error || resolved.client);
    // Before v0.1.37 the package had no `exports` at all, so direct lib/ paths
    // were importable. Narrowing the map without "./lib/*" would be breaking.
    check('the legacy lib/ subpaths stay resolvable ("./lib/*")',
      resolved.libIndex === path.join(root, 'lib', 'index.js')
      && resolved.libClient === path.join(root, 'lib', 'client.js'),
      resolved.error || (resolved.libIndex + ' / ' + resolved.libClient));

    // ---- lib/client.js: a real closure-factory bundle, no build chain -----
    const clientPath = path.join(root, 'lib', 'client.js');
    check('lib/client.js exists', fs.existsSync(clientPath));
    try {
      execFileSync(process.execPath, ['--check', clientPath], { stdio: 'pipe' });
      check('lib/client.js passes node --check', true);
    } catch (e) {
      check('lib/client.js passes node --check', false, String((e && e.stderr) || e));
    }
    const clientSrc = fs.readFileSync(clientPath, 'utf8');
    // Guarded entry: no window / no loader facade must be a silent no-op. A
    // classic script cannot `return` at top level, so this is a guard, not a
    // try/catch.
    let guardError = null;
    try { vm.runInNewContext(clientSrc, {}); } catch (e) { guardError = e; }
    try { vm.runInNewContext(clientSrc, { window: {} }); } catch (e) { guardError = guardError || e; }
    check('client bundle is a silent no-op without window or __ModuleLoader__',
      guardError === null, String(guardError && guardError.stack));
    let registration = null;
    vm.runInNewContext(clientSrc, {
      window: { __DSH_DAEMON_TEST__: true, __ModuleLoader__: { load(r) { registration = r; } } },
    });
    check('client bundle calls window.__ModuleLoader__.load', !!registration);
    check('client bundle registers the package id exactly',
      !!registration && registration.id === '@chenkai114/dsh-daemon',
      registration && registration.id);
    const required = [];
    const fakeReact = {
      createElement() { return { type: 'div' }; },
      useState(value) { return [value, () => {}]; },
      useEffect() {},
    };
    let clientExports = null;
    if (registration) {
      clientExports = registration.factory((name) => {
        required.push(name);
        if (name === 'react') return fakeReact;
        throw new Error('unexpected require: ' + name);
      });
    }
    check('client factory returns a Cordis plugin face',
      !!clientExports && typeof clientExports.apply === 'function' && Array.isArray(clientExports.inject) && clientExports.inject.indexOf('slots') !== -1);
    check('client bundle requires only baseline modules (react)',
      required.length > 0 && required.every((n) => n === 'react'),
      JSON.stringify(required));
    // The published bundle must not carry the test-only surface: without the
    // test global, __test is absent from the module exports.
    let prodRegistration = null;
    vm.runInNewContext(clientSrc, { window: { __ModuleLoader__: { load(r) { prodRegistration = r; } } } });
    const prodExports = prodRegistration && prodRegistration.factory((name) => {
      if (name === 'react') return fakeReact;
      throw new Error('unexpected require: ' + name);
    });
    check('the published client bundle exposes no __test surface',
      !!prodExports && prodExports.__test === undefined && typeof prodExports.apply === 'function');
    // A list slot rejects a duplicate id, and disposal authority stays with the
    // registrant — so a client-bundle hot update only works when apply() runs
    // through ctx.effect (cordis disposes the old effect first).
    function makeClientCtx() {
      const rows = [];
      const effects = [];
      let slotName = null;
      const ctx = {
        effect(fn) {
          const disposal = fn();
          effects.push(disposal);
          return () => { if (typeof disposal === 'function') disposal(); };
        },
        slots: {
          inject(name, factory) { slotName = name; return factory(); },
          register(options, component) {
            if (rows.some((row) => row.options.id === options.id)) {
              throw new Error('duplicate slot registration for ' + options.id);
            }
            const row = { options, component };
            rows.push(row);
            return () => {
              const at = rows.indexOf(row);
              if (at >= 0) rows.splice(at, 1);
            };
          },
        },
      };
      return { ctx, rows, effects, slotName: () => slotName };
    }
    let clientCtx = makeClientCtx();
    try { clientExports.apply(clientCtx.ctx); } catch (e) { /* asserted below */ }
    check('client row mounts in settings.general.group.updates.item',
      clientCtx.slotName() === 'settings.general.group.updates.item', String(clientCtx.slotName()));
    check('client row has its own id and a component',
      clientCtx.rows.length === 1 && clientCtx.rows[0].options.id === 'dsh-daemon-restart'
      && typeof clientCtx.rows[0].component === 'function');
    check('client apply registers through ctx.effect (hot-update disposal)',
      clientCtx.effects.length === 1 && typeof clientCtx.effects[0] === 'function',
      'effects=' + clientCtx.effects.length);
    // Simulate client-hmr: cordis disposes the old fiber, then the new bundle's
    // apply runs. Without ctx.effect the old row is never released and the
    // second registration throws (swallowed), leaving the row on old code.
    let hotUpdateError = null;
    try {
      clientCtx.effects[0]();
      clientExports.apply(clientCtx.ctx);
    } catch (e) { hotUpdateError = e; }
    check('client apply survives a hot update (old row released, new one registers)',
      hotUpdateError === null && clientCtx.rows.length === 1 && clientCtx.effects.length === 2,
      String(hotUpdateError || ('rows=' + clientCtx.rows.length + ' effects=' + clientCtx.effects.length)));

    // ---- fix(2): recovery is only believed after an observed interruption ----
    const probeState = clientExports.__test && clientExports.__test.restartProbeOutcome;
    const watchRestart = clientExports.__test && clientExports.__test.watchRestart;
    check('client exposes the recovery state machine for tests',
      typeof probeState === 'function' && typeof watchRestart === 'function');
    // The old process answers 200 before the watchdog stops it; only a failed
    // probe proves the listener went away, and only then is 200 recovery.
    check('a 200 from the OLD process is not recovery (wait until a probe fails)',
      typeof probeState === 'function' && probeState(false, true, 1000) === 'wait',
      typeof probeState === 'function' ? String(probeState(false, true, 1000)) : 'missing');
    check('a failed probe is the interruption', typeof probeState === 'function' && probeState(false, false, 2000) === 'down');
    check('only after the interruption is a 200 recovery', typeof probeState === 'function' && probeState(true, true, 3000) === 'restored');
    check('an all-200 window is "unobserved", never "restored"',
      typeof probeState === 'function' && probeState(false, true, 6000) === 'unobserved',
      typeof probeState === 'function' ? String(probeState(false, true, 6000)) : 'missing');
    check('the poll window exceeds the watchdog 5-minute startup grace',
      !!(clientExports.__test && clientExports.__test.POLL_TIMEOUT_MS > 5 * 60 * 1000));
    check('the poll window is 8 minutes', !!(clientExports.__test && clientExports.__test.POLL_TIMEOUT_MS === 8 * 60 * 1000));
    check('the minimum observation window is ~5s', !!(clientExports.__test && clientExports.__test.MIN_OBSERVE_MS === 5000));

    // Drive the real watcher with a fake clock/fetch: 200 (old) -> refused -> 200.
    async function runWatch(results) {
      let at = 0;
      let index = 0;
      const queue = [];
      const done = [];
      const updates = [];
      watchRestart(0, {
        now: () => at,
        setTimeout: (fn) => { queue.push(fn); },
        fetch: () => {
          const step = results[Math.min(index, results.length - 1)];
          index += 1;
          return step === 'refused'
            ? Promise.reject(new Error('ECONNREFUSED'))
            : Promise.resolve({ ok: step === 'ok' });
        },
        onUpdate: () => updates.push('down'),
        onDone: (outcome) => done.push(outcome),
      });
      while (queue.length > 0 && done.length === 0) {
        const tick = queue.shift();
        at += 1000;
        tick();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      }
      return { done, updates, at };
    }
    if (typeof watchRestart === 'function') {
      const interrupted = await runWatch(['ok', 'refused', 'ok']);
      check('watcher: 200 -> refused -> 200 reports restored only after the outage',
        interrupted.done.length === 1 && interrupted.done[0] === 'restored' && interrupted.updates.length === 1,
        JSON.stringify(interrupted));
      const uninterrupted = await runWatch(['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok']);
      check('watcher: an all-200 sequence resolves as "unobserved" (a fast restart)',
        uninterrupted.done.length === 1 && uninterrupted.done[0] === 'unobserved',
        JSON.stringify(uninterrupted));
    } else {
      check('watcher: 200 -> refused -> 200 reports restored only after the outage', false, 'watchRestart missing');
      check('watcher: an all-200 sequence resolves as "unobserved" (a fast restart)', false, 'watchRestart missing');
    }
    // A fast stop+relaunch can fit between two probes: the restart succeeded,
    // so the UI must reload with neutral copy — never say "it probably didn't
    // restart" while the service is healthy.
    const outcomePlan = clientExports.__test && clientExports.__test.restartOutcomePlan;
    check('an unobserved restart is treated as success and reloads with neutral copy',
      typeof outcomePlan === 'function'
      && outcomePlan('unobserved').reload === true
      && outcomePlan('unobserved').detail.indexOf('可能恢复得很快') !== -1
      && outcomePlan('unobserved').detail.indexOf('没有真正重启') === -1,
      typeof outcomePlan === 'function' ? JSON.stringify(outcomePlan('unobserved')) : 'missing');
    check('only a real timeout is a failure and points at dsh-daemon logs',
      typeof outcomePlan === 'function'
      && outcomePlan('timeout').reload === false
      && outcomePlan('timeout').detail.indexOf('dsh-daemon logs') !== -1);
    check('a restored restart reloads with the normal message',
      typeof outcomePlan === 'function' && outcomePlan('restored').reload === true
      && outcomePlan('restored').detail.indexOf('已恢复') !== -1);
    check('client factory swallows failures instead of breaking its fiber', /catch \(err\)/.test(clientSrc));

    // ---- route handler: same origin accepted, response 202, restart queued --
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.writeFileSync(watchdogJs, '// fake generated watchdog (never executed by this test)\n', 'utf8');
    fs.writeFileSync(portFile, String(PORT), 'utf8');
    fs.writeFileSync(webPidFile, '4242', 'utf8');

    clearMarker();
    let res = await call(routes.get('/dsh-daemon/restart'),
      fakeReq('POST', { host: '127.0.0.1:' + PORT, origin: 'http://127.0.0.1:' + PORT }));
    check('same-origin POST -> 202', res.statusCode === 202, String(res.statusCode));
    let body = JSON.parse(res.body || '{}');
    check('202 body says restarting and carries the port', body.ok === true && body.restarting === true && String(body.port) === String(PORT), res.body);
    const queued = await waitFor(() => markerLines().length > 0, 5000);
    check('a detached watchdog --restart was scheduled after the response', queued);
    const line = markerLines()[0] || {};
    check('the scheduled argv is exactly [watchdog.js, --restart]',
      Array.isArray(line.argv) && line.argv[0] === watchdogJs && line.argv[1] === '--restart',
      JSON.stringify(line.argv));

    // ---- on-disk state is only read when the handler runs -----------------
    check('the test seam was used (no real spawn)', markerLines().length >= 1);

    // ---- Origin policy ------------------------------------------------
    clearMarker();
    res = await call(routes.get('/dsh-daemon/restart'),
      fakeReq('POST', { host: '127.0.0.1:' + PORT, origin: 'https://evil.example' }));
    check('cross-site Origin -> 403', res.statusCode === 403, String(res.statusCode));
    await sleep(900);
    check('cross-site Origin spawns nothing', markerLines().length === 0, JSON.stringify(markerLines()));

    clearMarker();
    res = await call(routes.get('/dsh-daemon/restart'),
      fakeReq('POST', { host: '127.0.0.1:' + PORT, origin: 'http://127.0.0.1:9' }));
    check('different-port Origin -> 403', res.statusCode === 403, String(res.statusCode));
    await sleep(900);
    check('different-port Origin spawns nothing', markerLines().length === 0);

    clearMarker();
    res = await call(routes.get('/dsh-daemon/restart'),
      fakeReq('POST', { host: '127.0.0.1:' + PORT }));
    check('no-Origin POST is allowed (auth: required still demands the session cookie)',
      res.statusCode === 202, String(res.statusCode));
    check('no-Origin POST schedules the restart', await waitFor(() => markerLines().length > 0, 5000));

    clearMarker();
    res = await call(routes.get('/dsh-daemon/restart'),
      fakeReq('POST', { host: 'localhost:' + PORT, origin: 'http://localhost:' + PORT }));
    check('localhost same-origin POST -> 202', res.statusCode === 202, String(res.statusCode));
    // Let that request's delayed trigger land before clearing the marker, or it
    // shows up during the next (must-not-spawn) assertion.
    await waitFor(() => markerLines().length > 0, 5000);

    // ---- not installed / paused: actionable, never a fake success ---------
    clearMarker();
    fs.unlinkSync(watchdogJs);
    res = await call(routes.get('/dsh-daemon/restart'),
      fakeReq('POST', { host: '127.0.0.1:' + PORT, origin: 'http://127.0.0.1:' + PORT }));
    body = JSON.parse(res.body || '{}');
    check('not installed -> 409', res.statusCode === 409, String(res.statusCode));
    check('not installed explains dsh_daemon_install', body.action === 'dsh_daemon_install' && /not installed/.test(String(body.error)), res.body);
    await sleep(900);
    check('not installed spawns nothing', markerLines().length === 0);
    fs.writeFileSync(watchdogJs, '// fake generated watchdog\n', 'utf8');

    clearMarker();
    fs.writeFileSync(path.join(daemonDir, '.daemon-stopped'), 'stopped', 'utf8');
    res = await call(routes.get('/dsh-daemon/restart'),
      fakeReq('POST', { host: '127.0.0.1:' + PORT, origin: 'http://127.0.0.1:' + PORT }));
    body = JSON.parse(res.body || '{}');
    check('paused monitoring -> 409', res.statusCode === 409, String(res.statusCode));
    check('paused monitoring explains dsh_daemon_start', body.action === 'dsh_daemon_start', res.body);
    await sleep(900);
    check('paused monitoring spawns nothing', markerLines().length === 0);
    fs.unlinkSync(path.join(daemonDir, '.daemon-stopped'));

    res = await call(routes.get('/dsh-daemon/restart'), fakeReq('GET', { host: '127.0.0.1:' + PORT }));
    check('GET on the restart route -> 405', res.statusCode === 405, String(res.statusCode));

    // ---- control page ------------------------------------------------
    res = await call(routes.get('/dsh-daemon/ui'), fakeReq('GET', { host: '127.0.0.1:' + PORT }));
    check('control page -> 200 HTML', res.statusCode === 200 && /text\/html/.test(String(res.headers['content-type'])), String(res.statusCode));
    check('control page has the big restart button', res.body.indexOf('重启 dsh web') !== -1 && /id="go"/.test(res.body));
    check('control page POSTs to the authenticated restart route', res.body.indexOf('fetch("/dsh-daemon/restart"') !== -1);
    check('control page derives its entry URL from location.host (no hardcoded 127.0.0.1)',
      res.body.indexOf('location.origin + "/dsh-daemon/ui"') !== -1
      && res.body.indexOf('http://127.0.0.1') === -1);
    check('control page polls /health and reloads after recovery',
      res.body.indexOf('fetch("/health"') !== -1 && res.body.indexOf('location.reload()') !== -1);
    check('control page does not trust a 200 before observing an interruption',
      res.body.indexOf('MIN_OBSERVE_MS') !== -1 && res.body.indexOf('outcome(sawDown, res.ok') !== -1
      && res.body.indexOf('sawDown = true') !== -1);
    check('control page treats an unobserved (fast) restart as success with neutral copy',
      res.body.indexOf('未观察到明显中断（可能恢复得很快）') !== -1
      && res.body.indexOf('没有真正重启') === -1
      && /kind === "unobserved"\) return \{ reload: true/.test(res.body));
    check('control page timeout covers the 5-minute startup grace and points at dsh-daemon logs',
      res.body.indexOf('POLL_TIMEOUT_MS = 8 * 60 * 1000') !== -1
      && res.body.indexOf('dsh-daemon logs（dsh_daemon_logs）') !== -1);
    check('control page shows the port and the tracked web PID',
      res.body.indexOf('端口: ' + PORT) !== -1 && res.body.indexOf('dsh web PID: 4242') !== -1);
    check('control page needs no external assets',
      !/src="https?:|href="https?:|@import/.test(res.body));
    check('control page cannot be framed (frame-ancestors + X-Frame-Options)',
      res.headers['x-frame-options'] === 'DENY'
      && String(res.headers['content-security-policy'] || '').indexOf("frame-ancestors 'none'") !== -1,
      JSON.stringify({ xfo: res.headers['x-frame-options'], csp: res.headers['content-security-policy'] }));

    // A port file is ours, but the page must escape whatever it interpolates:
    // proof that a corrupt/hostile value cannot inject markup.
    fs.writeFileSync(portFile, '<img src=x onerror=alert(1)>', 'utf8');
    res = await call(routes.get('/dsh-daemon/ui'), fakeReq('GET', { host: '127.0.0.1:' + PORT }));
    check('control page HTML-escapes interpolated values',
      res.body.indexOf('<img src=x') === -1 && res.body.indexOf('&lt;img src=x') !== -1,
      'raw=' + (res.body.indexOf('<img src=x') !== -1));
    fs.writeFileSync(portFile, String(PORT), 'utf8');

    // not installed: the page must say so instead of pretending
    fs.unlinkSync(watchdogJs);
    res = await call(routes.get('/dsh-daemon/ui'), fakeReq('GET', { host: '127.0.0.1:' + PORT }));
    check('control page reports a missing install and disables the button',
      res.body.indexOf('❌ 未安装') !== -1 && /<button id="go" disabled>/.test(res.body));
  } finally {
    try { execFileSync('/bin/bash', ['-c', 'rm -rf ' + JSON.stringify(tmp)]); } catch (e) { /* best-effort */ }
  }

  console.log('');
  if (failures > 0) { console.error('restart-entry tests FAILED (' + failures + ')'); process.exit(1); }
  console.log('restart-entry tests passed (authenticated same-origin restart route, control page, client row)');
})().catch((e) => { console.error('restart-entry tests crashed: ' + (e && e.stack || e)); process.exit(1); });
