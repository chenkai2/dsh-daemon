'use strict';
// Unit tests for the dsh --no-open version gate in lib/index.js, plus a
// source-level check that the generated watchdog template builds its launch
// args with the runtime gate instead of a hardcoded --no-open.
//
// The gate functions are module-scope so the watchdog inlines the exact same
// code via Function.prototype.toString(); testing them here therefore tests
// exactly what the generated watchdog embeds.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');

process.env.DSH_DAEMON_TEST_HOOK = '1';
const root = path.join(__dirname, '..');
delete require.cache[require.resolve(path.join(root, 'lib', 'index.js'))];
const plugin = require(path.join(root, 'lib', 'index.js'));
const gate = plugin.__test;

assert.ok(gate, 'test hook not exported (DSH_DAEMON_TEST_HOOK=1 must be set)');
assert.strictEqual(gate.DSH_NO_OPEN_MIN, '0.1.0-rc.8');

// ---- versionGte: dsh --no-open is supported from 0.1.0-rc.8 --------------
const cases = [
  // [version, min, expected]
  ['0.1.0-rc.7', '0.1.0-rc.8', false], // the broken installed pair
  ['0.1.0-rc.8', '0.1.0-rc.8', true],
  ['0.1.0-rc.8', '0.1.0-rc.7', true],
  ['0.1.0-rc.9', '0.1.0-rc.8', true],
  ['0.1.1-rc.1', '0.1.0-rc.8', true],
  ['0.1.1-rc.2', '0.1.0-rc.8', true],
  ['0.1.0', '0.1.0-rc.8', true],       // release beats any prerelease
  ['0.1.0-rc.8', '0.1.0', false],      // prerelease < release
  ['0.1.1', '0.1.0-rc.8', true],
  ['0.2.0-rc.1', '0.1.0-rc.8', true],
  ['1.0.0', '0.1.0-rc.8', true],
  [null, '0.1.0-rc.8', false],         // unknown version → conservative: skip the flag
  ['junk', '0.1.0-rc.8', false],
  ['', '0.1.0-rc.8', false],
];
for (const [v, min, want] of cases) {
  assert.strictEqual(gate.versionGte(v, min), want,
    `versionGte(${JSON.stringify(v)}, ${JSON.stringify(min)})`);
}

// ---- dshNoOpenSupported: the same comparison against the embedded minimum --
assert.strictEqual(gate.dshNoOpenSupported('0.1.0-rc.7'), false);
assert.strictEqual(gate.dshNoOpenSupported('0.1.0-rc.8'), true);
assert.strictEqual(gate.dshNoOpenSupported('0.1.1-rc.2'), true);
assert.strictEqual(gate.dshNoOpenSupported(null), false);
assert.strictEqual(gate.dshNoOpenSupported(undefined), false);

// ---- watchdog template wiring (raw source assertions) ----------------------
const src = fs.readFileSync(path.join(root, 'lib', 'index.js'), 'utf8');
// v0.1.28 起先取 currentDshBin() 到 entry 并做「必须是 JS 入口」的守卫，
// 启动参数再用 entry —— 仍然走自愈解析，只是多了一道 shim 拒绝。
assert.ok(src.includes("const entry = currentDshBin();"),
  'template should resolve the launch entry through currentDshBin() (self-healing bin resolution)');
assert.ok(src.includes("const args = [entry, \\'web\\', \\'--port\\', String(PORT)];"),
  'template should build the launch args from the resolved entry');
assert.ok(!src.includes("const args = [DSH_BIN,"),
  'template must not launch from the baked DSH_BIN directly (vanishes when pnpm moves the store dir)');
assert.ok(src.includes("args.push(\\'--no-open\\')"),
  'template should append --no-open via a conditional push');
assert.ok(!src.includes("[DSH_BIN, \\'web\\', \\'--port\\', String(PORT), \\'--no-open\\']"),
  'template must not hardcode --no-open in the args array');
assert.ok(src.includes('versionGte.toString()'),
  'template should inline the gate functions from the module-scope originals');

