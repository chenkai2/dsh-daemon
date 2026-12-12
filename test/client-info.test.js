'use strict';
// GET /dsh-daemon/client-info + the dsh-version gate for the settings slot.
//
// The restart row has to register into ONE settings slot. The grouped Updates
// slot (`settings.general.group.updates.item`) first shipped in
// `dsh-v0.2.3-alpha.3`; `dsh-v0.2.2-rc.5` only renders the flat list slot
// (`settings.general.item`). The flat slot is still rendered in 0.3.0 too, so
// "register both" would duplicate the row on new dsh — the client must choose.
//
// This file pins:
//   1. the version matrix of dshGroupedSettingsSlotSupported (unknown => false);
//   2. the route contract (200 shape WITHOUT the version string, GET only,
//      same-origin guard);
//   3. that the version is resolved ONCE per plugin instance — the resolver is a
//      seam, so "one shell-out" is asserted by counting calls, not by timing;
//   4. the two real resolution sources through injected seams: the argv entry
//      package.json, and the runningDshBin() shim fallback (including the
//      "nothing readable" path).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daemon-client-info-'));
const home = path.join(tmp, 'home');
const dshHome = path.join(home, '.dsh');

process.env.HOME = home;
process.env.DSH_HOME = dshHome;
process.env.DSH_DAEMON_AUTOREGEN = '0';
process.env.DSH_DAEMON_NO_SYSTEM = '1';
process.env.DSH_DAEMON_CLI_DIR = path.join(tmp, 'bin');
process.env.DSH_DAEMON_TEST_HOOK = '1';

let failures = 0;
function check(name, cond, extra) {
  if (cond) { console.log('  [ok]   ' + name); return; }
  failures += 1;
  console.log('  [FAIL] ' + name + (extra === undefined ? '' : '  -> ' + extra));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- minimal ctx (same shapes as test/restart-entry.test.js) --------------
function makeCtx(routes, tools) {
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
    shell: {
      resolve(request) { return Object.assign({}, request, { workdir: process.cwd(), timeoutMs: request.timeoutMs || 30000 }); },
      async run(spec) {
        return { exitCode: 1, stdout: { text: '', truncated: false }, stderr: { text: '', truncated: false } };
      },
    },
    fs: fsMock,
    timer: { timeout: (ms) => sleep(ms), interval(fn, ms) { const id = setInterval(fn, ms); return () => clearInterval(id); } },
    webServer: {
      port: 3080,
      register(route) { routes.set(route.path, route); return () => { routes.delete(route.path); }; },
    },
    agents: { list: () => [] },
    jobs: { list: () => [] },
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: process.cwd() }) },
    tools: { register(def) { tools.push(def); return () => {}; } },
    get(name) { return this[name]; },
    on() { return () => {}; },
    effect(fn) { const r = fn(); return typeof r === 'function' ? r : () => {}; },
    provide() { return () => {}; },
    timeout: (ms) => sleep(ms),
  };
  return ctx;
}

function fakeReq(method, headers) {
  return { method, headers: headers || {}, url: '/', on() {}, destroy() {} };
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

(async () => {
  try {
    fs.mkdirSync(home, { recursive: true });

    // Fixtures for the real-source seams: one real-looking dsh package and one
    // package that is NOT @deepseek-ai/dsh.
    const fixtures = path.join(tmp, 'fixtures');
    const dshPkgDir = path.join(fixtures, 'dsh');
    fs.mkdirSync(path.join(dshPkgDir, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(dshPkgDir, 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.3-alpha.3' }), 'utf8');
    const dshBin = path.join(dshPkgDir, 'lib', 'bin.js');
    const plainDir = path.join(fixtures, 'plain');
    fs.mkdirSync(plainDir, { recursive: true });
    fs.writeFileSync(path.join(plainDir, 'package.json'),
      JSON.stringify({ name: 'not-dsh', version: '9.9.9' }), 'utf8');
    const plainEntry = path.join(plainDir, 'bin.js');

    const routes = new Map();
    const tools = [];
    const plugin = require(path.join(root, 'lib', 'index.js'));
    plugin.apply(makeCtx(routes, tools));
    await sleep(10); // let the deferred boot hooks settle; they are no-ops here

    const t = plugin.__test;
    check('the test hook is exported (DSH_DAEMON_TEST_HOOK=1)', !!t, 'missing plugin.__test');
    if (!t) throw new Error('test hook missing');

    // ---- 1. version matrix ------------------------------------------------
    check('DSH_GROUPED_SETTINGS_MIN is the dsh that introduced the grouped slot',
      t.DSH_GROUPED_SETTINGS_MIN === '0.2.3-alpha.3', String(t.DSH_GROUPED_SETTINGS_MIN));
    const matrix = [
      ['0.2.2', false],
      ['0.2.2-rc.5', false],
      ['0.2.3-alpha.2', false],
      ['0.2.3-alpha.3', true],
      ['0.2.3', true],
      ['0.3.0-alpha.1', true],
      [null, false],
      [undefined, false],
      ['', false],
      ['junk', false],
    ];
    for (const [v, want] of matrix) {
      check('dshGroupedSettingsSlotSupported(' + JSON.stringify(v) + ') === ' + want,
        t.dshGroupedSettingsSlotSupported(v) === want,
        'got ' + String(t.dshGroupedSettingsSlotSupported(v)));
    }

    // ---- 2. route contract ------------------------------------------------
    const route = routes.get('/dsh-daemon/client-info');
    check('GET /dsh-daemon/client-info is registered (kind:exact, auth:required)',
      !!route && route.kind === 'exact' && route.path === '/dsh-daemon/client-info'
      && route.auth === 'required',
      JSON.stringify(route && { kind: route.kind, auth: route.auth }));

    // Version is cached: the resolver stands in for runningDshBin()/dshVersionOf()
    // (which shell out), so its call count IS the "no per-request spawn" assertion.
    let resolverCalls = 0;
    t.setClientInfoVersionResolver(() => { resolverCalls += 1; return '0.2.3-alpha.3'; });
    const first = await call(route, fakeReq('GET', { host: '127.0.0.1:3080' }));
    const second = await call(route, fakeReq('GET', { host: '127.0.0.1:3080' }));
    check('GET answers 200 with application/json',
      first.statusCode === 200 && first.headers['content-type'] === 'application/json; charset=utf-8',
      'status=' + first.statusCode);
    let body = null;
    try { body = JSON.parse(first.body); } catch (e) { /* asserted below */ }
    check('the 200 body is exactly { ok, groupedSettingsSlot } — no dshVersion',
      !!body && body.ok === true && body.groupedSettingsSlot === true
      && Object.keys(body).sort().join(',') === 'groupedSettingsSlot,ok',
      first.body);
    check('no caching headers: the answer is per-process, not a CDN artifact',
      first.headers['cache-control'] === 'no-store', String(first.headers['cache-control']));
    check('the dsh version is resolved ONCE across requests (no per-request shell-out)',
      resolverCalls === 1, 'resolver calls=' + resolverCalls);
    check('the second request shares the cached promise and still answers correctly',
      second.statusCode === 200 && JSON.parse(second.body).groupedSettingsSlot === true && resolverCalls === 1,
      'status=' + second.statusCode + ' calls=' + resolverCalls);

    // Unknown version => flat slot (the working fallback), never a guess.
    t.setClientInfoVersionResolver(() => null);
    const unknown = await call(route, fakeReq('GET', { host: '127.0.0.1:3080' }));
    let unknownBody = null;
    try { unknownBody = JSON.parse(unknown.body); } catch (e) { /* asserted below */ }
    check('an unknown dsh version reports groupedSettingsSlot:false',
      unknown.statusCode === 200 && !!unknownBody && unknownBody.groupedSettingsSlot === false
      && Object.keys(unknownBody).sort().join(',') === 'groupedSettingsSlot,ok',
      unknown.body);

    // 0.2.2-rc.5 is the compatibility target of this PR.
    t.setClientInfoVersionResolver(() => '0.2.2-rc.5');
    const old = await call(route, fakeReq('GET', { host: '127.0.0.1:3080' }));
    const oldBody = JSON.parse(old.body);
    check('0.2.2-rc.5 reports groupedSettingsSlot:false (client uses the flat slot)',
      old.statusCode === 200 && oldBody.groupedSettingsSlot === false
      && oldBody.dshVersion === undefined,
      old.body);

    // ---- 3. real resolution sources through the seams ---------------------
    const entryVersion = await t.dshVersionFromEntry(dshBin);
    const entryPlain = await t.dshVersionFromEntry(plainEntry);
    const entryEmpty = await t.dshVersionFromEntry('');
    check('dshVersionFromEntry reads the version only from an @deepseek-ai/dsh package.json',
      entryVersion === '0.2.3-alpha.3'
      && entryPlain === null
      && entryEmpty === null,
      JSON.stringify({
        dsh: entryVersion,
        plain: entryPlain,
        empty: entryEmpty,
      }));

    // argv entry is not a dsh package => the runningDshBin() shim fallback must
    // still find the real bin (this is the pnpm-shim / dynamic-sandbox path).
    t.setClientInfoVersionSources({ entry: plainEntry, runningBin: () => dshBin });
    const shim = await call(route, fakeReq('GET', { host: '127.0.0.1:3080' }));
    const shimBody = JSON.parse(shim.body);
    check('shim fallback: unreadable argv entry still resolves through runningDshBin()',
      shim.statusCode === 200 && shimBody.groupedSettingsSlot === true
      && shimBody.dshVersion === undefined,
      shim.body);

    // Nothing readable at all => false (flat slot), not an error and not a guess.
    let binCalls = 0;
    t.setClientInfoVersionSources({ entry: plainEntry, runningBin: () => { binCalls += 1; return ''; } });
    const none = await call(route, fakeReq('GET', { host: '127.0.0.1:3080' }));
    const noneBody = JSON.parse(none.body);
    check('nothing readable: groupedSettingsSlot:false (flat slot is the fallback)',
      none.statusCode === 200 && noneBody.groupedSettingsSlot === false && binCalls === 1,
      none.body + ' binCalls=' + binCalls);
    t.setClientInfoVersionSources(null);

    // ---- 4. method + origin guards ---------------------------------------
    const post = await call(route, fakeReq('POST', { host: '127.0.0.1:3080' }));
    check('POST is rejected with 405 + Allow: GET',
      post.statusCode === 405 && post.headers.allow === 'GET', 'status=' + post.statusCode);
    const cross = await call(route, fakeReq('GET', { host: '127.0.0.1:3080', origin: 'https://evil.example' }));
    check('a cross-origin GET is rejected with 403 (same-origin guard)',
      cross.statusCode === 403, 'status=' + cross.statusCode);
    const same = await call(route, fakeReq('GET', { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }));
    check('a same-origin GET is allowed', same.statusCode === 200, 'status=' + same.statusCode);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* best effort */ }
  }

  console.log('');
  if (failures) { console.log('client-info tests FAILED (' + failures + ')'); process.exit(1); }
  console.log('client-info tests passed (version matrix, route contract, single resolution, source seams)');
})().catch((e) => {
  console.log('  [FAIL] client-info test crashed -> ' + ((e && e.stack) || String(e)));
  console.log('');
  console.log('client-info tests FAILED (1)');
  process.exit(1);
});