// Every child-process call in the generated watchdog must hide its console on
// Windows — otherwise each spawn flashes a black cmd box (Node gives detached
// children their own console window by default). Two mechanisms, per
// deepseek-harness discussion #1564: the dsh web launch gets a HIDDEN console
// (STARTF_USESHOWWINDOW + SW_HIDE via Start-Process -WindowStyle Hidden, keep
// dwCreationFlags=0 — CREATE_NO_WINDOW would break restricted-token sandbox
// children with 0xC0000142, #810), while the short-lived helper spawns use
// windowsHide (normal token, safe).
const tplStart = src.indexOf('function watchdogScript');
const tplEnd = src.indexOf('function plistContent');
assert.ok(tplStart > 0 && tplEnd > tplStart, 'template region not found in lib/index.js');
const tpl = src.slice(tplStart, tplEnd);
const spawnCalls = tpl.match(/CP\.(?:spawn|execFileSync)\([^;]*?\)/g) || [];
assert.ok(spawnCalls.length >= 7, 'expected >=7 spawn/execFileSync calls in the template, got ' + spawnCalls.length);
for (const call of spawnCalls) {
  // (The launcher's own spawn lives at module scope, not in this template
  // slice; it must use windowsHide: false and is asserted separately below.)
  assert.ok(call.includes('windowsHide: true'),
    'spawn/execFileSync call must set windowsHide: true (black console boxes on Windows): ' + call);
}
{
  // The launcher body lives at module scope (the template only inlines its
  // SOURCE via toString()), so this one is read from the whole file.
  const fnStart = src.indexOf('function webLauncherSource');
  const fnEnd = src.indexOf('// ---- pnpm global bin shims', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart, 'webLauncherSource() not found at module scope');
  const launcherFn = src.slice(fnStart, fnEnd);
  assert.strictEqual((launcherFn.match(/CP\.spawn\(/g) || []).length, 1,
    'the launcher must spawn dsh web exactly once');
  assert.ok(launcherFn.includes('CP.spawn(CFG.node, CFG.args'),
    'the launcher must spawn the configured dsh entry');
  assert.ok(launcherFn.includes('windowsHide: false'),
    'the launcher must let dsh web INHERIT the hidden console (windowsHide: false), not CREATE_NO_WINDOW');
  assert.ok(!launcherFn.includes('detached'),
    'the launcher must not detach dsh web (DETACHED_PROCESS strips the hidden console)');
  // The 0.1.43 regression: the launcher exited right after the spawn and dsh web
  // died with the hidden console it owned. It is the console anchor now.
  assert.ok(!launcherFn.includes('child.unref()'),
    'the launcher must stay attached to dsh web instead of unref-ing it (0.1.43 regression: exiting took the console with it)');
  assert.ok(launcherFn.includes(String.raw`child.once(\'exit\'`),
    'the launcher must follow the child and report its exit code');
  assert.ok(launcherFn.includes(String.raw`note(\'pid \' + process.pid`),
    'the launcher must log its own pid + command, so an empty web log cannot hide a silent death');
}
// The win32 web launch must use a hidden console (SW_HIDE), not windowsHide:
assert.ok(src.includes("'Start-Process -FilePath '"),
  'win32 launch should spawn via Start-Process');
assert.ok(src.includes('-WindowStyle Hidden'),
  'win32 launch should pass -WindowStyle Hidden (STARTF_USESHOWWINDOW + SW_HIDE)');
assert.ok(src.includes('0xC0000142'),
  'template comment should document why CREATE_NO_WINDOW is avoided');
// Every powershell spawn must NOT be detached: on Windows Node maps
// detached:true to DETACHED_PROCESS, which hangs Start-Process (no PID file,
// child never starts — verified empirically). This invariant applies to ALL
// powershell spawns in the template — the web-launch wrapper (launch()) and
// the openBrowser helper — not just the first one found.
const wrapperSpawns = spawnCalls.filter((c) => c.includes('powershell.exe'));
assert.ok(wrapperSpawns.length >= 1, 'powershell spawn should exist in the template');
for (const call of wrapperSpawns) {
  assert.ok(!call.includes('detached'),
    'powershell spawn must not use detached (DETACHED_PROCESS hangs Start-Process): ' + call);
}
// The win32 web log is rotated before the fresh run, in NODE (not PowerShell):
// the launcher hands dsh web a real file handle, so this process owns the
// rotation and the run anchor is 0 by construction.
// String.raw: the expected text contains backslash-quote, which is how the
// generated sources spell a single quote inside their own string literals.
assert.ok(src.includes(String.raw`FS.renameSync(WEB_LOG, WEB_LOG + \'.1\')`),
  'win32 launch should rotate web.log -> web.log.1 before the launcher runs');
assert.ok(!tpl.includes('Move-Item -Force'),
  'the generated watchdog must rotate the web log itself, not through PowerShell');
// The one-shot CLI start path still rotates with a plain PowerShell command —
// that is fine (no Start-Process, no pipe): what matters is that it must do
// the same rotation before it launches, and never redirect stdout.
assert.ok(src.includes("Move-Item -Force"),
  'the CLI start path should rotate the web log too (one generation kept)');

// REGRESSION (Windows: `status` said "Web auth URL: not captured yet" for
// ever): Start-Process must never be asked to redirect dsh web's stdout.
// PowerShell implements -RedirectStandardOutput with an anonymous pipe it pumps
// itself and exits as soon as Start-Process returns, so every later write is
// dropped — and dsh web prints its launch-token line only after the plugin
// loader settles. dsh web gets a real file handle from a generated launcher
// instead (see test/web-launcher.test.js for the behavioural proof).
const redirectCode = src.split('\n').filter((line) => {
  if (!line.includes('RedirectStandardOutput')) return false;
  // Comment lines mention the parameter on purpose (they explain the bug);
  // template comment lines are emitted as <indent>'<indent>// … strings.
  const t = line.trim().replace(/^'/, '').trim();
  return !t.startsWith('//');
});
assert.deepStrictEqual(redirectCode, [],
  'no launch path may use Start-Process -RedirectStandardOutput (its pipe dies with the wrapper, dropping the token line):\n' + redirectCode.join('\n'));
assert.ok(src.includes('const WEB_LAUNCHER = PATH.join(STATE_DIR, ' + String.fromCharCode(92) + "'dsh-web-launch.js" + String.fromCharCode(92) + "')"),
  'the win32 launcher must have its own generated path under the state dir');
assert.ok(src.includes('FS.writeFileSync(WEB_LAUNCHER, webLauncherSource('),
  'the win32 launch must write the launcher before Start-Process');
assert.ok(src.includes('webLauncherSource.toString()'),
  'the template must inline the SAME launcher generator the plugin uses');
assert.ok(src.includes('psq(PATH.basename(WEB_LAUNCHER))'),
  'Start-Process must get a bare launcher name (it does not re-quote -ArgumentList on PS 5.1)');
assert.ok(src.includes('cwd: launcherDir'),
  'the powershell wrapper must run in the state dir so the bare launcher name resolves');
// The launcher itself: real file handle, append mode, then it exits.
assert.ok(src.includes(String.raw`fd = FS.openSync(CFG.log, \'a\')`),
  'launcher must open the web log itself (append, real handle)');
const launcherStdio = String.raw`stdio: fd >= 0 ? [\'ignore\', fd, fd] : \'ignore\'`;
assert.ok(src.includes(launcherStdio),
  'launcher must pass the file handle as dsh web stdout+stderr: ' + launcherStdio);
assert.ok(src.includes('FS.writeFileSync(CFG.pid'),
  'launcher must write the PID file itself (Start-Process -PassThru is gone)');

// The `dsh web` launch must never inherit the operator's launch directory as
// its cwd. A daemon started from a git checkout / monorepo / $HOME otherwise
// hands that (possibly 100k-file) tree to the web process, where every
// relative-path scan and file watcher walks it. Both platform launches pass
// the same DSH-owned directory.
assert.ok(src.includes('const WEB_CWD = PROFILE_DIR;'),
  'template should pin the web working directory to a DSH-owned path (WEB_CWD)');
assert.ok(!src.includes("const WEB_CWD = '.'") && !src.includes('const WEB_CWD = process.cwd()'),
  'WEB_CWD must not fall back to the launch directory');
assert.ok(src.includes('FS.mkdirSync(WEB_CWD, { recursive: true })'),
  'launch should create the working directory before spawning (ENOENT otherwise)');
const cwdSpawns = spawnCalls.filter((call) => call.includes('cwd: WEB_CWD'));
assert.strictEqual(cwdSpawns.length, 1,
  'the posix dsh web launch must be the only spawn with cwd: WEB_CWD, got ' + cwdSpawns.length);
assert.ok(cwdSpawns[0].includes('process.execPath, args') && cwdSpawns[0].includes('detached: true'),
  'the posix dsh web launch must pass cwd: WEB_CWD');
// win32: the launcher sets dsh web's cwd (WEB_CWD is baked into its config),
// while the wrapper runs in the state dir so the bare launcher name resolves.
assert.ok(src.includes('cwd: WEB_CWD })'),
  'the win32 launch must bake WEB_CWD into the launcher config');

console.log(`version-gate tests passed (${cases.length} versionGte cases + template wiring)`);
