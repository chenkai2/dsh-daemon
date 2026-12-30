'use strict';
// dsh-daemon: register the DeepSeek Harness web server (dsh web) as an
// auto-start, self-healing background service.
//
// Dual mode:
//   1. Static package - mount from a DSH composition row:
//        - id: dsh-daemon
//          name: '@chenkai114/dsh-daemon'
//   2. Dynamic Cordis plugin - paste THIS FILE into cordis_define code.host;
//      the sandbox supplies the `harness` global and the file ends by
//      returning the plugin object.
//
// A standalone watchdog script is generated into $DSH_HOME/daemon/watchdog.js
// and registered with launchd (macOS) or systemd/cron (Linux), so the daemon
// survives this session: dsh web starts on login, restarts after sleep/wake,
// and self-heals via /health checks every 10s.
//
// ---- dsh --no-open version gate -----------------------------------------
// `dsh web` gained default browser opening and the `--no-open` flag in
// @deepseek-ai/dsh 0.1.0-rc.8 (dsh-web-app 0.1.0-rc.8); older CLIs reject the
// flag with `unknown option '--no-open'` and exit immediately, which made the
// watchdog's restart loop useless on old dsh installs. The daemon therefore
// only passes `--no-open` when the installed dsh version supports it, and
// skips it (conservatively) when the version cannot be determined — the
// server still starts; the only cost is a possible browser tab on
// daemon-managed restarts, and pre-rc.8 dsh never opened a browser anyway.
// These functions are module-scope so the generated watchdog inlines the
// exact same logic via Function.prototype.toString() and can re-decide at
// every launch (survives dsh upgrades/downgrades without a reinstall).
const DSH_NO_OPEN_MIN = '0.1.0-rc.8';

// The version THIS process loaded (issue #32). Read once, at require time: a
// package upgrade only rewrites the file on disk, so the running web keeps
// executing the old code until it is restarted. Status reports both values and
// never lets the on-disk version pass for the loaded one.
const LOADED_VERSION = (function () {
  try {
    const pkg = require('../package.json');
    return pkg && typeof pkg.version === 'string' ? pkg.version : null;
  } catch (e) { return null; }
})();

// Self-contained (no module state) so watchdogScript() can inline it verbatim
// via Function.prototype.toString(): the generated watchdog and the plugin
// status must print the SAME lines.
function runtimeVersionLines(installed, runtime) {
  var inst = installed ? String(installed) : 'unknown';
  var loaded = runtime && runtime.loaded ? String(runtime.loaded) : null;
  if (loaded && loaded === inst) return ['   Version: ' + inst];
  var out = ['   Version: ' + inst + ' (installed)'];
  if (loaded) {
    var bits = [];
    if (runtime.pid) bits.push('web PID ' + runtime.pid);
    if (runtime.startedAt) bits.push('started ' + runtime.startedAt);
    out.push('   Loaded:  ' + loaded + (bits.length ? ' (' + bits.join(', ') + ')' : '')
      + ' — restart dsh web to apply ' + inst);
  } else {
    out.push('   Loaded:  unknown (running web did not report a version; restart dsh web to confirm)');
  }
  return out;
}
function parseSemver(v) {
  const m = String(v || '').trim().match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  return { maj: +m[1], min: +m[2], pat: +m[3], pre: m[4] ? m[4].split('.') : [] };
}
function preGt(a, b) {
  // semver prerelease ordering: a release beats any prerelease; numeric ids
  // sort before alphanumeric ids; a shorter list beats an equal-prefix longer
  // one (e.g. 1.0.0-alpha < 1.0.0-alpha.1).
  if (a.length === 0 && b.length === 0) return false;
  if (a.length === 0) return true;
  if (b.length === 0) return false;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i], y = b[i];
    if (x === y) continue;
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
    if (xn && yn) return +x > +y;
    if (xn) return false; // numeric < alphanumeric
    if (yn) return true;
    return x > y;
  }
  return a.length > b.length;
}
function versionGte(v, min) {
  const a = parseSemver(v), b = parseSemver(min);
  if (!a || !b) return false;
  if (a.maj !== b.maj) return a.maj > b.maj;
  if (a.min !== b.min) return a.min > b.min;
  if (a.pat !== b.pat) return a.pat > b.pat;
  return !preGt(b.pre, a.pre); // same core: a >= b iff b.pre is not greater than a.pre
}
function dshNoOpenSupported(v) { return versionGte(v, DSH_NO_OPEN_MIN); }
// ---- dsh web token auth --------------------------------------------------
// Since 0.1.2-alpha.1 (harness commit 3e24087bfa) `dsh web` prints a
// per-process launch-token URL to stdout (`dsh web: http://127.0.0.1:<port>/?token=...`);
// a browser must visit it once to seed the 30-day host-only auth cookie
// (signing key persists across restarts, the launch token itself does not).
// The watchdog extracts that line from dsh-web.log and opens it once, so a
// --no-open launch still ends up authorized. The URL-line probe is the
// authoritative detector: the `dsh web: http://...` line has been printed by
// every dsh version (oldest included), and the ONLY difference is whether the
// URL carries `?token=` — so probing the line is stable across versions. The
// version gate only lets the watchdog skip the poll when the installed dsh is
// KNOWN to predate token auth (and even then only to save the harmless poll).
// Same module-scope + Function.prototype.toString() inlining pattern as the
// --no-open gate, so the generated watchdog re-decides at every launch.
const DSH_TOKEN_AUTH_MIN = '0.1.2-alpha.1';
function dshTokenAuthSupported(v) { return versionGte(v, DSH_TOKEN_AUTH_MIN); }
// ---- dsh settings slot for the restart row --------------------------------
// The client row that restarts dsh web registers into a settings slot. The
// grouped slot `settings.general.group.updates.item` was introduced by the dsh
// commit that first shipped in 0.2.3-alpha.3 (`dsh-v0.2.3-alpha.3`); every dsh
// up to and including `dsh-v0.2.2-rc.5` only has the flat list slot
// `settings.general.item`. `ctx.slots.inject()` does NOT throw for an unknown
// slot — it waits forever for that slot to be declared — so registering the
// grouped slot on an older dsh silently produces no row at all.
//
// The flat slot is NOT legacy-only: the newest dsh (0.3.0-alpha.1) still
// renders `settings.general.item` from GeneralGroup via
// `renderSlot('settings.general.item', {})`. Registering into BOTH slots would
// therefore show two restart rows on new dsh. The client must pick exactly one.
const DSH_GROUPED_SETTINGS_MIN = '0.2.3-alpha.3';
function dshGroupedSettingsSlotSupported(v) { return versionGte(v, DSH_GROUPED_SETTINGS_MIN); }
// ---- dsh ↔ daemon compatibility ------------------------------------------
// Auto-update used to compare daemon versions only, so a client whose dsh was
// older than the daemon requires would silently receive a package it cannot
// run (the daemon crash-loops and takes dsh web with it). Every published
// version therefore declares the dsh range it supports in package.json
// (`dsh.requires.dsh`), and the updater enforces it BEFORE downloading.
// Supported range syntax: comparators (>=, >, <=, <, =) joined by spaces, e.g.
// ">=0.1.2-alpha.1 <0.3.0". No || / ^ / ~ on purpose — a compatibility
// declaration stays readable, and an unparseable range is never guessed at
// (returns null => treated as "cannot verify").
// Self-contained (nested helpers) so Function.prototype.toString() can inline
// the exact same logic into the generated watchdog.
function dshRangeSatisfied(version, range) {
  function parse(v) {
    const m = String(v || '').trim().match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
    if (!m) return null;
    return { maj: +m[1], min: +m[2], pat: +m[3], pre: m[4] ? m[4].split('.') : [] };
  }
  function cmpPre(a, b) {
    if (!a.length && !b.length) return 0;
    if (!a.length) return 1;   // a release beats any prerelease
    if (!b.length) return -1;
    const n = a.length < b.length ? a.length : b.length;
    for (let i = 0; i < n; i++) {
      const x = a[i], y = b[i];
      if (x === y) continue;
      const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
      if (xn && yn) return +x > +y ? 1 : -1;
      if (xn) return -1;       // numeric ids sort before alphanumeric ones
      if (yn) return 1;
      return x > y ? 1 : -1;
    }
    return a.length === b.length ? 0 : (a.length > b.length ? 1 : -1);
  }
  function cmp(a, b) {
    if (a.maj !== b.maj) return a.maj > b.maj ? 1 : -1;
    if (a.min !== b.min) return a.min > b.min ? 1 : -1;
    if (a.pat !== b.pat) return a.pat > b.pat ? 1 : -1;
    return cmpPre(a.pre, b.pre);
  }
  const v = parse(version);
  const parts = String(range || '').trim().split(/\s+/).filter(Boolean);
  if (!v || !parts.length) return null;
  for (const part of parts) {
    const m = part.match(/^(>=|<=|>|<|=)?(.+)$/);
    if (!m) return null;
    const op = m[1] || '=';
    const b = parse(m[2]);
    if (!b) return null;
    const c = cmp(v, b);
    if (op === '>=' && c < 0) return false;
    if (op === '>' && c <= 0) return false;
    if (op === '<=' && c > 0) return false;
    if (op === '<' && c >= 0) return false;
    if (op === '=' && c !== 0) return false;
  }
  return true;
}
function extractTokenUrl(line, port) {
  if (typeof line !== 'string') return null;
  // Match any URL printed after `dsh web: `, then judge by ?token= presence:
  // pre-token dsh prints a bare URL, token-auth dsh prints ?token=... . The
  // URL belongs to the process we spawned, so our port is the only filter we
  // need (keeps a child process's other-port line from being picked up).
  const m = line.match(/dsh web: (http:\/\/\S+)/);
  if (!m) return null;
  const url = m[1];
  if (url.indexOf('?token=') < 0) return null; // pre-token dsh: no token
  if (port && url.indexOf(':' + port + '/') < 0) return null; // not our port
  return url;
}
// ---- web auth URL scan window --------------------------------------------
// How far back from the end of dsh-web.log the current generation's token line
// is looked for. Both readers use the same window so they cannot disagree:
//   * the generated watchdog scans its run slice backwards with node:fs;
//   * the plugin-side doStatus() reduces the same slice to one matching line
//     through the shell (posix `tail -c +N | grep -o | tail -1`, win32 a .NET
//     byte-range read) because generic shell output is capped at ~64KB.
// A generation whose log grew past this window after the token line counts as
// "not captured" (see lastTokenUrlSince) — a restart recovers it.
const WEB_AUTH_SCAN_MAX_BYTES = 8 * 1024 * 1024;
// ---- win32 web launcher --------------------------------------------------
// dsh web must run with a HIDDEN console window (its own console children
// inherit it; a console-less dsh web makes every child allocate a visible
// console, and CREATE_NO_WINDOW kills restricted-token sandbox children with
// 0xC0000142), so on win32 it is started through `Start-Process -WindowStyle
// Hidden`.
//
// That wrapper CANNOT redirect the child's stdout to a file. PowerShell
// implements -RedirectStandardOutput with an anonymous pipe it pumps itself,
// and the wrapper exits as soon as Start-Process returns (there is no -Wait):
// the read end dies with it and every later write is dropped. dsh web prints
// its launch-token URL (`dsh web: http://…?token=…`) only AFTER the plugin
// loader settles — far too late — so on Windows `.web-auth-url` was never
// written and `status` said "not captured yet" forever, on every machine,
// while the server itself was perfectly healthy.
//
// This launcher hands the child a REAL file handle instead: it opens the log,
// spawns dsh web with that handle as stdout+stderr, writes the PID file — and
// then STAYS ALIVE for as long as dsh web runs. Exiting here is not free: the
// hidden console belongs to this process, and 0.1.43 shipped exactly that bug.
// Its launcher exited right after the spawn and on Windows dsh web then died
// silently a few seconds later — empty dsh-web.log, nothing listening, while a
// manual `dsh web` from a terminal kept running; the console the child inherited
// is the only thing that changed with the launcher's lifetime, so the launcher
// now anchors it for the whole run. Whatever the true cause, the launcher also
// logs its own pid, the exact command and the child's exit code, so a silent
// death can never again leave an empty log behind.
// Generated (not shipped) so absolute paths are baked in exactly like
// watchdog.js; Function.prototype.toString() inlines it into the watchdog.
function webLauncherSource(cfg) {
  return [
    "'use strict';",
    '// dsh-daemon: generated launcher for `dsh web` (win32). DO NOT EDIT —',
    '// rewritten on every launch; see webLauncherSource() in @chenkai114/dsh-daemon.',
    "const CP = require('child_process');",
    "const FS = require('fs');",
    'const CFG = ' + JSON.stringify(cfg) + ';',
    'function note(m) { try { FS.appendFileSync(CFG.log, \'[launcher] \' + m + \'\\n\'); } catch (e) {} }',
    'note(\'pid \' + process.pid + \' starting \' + CFG.node + \' \' + CFG.args.join(\' \'));',
    'let fd = -1;',
    'try { fd = FS.openSync(CFG.log, \'a\'); } catch (e) { note(\'cannot open the web log: \' + ((e && e.message) || e)); }',
    'try {',
    '  const child = CP.spawn(CFG.node, CFG.args, {',
    '    cwd: CFG.cwd,',
    '    stdio: fd >= 0 ? [\'ignore\', fd, fd] : \'ignore\',',
    '    env: process.env,',
    '    // NOT windowsHide (CREATE_NO_WINDOW): dsh web must INHERIT our hidden',
    '    // console — its own console children need it.',
    '    windowsHide: false,',
    '  });',
    '  child.once(\'error\', function (err) {',
    '    note(\'cannot start dsh web: \' + ((err && err.message) || err));',
    '    process.exit(1);',
    '  });',
    '  child.once(\'spawn\', function () {',
    '    try { FS.writeFileSync(CFG.pid, String(child.pid) + \'\\n\'); }',
    '    catch (e) { note(\'cannot write the pid file: \' + ((e && e.message) || e)); }',
    '    if (fd >= 0) { try { FS.closeSync(fd); } catch (e) {} }',
    '  });',
    '  // Stay attached: this process owns the hidden console, so exiting early',
    '  // destroys it and takes dsh web down with it (the 0.1.43 regression).',
    '  // The child stays referenced on purpose — we wait for it.',
    '  child.once(\'exit\', function (code, signal) {',
    '    note(\'dsh web exited (code=\' + code + \' signal=\' + signal + \')\');',
    '    process.exit(0);',
    '  });',
    '} catch (e) {',
    '  note(\'cannot start dsh web: \' + ((e && e.message) || e));',
    '  process.exit(1);',
    '}',
  ].join('\n') + '\n';
}
// ---- pnpm global bin shims ----------------------------------------------
// `pnpm add -g` does NOT symlink package bins the way npm does; it writes a
// POSIX sh shim (a .cmd/.ps1 pair on Windows) that execs the real JS entry.
// The daemon spawns `node <DSH_BIN> web`, so an unresolved shim would have
// node execute the shim's shell code as JavaScript and die with a
// SyntaxError before dsh web ever starts. parseShimTarget() follows a shim
// to the JS file it execs: pnpm >= 9.15 tags every shim with an absolute
// `# cmd-shim-target=` comment; the older cmd-shim format quotes the target
// after the node invocation in every exec branch (relative to $basedir /
// %dp0%). Returns null when the text is not a recognizable shim (npm bins
// resolve through realpath long before this, so they never get here).
function parseShimTarget(text, shimDir) {
  if (typeof text !== 'string' || !text) return null;
  const marker = text.match(/^#\s*cmd-shim-target=(\S+)/m); // marker sits on the LAST line
  if (marker && /^(?:[A-Za-z]:)?[\\/]/.test(marker[1])) return marker[1].replace(/\\/g, '/');
  const re = /exec\s+(?:"[^"]*node[^"]*"|"%_prog%"|\bnode(?:\.exe)?)\s+"([^"]+\.js)"/g;
  let m = null;
  let hit = null;
  while ((m = re.exec(text)) !== null) hit = m[1]; // last exec branch wins
  if (!hit) {
    // Last resort: any quoted .js path (the exec regex covers every shim
    // format seen in the wild; this only catches exotic wrappers).
    const loose = text.match(/"([^"]*\.js)"/g);
    hit = loose ? loose[loose.length - 1].slice(1, -1) : null;
  }
  if (!hit) return null;
  const rel = hit.replace(/\\/g, '/').replace(/^(?:\$basedir(?:_win)?|%dp0%?|%~dp0)\//, '');
  if (/^(?:[A-Za-z]:)?\//.test(rel)) return rel;
  const dir = String(shimDir || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return dir ? dir + '/' + rel : null;
}
// ---- watchdog self-heal: re-resolve the dsh entry through the shim --------
// The watchdog bakes the RESOLVED dsh entry (realpath of
// …/global/vN/<hash>/node_modules/.pnpm/@deepseek-ai+dsh@<ver>_<hash>/…/lib/bin.js).
// pnpm store GC, `pnpm add -g` reinstalls and version bumps all move that
// hash dir; the baked path then vanishes and every `node <DSH_BIN> web`
// launch dies with MODULE_NOT_FOUND while the watchdog keeps restarting
// into the same wall (observed 2026-09-22: store prefix 1dcc-… GC'd to
// 2f831-…). The pre-resolution anchor (`command -v dsh` — the pnpm sh shim,
// or npm's bin symlink) is written by the package manager and survives
// those moves, so the watchdog re-runs discovery through it. Module-scope +
// Function.prototype.toString() inlining, same as the gate functions above;
// also exported via __test.
function resolveDshBinThroughShim(shimPath) {
  // Inline require (not a top-level const): under the dynamic sandbox this
  // file is evaluated where require is guarded (see currentVersion); inside
  // the generated watchdog it always resolves. Guarded for the sandbox.
  let fs = null;
  try { if (typeof require === 'function') fs = require('node:fs'); } catch (e) { return null; }
  if (!fs) return null;
  let cur = null;
  try { cur = fs.realpathSync(shimPath); } catch (e) { return null; }
  cur = String(cur).replace(/\\/g, '/');
  let text = null;
  try { text = fs.readFileSync(cur, 'utf8'); } catch (e) { return null; }
  if (/^#![^\n]*\bnode\b/.test(text)) return cur; // npm bin symlink → already the JS entry
  const target = parseShimTarget(text, cur.slice(0, cur.lastIndexOf('/')));
  if (!target) return null;
  try { return fs.realpathSync(target); } catch (e) { return null; }
}
// ---- macOS/Homebrew: keep the stable node symlink -------------------------
// discover() realpaths node so the daemon does not pin an nvm/fnm shim that
// vanishes when the invoking terminal closes. Under Homebrew that realpath is
// /opt/homebrew/Cellar/node/<version>/bin/node — and `brew upgrade node` /
// `brew cleanup` deletes exactly that version-pinned directory, so the baked
// LaunchAgent ProgramArguments[0] dies. <prefix>/bin/node is the stable link
// Homebrew maintains; <prefix>/opt/node/bin/node is the `brew link --overwrite`
// variant some setups use. Keep the realpath when neither exists (not a
// Homebrew Cellar path at all, or a broken link we cannot judge).
function cellarPrefixOf(p) {
  const m = String(p || '').replace(/\\/g, '/').match(/^(.*)\/Cellar\/[^/]+\//);
  return m ? m[1] : '';
}
async function stableNodePath(real, existsFn, platformName) {
  const original = String(real || '');
  const platform = platformName || (typeof process !== 'undefined' && process.platform) || '';
  // Windows has no Homebrew Cellar; a drive-letter path must be returned
  // untouched (the POSIX rewrite would drop `.exe` and switch separators).
  if (platform === 'win32') return original;
  if (/^[A-Za-z]:[\\/]/.test(original)) return original;
  const p = original.replace(/\\/g, '/');
  const prefix = cellarPrefixOf(p);
  // Preserve the platform's original spelling (Windows VBS/CMD use the same
  // value); only a Homebrew Cellar path is rewritten.
  if (!prefix) return original;
  const candidates = [prefix + '/bin/node', prefix + '/opt/node/bin/node'];
  for (const cand of candidates) {
    try {
      const exists = typeof existsFn === 'function' ? await existsFn(cand) : false;
      if (exists) return cand;
    } catch (e) { /* try the next candidate */ }
  }
  return original;
}
// ---- pnpm discovery -----------------------------------------------------
// The watchdog used to spawn the bare name `pnpm`, which launchd/systemd cannot
// resolve with their minimal PATH: every 6h tick logged `pnpm spawn failed:
// spawn pnpm ENOENT` and then `update FAILED: … version mismatch`. Resolve the
// binary at install time and bake it (plus a real PATH in the plist/unit), and
// keep the same candidate list at runtime as a fallback. `corepack pnpm` is the
// last resort; `npm install` is deliberately NOT a fallback (it would change
// profile/lockfile semantics).
//
// Windows: `where pnpm` very often answers `<npm prefix>\pnpm.ps1` (the
// PowerShell shim). cmd.exe does NOT execute a .ps1 through PATHEXT — it hands
// it to the file association, which on a stock desktop opens Notepad — so a
// baked .ps1 both never runs the update and leaves the update lock behind.
// Resolver results are normalised here: prefer the sibling .cmd, and mark a
// .ps1 that has no .cmd with an explicit `powershell:` prefix that the watchdog
// executes through powershell.exe (never through cmd).
const PNPM_POWERSHELL_PREFIX = 'powershell:';
// Classify a resolver result by what it actually is, not by what we hope.
// `win` is an argument (not process.platform) so the Windows rules are unit
// testable on any OS and the generated watchdog carries identical logic.
function pnpmExecKind(bin, win) {
  const p = String(bin || '').replace(/\\/g, '/');
  if (!win) return 'native';
  const low = p.toLowerCase();
  if (/\.ps1$/.test(low)) return 'ps1';
  if (/\.(cmd|bat)$/.test(low)) return 'cmd';
  if (/\.exe$/.test(low)) return 'exe';
  return 'native';
}
// Normalise one resolver result (async: the install-time probe may be a
// service call). A .ps1 becomes the sibling .cmd when that exists, otherwise
// the `powershell:` marker; a path with no extension prefers a real .cmd/.exe
// shim next to it.
async function normalizePnpmCandidate(bin, opts) {
  const o = opts || {};
  const win = !!o.win;
  const exists = typeof o.exists === 'function' ? o.exists : async () => false;
  const p = String(bin || '').replace(/\\/g, '/');
  if (!p) return '';
  if (!win) return p;
  const kind = pnpmExecKind(p, win);
  if (kind === 'ps1') {
    const sibling = p.replace(/\.ps1$/i, '.cmd');
    try { if (await exists(sibling)) return sibling; } catch (e) { /* fall through */ }
    return PNPM_POWERSHELL_PREFIX + p;
  }
  if (kind === 'native' && p.indexOf('/') !== -1 && !/\.[A-Za-z0-9]+$/.test(p)) {
    for (const ext of ['.cmd', '.exe']) {
      try { if (await exists(p + ext)) return p + ext; } catch (e) { /* try the next one */ }
    }
  }
  return p;
}
// The exact spawn vector for a pnpm descriptor. Pure and inlined verbatim into
// the generated watchdog: command construction is where the Windows bug lived,
// so both sides must execute the same code. `.cmd`/`.bat` go through
// cmd.exe /d /s /c with an extra outer quote pair (the only form that survives
// `C:\Program Files\...`); `.ps1` goes through powershell.exe -File. Nothing is
// ever handed to a shell interpreter, so no path is re-parsed by one.
function pnpmSpawnSpec(bin, args, win) {
  const b = bin || {};
  const kind = b.kind || 'native';
  const exe = String(b.cmd || '');
  const script = String(b.script || exe);
  const list = Array.isArray(args) ? args.slice() : [];
  const q = function (a) { return '"' + String(a).replace(/"/g, '""') + '"'; };
  if (!win || kind === 'native' || kind === 'exe') {
    return { file: exe, args: list, verbatim: false, shell: false };
  }
  if (kind === 'cmd') {
    const line = q(exe) + ' ' + list.map(q).join(' ');
    return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', '"' + line + '"'], verbatim: true, shell: false };
  }
  if (kind === 'ps1') {
    return {
      file: 'powershell.exe',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script].concat(list),
      verbatim: false,
      shell: false,
    };
  }
  return { file: exe, args: list, verbatim: false, shell: false };
}
// Runtime (watchdog-side) pnpm decision. Dependencies are explicit so the
// Windows branches can be unit tested on any OS, and the function is inlined
// verbatim into the generated watchdog. A baked `.ps1` — including the one an
// older installer recorded from `where pnpm` — is never returned as an
// executable: it becomes the sibling `.cmd` or an explicit powershell.exe job,
// and the rewrite is logged once.
function pnpmBinPathCore(d) {
  const win = !!d.win;
  const log = typeof d.log === 'function' ? d.log : function () {};
  const isExecutable = typeof d.isExecutable === 'function' ? d.isExecutable : function () { return false; };
  const findOnPath = typeof d.findOnPath === 'function' ? d.findOnPath : function () { return ''; };
  const pnpmBin = String(d.pnpmBin || '');
  const psPrefix = String(d.psPrefix || 'powershell:');
  const cands = Array.isArray(d.candidates) ? d.candidates : [];
  const isCorepack = function (c) { return /(^|[\\/])corepack(\.cmd|\.exe)?$/i.test(String(c)); };
  const psDescriptor = function (script) {
    const s = String(script || '');
    const sibling = s.replace(/\.ps1$/i, '.cmd');
    if (sibling !== s && isExecutable(sibling)) {
      log('[update] baked pnpm is a PowerShell script; using ' + sibling);
      return { cmd: sibling, kind: 'cmd', viaCorepack: false };
    }
    if (!isExecutable(s)) return null;
    log('[update] baked pnpm is a PowerShell script; using powershell.exe -File ' + s);
    return { cmd: s, script: s, kind: 'ps1', viaCorepack: false };
  };
  const descriptor = function (p) {
    const kind = pnpmExecKind(p, win);
    if (kind === 'ps1') return psDescriptor(p);
    return { cmd: p, kind: kind, viaCorepack: isCorepack(p) };
  };
  if (pnpmBin) {
    if (pnpmBin.indexOf(psPrefix) === 0) {
      // Baked by a fixed installer: already marked for powershell.exe.
      const got = psDescriptor(pnpmBin.slice(psPrefix.length));
      if (got) return got;
    } else if (pnpmExecKind(pnpmBin, win) === 'ps1') {
      // Baked by <= 0.1.39 from `where pnpm`: rewrite instead of failing.
      const got = psDescriptor(pnpmBin);
      if (got) return got;
    } else if (isExecutable(pnpmBin)) {
      return descriptor(pnpmBin);
    }
  }
  for (const c of cands) {
    if (isExecutable(c)) return descriptor(c);
  }
  const onPath = findOnPath('pnpm');
  if (onPath) return descriptor(onPath);
  const corepack = findOnPath('corepack');
  if (corepack) return { cmd: corepack, kind: pnpmExecKind(corepack, win), viaCorepack: true };
  return null;
}
// Human-readable "why is it locked" suffix, shared by both status surfaces
// (generated watchdog CLI and the plugin tool) via toString().
function updateLockDetail(c) {
  if (!c || c.action !== 'locked') return '';
  const parts = [];
  if (c.lockOwner) parts.push('owner PID ' + c.lockOwner);
  if (typeof c.lockAgeMs === 'number' && isFinite(c.lockAgeMs)) parts.push('held ' + Math.round(c.lockAgeMs / 1000) + 's');
  return parts.length ? ' (' + parts.join(', ') + ')' : '';
}
function pnpmCandidates(nodePath, home) {
  const out = [];
  const add = (p) => {
    const v = String(p || '').replace(/\\/g, '/');
    if (v && out.indexOf(v) === -1) out.push(v);
  };
  const node = String(nodePath || '').replace(/\\/g, '/');
  const nodeDir = node ? node.slice(0, node.lastIndexOf('/')) : '';
  if (nodeDir) add(nodeDir + '/pnpm');
  const prefix = cellarPrefixOf(node);
  if (prefix) add(prefix + '/bin/pnpm');
  const h = String(home || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (h) {
    add(h + '/.local/bin/pnpm');
    add(h + '/Library/pnpm/pnpm');
  }
  add('/opt/homebrew/bin/pnpm');
  add('/usr/local/bin/pnpm');
  return out;
}
// opts: { nodePath, home, win, exists(p), which(name) }. `exists`/`which` may
// return a promise; returns the pnpm path, the literal 'corepack' when only
// corepack is available (the watchdog then runs `corepack pnpm …`), or ''.
async function resolvePnpmBin(opts) {
  const o = opts || {};
  const win = !!o.win;
  const exists = typeof o.exists === 'function' ? o.exists : async () => false;
  const which = typeof o.which === 'function' ? o.which : async () => '';
  const exe = win ? '.cmd' : '';
  for (const cand of pnpmCandidates(o.nodePath, o.home)) {
    try {
      if (await exists(win ? cand + exe : cand)) return win ? cand + exe : cand;
    } catch (e) { /* try the next candidate */ }
  }
  try {
    const pnpm = await which('pnpm');
    if (pnpm) {
      // Never trust the probe's spelling on Windows: `where pnpm` returns
      // pnpm.ps1 for a PowerShell install, and baking that path is what made
      // cmd open Notepad instead of running the update.
      const normalized = await normalizePnpmCandidate(pnpm, { win: win, exists: exists });
      if (normalized) return normalized;
    }
  } catch (e) { /* fall through to corepack */ }
  try {
    if (await which('corepack')) return 'corepack';
  } catch (e) { /* no package manager found */ }
  return '';
}
// PATH for the service manager (LaunchAgent EnvironmentVariables / systemd
// Environment=). launchd starts the watchdog with a minimal PATH, so the node
// directory plus the common package-manager bin dirs must be explicit.
function servicePath(nodePath, home) {
  const out = [];
  const add = (p) => {
    const v = String(p || '').replace(/\\/g, '/');
    if (v && out.indexOf(v) === -1) out.push(v);
  };
  const node = String(nodePath || '').replace(/\\/g, '/');
  if (node) add(node.slice(0, node.lastIndexOf('/')));
  add('/opt/homebrew/bin');
  const h = String(home || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (h) {
    add(h + '/.local/bin');
    add(h + '/Library/pnpm');
  }
  add('/usr/local/bin');
  add('/usr/bin');
  // launchd replaces (does not append to) the default PATH. The defaults
  // include /usr/sbin:/sbin, and lsof lives only there on macOS — without
  // them listenerPid()/killByPort() silently fail and the supervised dsh web
  // also loses netstat/ifconfig for its shell tool.
  add('/usr/sbin');
  add('/bin');
  add('/sbin');
  return out.join(':');
}
// systemd unit quoting: leave safe tokens bare, quote (and escape) the rest so
// a HOME/node path containing spaces cannot make Environment=/ExecStart= invalid.
// `%` is a systemd specifier even inside quotes, so it is doubled (%%). `$` is
// deliberately not escaped: systemd does not perform shell variable expansion
// in Environment=/ExecStart= (known limitation, no behavior change).
function systemdQuote(v) {
  const s = String(v == null ? '' : v).replace(/%/g, '%%');
  if (/^[A-Za-z0-9_@+=:,./-]+$/.test(s)) return s;
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}
// Parse one systemd ExecStart= line into its first two arguments, honoring
// single/double quotes and backslash escapes. The old `(\S+)` parse treated a
// quoted node path as `"C:\Program` and rewrote the unit on every boot.
function systemdExecStartArgs(line) {
  const m = String(line || '').match(/^ExecStart=(.*)$/m);
  if (!m) return null;
  const text = m[1];
  const out = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (i >= text.length) break;
    let token = '';
    let quote = '';
    if (text[i] === '"' || text[i] === "'") { quote = text[i]; i++; }
    while (i < text.length) {
      const ch = text[i];
      if (quote && ch === quote) { i++; break; }
      if (!quote && /\s/.test(ch)) break;
      if (ch === '\\' && i + 1 < text.length) { token += text[i + 1]; i += 2; continue; }
      // systemd specifier escape: %% is a literal percent sign.
      if (ch === '%' && text[i + 1] === '%') { token += '%'; i += 2; continue; }
      token += ch;
      i++;
    }
    out.push(token);
  }
  return out;
}

// ---- restart status: monotonic phase + short-lived write lock -----------
//
// `.daemon-restart.status` is a read-modify-write document with writers in two
// DIFFERENT processes: this plugin (the initial `requested` record and the fast
// path's `spawn` diagnostic) and the generated watchdog (`consumed` ->
// `healthy` -> `settled`, or `failed`/`skipped`). Each writer used to merge
// into the copy it had read BEFORE the other one advanced, so a spawn result
// landing inside that window wrote the stale phase back and the ladder
// regressed (`settled` -> `requested`): the page never saw the outcome and
// reported a timeout for a restart that had actually succeeded.
//
// Two rules make that impossible:
//   1. monotonicity — within one nonce the phase only moves FORWARD on
//      requested < consumed < healthy < settled. `settled`, `failed` and
//      `skipped` are TERMINAL and absorb every later observation: `settled`
//      because a completed restart cannot be un-completed by a stale write,
//      `failed`/`skipped` because this feature's whole point is "never claim
//      success you did not observe" — a later `healthy` from a stale flow must
//      not launder a reported failure into success. A record with a DIFFERENT
//      nonce is a different restart and may replace it wholesale.
//   2. a dedicated short-lived lock around read-modify-write, so two writers
//      cannot interleave into a torn or regressed document.
//
// Both helpers below stay self-contained (no closure over this file's state):
// watchdogScript() inlines them verbatim through Function.prototype.toString(),
// so the plugin and the generated watchdog share one implementation.
function restartPhaseRank(phase) {
  if (phase === 'requested') return 0;
  if (phase === 'consumed') return 1;
  if (phase === 'healthy') return 2;
  if (phase === 'settled' || phase === 'failed' || phase === 'skipped') return 3;
  return -1;
}
function restartPhaseTerminal(phase) {
  return phase === 'settled' || phase === 'failed' || phase === 'skipped';
}
// Returns the record to write, or null when this observation must be dropped.
//
// A patch WITHOUT a `phase` is a pure diagnostic merge (the spawn result): it
// attaches to any phase of the same nonce — including a terminal one — and can
// never move the phase. A patch WITH a `phase` is a ladder step and is subject
// to the terminal absorption + forward-only rules above.
function mergeRestartStatus(cur, patch) {
  if (!patch) return null;
  const curNonce = cur && cur.nonce != null ? String(cur.nonce) : '';
  const patchNonce = patch.nonce != null ? String(patch.nonce) : '';
  // A newer press owns the file; an older run must never overwrite it.
  if (curNonce && patchNonce && curNonce !== patchNonce) return null;
  if (Object.prototype.hasOwnProperty.call(patch, 'phase')) {
    if (cur && restartPhaseTerminal(cur.phase)) return null;
    if (restartPhaseRank(patch.phase) < restartPhaseRank(cur && cur.phase)) return null;
  }
  // Merge into the CURRENT record, never into a pre-lock copy: a diagnostic
  // must not resurrect the fields another writer already advanced past.
  return Object.assign({}, cur || {}, patch);
}
// Short-lived lock for the status read-modify-write ONLY — deliberately not
// the restart lock: that one is held for a whole restart (minutes, TTL 120s),
// while this critical section is two file operations.
//
// `wx` creation is the only cross-process winner election the filesystem gives
// us. The payload is `<epoch-ms>:<pid>:<rand>`, so a holder that died
// mid-section is reclaimed at once (dead pid) instead of blocking the record for
// the TTL; an unparsable/empty file is a holder between open and write, so it
// gets a short grace (LOCK_STARTUP_GRACE_MS) rather than being stolen
// mid-write. Release is OWNERSHIP-CHECKED: a holder that stalled past the TTL
// has lost its lease and must not unlink the file the new owner now holds —
// an unconditional unlink would let both writers into the critical section and
// cancel the whole point of the lock.
//
// The spin is bounded, and that bound is a KNOWN COST: the wait is a
// synchronous Atomics.wait, so a contended caller (the HTTP route handler is
// async but this section is not allowed to yield) blocks its event loop for at
// most `waitMs` (200ms), and past it the update is SKIPPED — the status file is
// diagnostic, never fatal, and a skipped update is strictly better than a
// regressed one.
function withRestartStatusLock(FS, lockFile, waitMs, body) {
  const TTL_MS = 5000;
  const LOCK_STARTUP_GRACE_MS = 1000;
  const deadline = Date.now() + (waitMs > 0 ? waitMs : 0);
  let fd = -1;
  let attempts = 0;
  for (;;) {
    // Every path through the loop is bounded: contention consumes the deadline
    // below, and reclaim/retry paths consume this attempts budget (they can
    // otherwise spin if a peer keeps recreating the lock, or if unlink fails).
    attempts += 1;
    if (attempts > 256) return null;
    try { fd = FS.openSync(lockFile, 'wx'); break; }
    catch (e) {
      // A state dir that does not exist (yet) is not contention: skip entirely.
      if (!e || e.code !== 'EEXIST') return null;
      let stale = false;
      let vanished = false;
      try {
        const raw = FS.readFileSync(lockFile, 'utf8').trim();
        const at = Number(String(raw).split(':')[0]);
        const pid = Number(String(raw).split(':')[1]) || 0;
        if (Number.isFinite(at) && at > 0) {
          if (Date.now() - at > TTL_MS) stale = true;
          else if (pid > 0 && pid !== process.pid) {
            try { process.kill(pid, 0); }
            catch (e2) { if (e2 && e2.code === 'ESRCH') stale = true; }
          }
        } else {
          // Created but not written yet, or a garbage leftover.
          let mtime = 0;
          try { mtime = FS.statSync(lockFile).mtimeMs; } catch (e3) { vanished = true; }
          if (vanished) continue;
          stale = !(mtime > 0) || Date.now() - mtime > LOCK_STARTUP_GRACE_MS;
        }
      } catch (e4) { vanished = true; } // vanished while we looked: retry
      if (vanished) continue;
      if (stale) {
        try { FS.unlinkSync(lockFile); }
        catch (e5) { if (!e5 || e5.code !== 'ENOENT') return null; }
        continue;
      }
      if (Date.now() >= deadline) return null;
      // Synchronous sleep: this critical section is not allowed to yield (the
      // watchdog calls it from a synchronous tick, the plugin from a timer),
      // and Atomics.wait is the portable way to block a few ms.
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); } catch (e6) {}
    }
  }
  // `<epoch-ms>:<pid>:<rand>` — the third field keeps two locks from the SAME
  // process and the same millisecond distinguishable (the reclaim path only
  // reads the first two fields).
  const token = String(Date.now()) + ':' + String(process.pid) + ':' + Math.random().toString(36).slice(2, 10);
  const stillOwner = function () {
    try { return FS.readFileSync(lockFile, 'utf8').trim() === token; } catch (e) { return false; }
  };
  try {
    try { FS.writeSync(fd, token); } catch (e7) {}
    // Re-check before writing: if this holder overran the TTL (or the clock
    // jumped), the lease may already belong to someone else — then it must not
    // enter the section at all.
    if (!stillOwner()) return null;
    return body();
  } finally {
    try { FS.closeSync(fd); } catch (e8) {}
    // Only delete OUR lock. After a reclaim the file belongs to the new owner.
    try { if (stillOwner()) FS.unlinkSync(lockFile); } catch (e9) {}
  }
}
function apply(ctx) {
  // ---- harness adapter: dynamic sandbox global vs static package ------
  const sandboxHarness = typeof harness !== 'undefined' ? harness : null;
  let defineTool;
  let registerTool;
  if (sandboxHarness) {
    defineTool = function (def) { return sandboxHarness.defineTool(def); };
    registerTool = function (def) { return sandboxHarness.registerTool(ctx, def); };
  } else {
    const toolsPkg = require('@deepseek-ai/dsh-tools');
    defineTool = toolsPkg.defineTool;
    registerTool = function (def) { return ctx.tools.register(def); };
  }
    // Dev/test hook (DSH_DAEMON_TEST_HOOK=1): expose the in-apply helpers that
    // are not module-scope (plist/unit rendering, config persistence) so Linux
    // CI can assert them without a real service manager. Never active in a
    // normal install; the pure helpers are also exported at module scope.
    try {
      if (typeof module !== 'undefined' && module.exports && String(process.env.DSH_DAEMON_TEST_HOOK) === '1') {
        plugin.__test = Object.assign({}, plugin.__test || {}, {
          paths, xmlEscape, xmlUnescape,
          plistContent, systemdUnit, watchdogScript, cliWrapperPath, cliWrapperBash,
          repairRegistrationIfDrifted, systemdExecStartArgs, systemdQuote,
          startWatchdogViaLaunchd, supervisorJobStatus, isWatchdogPidOnMac, launchctlForSupervisor,
          regenerateWatchdogIfStale,
          updateConfig, readPersistedSettings, salvageSettings, diffSettings, persistConfig, configTmpPath,
          readRuntimeMarker, writeRuntimeMarker, runtimeVersionLines, LOADED_VERSION,
          doInstall, doUninstall, doStart, doStop, doStatus,
          handleDshDaemonClientInfo, resolveClientInfoVersion, resolveClientInfoVersionOnce,
          setClientInfoVersionResolver, setClientInfoVersionSources, dshVersionFromEntry,
          // launchd restart seam (contract §6): the fast path + its gates.
          spawnWatchdogRestart, validRestartNonce, launchdLabel, launchdPlan,
          tryLaunchdRestart, resolveLaunchctlPath, launchdSweepStaleLabels,
          launchdClaimState, launchdWaitForPid, launchdPidFromList,
        });
      }
    } catch (e) { /* the test hook must never affect a real boot */ }
    // ------------------------------------------------------------------
    // dsh-daemon: registers the DSH web server as an auto-start, self-healing
    // background service.
    // A standalone watchdog script (generated into $DSH_HOME/daemon) health-
    // checks http://127.0.0.1:<port>/health every 10s and restarts
    // `dsh web` on 3 consecutive failures, on sleep/wake gaps, and at login
    // (LaunchAgent RunAtLoad / systemd / cron @reboot). The plugin itself
    // only registers model-callable tools; all state lives on disk so the
    // daemon survives this session.
    // ------------------------------------------------------------------
    const LABEL = 'com.deepseek-ai.dsh-watchdog';
    const SYSTEMD_UNIT = 'dsh-watchdog';
    const TASK_NAME = 'DshWatchdog';
    const DEFAULT_PORT = 3080;
    // Shared floor for the watchdog's startup grace; the restart routes derive
    // their client poll window from the CONFIGURED grace, never from a magic
    // number that could drift below it.

    // ---- helpers -------------------------------------------------------
    // The daemon manages per-user system services (LaunchAgents, state files
    // under $DSH_HOME), so its file and command operations explicitly request
    // full access. Undefined when the deployment has no sandbox policy.
    function fullPolicy() {
      const sp = ctx.get('sandboxPolicy');
      if (sp && typeof sp.resolve === 'function') return sp.resolve({ mode: 'danger-full-access' });
      return undefined;
    }
    // dsh 0.1.x 的 shell 服务是 run(spec)；0.2.x 改名为 execute(spec) 并返回带 result() 的句柄。
    // 两个都支持，避免升级 dsh 后整个安装/重启路径炸掉（实测 0.2.1 报 shell.run is not a function）。
    async function shellExec(spec, shell) {
      const raw = typeof shell.run === 'function'
        ? await shell.run(spec)
        : (typeof shell.execute === 'function'
            ? await shell.execute(spec)
            : (() => { throw new Error('dsh-daemon: shell service exposes neither run() nor execute()') })());
      const settled = raw && typeof raw.result === 'function' ? await raw.result() : raw;
      return normalizeExecResult(settled);
    }
    // 结果形状也可能不同：{exitCode, stdout:{text}} 与 {code, stdout:'...'} 都兼容。
    function normalizeExecResult(r) {
      const toText = (v) => {
        if (v === undefined || v === null) return '';
        if (typeof v === 'string') return v;
        if (typeof v.text === 'string') return v.text;
        try { return String(v); } catch (e) { return ''; }
      };
      if (!r || typeof r !== 'object') return { exitCode: 1, stdout: { text: '' }, stderr: { text: '' } };
      const code = typeof r.exitCode === 'number' ? r.exitCode : (typeof r.code === 'number' ? r.code : 1);
      return { exitCode: code, stdout: { text: toText(r.stdout) }, stderr: { text: toText(r.stderr) } };
    }

    async function sh(command, timeoutMs, signal) {
      const shell = ctx.shell;
      if (!shell) throw new Error('shell service unavailable');
      const spec = shell.resolve({ command, timeoutMs: timeoutMs || 30000, signal, sandboxPolicy: fullPolicy() });
      const r = await shellExec(spec, shell);
      return { exitCode: r.exitCode, stdout: (r.stdout && r.stdout.text) || '', stderr: (r.stderr && r.stderr.text) || '' };
    }
    async function shOut(command, timeoutMs, signal) {
      const r = await sh(command, timeoutMs, signal);
      return (r.stdout || '').trim();
    }
    async function sleep(ms) {
      // dsh >= 0.4.0-alpha.2 renamed the timer service to `std:timer`; older
      // hosts expose `timer` (or no ctx.get at all). Do not require either one
      // as an injected service: read both names defensively and fall back to a
      // plain setTimeout so the plugin loads on dsh 0.1.x and 0.4.x alike.
      let timer = null;
      try {
        timer = typeof ctx.get === 'function' ? (ctx.get('std:timer') || ctx.get('timer')) : null;
      } catch (e) { timer = null; }
      if (timer && typeof timer.timeout === 'function') {
        try { await timer.timeout(ms); return; } catch (e) { /* fall through */ }
      }
      await new Promise(function (r) { setTimeout(r, ms); });
    }
    function sq(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }
    // PowerShell single-quote escaping ('' doubles inside a quoted string).
    function psq(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }
    // Platform facts. The shell executor is bash on macOS/Linux and PowerShell
    // on Windows (the deployment disables bash-sandbox on win32), so every
    // command below is emitted per platform.
    let platformPromise = null;
    function platform() {
      if (!platformPromise) {
        platformPromise = (async () => {
          const os = await shOut('echo $env:OS', 5000);
          if (os === 'Windows_NT') return 'win';
          const u = await shOut('uname -s', 5000);
          if (u === 'Darwin') return 'mac';
          if (u === 'Linux') return 'linux';
          if (/MINGW|MSYS|CYGWIN/i.test(u)) return 'win';
          return u ? 'unknown:' + u : 'unknown';
        })();
      }
      return platformPromise;
    }
    async function isWindows() { return (await platform()) === 'win'; }
    // 进程环境优先，shell 只作兜底（v0.1.33）。
    //
    // 为什么不能只信 shell：这条 shell 由 dsh 的 shell 工具托管，它给每次执行注入的是
    // 「受管环境」（shell-env 注册表），不一定继承插件进程自己的 env。docker build 里
    // 实测发生的就是这个：镜像 ENV 有 DSH_HOME=/data1/.dsh（同进程内
    // DSH_DAEMON_NO_SYSTEM=1 一直生效），但 `${DSH_HOME:-$HOME/.dsh}` 求值成
    // /root/.dsh，于是 install 把 watchdog 写到了 /root/.dsh/daemon/watchdog.js，
    // 构建期「watchdog 应在 $DSH_HOME 下」的断言随即失败。脱离容器时它还会更糟：
    // 连 HOME 都不在 shell 里时回落成 `/.dsh`，直接 `mkdir '/.dsh/daemon'` 报 ENOENT。
    // 进程自己的 env 才是可信来源，见 test/home-env-preference.test.js。
    function tidyPath(v) { return String(v == null ? '' : v).trim(); }
    async function homeAndDshHome() {
      const win = await isWindows();
      const envHome = tidyPath(process.env.HOME || process.env.USERPROFILE);
      const envDshHome = tidyPath(process.env.DSH_HOME);
      const home = envHome || (win ? await shOut('Write-Output $HOME') : await shOut('echo $HOME'));
      const dshHome = envDshHome || (win
        ? await shOut('$d = $env:DSH_HOME; if (-not $d) { $d = Join-Path $HOME \'.dsh\' }; Write-Output $d')
        : await shOut('echo ${DSH_HOME:-$HOME/.dsh}'));
      return { home, dshHome };
    }
    async function shellMkdir(...dirs) {
      if (await isWindows()) {
        await sh('New-Item -ItemType Directory -Force -Path ' + dirs.map(psq).join(',') + ' | Out-Null');
      } else {
        await sh('mkdir -p ' + dirs.map(sq).join(' '));
      }
    }
    async function shellRm(...files) {
      if (await isWindows()) {
        if (files.length) await sh('Remove-Item -Force -ErrorAction SilentlyContinue ' + files.map(psq).join(','));
      } else {
        if (files.length) await sh('rm -f ' + files.map(sq).join(' '));
      }
    }
    async function writeFile(absPath, content) {
      const fs = ctx.fs;
      if (!fs) throw new Error('fs service unavailable');
      await fs.writeText(await fs.resolve(absPath), content, undefined, undefined, fullPolicy());
    }
    async function readFileSafe(absPath) {
      try {
        const fs = ctx.fs;
        if (!fs) return null;
        return await fs.readText(await fs.resolve(absPath));
      } catch (e) { return null; }
    }
    // Which plugin version the RUNNING web loaded (issue #32). The marker is
    // written once per boot; the on-disk package.json is the "installed" side.
    async function readRuntimeMarker(p) {
      const raw = await readFileSafe(p.runtime);
      if (!raw) return null;
      try { return JSON.parse(raw); } catch (e) { return null; }
    }
    async function writeRuntimeMarker(p) {
      try {
        if (!(await existsFile(p.installed))) return;   // daemon not installed: nothing to describe
        const rec = { version: LOADED_VERSION, pid: process.pid, startedAt: new Date().toISOString() };
        await writeFile(p.runtime, JSON.stringify(rec) + '\n');
      } catch (e) { /* best-effort: a missing marker only costs the Loaded line */ }
    }
    async function existsFile(absPath) {
      try {
        const fs = ctx.fs;
        if (!fs) return false;
        return (await fs.stat(await fs.resolve(absPath))) !== undefined;
      } catch (e) { return false; }
    }
    async function dshVersionOf(dshBin) {
      // dshBin is normally the realpath of .../@deepseek-ai/dsh/lib/bin.js;
      // read the sibling package.json for the installed dsh version. Unknown
      // or unreadable → null (callers treat null as "do not pass --no-open").
      const b = String(dshBin || '').replace(/\\/g, '/');
      const cands = [];
      if (/\/bin\.js$/.test(b)) cands.push(b.replace(/\/bin\.js$/, '/package.json'));
      cands.push(b.replace(/\/[^/]+$/, '/../package.json'));
      for (const c of cands) {
        const raw = await readFileSafe(c);
        if (!raw) continue;
        try {
          const pkg = JSON.parse(raw);
          if (pkg && typeof pkg.version === 'string' && pkg.version) return pkg.version;
        } catch (e) { /* try the next candidate */ }
      }
      return null;
    }
    async function pidAlive(pid) {
      if (!pid || !/^\d+$/.test(String(pid))) return false;
      const win = await isWindows();
      const r = win
        ? await sh('$p = Get-Process -Id ' + pid + ' -ErrorAction SilentlyContinue; if ($p) { exit 0 } else { exit 1 }', 5000)
        : await sh('kill -0 ' + pid + ' 2>/dev/null', 5000);
      return r.exitCode === 0;
    }
    function xmlEscape(v) {
      return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
    }
    // Reverse of xmlEscape for values parsed back out of a plist. &amp; last so
    // a literal "&amp;lt;" does not become "<".
    function xmlUnescape(v) {
      return String(v)
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
    }

    // ---- discovery -----------------------------------------------------
    // The running dsh owns the CLI we must supervise: this plugin is loaded by
    // it. Under the dynamic sandbox `require.main` is unavailable (the plugin
    // runs inside a `new Function`), so derive it from process.argv[1] instead.
    // Returns the package's lib/bin.js, or '' when argv[1] does not belong to a
    // @deepseek-ai/dsh package.
    async function runningDshBin() {
      const entry = (() => { try { return String((process.argv && process.argv[1]) || ''); } catch (e) { return ''; } })();
      if (!entry) return '';
      let target = entry.replace(/\\/g, '/');
      if (target.indexOf('/') === -1) return '';
      // argv[1] can itself be a pnpm sh shim / npm bin rather than the JS entry.
      const text = await readFileSafe(target);
      if (text && !/^#![^\n]*\bnode\b/.test(text)) {
        const t = parseShimTarget(text, target.slice(0, target.lastIndexOf('/')));
        if (t && await existsFile(t)) target = String(t).replace(/\\/g, '/');
      }
      const real = await shOut('node -e "console.log(require(\'node:fs\').realpathSync(process.argv[1]))" ' + sq(target));
      if (real) target = String(real).replace(/\\/g, '/');
      // Walk up at most three parents from the entry for the package root.
      let dir = target.slice(0, target.lastIndexOf('/'));
      for (let i = 0; i < 4 && dir; i++) {
        const raw = await readFileSafe(dir + '/package.json');
        if (raw) {
          try {
            const pkg = JSON.parse(raw);
            if (pkg && pkg.name === '@deepseek-ai/dsh') {
              const cand = dir + '/lib/bin.js';
              if (await existsFile(cand)) return cand;
            }
          } catch (e) { /* not the package root */ }
        }
        const parent = dir.slice(0, dir.lastIndexOf('/'));
        if (!parent || parent === dir) break;
        dir = parent;
      }
      return '';
    }
    async function resolvePnpmAtInstall(nodePath, home) {
      const win = await isWindows();
      const found = await resolvePnpmBin({
        nodePath,
        home,
        win,
        exists: existsFile,
        which: async (name) => await shOut(win
          ? '(Get-Command ' + name + ' -ErrorAction SilentlyContinue).Source'
          : 'command -v ' + name),
      });
      // resolvePnpmBin() reports the literal 'corepack' as a capability; bake
      // its absolute path when we can so the generated watchdog does not depend
      // on the runtime PATH containing it.
      if (found === 'corepack') {
        const core = await shOut(win
          ? '(Get-Command corepack -ErrorAction SilentlyContinue).Source'
          : 'command -v corepack');
        return core ? String(core).replace(/\\/g, '/') : 'corepack';
      }
      return found;
    }
    async function discover(portArg, envOverrides) {
      const win = await isWindows();
      // 单一来源：home/dshHome 一律走 homeAndDshHome()（进程 env 优先、shell 只兜底）。
      // 这里原先另抄了一份 shell 反查，正是 docker build 里把 watchdog 写进
      // /root/.dsh 的那一处（install 走的是 discover，不是 homeAndDshHome）。
      const { home, dshHome } = await homeAndDshHome();
      if (!home) throw new Error('could not determine $HOME');
      let nodePath = await shOut('node -e "console.log(process.execPath)"');
      // Resolve symlinks/junctions (fnm multishell shims on Windows, nvm
      // symlinks on macOS) to the real node binary, so the daemon does not
      // pin a path that vanishes when the invoking terminal closes.
      if (nodePath) {
        try {
          const q = win ? psq(nodePath) : sq(nodePath);
          const real = await shOut('node -e "console.log(require(\'node:fs\').realpathSync(process.argv[1]))" ' + q);
          if (real) nodePath = real;
        } catch (e) { /* keep the unresolved path */ }
      }
      if (!nodePath) {
        // Fallback for a web process with a minimal PATH (launchd/systemd):
        // read the node that runs the watchdog from its process command line.
        const wpid = ((await readFileSafe(paths({ home, dshHome }).watchdogPid)) || '').trim();
        if (wpid && /^\d+$/.test(wpid)) {
          nodePath = win
            ? await shOut('(Get-Process -Id ' + wpid + ' -ErrorAction SilentlyContinue).Path')
            : await shOut('ps -o command= -p ' + wpid + ' | awk \'{print $1}\'');
        }
      }
      if (!nodePath) throw new Error('could not resolve the node executable');
      // Homebrew: `brew upgrade node` deletes the version-pinned Cellar dir the
      // realpath above produced. Bake the stable <prefix>/bin/node symlink
      // instead, or keep the Cellar path when the link is missing.
      nodePath = await stableNodePath(nodePath, existsFile);
      let dshBin = '';
      if (win) {
        // npm global shims on Windows are .cmd wrappers, not node scripts —
        // resolve the real package entry through the global root instead.
        const npmRoot = await shOut('$r = npm root -g 2>$null; Write-Output $r');
        const cand = npmRoot ? String(npmRoot).replace(/\\/g, '/') + '/@deepseek-ai/dsh/lib/bin.js' : '';
        if (cand && await existsFile(cand)) dshBin = cand;
        if (!dshBin) {
          const src = await shOut('(Get-Command dsh -ErrorAction SilentlyContinue).Source');
          if (src) dshBin = String(src).replace(/\\/g, '/');
        }
      } else {
        // 显式覆盖（v0.1.36）：安装命令 body 里的 env（CLI 转发的 DSH_DAEMON_*）
        // 优先级最高，其次是 dsh web 进程自己的环境 —— GUI 启动的 web 进程通常
        // 只能在进程 env 里设置，而 `DSH_DAEMON_DSH_BIN=… dsh-daemon install`
        // 走的是前者（v0.1.33 只读进程 env，body 里的覆盖会被忽略）。
        // 指向 `.../@deepseek-ai/dsh/lib/bin.js` 或 PATH 里那个 dsh 入口都行；
        // 指向不存在的位置会退回下面的自动探测，不会静默用错。
        const fromCall = envOverrides && Object.prototype.hasOwnProperty.call(envOverrides, 'DSH_DAEMON_DSH_BIN')
          ? String(envOverrides.DSH_DAEMON_DSH_BIN || '').trim()
          : '';
        const fromEnv = String(process.env.DSH_DAEMON_DSH_BIN || '').trim();
        if (fromCall && await existsFile(fromCall)) dshBin = fromCall;
        if (!dshBin && fromEnv && await existsFile(fromEnv)) dshBin = fromEnv;
        if (!dshBin) dshBin = await shOut('command -v dsh');
        // User-prefix install (`npm i -g --prefix ~/.local`): neither on a
        // GUI-launched dsh web's PATH nor under `npm root -g`.
        if (!dshBin) {
          const local = String(home) + '/.local/bin/dsh';
          if (await existsFile(local)) dshBin = local;
        }
        // The running dsh itself (see runningDshBin).
        if (!dshBin) dshBin = await runningDshBin();
        if (!dshBin) {
          const local = String(home) + '/.local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js';
          if (await existsFile(local)) dshBin = local;
        }
        if (!dshBin) {
          const nodeDir = String(process.execPath).replace(/\\/g, '/').replace(/\/[^/]*$/, '');
          const cand = nodeDir + '/../lib/node_modules/@deepseek-ai/dsh/lib/bin.js';
          if (await existsFile(cand)) dshBin = cand;
        }
        if (!dshBin) {
          const npmRoot = await shOut('npm root -g 2>/dev/null');
          const cand = npmRoot ? npmRoot + '/@deepseek-ai/dsh/lib/bin.js' : '';
          if (cand && await existsFile(cand)) dshBin = cand;
        }
      }
      if (!dshBin) throw new Error('dsh CLI not found on PATH; cannot install the daemon (or set DSH_DAEMON_DSH_BIN to its bin.js)');
      // The pre-realpath location (pnpm sh shim / npm bin symlink / .cmd) is
      // written by the package manager and stable across pnpm store GCs and
      // reinstalls; the resolved dshBin below lives in a .pnpm hash dir that
      // those moves invalidate. Baked into the watchdog as DSH_SHIM so it can
      // re-resolve DSH_BIN when the baked path vanishes
      // (resolveDshBinThroughShim).
      const dshShim = String(dshBin).replace(/\\/g, '/');
      dshBin = await shOut('node -e "console.log(require(\'node:fs\').realpathSync(process.argv[1]))" ' + sq(dshBin));
      if (!dshBin) dshBin = await shOut(win ? '(Get-Command dsh -ErrorAction SilentlyContinue).Source' : 'command -v dsh');
      if (win && dshBin) dshBin = String(dshBin).replace(/\\/g, '/');
      // pnpm-installed dsh: `command -v dsh` landed on a sh shim, and the
      // realpath above is a no-op (a shim is a regular file, not a symlink).
      // Follow the shim to the JS entry it execs so the watchdog's
      // `node <DSH_BIN>` spawns real JavaScript; also fixes version
      // detection, which reads the package.json next to bin.js. No-op for
      // npm installs (realpath already resolved the symlink) and for bins
      // that carry a node shebang themselves.
      const shimText = await readFileSafe(dshBin);
      if (shimText && !/^#![^\n]*\bnode\b/.test(shimText)) {
        const shimDir = String(dshBin).slice(0, String(dshBin).lastIndexOf('/'));
        const target = parseShimTarget(shimText, shimDir);
        if (target && await existsFile(target)) {
          const real = await shOut('node -e "console.log(require(\'node:fs\').realpathSync(process.argv[1]))" ' + sq(target));
          dshBin = String(real || target).replace(/\\/g, '/');
        }
      }
      const dshVersion = await dshVersionOf(dshBin);
      // Bake an absolute pnpm path: launchd/systemd start the watchdog with a
      // minimal PATH, so a bare `pnpm` spawn fails with ENOENT.
      const pnpmBin = await resolvePnpmAtInstall(nodePath, home);
      let port = DEFAULT_PORT;
      try {
        const ws = ctx.webServer;
        if (ws && typeof ws.port === 'number' && ws.port > 0 && ws.port < 65536) port = ws.port;
      } catch (e) { /* keep default */ }
      const envPort = await shOut(win ? '$env:DSH_WEB_PORT' : 'echo ${DSH_WEB_PORT:-}');
      if (envPort && /^\d+$/.test(envPort)) port = parseInt(envPort, 10);
      if (typeof portArg === 'number' && portArg > 0 && portArg < 65536) port = portArg;
      return { home, dshHome, nodePath, dshBin, dshShim, port, dshVersion, pnpmBin };
    }
    function parseDuration(v, def) {
      if (!v) return def;
      const m = String(v).trim().match(/^(\d+)\s*(ms|s|m|h|d)?$/i);
      if (!m) return def;
      const n = parseInt(m[1], 10);
      const mult = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 }[String(m[2] || 'ms').toLowerCase()];
      return n * mult;
    }
    /** Format a duration in ms with a human unit (d/h/m/s), e.g. 60000 → "1m", 21600000 → "6h". */
    function formatDuration(ms) {
      const units = [
        [86400000, 'd'],
        [3600000, 'h'],
        [60000, 'm'],
        [1000, 's'],
      ];
      for (const [div, label] of units) {
        const v = ms / div;
        if (v >= 1) return (Number.isInteger(v) ? v : v.toFixed(1)) + label;
      }
      return ms + 'ms';
    }
    async function envVal(name, overrides) {
      // Overrides win when provided: the dsh-daemon CLI forwards the
      // invoking shell's DSH_DAEMON_* variables through /dsh-daemon/command,
      // so `DSH_DAEMON_UPDATE_INTERVAL=1m dsh-daemon reinstall` configures
      // the watchdog with 1m even though the web process env differs.
      // An EMPTY override means "inherit": fall through to the process env
      // (the CLI forwards every DSH_DAEMON_* variable, including empty ones).
      if (overrides && Object.prototype.hasOwnProperty.call(overrides, name)) {
        const v = String(overrides[name] == null ? '' : overrides[name]).trim();
        if (v) return v;
      }
      return await shOut((await isWindows()) ? '$env:' + name : 'echo ${' + name + ':-}');
    }
    // One line to the watchdog log, best-effort. Used by the boot hook: it must
    // never throw (a missing log dir or shell is not a reason to break boot).
    async function appendLog(p, msg) {
      try {
        const line = '[' + new Date().toISOString() + '] ' + String(msg);
        try { await shellMkdir(p.logDir); } catch (e) { /* the shell may be gone */ }
        if (await isWindows()) await sh('Add-Content -Path ' + psq(p.watchdogLog) + ' -Value ' + psq(line));
        else await sh('printf "%s\\n" ' + sq(line) + ' >> ' + sq(p.watchdogLog));
      } catch (e) { /* logging is never load-bearing */ }
    }
    // The persisted settings record. Only the keys below are ever written:
    // the operational DSH_DAEMON_* switches are read from the environment and
    // must NOT be captured (see NON_PERSISTED below + test/config-persistence).
    const SETTING_DEFAULTS = {
      autoUpdate: true,
      updateIntervalMs: 6 * 3600000,
      updateMode: 'restart',
      quietWindowMs: 5 * 60000,
      deferMaxMs: 15 * 60000,
      npmRegistry: 'https://registry.npmjs.org',
      profile: 'web',
      healthIntervalMs: 10000,
      openBrowser: true,
      trustedHost: '',
      startupGraceMs: 5 * 60000,
      dshBin: '',
    };
    // Hard exclude: operational switches that must never be captured into
    // config.json (they control how the installer runs, not the daemon).
    const NON_PERSISTED = ['DSH_DAEMON_NO_SYSTEM', 'DSH_DAEMON_ALLOW_EPHEMERAL_HOME', 'DSH_DAEMON_CLI_DIR',
      'DSH_DAEMON_AUTOREGEN', 'DSH_DAEMON_TEST_HOOK', 'DSH_DAEMON_AUTH_WAIT'];
    // Backward compatibility for installs made before config.json existed: the
    // effective values live only as constants in the generated watchdog. Read
    // them before falling back to defaults, so the first regenerate after the
    // upgrade cannot silently revert `download` to `restart`.
    function salvageSettings(script) {
      const s = {};
      const text = String(script || '');
      const num = (name) => {
        const m = text.match(new RegExp('const ' + name + ' = (\\d+);'));
        return m ? parseInt(m[1], 10) : null;
      };
      const str = (name) => {
        const m = text.match(new RegExp('const ' + name + ' = "([^"]*)";'));
        return m ? m[1] : null;
      };
      let v = null;
      if ((v = num('AUTO_UPDATE')) !== null) s.autoUpdate = v === 1;
      if ((v = num('UPDATE_INTERVAL_MS')) !== null) s.updateIntervalMs = v;
      if ((v = str('UPDATE_MODE')) !== null) s.updateMode = v === 'download' ? 'download' : 'restart';
      if ((v = num('QUIET_WINDOW_MS')) !== null) s.quietWindowMs = v;
      if ((v = num('DEFER_MAX_MS')) !== null) s.deferMaxMs = v;
      if ((v = str('NPM_REGISTRY')) !== null) s.npmRegistry = v;
      if ((v = str('PROFILE_DIR')) !== null) {
        const m = String(v).match(/\/profiles\/([^/]+)$/);
        if (m) s.profile = m[1];
      }
      if ((v = num('INTERVAL_MS')) !== null) s.healthIntervalMs = v;
      if ((v = num('OPEN_BROWSER')) !== null) s.openBrowser = v === 1;
      if ((v = num('STARTUP_GRACE_MS')) !== null) s.startupGraceMs = v;
      const th = text.match(/DSH_DAEMON_TRUSTED_HOST \|\| "([^"]*)"/);
      if (th) s.trustedHost = th[1];
      if ((v = str('DSH_BIN')) !== null) s.dshBin = v;
      return s;
    }
    async function readPersistedSettings(p) {
      const raw = await readFileSafe(p.config);
      let corrupt = '';
      if (raw) {
        try {
          const o = JSON.parse(raw);
          const settings = o && typeof o === 'object' && !Array.isArray(o)
            && o.settings && typeof o.settings === 'object' && !Array.isArray(o.settings)
            ? o.settings : null;
          if (!settings) throw new Error('missing settings object');
          return { settings, source: 'config' };
        } catch (e) {
          // A half-written record must NOT be treated as "no settings" while a
          // perfectly good watchdog.js still carries them: salvage first, then
          // rewrite. This is the same data-loss path S6 guards against.
          corrupt = (e && e.message) || String(e);
          await appendLog(p, '[plugin] config.json unreadable (' + corrupt + '); salvaging settings from existing watchdog');
        }
      }
      const existing = await readFileSafe(p.watchdogJs);
      if (existing) {
        const salvaged = salvageSettings(existing);
        if (Object.keys(salvaged).length) {
          // Deleting config.json must not look like a silent reset: say where
          // the values came from. The next persistConfig() converges them (one
          // line, one boot), and a corrupt/missing record stays visible.
          await appendLog(p, '[plugin] settings salvaged from existing watchdog (config.json '
            + (corrupt ? 'corrupt' : 'missing') + ')');
          return { settings: salvaged, source: 'watchdog' };
        }
      }
      return { settings: {}, source: 'none' };
    }
    async function persistConfig(p, settings) {
      let tmp = '';
      try {
        // Defensive filter: even if a future caller passes extra keys, only the
        // resolved setting names are written and no operational switch slips in.
        const clean = {};
        for (const key of Object.keys(settings || {})) {
          if (NON_PERSISTED.indexOf(key) !== -1 || /^DSH_DAEMON_/.test(key)) continue;
          clean[key] = settings[key];
        }
        const body = { version: 1, updatedAt: new Date().toISOString(), settings: clean };
        try { await shellMkdir(p.dir); } catch (e) { /* writeFile may create it */ }
        // Atomic replace: a half-written config.json would be discarded by the
        // next boot (corrupt -> defaults), losing every persisted setting.
        // The tmp name is pid+random so a boot-hook persist and a concurrent
        // CLI install can never write the same staging file (that would publish
        // a torn file, the very failure this atomic write exists to prevent).
        tmp = configTmpPath(p);
        await writeFile(tmp, JSON.stringify(body, null, 2) + '\n');
        // The registry URL can embed user:token@. Never leave the record
        // group/other-readable, and do not let an atomic replace reset a manual
        // chmod 600 back to 0644. Windows ACLs are out of scope here.
        if (!(await isWindows())) {
          const chmod = await sh('chmod 600 ' + sq(tmp));
          if (chmod.exitCode !== 0) {
            await appendLog(p, '[plugin] could not chmod 600 config.json.tmp (exit ' + chmod.exitCode + '); keeping the previous config');
            await shellRm(tmp);
            tmp = '';
            return;
          }
        }
        const mv = await (async () => {
          if (await isWindows()) return await sh('Move-Item -Force ' + psq(tmp) + ' ' + psq(p.config));
          return await sh('mv -f ' + sq(tmp) + ' ' + sq(p.config));
        })();
        if (mv.exitCode !== 0) {
          // Keep the previous good file rather than leaving a partial one; the
          // caller still gets the in-memory settings for this run.
          await appendLog(p, '[plugin] could not replace config.json (mv exit ' + mv.exitCode + '); keeping the previous file');
          await shellRm(tmp);
          tmp = '';
        }
      } catch (e) {
        if (tmp) { try { await shellRm(tmp); } catch (e2) { /* best-effort */ } }
        await appendLog(p, '[plugin] could not write config.json: ' + ((e && e.message) || String(e)));
      }
    }
    // Staging name for the atomic replace: pid + random suffix, so concurrent
    // writers never share it. Kept out of paths() because it is per-attempt.
    function configTmpPath(p) {
      const rand = Math.random().toString(36).slice(2, 10) || String(Date.now());
      return p.config + '.' + process.pid + '.' + rand + '.tmp';
    }
    // Never write credentials from a registry URL into the watchdog log.
    function redactSettingValue(v) {
      return String(v == null ? '' : v).replace(/\/\/[^/@\s]+@/g, '//***@');
    }
    function diffSettings(prev, next) {
      const out = [];
      const before = prev && typeof prev === 'object' ? prev : {};
      for (const key of Object.keys(SETTING_DEFAULTS)) {
        if (!Object.prototype.hasOwnProperty.call(before, key)) continue;
        if (String(before[key]) !== String(next[key])) out.push({ key, from: before[key], to: next[key] });
      }
      return out;
    }
    // Auto-update configuration, captured at install/reinstall time, persisted
    // to <dshHome>/daemon/config.json and embedded into the generated watchdog.
    //
    // Per-field precedence (v0.1.36): non-empty value from this call's
    // overrides → non-empty process/shell env → config.json → built-in
    // default. Before this, a boot-time regenerate (run with no overrides)
    // re-derived everything from the web process env and silently reverted
    // `download` to `restart` (issue #13, item 4); #9 fixed the same class of
    // bug for the port in v0.1.34.
    async function updateConfig(overrides, p, extra) {
      const opts = extra || {};
      const persisted = opts.persisted || (p ? await readPersistedSettings(p) : { settings: {}, source: 'none' });
      const saved = persisted.settings && typeof persisted.settings === 'object' ? persisted.settings : {};
      const vals = await Promise.all([
        envVal('DSH_DAEMON_AUTO_UPDATE', overrides),
        envVal('DSH_DAEMON_UPDATE_INTERVAL', overrides),
        envVal('DSH_DAEMON_UPDATE_MODE', overrides),
        envVal('DSH_DAEMON_QUIET_WINDOW', overrides),
        envVal('DSH_DAEMON_DEFER_MAX', overrides),
        envVal('DSH_DAEMON_NPM_REGISTRY', overrides),
        envVal('DSH_DAEMON_PROFILE', overrides),
        envVal('DSH_DAEMON_HEALTH_INTERVAL', overrides),
        envVal('DSH_DAEMON_OPEN_BROWSER', overrides),
        envVal('DSH_DAEMON_TRUSTED_HOST', overrides),
        envVal('DSH_DAEMON_STARTUP_GRACE', overrides),
      ]);
      const raw = {
        autoUpdate: vals[0],
        updateIntervalMs: vals[1],
        updateMode: vals[2],
        quietWindowMs: vals[3],
        deferMaxMs: vals[4],
        npmRegistry: vals[5],
        profile: vals[6],
        healthIntervalMs: vals[7],
        openBrowser: vals[8],
        trustedHost: vals[9],
        startupGraceMs: vals[10],
      };
      for (const key of Object.keys(raw)) raw[key] = raw[key] == null ? '' : String(raw[key]).trim();
      // An override KEY means an explicit value — even an empty one. The CLI
      // forwards every DSH_DAEMON_* from the invoking shell, so an empty
      // `DSH_DAEMON_TRUSTED_HOST= dsh-daemon install` must clear a persisted
      // value instead of inheriting it again (S2). Missing keys fall back to
      // env > config > default as before.
      const envNames = {
        autoUpdate: 'DSH_DAEMON_AUTO_UPDATE',
        updateIntervalMs: 'DSH_DAEMON_UPDATE_INTERVAL',
        updateMode: 'DSH_DAEMON_UPDATE_MODE',
        quietWindowMs: 'DSH_DAEMON_QUIET_WINDOW',
        deferMaxMs: 'DSH_DAEMON_DEFER_MAX',
        npmRegistry: 'DSH_DAEMON_NPM_REGISTRY',
        profile: 'DSH_DAEMON_PROFILE',
        healthIntervalMs: 'DSH_DAEMON_HEALTH_INTERVAL',
        openBrowser: 'DSH_DAEMON_OPEN_BROWSER',
        trustedHost: 'DSH_DAEMON_TRUSTED_HOST',
        startupGraceMs: 'DSH_DAEMON_STARTUP_GRACE',
      };
      const explicit = {};
      for (const key of Object.keys(envNames)) {
        if (!overrides || !Object.prototype.hasOwnProperty.call(overrides, envNames[key])) continue;
        explicit[key] = true;
        raw[key] = String(overrides[envNames[key]] == null ? '' : overrides[envNames[key]]).trim();
      }
      const bool = (key, def) => {
        if (explicit[key]) return raw[key] ? !(raw[key] === '0' || raw[key] === 'false') : def;
        if (raw[key]) return !(raw[key] === '0' || raw[key] === 'false');
        if (Object.prototype.hasOwnProperty.call(saved, key)) return !!saved[key];
        return def;
      };
      const ms = (key, def) => {
        if (explicit[key]) return raw[key] ? parseDuration(raw[key], def) : def;
        if (raw[key]) return parseDuration(raw[key], def);
        const v = saved[key];
        return (typeof v === 'number' && isFinite(v) && v > 0) ? Math.floor(v) : def;
      };
      const text = (key, def, re) => {
        if (explicit[key]) return (raw[key] && re.test(raw[key])) ? raw[key] : def;
        if (raw[key]) return re.test(raw[key]) ? raw[key] : def;
        const v = saved[key];
        return (typeof v === 'string' && re.test(v)) ? v : def;
      };
      return {
        autoUpdate: bool('autoUpdate', SETTING_DEFAULTS.autoUpdate),
        updateIntervalMs: ms('updateIntervalMs', SETTING_DEFAULTS.updateIntervalMs),
        updateMode: (explicit.updateMode || raw.updateMode)
          ? (raw.updateMode === 'download' ? 'download' : 'restart')
          : (saved.updateMode === 'download' ? 'download' : 'restart'),
        quietWindowMs: ms('quietWindowMs', SETTING_DEFAULTS.quietWindowMs),
        deferMaxMs: ms('deferMaxMs', SETTING_DEFAULTS.deferMaxMs),
        npmRegistry: text('npmRegistry', SETTING_DEFAULTS.npmRegistry, /^https?:\/\//),
        profile: text('profile', SETTING_DEFAULTS.profile, /^[a-z0-9-]+$/),
        healthIntervalMs: ms('healthIntervalMs', SETTING_DEFAULTS.healthIntervalMs),
        // On token-auth dsh the watchdog opens the launch-token URL in the
        // default browser once per launch to seed the 30-day cookie (default
        // on, matching manual `dsh web`); DSH_DAEMON_OPEN_BROWSER=0 keeps the
        // URL in .web-auth-url / logs only. Irrelevant for pre-token dsh.
        openBrowser: bool('openBrowser', SETTING_DEFAULTS.openBrowser),
        // Reverse-proxy Host allowlist for dsh's /api browser-trust fence, captured at
        // install/reinstall time and embedded into the generated watchdog so it applies
        // however the watchdog was started (launchd, systemd, Task Scheduler, or the
        // plugin's nohup self-start, which never sees the plist's EnvironmentVariables).
        trustedHost: text('trustedHost', SETTING_DEFAULTS.trustedHost, /^[A-Za-z0-9._,:-]*$/),
        // How long a freshly launched dsh web may take to serve /health before
        // the watchdog treats it as broken. A slow (but working) boot used to be
        // SIGKILLed after three 30s health misses, so the daemon could not start
        // a dsh web that starts fine by hand. DSH_DAEMON_STARTUP_GRACE accepts a
        // duration (90s, 5m, ...).
        startupGraceMs: ms('startupGraceMs', SETTING_DEFAULTS.startupGraceMs),
        // Discovered at install time; persisted so a later regenerate can still
        // find the CLI when neither PATH nor ~/.local/bin does.
        dshBin: opts.dshBin || (typeof saved.dshBin === 'string' ? saved.dshBin : ''),
      };
    }
    async function readCheckState() {
      const raw = await readFileSafe(paths(await homeAndDshHome()).updateCheck);
      if (!raw) return null;
      try { return JSON.parse(raw); } catch (e) { return null; }
    }
    function paths(cfg, profileName) {
      // Forward slashes everywhere: node, wscript and schtasks all accept them
      // on Windows, and they keep the bash-side quoting simple.
      const dir = String(cfg.dshHome + '/daemon').replace(/\\/g, '/');
      const logDir = dir + '/logs';
      return {
        dir, logDir,
        watchdogJs: dir + '/watchdog.js',
        installed: dir + '/.daemon-installed',
        portFile: dir + '/.daemon-port',
        stopped: dir + '/.daemon-stopped',
        restartLock: dir + '/.daemon-restart.lock',
        restartRequest: dir + '/.daemon-restart.request',
        restartStatus: dir + '/.daemon-restart.status',
        // Short-lived guard around the status read-modify-write (dead-owner
        // reclaimable, TTL 5s). NOT the restart lock above.
        restartStatusLock: dir + '/.daemon-restart.status.lock',
        // Fast-path spawn diagnostic for the no-node:fs deployment (dynamic
        // sandbox): that path has no lock, so it must never read-modify-write
        // the status record the watchdog also owns. It writes this sidecar
        // instead; the status route joins it back in by nonce.
        restartSpawn: dir + '/.daemon-restart.spawn',
        webPid: dir + '/.dsh-web.pid',
        webStarted: dir + '/.dsh-web.started',
        watchdogPid: dir + '/.dsh-watchdog.pid',
        watchdogLog: logDir + '/watchdog.log',
        webLog: logDir + '/dsh-web.log',
        // win32 only: generated launcher that gives `dsh web` a real file
        // handle for its stdout (Start-Process's own -RedirectStandardOutput
        // pump dies with the wrapper — see webLauncherSource()).
        webLauncher: dir + '/dsh-web-launch.js',
        webAuthUrl: dir + '/.web-auth-url',
        // Run anchor of the current dsh web generation ({base, started}); the
        // generated watchdog writes it before every spawn. Both sides use it to
        // decide whether .web-auth-url belongs to the RUNNING web process.
        webLogOffset: dir + '/.dsh-web.logoffset',
        // Browser-open throttle, one entry per generation (created by the
        // watchdog; removed with the rest of the state on uninstall).
        webAuthOpened: dir + '/.web-auth-opened',
        // Give-up state written by the generated watchdog when the port answers
        // but /health is unusable for good: the dsh-daemon plugin is not active in
        // the profile that watchdog launches, so restarting cannot help. Read by
        // doStatus() to print the same line as the template printStatus().
        pluginless: dir + '/.daemon-pluginless',
        updateCheck: dir + '/.daemon-update-check.json',
        updatePending: dir + '/.daemon-update-pending',
        updateLock: dir + '/.daemon-update.lock',
        // Persisted install settings (v0.1.36). Survives package upgrades and
        // regeneration so DSH_DAEMON_UPDATE_MODE et al. no longer revert to
        // their defaults when the plugin boot hook rewrites the watchdog.
        config: dir + '/config.json',
        // One-shot "registration lacks PATH" advisory marker (boot hook).
        pathAdvisory: dir + '/.daemon-path-advisory',
        // Written once when no pnpm/corepack can be found, so the updater logs
        // the actionable line once instead of every 6h tick.
        noPm: dir + '/.daemon-no-pm',
        // Which plugin version the RUNNING dsh web loaded (issue #32). Written
        // once per boot by the plugin, read by both status surfaces; the only
        // way to tell "installed on disk" from "actually executing right now".
        runtime: dir + '/.dsh-plugin-runtime.json',
        profilePkgJson: String(cfg.dshHome + '/profiles/' + (profileName || 'web') + '/node_modules/@chenkai114/dsh-daemon/package.json').replace(/\\/g, '/'),
        vbs: dir + '/dsh-watchdog.vbs',
        taskXml: dir + '/dsh-watchdog-task.xml',
        plist: cfg.home + '/Library/LaunchAgents/' + LABEL + '.plist',
        unitDir: cfg.home + '/.config/systemd/user',
        unit: cfg.home + '/.config/systemd/user/' + SYSTEMD_UNIT + '.service',
      };
    }

    // ---- generated watchdog script --------------------------------------
    // The package version the watchdog was generated from, embedded into the
    // script as GEN_VERSION. On plugin boot the daemon compares it against
    // the currently installed version and regenerates the watchdog when the
    // generator logic changed (e.g. Windows console handling), so an
    // auto-update never leaves a stale watchdog behind.
    let cachedVersion = null;
    function currentVersion() {
      if (cachedVersion) return cachedVersion;
      try {
        // Read via fs (relative to this file) instead of require(): under the
        // dynamic sandbox (`new Function` eval) require() resolves against the
        // caller's directory, not this file, and would silently miss the
        // package root. fs paths are explicit in both modes.
        const fsMod = typeof require === 'function' ? require('node:fs') : null;
        if (fsMod) {
          const pkgPath = require('node:path').join(__dirname, '..', 'package.json');
          if (fsMod.existsSync(pkgPath)) {
            const pkg = JSON.parse(fsMod.readFileSync(pkgPath, 'utf8'));
            cachedVersion = (pkg && pkg.version) || 'unknown';
            return cachedVersion;
          }
        }
      } catch (e) { /* fall through */ }
      cachedVersion = 'unknown';
      return cachedVersion;
    }
    function watchdogScript(cfg, p, opts) {
      const j = (v) => JSON.stringify(String(v));
      const u = opts || {};
      const autoUpdate = u.autoUpdate !== false;
      const updateIntervalMs = u.updateIntervalMs || 6 * 3600000;
      const updateMode = u.updateMode === 'download' ? 'download' : 'restart';
      const quietWindowMs = u.quietWindowMs || 5 * 60000;
      const deferMaxMs = u.deferMaxMs || 15 * 60000;
      const npmRegistry = u.npmRegistry || 'https://registry.npmjs.org';
      const profile = u.profile || 'web';
      const healthIntervalMs = u.healthIntervalMs || 10000;
      const startupGraceMs = u.startupGraceMs || 5 * 60000;
      const openBrowser = u.openBrowser !== false;
      return '\'use strict\';\n' +
        'const FS = require(\'node:fs\');\n' +
        'const PATH = require(\'node:path\');\n' +
        'const CP = require(\'node:child_process\');\n' +
        'const NET = require(\'node:net\');\n' +
        'const GEN_VERSION = ' + j(currentVersion()) + ';\n' +
        'const STATE_DIR = ' + j(p.dir) + ';\n' +
        'const DSH_HOME = ' + j(cfg.dshHome) + ';\n' +
        'const DSH_BIN = ' + j(cfg.dshBin) + ';\n' +
        '// Where `dsh` was found BEFORE resolution (pnpm sh shim / npm bin\n' +
        '// symlink / .cmd). Written by the package manager and stable across\n' +
        '// pnpm store GCs and reinstalls; DSH_BIN itself is a resolved .pnpm\n' +
        '// hash-dir path that those moves invalidate. When DSH_BIN vanishes the\n' +
        '// watchdog re-resolves through this anchor instead of crash-looping on\n' +
        '// MODULE_NOT_FOUND until a manual reinstall.\n' +
        'const DSH_SHIM = ' + j(cfg.dshShim || '') + ';\n' +
        parseShimTarget.toString() + '\n' +
        resolveDshBinThroughShim.toString() + '\n' +
        '// Lazily cached for the watchdog process lifetime: DSH_BIN while it\n' +
        '// exists, otherwise the fresh shim target. Resolution is attempted\n' +
        '// once per process so a failing re-resolve logs once, not on every\n' +
        '// health-check launch.\n' +
        'let dshBinResolved = null;\n' +
        'let dshBinChecked = false;\n' +
        'function currentDshBin() {\n' +
        '  if (dshBinChecked) return dshBinResolved;\n' +
        '  dshBinChecked = true;\n' +
        '  dshBinResolved = DSH_BIN;\n' +
        '  if (DSH_SHIM && !FS.existsSync(DSH_BIN)) {\n' +
        '    const t = resolveDshBinThroughShim(DSH_SHIM);\n' +
        '    if (t) { log(\'DSH_BIN missing (\' + DSH_BIN + \') — re-resolved through shim: \' + t); dshBinResolved = t; }\n' +
        '    else log(\'DSH_BIN missing (\' + DSH_BIN + \') and shim \' + DSH_SHIM + \' did not resolve — run dsh-daemon reinstall\');\n' +
        '  }\n' +
        '  return dshBinResolved;\n' +
        '}\n' +
        'const PORT = ' + String(cfg.port) + ';\n' +
        'const LOG_DIR = PATH.join(STATE_DIR, \'logs\');\n' +
        'const WATCHDOG_LOG = PATH.join(LOG_DIR, \'watchdog.log\');\n' +
        'const WEB_LOG = PATH.join(LOG_DIR, \'dsh-web.log\');\n' +
        '// win32 only: launcher that hands `dsh web` a real file handle (see\n' +
        '// webLauncherSource()); inlined verbatim below.\n' +
        'const WEB_LAUNCHER = PATH.join(STATE_DIR, \'dsh-web-launch.js\');\n' +
        'const INSTALLED = PATH.join(STATE_DIR, \'.daemon-installed\');\n' +
        'const STOPPED = PATH.join(STATE_DIR, \'.daemon-stopped\');\n' +
        'const RESTART_LOCK = PATH.join(STATE_DIR, \'.daemon-restart.lock\');\n' +
        'const RESTART_REQUEST = PATH.join(STATE_DIR, \'.daemon-restart.request\');\n' +
        'const RESTART_STATUS = PATH.join(STATE_DIR, \'.daemon-restart.status\');\n' +
        // Short-lived guard around the status read-modify-write. NOT
        // RESTART_LOCK: that one is held for a whole restart. Shared with the
        // plugin side (same file, same payload format).
        'const RESTART_STATUS_LOCK = RESTART_STATUS + \'.lock\';\n' +
        'const RESTART_STATUS_LOCK_WAIT_MS = 200;\n' +
        'const WEB_PID = PATH.join(STATE_DIR, \'.dsh-web.pid\');\n' +
        'const WEB_STARTED = PATH.join(STATE_DIR, \'.dsh-web.started\');\n' +
        'const WATCHDOG_PID = PATH.join(STATE_DIR, \'.dsh-watchdog.pid\');\n' +
        'const REG_PLIST = ' + j(p.plist) + ';\n' +
        'const REG_LABEL = ' + j(LABEL) + ';\n' +
        'const HEALTH_URL = \'http://127.0.0.1:\' + PORT + \'/health\';\n' +
        'const PORT_FILE = PATH.join(STATE_DIR, \'.daemon-port\');\n' +
        'const INTERVAL_MS = ' + String(healthIntervalMs) + ';\n' +
        'const SLEEP_GAP_MS = 90000;\n' +
        // 5 consecutive misses on the 10s grid (~50s) instead of 3 (~30s): a
        // host under memory pressure loses three probes in a row while the
        // server is perfectly fine, and a false restart drops every live
        // session. A genuinely hung server still gets recycled.
        'const FAIL_THRESHOLD = 5;\n' +
        // /health is OUR route (the plugin registers it), so a 404 there says
        // nothing about dsh web itself. coreProbe() asks a CORE static asset
        // instead (see below): it is the positive evidence that decides whether
        // a restart can even help.
        'const CORE_PROBE_TIMEOUT_MS = 5000;\n' +
        // Per-probe budget. /health runs on the same event loop as every
        // session, so a busy machine delays it by seconds: a 5s budget plus 3
        // strikes restarted healthy servers (measured: one probe at 4.6s on an
        // 8-core box under load average >100). 20s of patience, together with
        // FAIL_THRESHOLD, still catches a real hang.
        'const HEALTH_TIMEOUT_MS = 20000;\n' +
        // A booting dsh web is not a hang. The watchdog used to SIGKILL it after
        // FAIL_THRESHOLD misses (~60-90s on the tick grid), which turned a slow
        // plugin set into a kill/relaunch loop: the process never got the time it
        // needed to serve /health, so the daemon "could not start" a dsh web that
        // starts fine (just slowly) by hand. While the launched process is alive
        // and inside STARTUP_GRACE_MS, health misses never count towards a restart.
        'const STARTUP_GRACE_MS = ' + String(startupGraceMs) + ';\n' +
        'const STARTUP_LOG_EVERY_MS = 60000;\n' +
        // Floor between two launches: a dsh web that dies instantly (EADDRINUSE,
        // plugin activation failure) must not be relaunched in a hot loop.
        'const MIN_RESTART_GAP_MS = 15000;\n' +
        'const SIGTERM_WAIT_MS = 8000;\n' +
        'const PORT_FREE_WAIT_MS = 5000;\n' +
        'const RESTART_LOCK_TTL_MS = 120000;\n' +
        // A request older than this is not retried: stop/uninstall can leave the\n' +
        // file behind, and reinstalling must not trigger a mystery restart.\n' +
        // Must be >= RESTART_LOCK_TTL_MS: a request may have to wait out a live
        // owner, and a 90s TTL once silently dropped that key press (the lock
        // survives 120s, e.g. after pid reuse).
        'const RESTART_REQUEST_TTL_MS = 150000;\n' +
        'const RESTART_CONSUME_TTL_MS = 120000;\n' +
        'const MAX_LOG_BYTES = 5 * 1024 * 1024;\n' +
        '// ---- auto-update configuration (embedded at install time) --------\n' +
        'const PACKAGE_NAME = ' + j('@chenkai114/dsh-daemon') + ';\n' +
        'const PROFILE_DIR = ' + j(String(cfg.dshHome + '/profiles/' + profile).replace(/\\/g, '/')) + ';\n' +
        'const PACKAGE_JSON = PATH.join(PROFILE_DIR, \'node_modules\', PACKAGE_NAME, \'package.json\');\n' +
        '// Working directory for `dsh web`. It must never inherit whatever\n' +
        '// directory the operator happened to start the daemon from: the launchd\n' +
        '// agent and any manual restart otherwise hand an arbitrary project tree\n' +
        '// (a git checkout with node_modules, a monorepo, $HOME) to the web\n' +
        '// process, and every relative-path scan or file watcher inside it then\n' +
        '// walks that tree. A stable DSH-owned directory removes the amplifier.\n' +
        'const WEB_CWD = PROFILE_DIR;\n' +
        'const NPM_REGISTRY = ' + j(npmRegistry) + ';\n' +
        // Absolute pnpm (or corepack) path resolved at install time. launchd /\n' +
        // systemd start the watchdog with a minimal PATH, so a bare `pnpm` spawn\n' +
        // failed with ENOENT every 6h and was then reported as a bogus version\n' +
        // mismatch (issue #13, item 3). Empty when nothing was found at install\n' +
        // time; pnpmBinPath() rescans the runtime PATH/candidates.\n' +
        'const PNPM_BIN = ' + j(cfg.pnpmBin || '') + ';\n' +
        'const NO_PM_STATE = PATH.join(STATE_DIR, \'.daemon-no-pm\');\n' +
        'const AUTO_UPDATE = ' + (autoUpdate ? '1' : '0') + ';\n' +
        'const UPDATE_INTERVAL_MS = ' + String(updateIntervalMs) + ';\n' +
        // Two attempts with a 15s budget each: the old single 10s attempt made
        // a slow-but-alive registry indistinguishable from an offline host, and
        // every failure was reported as the same "registry unreachable".
        'const UPDATE_FETCH_TIMEOUT_MS = 15000;\n' +
        'const UPDATE_FETCH_RETRY_MS = 2000;\n' +
        'const UPDATE_MODE = ' + j(updateMode) + ';\n' +
        'const QUIET_WINDOW_MS = ' + String(quietWindowMs) + ';\n' +
        'const DEFER_MAX_MS = ' + String(deferMaxMs) + ';\n' +
        'const ACTIVITY_URL = \'http://127.0.0.1:\' + PORT + \'/dsh-daemon/activity\';\n' +
        'const UPDATE_LOCK = PATH.join(STATE_DIR, \'.daemon-update.lock\');\n' +
        // The update lock is held for the WHOLE pnpm install, so the TTL must
        // be generous: a slow `pnpm install` over a bad network legitimately
        // runs for tens of minutes, and reclaiming a LIVE lock early would run
        // a second package manager into the same profile. The TTL is only a
        // fallback for a lock whose payload cannot be parsed (garbage/empty);
        // a readable owner PID is decided by liveness, never by age.
        'const UPDATE_LOCK_TTL_MS = 60 * 60 * 1000;\n' +
        // Hard cap for the pnpm child. Without it, a child that never exits
        // (the Windows Notepad story: cmd handed pnpm.ps1 to the file
        // association and waited for it) keeps the lock forever. The override
        // exists for tests; production uses 30 minutes.
        'const UPDATE_PNPM_TIMEOUT_MS = (function () {\n' +
        '  const n = Number(process.env.DSH_DAEMON_PNPM_TIMEOUT_MS);\n' +
        '  return Number.isFinite(n) && n > 0 ? n : 30 * 60 * 1000;\n' +
        '})();\n' +
        'const PNPM_PS_PREFIX = ' + j(PNPM_POWERSHELL_PREFIX) + ';\n' +
        'const UPDATE_PENDING = PATH.join(STATE_DIR, \'.daemon-update-pending\');\n' +
        'const UPDATE_CHECK = PATH.join(STATE_DIR, \'.daemon-update-check.json\');\n' +
        '// ---- dsh --no-open version gate (runtime: re-checked at every launch) ----\n' +
        'const DSH_NO_OPEN_MIN = ' + j(DSH_NO_OPEN_MIN) + ';\n' +
        'function dshVersion() {\n' +
        '  try { return JSON.parse(FS.readFileSync(PATH.join(PATH.dirname(currentDshBin()), \'..\', \'package.json\'), \'utf8\')).version || null; } catch (e) { return null; }\n' +
        '}\n' +
        parseSemver.toString() + '\n' +
        preGt.toString() + '\n' +
        versionGte.toString() + '\n' +
        dshRangeSatisfied.toString() + '\n' +
        '// win32 launcher generator (see the comment on webLauncherSource):\n' +
        '// inlined verbatim so the generated watchdog writes exactly the same\n' +
        '// launcher the plugin does.\n' +
        webLauncherSource.toString() + '\n' +
        '// ---- dsh web token auth (runtime: re-checked at every launch) ------\n' +
        '// Since dsh ' + DSH_TOKEN_AUTH_MIN + ' `dsh web` prints a per-process launch-token\n' +
        '// URL to stdout; the browser must visit it once to seed the 30-day cookie.\n' +
        '// We extract the line from dsh-web.log (the web process stdout) and open it\n' +
        '// once, so --no-open launches still end up authorized. Old dsh (no token)\n' +
        '// keeps the current behaviour: never touch the browser. The URL line itself\n' +
        '// is printed by every dsh version; `?token=` presence is the cross-version\n' +
        '// probe. New dsh that has not printed the line yet must be WAITED FOR, not\n' +
        '// treated as old (reverse insurance): fast poll then a slow retry phase.\n' +
        'const DSH_TOKEN_AUTH_MIN = ' + j(DSH_TOKEN_AUTH_MIN) + ';\n' +
        'const WEB_AUTH_URL_FILE = PATH.join(STATE_DIR, \'.web-auth-url\');\n' +
        '// Browser-open throttle, one entry per dsh web GENERATION: the WEB_STARTED\n' +
        '// value the browser was last opened for. `dsh web` mints a new launch\n' +
        '// token on every start, so "the URL is unchanged" can never suppress a\n' +
        '// duplicate tab across restarts (it was always different there); deciding\n' +
        '// per generation still stops an in-generation re-seed (self-heal) from\n' +
        '// popping a second tab.\n' +
        'const WEB_AUTH_OPENED_FILE = PATH.join(STATE_DIR, \'.web-auth-opened\');\n' +
        '// Run anchor for currentRunAuthUrl(): {base, started}, where base is the\n' +
        '// size of dsh-web.log immediately before the spawn. Written by doLaunch()\n' +
        '// so status and the self-heal can tell THIS generation\'s token from a\n' +
        '// dead one (the .web-auth-url content alone cannot say which process\n' +
        '// minted it).\n' +
        'const WEB_LOG_OFFSET = PATH.join(STATE_DIR, \'.dsh-web.logoffset\');\n' +
        // Give-up state for the "dsh alive but /health unusable" case: written
        // by the tick once restarting has been ruled out, cleared on the next
        // healthy tick and on uninstall. The plugin-side doStatus() reads it
        // (paths().pluginless) and printStatus() below reads it here.
        'const PLUGINLESS_STATE = PATH.join(STATE_DIR, \'.daemon-pluginless\');\n' +
        // Which plugin version the running web reported (issue #32). Missing on
        // pre-0.1.42 installs and whenever the web has not loaded the plugin
        // yet — status says "unknown" rather than guessing.
        'const RUNTIME_MARKER = PATH.join(STATE_DIR, \'.dsh-plugin-runtime.json\');\n' +
        'const OPEN_BROWSER = ' + (openBrowser ? '1' : '0') + ';\n' +
        'const WEB_TOKEN_FAST_MS = 15000;\n' +
        'const WEB_TOKEN_FAST_STEP_MS = 250;\n' +
        'const WEB_TOKEN_SLOW_MS = 75000;\n' +
        'const WEB_TOKEN_SLOW_STEP_MS = 5000;\n' +
        '// Bounded auth-URL scan (see lastTokenUrlSince): one chunk in memory, at\n' +
        '// most WEB_AUTH_SCAN_MAX_BYTES read per call.\n' +
        'const WEB_AUTH_SCAN_CHUNK_BYTES = 256 * 1024;\n' +
        '// Same window the plugin-side doStatus() reader uses (single source: the\n' +
        '// module-level WEB_AUTH_SCAN_MAX_BYTES in lib/index.js).\n' +
        'const WEB_AUTH_SCAN_MAX_BYTES = ' + String(WEB_AUTH_SCAN_MAX_BYTES) + ';\n' +
        '// A negative scan result is remembered for this long only: a generation can\n' +
        '// print its token line AFTER the first scan, and re-reading up to\n' +
        '// WEB_AUTH_SCAN_MAX_BYTES on every health tick is what this window avoids\n' +
        '// (it is not a correctness boundary — the seed poll still scans normally).\n' +
        'const WEB_AUTH_MISS_CACHE_MS = 60000;\n' +
        '// How long a ONE-SHOT CLI mode waits for the token line before it exits.\n' +
        '// The seed poll itself may legitimately run for minutes (a big plugin set\n' +
        '// settles slowly) and keeps running in the resident watchdog, but\n' +
        '// `dsh-daemon restart` must not hang on it: DSH_DAEMON_AUTH_WAIT is in\n' +
        '// SECONDS (default 20), and the resident watchdog fills the URL in on its\n' +
        '// next healthy tick if the line shows up later.\n' +
        'const AUTH_WAIT_MS = (function () {\n' +
        '  const n = parseInt(process.env.DSH_DAEMON_AUTH_WAIT, 10);\n' +
        '  return (!isNaN(n) && n > 0) ? n * 1000 : 20000;\n' +
        '})();\n' +
        'let webAuthPollActive = false;\n' +
        'let webAuthRun = 0;            // generation counter: bumped by every launch\n' +
        'let webSeedInFlight = null;    // promise of the current generation\'s seed chain\n' +
        'let webSeedRun = -1;           // generation that chain serves\n' +
        'let lastWebSeed = null;        // chain started by the last launch (awaitWebSeed)\n' +
        'let webEnsureInFlight = null;  // single-flight guard for the tick self-heal\n' +
        'let webEnsureGeneration = null; // WEB_STARTED the self-heal already seeded for\n' +
        'let webAuthUrlCache = { key: null, url: null, missingUntil: 0 }; // memoized current-run URL\n' +
        // Give-up bookkeeping. No counter: coreProbe() is positive evidence, one
        // confirmation is enough. All three flags are one-shot guards reset on
        // every new dsh web generation (doLaunch) and when the state is cleared:
        //   pluginlessLogged    — the "stopped restarting" warning
        //   noCoreLogged        — the "/health 404 and core answers nothing" note
        //   pluginlessSkipLogged— the "not launching: previous pluginless state" note
        'let pluginlessLogged = false;\n' +
        'let noCoreLogged = false;\n' +
        'let pluginlessSkipLogged = false;\n' +
        dshTokenAuthSupported.toString() + '\n' +
        extractTokenUrl.toString() + '\n' +
        '\n' +
        'function log(msg) {\n' +
        '  const line = \'[\' + new Date().toISOString() + \'] [watchdog] \' + msg + \'\\n\';\n' +
        '  try {\n' +
        '    try { if (FS.existsSync(WATCHDOG_LOG) && FS.statSync(WATCHDOG_LOG).size > MAX_LOG_BYTES) {\n' +
        '      if (FS.existsSync(WATCHDOG_LOG + \'.1\')) {\n' +
        '        if (FS.existsSync(WATCHDOG_LOG + \'.2\')) FS.unlinkSync(WATCHDOG_LOG + \'.2\');\n' +
        '        FS.renameSync(WATCHDOG_LOG + \'.1\', WATCHDOG_LOG + \'.2\');\n' +
        '      }\n' +
        '      FS.renameSync(WATCHDOG_LOG, WATCHDOG_LOG + \'.1\');\n' +
        '    } } catch (e) {}\n' +
        '    FS.appendFileSync(WATCHDOG_LOG, line);\n' +
        '  } catch (e) {}\n' +
        '}\n' +
        'function readPid(file) {\n' +
        '  try { const n = parseInt(FS.readFileSync(file, \'utf8\').trim(), 10); return isNaN(n) ? null : n; } catch (e) { return null; }\n' +
        '}\n' +
        'function alive(pid) { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return false; } }\n' +
        'function killPid(pid) {\n' +
        '  try { process.kill(pid, \'SIGKILL\'); }\n' +
        '  catch (e) { if (!e || e.code !== \'ESRCH\') log(\'failed to kill PID \' + pid + \': \' + (e && e.message ? e.message : String(e))); }\n' +
        '}\n' +
        '// Single-instance guard: only trust a pid file whose PID is actually a watchdog\n' +
        '// process. Otherwise a stale file whose PID got reused (e.g. tail -f in a\n' +
        '// container) makes the guard misfire and exit(0) forever. On non-Linux there is\n' +
        '// no /proc, so fall back to the old pid-only behaviour.\n' +
        'function isWatchdogProcess(pid) {\n' +
        '  if (process.platform !== \'linux\') return true;\n' +
        '  try { return FS.readFileSync(\'/proc/\' + pid + \'/cmdline\', \'utf8\').indexOf(\'watchdog.js\') !== -1; }\n' +
        '  catch (e) { return false; }\n' +
        '}\n' +
        'function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }\n' +
        '// PowerShell single-quote escaping (\'\' doubles inside a PS string).\n' +
        'function psq(s) { return "\'" + String(s).replace(/\'/g, "\'\'") + "\'"; }\n' +
        '// ---- startup window, port and process probes -----------------------\n' +
        'function webStartedAt() {\n' +
        '  try { const n = parseInt(FS.readFileSync(WEB_STARTED, \'utf8\').trim(), 10); return isNaN(n) ? 0 : n; }\n' +
        '  catch (e) { return 0; }\n' +
        '}\n' +
        'function webUptimeMs() { const t = webStartedAt(); return t ? Math.max(0, Date.now() - t) : 0; }\n' +
        '// True while the dsh web we launched is alive inside its startup window.\n' +
        'function webStarting() {\n' +
        '  const pid = readPid(WEB_PID);\n' +
        '  if (!(pid && alive(pid))) return false;\n' +
        '  const up = webUptimeMs();\n' +
        '  return up > 0 && up < STARTUP_GRACE_MS;\n' +
        '}\n' +
        '// Is anything listening on our port? Distinguishes "still booting"\n' +
        '// (closed) from "listening but not serving /health yet" (open).\n' +
        'function portListening() {\n' +
        '  return new Promise(function (resolve) {\n' +
        '    let settled = false;\n' +
        '    const sock = NET.connect({ host: \'127.0.0.1\', port: PORT });\n' +
        '    const done = function (v) { if (settled) return; settled = true; try { sock.destroy(); } catch (e) {} resolve(v); };\n' +
        '    sock.setTimeout(1000);\n' +
        '    sock.once(\'connect\', function () { done(true); });\n' +
        '    sock.once(\'timeout\', function () { done(false); });\n' +
        '    sock.once(\'error\', function () { done(false); });\n' +
        '  });\n' +
        '}\n' +
        'async function waitPortFree(ms) {\n' +
        '  const deadline = Date.now() + ms;\n' +
        '  while (await portListening()) {\n' +
        '    if (Date.now() >= deadline) return false;\n' +
        '    await sleep(250);\n' +
        '  }\n' +
        '  return true;\n' +
        '}\n' +
        '// The PID that actually holds PORT. The pid file can drift: a launch race\n' +
        '// leaves the loser recorded while the winner serves the port, and an\n' +
        '// untracked listener used to make every restart spawn a doomed second dsh\n' +
        '// web (EADDRINUSE) while the real server kept running unmanaged.\n' +
        'function listenerPid() {\n' +
        '  try {\n' +
        '    if (process.platform === \'win32\') {\n' +
        '      const out = CP.execFileSync(\'netstat\', [\'-ano\'], { encoding: \'utf8\', windowsHide: true, timeout: 5000 });\n' +
        '      let hit = null;\n' +
        '      out.split(String.fromCharCode(10)).forEach(function (line) {\n' +
        '        if (line.indexOf(\':\' + PORT) === -1 || line.indexOf(\'LISTENING\') === -1) return;\n' +
        '        const cols = line.trim().split(\' \');\n' +
        '        const n = parseInt(cols[cols.length - 1], 10);\n' +
        '        if (n > 0) hit = n;\n' +
        '      });\n' +
        '      return hit;\n' +
        '    }\n' +
        '    const out = CP.execFileSync(\'lsof\', [\'-nP\', \'-ti\', \'tcp:\' + PORT, \'-sTCP:LISTEN\'], { encoding: \'utf8\', windowsHide: true, timeout: 5000 });\n' +
        '    const pids = String(out).split(String.fromCharCode(10)).map(function (v) { return parseInt(v.trim(), 10); }).filter(function (n) { return n > 0; });\n' +
        '    return pids.length ? pids[0] : null;\n' +
        '  } catch (e) { return null; }\n' +
        '}\n' +
        '// Is this PID a `dsh web`? "The PID exists" is not "our server": after a\n' +
        '// crash the OS can hand the number to an unrelated process, and killing\n' +
        '// that one is worse than doing nothing. Returns null when identity cannot\n' +
        '// be read (no /proc, ps blocked) so callers can decide instead of guessing.\n' +
        'function isDshWebProcess(pid) {\n' +
        '  if (!(pid && alive(pid))) return false;\n' +
        '  try {\n' +
        '    let cmd = \'\';\n' +
        '    if (process.platform === \'linux\') {\n' +
        '      cmd = FS.readFileSync(\'/proc/\' + pid + \'/cmdline\', \'utf8\').split(String.fromCharCode(0)).join(\' \');\n' +
        '    } else if (process.platform === \'win32\') {\n' +
        '      cmd = CP.execFileSync(\'powershell.exe\', [\'-NoProfile\', \'-NonInteractive\', \'-Command\', \'Get-CimInstance Win32_Process -Filter "ProcessId=\' + pid + \'" | Select-Object -ExpandProperty CommandLine\'], { encoding: \'utf8\', windowsHide: true, timeout: 8000 });\n' +
        '    } else {\n' +
        '      cmd = CP.execFileSync(\'ps\', [\'-p\', pid + \'\', \'-o\', \'command=\'], { encoding: \'utf8\', windowsHide: true, timeout: 5000 });\n' +
        '    }\n' +
        '    if (!cmd) return null;\n' +
        '    return cmd.indexOf(\'bin.js\') !== -1 && cmd.indexOf(\' web\') !== -1 && cmd.indexOf(\'--port\') !== -1;\n' +
        '  } catch (e) { return null; }\n' +
        '}\n' +
        '// Stop the previous web server the way a supervisor should: SIGTERM first\n' +
        '// (`dsh web` disposes cleanly and releases the listener), SIGKILL only as a\n' +
        '// last resort, then wait for the port to be free — launching onto a port\n' +
        '// that is still held makes the fresh dsh web die with EADDRINUSE during\n' +
        '// plugin activation, which then reads as "the daemon cannot start it".\n' +
        'async function stopWebServer(pid) {\n' +
        '  const targets = [];\n' +
        '  const add = function (v) { if (v && v !== process.pid && alive(v) && targets.indexOf(v) === -1) targets.push(v); };\n' +
        '  const lp = listenerPid();\n' +
        '  // A tracked PID that owns the port IS our server, whatever its argv looks\n' +
        '  // like; that is the identity check that cannot misfire. A recycled PID\n' +
        '  // (issue #3) does neither, so it is left alone.\n' +
        '  if (pid && alive(pid) && (lp === pid || isDshWebProcess(pid) !== false)) add(pid);\n' +
        '  else if (pid && alive(pid)) log(\'PID \' + pid + \' is not a dsh web (recycled PID?) — not stopping it\');\n' +
        '  // An untracked listener still owns the port. Stopping only the tracked\n' +
        '  // PID would leave it serving and the replacement would die with\n' +
        '  // EADDRINUSE — the state that made the daemon launch storm.\n' +
        '  if (lp && isDshWebProcess(lp) === true) add(lp);\n' +
        '  if (!targets.length) return;\n' +
        '  targets.forEach(function (v) { log(\'stopping web server (PID \' + v + \')\'); try { process.kill(v, \'SIGTERM\'); } catch (e) {} });\n' +
        '  const deadline = Date.now() + SIGTERM_WAIT_MS;\n' +
        '  while (targets.some(function (v) { return alive(v); }) && Date.now() < deadline) await sleep(200);\n' +
        '  const stubborn = targets.filter(function (v) { return alive(v); });\n' +
        '  if (stubborn.length) { log(\'web server (PID \' + stubborn.join(\', \') + \') ignored SIGTERM for \' + Math.round(SIGTERM_WAIT_MS / 1000) + \'s — SIGKILL\'); stubborn.forEach(killPid); }\n' +
        '  if (!(await waitPortFree(1000))) {\n' +
        '    log(\'port \' + PORT + \' is still held after stopping PID \' + targets.join(\', \') + \'; waiting up to \' + Math.round(PORT_FREE_WAIT_MS / 1000) + \'s\');\n' +
        '    if (!(await waitPortFree(PORT_FREE_WAIT_MS))) log(\'port \' + PORT + \' is still in use by another process — not killing it; check: lsof -ti :\' + PORT);\n' +
        '  }\n' +
        '}\n' +
        'function webLogTail(n) {\n' +
        '  try {\n' +
        '    const lines = FS.readFileSync(WEB_LOG, \'utf8\').split(\'\\n\').filter(function (l) { return l.trim(); });\n' +
        '    return lines.slice(-n);\n' +
        '  } catch (e) { return []; }\n' +
        '}\n' +
        '// The one command every failure report points at (systemctl prints a\n' +
        '// `journalctl -xe` pointer when a unit fails; this is the equivalent).\n' +
        'function logsHint() { return \'dsh-daemon logs -n 100\'; }\n' +
        // Same parser/wording as the plugin side: injected, never duplicated.
        parsePluginlessState.toString() + '\n' +
        formatUptime.toString() + '\n' +
        healthRouteHint.toString() + '\n' +
        pluginlessStatusLine.toString() + '\n' +
        runtimeVersionLines.toString() + '\n' +
        'function printLogsHelp() {\n' +
        '  console.log(\'Usage: dsh-daemon logs [-n <lines>] [--web | --watchdog]\');\n' +
        '  console.log(\'  -n, --lines <n>  trailing lines per log (default 50)\');\n' +
        '  console.log(\'  --web            only the dsh web log (logs/dsh-web.log)\');\n' +
        '  console.log(\'  --watchdog       only the watchdog log (logs/watchdog.log)\');\n' +
        '}\n' +
        'function readLogTail(file, n) {\n' +
        '  try {\n' +
        '    const lines = FS.readFileSync(file, \'utf8\').split(\'\\n\');\n' +
        '    if (lines.length && lines[lines.length - 1] === \'\') lines.pop();\n' +
        '    return lines.slice(-n);\n' +
        '  } catch (e) { return []; }\n' +
        '}\n' +
        'function fileInfo(file) {\n' +
        '  try {\n' +
        '    const st = FS.statSync(file);\n' +
        '    return st.size + \' bytes, updated \' + new Date(st.mtimeMs).toISOString();\n' +
        '  } catch (e) { return \'not created yet\'; }\n' +
        '}\n' +
        '// `dsh-daemon logs`: the two logs this daemon owns, plus the three facts a\n' +
        '// startup-failure report needs (is /health serving, is the tracked process\n' +
        '// alive, how old is the current launch). Async only for the health probe.\n' +
        'async function printLogs(argv) {\n' +
        '  const args = argv || [];\n' +
        '  let n = 50;\n' +
        '  const only = [];\n' +
        '  for (let i = 0; i < args.length; i++) {\n' +
        '    const a = args[i];\n' +
        '    if (a === \'-n\' || a === \'--lines\') { const v = parseInt(args[++i], 10); if (v > 0) n = Math.min(v, 10000); }\n' +
        '    else if (/^-[0-9]+$/.test(a)) n = Math.min(parseInt(a.slice(1), 10), 10000);\n' +
        '    else if (a === \'--web\' || a === \'--web-only\') only.push(\'web\');\n' +
        '    else if (a === \'--watchdog\' || a === \'--watchdog-only\') only.push(\'watchdog\');\n' +
        '    else if (a === \'--all\') only.length = 0;\n' +
        '    else if (a === \'-h\' || a === \'--help\') { printLogsHelp(); return 0; }\n' +
        '    else { console.log(\'dsh-daemon logs: unknown option \' + a); printLogsHelp(); return 2; }\n' +
        '  }\n' +
        '  const want = only.length ? only : [\'web\', \'watchdog\'];\n' +
        '  const ok = await healthy();\n' +
        '  const pid = readPid(WEB_PID);\n' +
        '  const startedAt = webStartedAt();\n' +
        '  const age = startedAt ? Math.round((Date.now() - startedAt) / 1000) + \'s ago\' : \'unknown\';\n' +
        '  console.log(\'dsh-daemon logs — dsh web startup diagnostics\');\n' +
        '  console.log(\'  port \' + PORT + \'  |  /health \' + (ok ? \'✅ 200\' : \'❌ not serving\') +\n' +
        '    \'  |  web pid \' + (pid ? pid + (alive(pid) ? \' (alive)\' : \' (not running)\') : \'none\') +\n' +
        '    \'  |  last launch \' + age +\n' +
        '    (FS.existsSync(STOPPED) ? \'  |  ⏸ monitoring paused\' : \'\'));\n' +
        '  console.log(\'  web log:      \' + WEB_LOG + \'  (\' + fileInfo(WEB_LOG) + \')\');\n' +
        '  console.log(\'  watchdog log: \' + WATCHDOG_LOG + \'  (\' + fileInfo(WATCHDOG_LOG) + \')\');\n' +
        '  const show = function (label, file) {\n' +
        '    const tail = readLogTail(file, n);\n' +
        '    console.log(\'\');\n' +
        '    console.log(\'--- \' + label + \' (last \' + n + \' lines, \' + file + \') ---\');\n' +
        '    if (!tail.length) { console.log(\'  (empty — dsh web has not written anything yet)\'); return; }\n' +
        '    for (const l of tail) console.log(\'  | \' + l);\n' +
        '  };\n' +
        '  if (want.indexOf(\'web\') !== -1) show(\'dsh-web.log\', WEB_LOG);\n' +
        '  if (want.indexOf(\'watchdog\') !== -1) show(\'watchdog.log\', WATCHDOG_LOG);\n' +
        '  console.log(\'\');\n' +
        '  console.log(\'Follow live (dsh web):  tail -f \' + WEB_LOG);\n' +
        '  console.log(\'Follow live (watchdog): tail -f \' + WATCHDOG_LOG);\n' +
        '  console.log(\'Full status:             dsh-daemon status\');\n' +
        '  return 0;\n' +
        '}\n' +
        '// Wait for /health, stopping early when the process dies (a dead process\n' +
        '// will never become healthy; a slow one is normal).\n' +
        'async function waitForHealth(deadlineMs, onTick) {\n' +
        '  const t0 = Date.now();\n' +
        '  let lastReport = 0;\n' +
        '  for (;;) {\n' +
        '    if (await healthy()) return { ok: true, died: false, ms: Date.now() - t0 };\n' +
        '    const pid = readPid(WEB_PID);\n' +
        '    if (!(pid && alive(pid))) return { ok: false, died: true, ms: Date.now() - t0 };\n' +
        '    const elapsed = Date.now() - t0;\n' +
        '    if (elapsed >= deadlineMs) return { ok: false, died: false, ms: elapsed };\n' +
        '    if (onTick && elapsed - lastReport >= 10000) { lastReport = elapsed; onTick(elapsed, pid); }\n' +
        '    await sleep(1000);\n' +
        '  }\n' +
        '}\n' +
        '// One /health probe, with the status code kept: healthy vs. broken is not\n' +
        '// enough any more, because 404 with a listening port means "this plugin is\n' +
        '// not serving" (restarting cannot fix it) while 5xx / a refused connection\n' +
        '// means "dsh web is really broken" (restarting is the right answer).\n' +
        'async function healthProbe() {\n' +
        '  try {\n' +
        '    const ctrl = new AbortController();\n' +
        '    const t = setTimeout(function () { ctrl.abort(); }, HEALTH_TIMEOUT_MS);\n' +
        '    let res;\n' +
        '    try { res = await fetch(HEALTH_URL, { signal: ctrl.signal }); } finally { clearTimeout(t); }\n' +
        '    return { ok: !!res.ok, code: res.status, error: null };\n' +
        '  } catch (e) { return { ok: false, code: 0, error: (e && e.message) ? e.message : String(e) }; }\n' +
        '}\n' +
        'async function healthy() {\n' +
        '  return (await healthProbe()).ok;\n' +
        '}\n' +
        '// .daemon-pluginless as an object, or null (absent/unreadable/foreign).\n' +
        '// parsePluginlessState() is injected from lib/index.js, so this reader and\n' +
        '// the plugin-side one apply identical rules.\n' +
        'function readPluginless() {\n' +
        '  try { return parsePluginlessState(FS.readFileSync(PLUGINLESS_STATE, \'utf8\')); } catch (e) { return null; }\n' +
        '}\n' +
        '// "Is dsh web itself alive?" — POSITIVE evidence, not a /health-404 guess.\n' +
        '// /health is OUR route (the plugin registers it), so its 404 proves nothing\n' +
        '// about dsh web. GET /manifest.webmanifest is served by the CORE host\n' +
        '// frontend-static fallback (public, no cookie, MIME application/\n' +
        '// manifest+json), so 200 there means dsh web is up and only our plugin is\n' +
        '// missing. A 200/301/302/401/403 on / is the same evidence (the core auth\n' +
        '// fence answers). Anything else (connection refused, timeout, 5xx, 404)\n' +
        '// means dsh web itself is not serving. Same origin as HEALTH_URL.\n' +
        'async function coreProbe() {\n' +
        '  const base = \'http://127.0.0.1:\' + PORT;\n' +
        '  async function get(p) {\n' +
        '    try {\n' +
        '      const ctrl = new AbortController();\n' +
        '      const t = setTimeout(function () { ctrl.abort(); }, CORE_PROBE_TIMEOUT_MS);\n' +
        '      let res;\n' +
        '      try { res = await fetch(base + p, { signal: ctrl.signal }); } finally { clearTimeout(t); }\n' +
        '      return res.status;\n' +
        '    } catch (e) { return 0; }\n' +
        '  }\n' +
        '  const m = await get(\'/manifest.webmanifest\');\n' +
        '  if (m === 200) return { ok: true, code: 200 };\n' +
        '  const r = await get(\'/\');\n' +
        '  if (r === 200 || r === 301 || r === 302 || r === 401 || r === 403) return { ok: true, code: r };\n' +
        '  return { ok: false, code: (m || r) };\n' +
        '}\n' +
        '// A PREVIOUS run already recorded "dsh is alive, this plugin is not\n' +
        '// serving" and dsh is STILL alive now: launching again would only mint a\n' +
        '// new generation (and another browser tab) without loading the missing\n' +
        '// plugin. Used by the paths that launch unconditionally (watchdog start,\n' +
        '// sleep/wake). When dsh itself is gone this returns false so the caller\n' +
        '// restarts as usual — that is the recovery path.\n' +
        'async function pluginlessApplies() {\n' +
        '  if (!readPluginless()) return false;\n' +
        '  return (await coreProbe()).ok;\n' +
        '}\n' +
        'let launchInFlight = null;\n' +
        '// Single-flight: the tick, the CLI and the update path can all ask for a\n' +
        '// launch in the same second. Two overlapping launches spawned two dsh web\n' +
        '// processes ~1s apart; the loser died with EADDRINUSE and the pid file kept\n' +
        '// whichever PID was written last, leaving the daemon tracking a phantom\n' +
        '// while the winner served the port unmanaged.\n' +
        'async function launch() {\n' +
        '  if (launchInFlight) return launchInFlight;\n' +
        '  launchInFlight = doLaunch();\n' +
        '  try { return await launchInFlight; } finally { launchInFlight = null; }\n' +
        '}\n' +
        'async function doLaunch() {\n' +
        '  const lastStart = webStartedAt();\n' +
        '  if (lastStart && Date.now() - lastStart < MIN_RESTART_GAP_MS) {\n' +
        '    log(\'restart skipped: dsh web was launched \' + Math.round((Date.now() - lastStart) / 1000) + \'s ago\');\n' +
        '    return false;\n' +
        '  }\n' +
        '  await stopWebServer(readPid(WEB_PID));\n' +
        '  try { FS.unlinkSync(WEB_PID); } catch (e) {}\n' +
        '  // A new dsh web generation starts here. Any seed chain from the previous\n' +
        '  // process is superseded: its poll sees webAuthRun moved on and exits\n' +
        '  // WITHOUT touching .web-auth-url (an old chain must never overwrite the\n' +
        '  // new generation\'s token or delete it on timeout).\n' +
        '  webAuthRun++;\n' +
        '  webAuthPollActive = false;\n' +
        '  // New generation: re-arm the one-shot /health-404 warnings.\n' +
        '  pluginlessLogged = false;\n' +
        '  noCoreLogged = false;\n' +
        '  pluginlessSkipLogged = false;\n' +
        '  // Recorded before the spawn: the startup window and the token scan both\n' +
        '  // anchor on this timestamp, for this run only.\n' +
        '  try { FS.writeFileSync(WEB_STARTED, String(Date.now())); } catch (e) {}\n' +
        '  // Resolve + validate the entry BEFORE the log is rotated below: a refused\n' +
        '  // launch must not destroy the previous generation\'s diagnostics.\n' +
        '  // currentDshBin() re-resolves through the shim when the baked path has\n' +
        '  // vanished (pnpm store GC / reinstall moved the hash dir).\n' +
        '  const entry = currentDshBin();\n' +
        '  // A shell shim (dsh.ps1 / dsh.cmd / pnpm sh) handed to `node` is an\n' +
        '  // instant SyntaxError with nothing listening, i.e. a restart loop whose\n' +
        '  // log still reads "launched dsh web" (issue #3, N1). Refuse it loudly.\n' +
        '  if (!(String(entry).endsWith(\'.js\') || String(entry).endsWith(\'.cjs\') || String(entry).endsWith(\'.mjs\'))) {\n' +
        '    log(\'dsh entry is not JavaScript (\' + entry + \') — refusing to spawn `node <shim>`; run dsh-daemon reinstall so the shim resolves to lib/bin.js\');\n' +
        '    return false;\n' +
        '  }\n' +
        '  let fd = -1;\n' +
        '  if (process.platform === \'win32\') {\n' +
        '    // win32: dsh web gets a REAL file handle from the launcher, so this\n' +
        '    // process rotates the previous generation here (Node, not\n' +
        '    // PowerShell) and creates an empty file for this one. No redirect\n' +
        '    // pump => no truncation race: the base below is 0 by construction.\n' +
        '    try { FS.mkdirSync(LOG_DIR, { recursive: true }); } catch (e) {}\n' +
        '    try { if (FS.existsSync(WEB_LOG)) FS.renameSync(WEB_LOG, WEB_LOG + \'.1\'); }\n' +
        '    catch (e) { try { FS.unlinkSync(WEB_LOG); } catch (e2) {} }\n' +
        '    try { FS.writeFileSync(WEB_LOG, \'\'); } catch (e) { log(\'cannot create web log: \' + e.message); }\n' +
        '  } else {\n' +
        '    try { fd = FS.openSync(WEB_LOG, \'a\'); } catch (e) { log(\'cannot open web log: \' + e.message); }\n' +
        '  }\n' +
        '  const ver = dshVersion();\n' +
        '  // Anchor the token scan to this run: on POSIX dsh-web.log is append-only\n' +
        '  // (previous runs\' token lines must never be reused — they are invalid\n' +
        '  // once the process restarts); on win32 this process recreated the file\n' +
        '  // above, so the base is 0 (the whole file is this run — `size < base`\n' +
        '  // below stays as a harmless belt for an externally recreated log).\n' +
        '  // Recorded BEFORE the spawn so a token line printed very early is\n' +
        '  // still within the window.\n' +
        '  const webLogBase = (function () { try { return FS.statSync(WEB_LOG).size; } catch (e) { return 0; } })();\n' +
        '  // Persist the run anchor for currentRunAuthUrl() (status + self-heal).\n' +
        '  // Written BEFORE the spawn so a token line printed immediately is inside\n' +
        '  // the window; a missing/unreadable anchor makes currentRunAuthUrl() answer\n' +
        '  // null instead of guessing from an older run\'s lines.\n' +
        '  try { FS.writeFileSync(WEB_LOG_OFFSET, JSON.stringify({ base: webLogBase, started: webStartedAt() || Date.now() })); } catch (e) {}\n' +
        '  const args = [entry, \'web\', \'--port\', String(PORT)];\n' +
        '  if (versionGte(ver, DSH_NO_OPEN_MIN)) args.push(\'--no-open\');\n' +
        '  else log(\'dsh \' + (ver || \'unknown\') + \' predates --no-open (\' + DSH_NO_OPEN_MIN + \'), launching without it\');\n' +
        '  // Optional --trusted-host for /api browser-trust fence: when dsh web is\n' +
        '  // reached through a reverse proxy (nginx) the Host header is the public\n' +
        '  // hostname, which the fence would otherwise reject with 403. Comma-\n' +
        '  // separated list accepted (e.g. "dsh.example.com,10.0.0.5:8080").\n' +
        '  const trustedHost = process.env.DSH_DAEMON_TRUSTED_HOST || ' + j(u.trustedHost || '') + ';\n' +
        '  if (trustedHost) {\n' +
        '    String(trustedHost).split(\',\').map(function (h) { return h.trim(); }).filter(Boolean).forEach(function (h) { args.push(\'--trusted-host\', h); });\n' +
        '    log(\'dsh web trusted-host(s): \' + trustedHost);\n' +
        '  }\n' +
        '  // Prepend the node directory to PATH: launchd/systemd give this\n' +
        '  // process a minimal PATH, and the web process (plus the plugins\n' +
        '  // running inside it) must be able to resolve `node`.\n' +
        '  const env = Object.assign({}, process.env, { DSH_HOME: DSH_HOME, PATH: PATH.dirname(process.execPath) + PATH.delimiter + (process.env.PATH || \'\') });\n' +
        '  // cwd is passed explicitly to both launches below; make sure it exists\n' +
        '  // first, otherwise the spawn itself fails with ENOENT.\n' +
        '  try { FS.mkdirSync(WEB_CWD, { recursive: true }); } catch (e) {}\n' +
        '  if (process.platform === \'win32\') {\n' +
        '    // Give dsh web a HIDDEN console (STARTF_USESHOWWINDOW + SW_HIDE,\n' +
        '    // dwCreationFlags stays 0) via Start-Process -WindowStyle Hidden —\n' +
        '    // NOT CREATE_NO_WINDOW (windowsHide): a hidden console lets dsh web\'s\n' +
        '    // own console children inherit it, while a console-less dsh web makes\n' +
        '    // every child allocate a new visible console, and CREATE_NO_WINDOW on\n' +
        '    // restricted-token sandbox children kills them with 0xC0000142\n' +
        '    // (deepseek-harness discussions #1564 / #810).\n' +
        '    // Start-Process CANNOT redirect this child\'s stdout: its\n' +
        '    // -RedirectStandardOutput is an anonymous pipe pumped by PowerShell,\n' +
        '    // and the wrapper exits as soon as Start-Process returns, so every\n' +
        '    // later write is dropped — that is why the launch-token line (printed\n' +
        '    // after the plugin loader settles) never reached dsh-web.log and\n' +
        '    // Windows `status` said "not captured yet" forever. The launcher\n' +
        '    // below owns a REAL file handle instead (see webLauncherSource()).\n' +
        '    let launcherOk = true;\n' +
        '    try {\n' +
        '      FS.writeFileSync(WEB_LAUNCHER, webLauncherSource({ node: process.execPath, args: args, log: WEB_LOG, pid: WEB_PID, cwd: WEB_CWD }));\n' +
        '    } catch (e) { launcherOk = false; log(\'cannot write the web launcher (\' + WEB_LAUNCHER + \'): \' + e.message); }\n' +
        '    if (!launcherOk) return false;\n' +
        '    // A BARE file name, not a path: Start-Process joins -ArgumentList with\n' +
        '    // spaces and does NOT re-quote in Windows PowerShell 5.1, so any path\n' +
        '    // containing a space would be split into two arguments. node resolves\n' +
        '    // the name against the wrapper cwd below (the daemon state dir).\n' +
        '    const ps = \'Start-Process -FilePath \' + psq(process.execPath) + \' -ArgumentList \' + psq(PATH.basename(WEB_LAUNCHER)) + \' -WindowStyle Hidden\';\n' +
        '    // The wrapper runs powershell.exe -> Start-Process. IMPORTANT: no\n' +
        '    // detached:true here — on Windows Node maps it to DETACHED_PROCESS,\n' +
        '    // which makes the Start-Process command hang (no PID file, child\n' +
        '    // never starts; verified empirically). Start-Process children are\n' +
        '    // independent processes anyway, so the short-lived wrapper needs no\n' +
        '    // detachment. windowsHide (CREATE_NO_WINDOW) is fine for the wrapper\n' +
        '    // itself — normal token, short-lived.\n' +
        '    // The launcher\'s own cwd is the state dir (so the bare name resolves);\n' +
        '    // it sets dsh web\'s cwd explicitly (WEB_CWD) in its spawn options.\n' +
        '    const launcherDir = PATH.dirname(WEB_LAUNCHER);\n' +
        '    // stderr is captured, not ignored: when Start-Process itself fails the\n' +
        '    // launcher never runs, so its diagnostics are the only evidence. They\n' +
        '    // belong in watchdog.log (this is a daemon error, not dsh web output).\n' +
        '    const wrapper = CP.spawn(\'powershell.exe\', [\'-NoProfile\', \'-NonInteractive\', \'-Command\', ps], { cwd: launcherDir, stdio: [\'ignore\', \'ignore\', \'pipe\'], env: env, windowsHide: true });\n' +
        '    let wrapperErr = \'\';\n' +
        '    wrapper.stderr.on(\'data\', function (b) { wrapperErr = (wrapperErr + String(b)).slice(-4000); });\n' +
        '    wrapper.on(\'close\', function () { if (wrapperErr.trim()) log(\'Start-Process wrapper: \' + wrapperErr.trim()); });\n' +
        '    wrapper.on(\'error\', function (err) { log(\'spawn dsh web (via Start-Process) failed: \' + err.message + \' (details: \' + logsHint() + \')\'); });\n' +
        '    wrapper.unref();\n' +
        '    // The LAUNCHER writes WEB_PID once the child is really spawned; poll.\n' +
        '    const t0 = Date.now();\n' +
        '    (function waitPid() {\n' +
        '      const pid = readPid(WEB_PID);\n' +
        '      if (pid) { log(\'launched dsh web (PID \' + pid + \'): \' + process.execPath + \' \' + args.join(\' \')); return; }\n' +
        '      if (Date.now() - t0 > 10000) { log(\'launched dsh web via the win32 launcher (PID not reported within 10s)\'); return; }\n' +
        '      setTimeout(waitPid, 250);\n' +
        '    })();\n' +
        '  } else {\n' +
        '    const child = CP.spawn(process.execPath, args, { cwd: WEB_CWD, detached: true, stdio: fd >= 0 ? [\'ignore\', fd, fd] : \'ignore\', env: env, windowsHide: true });\n' +
        '    child.on(\'error\', function (err) { log(\'spawn dsh web failed: \' + err.message + \' (details: \' + logsHint() + \')\'); });\n' +
        '    if (child.pid) { try { FS.writeFileSync(WEB_PID, String(child.pid)); } catch (e) {} }\n' +
        '    child.unref();\n' +
        '    log(\'launched dsh web (PID \' + child.pid + \'): \' + process.execPath + \' \' + args.join(\' \'));\n' +
        '  }\n' +
        '  // Keep the chain promise: the one-shot CLI modes (`--restart`,\n' +
        '  // `--start`, `--restart-pending`) await it before process.exit(), which\n' +
        '  // would otherwise drop the pending poll timers — that is exactly how\n' +
        '  // .web-auth-url stayed pinned to a dead token after every CLI restart.\n' +
        '  lastWebSeed = seedWebAuth(ver, webLogBase);\n' +
        '  return true;\n' +
        '}\n' +
        '// ---- web auth token bootstrap ----------------------------------------\n' +
        '// Resolves { url: string|null } and NEVER rejects, so callers may await it.\n' +
        '// One chain per dsh web generation: a repeated call returns the same\n' +
        '// promise (an in-generation self-heal reuses the running chain) while a\n' +
        '// new launch (webAuthRun++) supersedes the old one.\n' +
        'function seedWebAuth(ver, base) {\n' +
        '  if (webSeedInFlight && webSeedRun === webAuthRun) return webSeedInFlight;\n' +
        '  // Old dsh (no token auth) keeps the current behaviour: never open a\n' +
        '  // browser. The URL-line probe is authoritative; the version gate only\n' +
        '  // skips the poll when we KNOW the installed dsh predates token auth.\n' +
        '  if (ver !== null && !dshTokenAuthSupported(ver)) return Promise.resolve({ url: null });\n' +
        '  // The promise exists before the first (synchronous) poll tick: a tick that\n' +
        '  // already finds the line would otherwise finish a chain that is not yet\n' +
        '  // assigned, leaving a settled promise behind as the guard.\n' +
        '  let resolveChain = null;\n' +
        '  const chain = new Promise(function (r) { resolveChain = r; });\n' +
        '  const run = webAuthRun;\n' +
        '  let settled = false;\n' +
        '  webSeedInFlight = chain;\n' +
        '  webSeedRun = run;\n' +
        '  webAuthPollActive = true;\n' +
        '  function finish(url) {\n' +
        '    if (settled) return;\n' +
        '    settled = true;\n' +
        '    // Only the owning chain may clear the shared guard: a superseded chain\n' +
        '    // must not unlock (or steal) the guard a newer launch installed.\n' +
        '    if (webSeedInFlight === chain) { webSeedInFlight = null; webSeedRun = -1; webAuthPollActive = false; }\n' +
        '    resolveChain({ url: url });\n' +
        '  }\n' +
        '  // Any failure in the bootstrap must only log — it must never break the\n' +
        '  // watchdog main loop. The synchronous part is guarded here and the async\n' +
        '  // timer callbacks inside poll() are guarded there: an unexpected throw\n' +
        '  // must not leave webAuthPollActive stuck (that would block every later\n' +
        '  // launch from seeding auth). The poll chain is self-terminating (at most\n' +
        '  // one pending timer per round; stops after found / timeout / error).\n' +
        '  try {\n' +
        '    // Reverse insurance: a new dsh whose token line is slow to appear must\n' +
        '    // be WAITED FOR, never dismissed as "no token" (treating a probe failure\n' +
        '    // as old dsh would silently skip the auth). Fast poll first, then a slow\n' +
        '    // retry phase; only after both does the poll give up (next launch retries).\n' +
        '    const fastDeadline = Date.now() + WEB_TOKEN_FAST_MS;\n' +
        '    const slowDeadline = Date.now() + WEB_TOKEN_FAST_MS + WEB_TOKEN_SLOW_MS;\n' +
        '    // The token line is printed once dsh web is listening, so a slow\n' +
        '    // boot delays it past the fixed window. While the process we just\n' +
        '    // launched is still inside its startup grace, keep waiting (the\n' +
        '    // grace, not this window, decides how long a boot may take).\n' +
        '    let slowWindowExtended = false;\n' +
        '    (function poll() {\n' +
        '      try {\n' +
        '        // This chain serves one dsh web generation: once a newer launch has\n' +
        '        // started, any URL still findable in the log belongs to a dead\n' +
        '        // process (see the generation bump in doLaunch).\n' +
        '        if (webAuthRun !== run) { finish(null); return; }\n' +
        '        const url = lastTokenUrlSince(base);\n' +
        '        if (url) {\n' +
        '          // The file is always refreshed so `status` stays accurate and\n' +
        '          // manual access always has the current URL. Opening the browser is\n' +
        '          // gated by BOTH throttles: the URL is unchanged since the last\n' +
        '          // launch (same), or a browser was already opened for THIS web\n' +
        '          // generation (.web-auth-opened == WEB_STARTED). The generation\n' +
        '          // check is what suppresses a second tab after an in-generation\n' +
        '          // re-seed (self-heal) — URL equality alone cannot see that, and\n' +
        '          // across a restart the launch token is always new.\n' +
        '          let same = false;\n' +
        '          try { same = FS.readFileSync(WEB_AUTH_URL_FILE, \'utf8\').trim() === url; } catch (e) { same = false; }\n' +
        '          try { FS.writeFileSync(WEB_AUTH_URL_FILE, url + \'\\n\', { mode: 0o600 }); } catch (e) {}\n' +
        '          log(\'web auth token: \' + url);\n' +
        '          if (!OPEN_BROWSER) log(\'browser open disabled (DSH_DAEMON_OPEN_BROWSER=0) — open manually: \' + url);\n' +
        '          else if (same || browserOpenedThisRun()) log(\'token unchanged / already opened for this web generation — skipping browser\');\n' +
        '          else if (process.env.SSH_CONNECTION || process.env.SSH_TTY) log(\'SSH session detected — not opening browser; open manually: \' + url);\n' +
        '          else { markBrowserOpened(); openBrowser(url); }\n' +
        '          finish(url);\n' +
        '          return;\n' +
        '        }\n' +
        '        const now = Date.now();\n' +
        '        // A process that is already gone cannot print anything: stop waiting\n' +
        '        // for it once the fast window is over (the health path reports why).\n' +
        '        if (now >= fastDeadline) {\n' +
        '          const wpid = readPid(WEB_PID);\n' +
        '          if (!(wpid && alive(wpid))) { log(\'dsh web is gone before printing its auth token line\'); finish(null); return; }\n' +
        '        }\n' +
        '        if (now >= slowDeadline && webStarting()) {\n' +
        '          if (!slowWindowExtended) {\n' +
        '            slowWindowExtended = true;\n' +
        '            log(\'web auth token line still pending after \' + Math.round((WEB_TOKEN_FAST_MS + WEB_TOKEN_SLOW_MS) / 1000) + \'s — dsh web is still starting, waiting up to the startup grace\');\n' +
        '          }\n' +
        '          setTimeout(poll, WEB_TOKEN_SLOW_STEP_MS);\n' +
        '          return;\n' +
        '        }\n' +
        '        if (now >= slowDeadline) {\n' +
        '          // Clear the stale URL: a previous run\'s token died with its process,\n' +
        '          // so leaving it would make `status` advertise a dead URL. A URL that\n' +
        '          // was already written during THIS generation is kept — an\n' +
        '          // in-generation self-heal whose scan window missed the line must not\n' +
        '          // destroy a good URL.\n' +
        '          let writtenThisRun = false;\n' +
        '          try {\n' +
        '            const genStarted = webStartedAt();\n' +
        '            writtenThisRun = !!(genStarted && FS.statSync(WEB_AUTH_URL_FILE).mtimeMs >= genStarted);\n' +
        '          } catch (e) { writtenThisRun = false; }\n' +
        '          if (!writtenThisRun) { try { FS.unlinkSync(WEB_AUTH_URL_FILE); } catch (e) {} }\n' +
        '          log(\'no web auth token line within \' + Math.round((WEB_TOKEN_FAST_MS + WEB_TOKEN_SLOW_MS) / 1000) + \'s (dsh \' + (ver || \'unknown\') + \'); next launch will retry\');\n' +
        '          finish(null);\n' +
        '          return;\n' +
        '        }\n' +
        '        setTimeout(poll, now >= fastDeadline ? WEB_TOKEN_SLOW_STEP_MS : WEB_TOKEN_FAST_STEP_MS);\n' +
        '      } catch (e) {\n' +
        '        log(\'web auth poll error: \' + (e && e.message));\n' +
        '        finish(null);\n' +
        '      }\n' +
        '    })();\n' +
        '  } catch (e) {\n' +
        '    log(\'web auth bootstrap error: \' + (e && e.message));\n' +
        '    finish(null);\n' +
        '  }\n' +
        '  return chain;\n' +
        '}\n' +
        '// Await the seed chain the last launch started, but NEVER longer than\n' +
        '// capMs: the race does not cancel the chain (the resident watchdog keeps\n' +
        '// polling and fills the URL in on a later tick), and a one-shot CLI that\n' +
        '// exits simply drops its timers. Resolves { url: string|null } and never\n' +
        '// rejects. Default cap = AUTH_WAIT_MS (DSH_DAEMON_AUTH_WAIT, sec).\n' +
        'function awaitWebSeed(capMs) {\n' +
        '  const none = { url: null };\n' +
        '  if (!lastWebSeed) return Promise.resolve(none);\n' +
        '  const cap = (typeof capMs === \'number\' && capMs > 0) ? capMs : AUTH_WAIT_MS;\n' +
        '  return Promise.race([\n' +
        '    lastWebSeed,\n' +
        '    sleep(cap).then(function () { return none; }),\n' +
        '  ]).catch(function () { return none; });\n' +
        '}\n' +
        '// ---- which token belongs to the RUNNING dsh web process? -------------\n' +
        '// The last `dsh web: …?token=…` line of the log slice that starts at\n' +
        '// `base` (= one dsh web generation), or null.\n' +
        '//\n' +
        '// Anchor rules (shared with the plugin-side twin in lib/index.js\n' +
        '// doStatus() — keep them in sync):\n' +
        '//   * POSIX appends to dsh-web.log across restarts, so only bytes at or\n' +
        '//     after the launch anchor belong to the running process. An older\n' +
        '//     run\'s token died with its process and must never be reported as\n' +
        '//     current.\n' +
        '//   * win32 recreates the log per run (launch rotates it, the launcher\n' +
        '//     opens it append-only), so a size BELOW the anchor means the file\n' +
        '//     was recreated by someone else: the whole file is this run (0).\n' +
        '//   * The LAST matching line of the slice wins (a mid-run re-exec, if it\n' +
        '//     ever happens, mints a newer token than the one before it).\n' +
        '//\n' +
        '// Bounded: the scan walks BACKWARDS from EOF in WEB_AUTH_SCAN_CHUNK_BYTES\n' +
        '// chunks, so it holds one chunk at a time and normally reads exactly one\n' +
        '// (the token line is printed once, around startup). Boundary: it stops\n' +
        '// after WEB_AUTH_SCAN_MAX_BYTES, so a token line buried deeper than that\n' +
        '// in an enormous generation segment counts as "not captured" — the\n' +
        '// forward seed poll catches the line when it is printed, a cached hit\n' +
        '// keeps the answer stable afterwards, and the 30-day cookie makes a\n' +
        '// missed URL recoverable with one `dsh-daemon restart`.\n' +
        'function lastTokenUrlSince(base) {\n' +
        '  let st = null;\n' +
        '  try { st = FS.statSync(WEB_LOG); } catch (e) { return null; }\n' +
        '  const start = st.size < base ? 0 : base; // win32 truncation -> whole file\n' +
        '  if (st.size <= start) return null;\n' +
        '  let cursor = st.size;\n' +
        '  let carry = \'\';       // partial line whose head lives in the next chunk left\n' +
        '  let scanned = 0;\n' +
        '  let fd = -1;\n' +
        '  try {\n' +
        '    fd = FS.openSync(WEB_LOG, \'r\');\n' +
        '    while (cursor > start && scanned < WEB_AUTH_SCAN_MAX_BYTES) {\n' +
        '      const len = Math.min(WEB_AUTH_SCAN_CHUNK_BYTES, cursor - start, WEB_AUTH_SCAN_MAX_BYTES - scanned);\n' +
        '      cursor -= len;\n' +
        '      scanned += len;\n' +
        '      const buf = Buffer.alloc(len);\n' +
        '      FS.readSync(fd, buf, 0, len, cursor);\n' +
        '      const lines = (buf.toString(\'utf8\') + carry).split(\'\\n\');\n' +
        '      // lines[0] is the fragment whose head belongs to an earlier chunk;\n' +
        '      // it becomes the carry prefix of the next (leftward) iteration.\n' +
        '      const firstWhole = cursor > start ? 1 : 0;\n' +
        '      carry = firstWhole ? lines[0] : \'\';\n' +
        '      for (let i = lines.length - 1; i >= firstWhole; i--) {\n' +
        '        const url = extractTokenUrl(lines[i], PORT);\n' +
        '        if (url) return url;\n' +
        '      }\n' +
        '    }\n' +
        '    return null;\n' +
        '  } catch (e) {\n' +
        '    return null;\n' +
        '  } finally {\n' +
        '    // Always close the fd, even if readSync throws.\n' +
        '    if (fd >= 0) { try { FS.closeSync(fd); } catch (e2) {} }\n' +
        '  }\n' +
        '}\n' +
        '// base of the current generation\'s log slice, or null when the anchor is\n' +
        '// missing/unreadable — or belongs to a DIFFERENT generation than the one\n' +
        '// WEB_STARTED names. That last test is a safety net: any future path that\n' +
        '// resets WEB_STARTED without rewriting the anchor would otherwise make us\n' +
        '// report the previous process\'s dead token as current. Never fall back to\n' +
        '// the whole log: an older run\'s token is not ours to report.\n' +
        'function runLogBase() {\n' +
        '  try {\n' +
        '    const meta = JSON.parse(FS.readFileSync(WEB_LOG_OFFSET, \'utf8\'));\n' +
        '    if (!meta || typeof meta.base !== \'number\' || meta.base < 0) return null;\n' +
        '    // The anchor and WEB_STARTED must describe the same generation. When\n' +
        '    // .dsh-web.started is gone (e.g. `dsh-daemon stop`) webStartedAt() is 0\n' +
        '    // and no anchor can legitimately match it.\n' +
        '    if (typeof meta.started !== \'number\' || meta.started !== webStartedAt()) return null;\n' +
        '    return meta.base;\n' +
        '  } catch (e) { /* no anchor yet */ }\n' +
        '  return null;\n' +
        '}\n' +
        '// Auth URL that belongs to the CURRENT dsh web generation, or null.\n' +
        '// Memoized per ANCHOR (webAuthRun + base): one token line is minted per\n' +
        '// process, so a hit is stable — while an EXTERNAL generation change (an\n' +
        '// adopted dsh web resets the anchor without bumping webAuthRun) must\n' +
        '// invalidate the hit. A miss is remembered too, but only for a short\n' +
        '// window: a generation can print its line after the first scan (the seed\n' +
        '// poll catches it then), and re-scanning up to 8MB on every health tick is\n' +
        '// what the miss cache exists to prevent.\n' +
        'function currentRunAuthUrl() {\n' +
        '  const base = runLogBase();\n' +
        '  if (base === null) return null;\n' +
        '  const key = webAuthRun + \':\' + base;\n' +
        '  if (webAuthUrlCache.key === key) {\n' +
        '    if (webAuthUrlCache.url) return webAuthUrlCache.url;\n' +
        '    if (Date.now() < webAuthUrlCache.missingUntil) return null;\n' +
        '  }\n' +
        '  const url = lastTokenUrlSince(base);\n' +
        '  webAuthUrlCache = url\n' +
        '    ? { key: key, url: url, missingUntil: 0 }\n' +
        '    : { key: key, url: null, missingUntil: Date.now() + WEB_AUTH_MISS_CACHE_MS };\n' +
        '  return url;\n' +
        '}\n' +
        '// Adopting a listener that WE did not launch starts a NEW generation: the\n' +
        '// adopted process writes its stdout wherever it was started (a manual\n' +
        '// `dsh web` prints the token to its terminal, not to dsh-web.log), so every\n' +
        '// token line already in the log belongs to a DEAD process. Reset the run\n' +
        '// anchor (WEB_STARTED + .dsh-web.logoffset with base = current log size) so\n' +
        '// currentRunAuthUrl() scans an empty window and answers "not captured yet"\n' +
        '// instead of reporting the previous generation\'s token as valid — and\n' +
        '// supersede any seed chain from that dead generation, which would otherwise\n' +
        '// still find the old token, write it back and open the browser with it.\n' +
        'function startAdoptedGeneration() {\n' +
        '  const now = Date.now();\n' +
        '  try { FS.writeFileSync(WEB_STARTED, String(now)); } catch (e) {}\n' +
        '  try {\n' +
        '    let size = 0;\n' +
        '    try { size = FS.statSync(WEB_LOG).size; } catch (e) { size = 0; }\n' +
        '    FS.writeFileSync(WEB_LOG_OFFSET, JSON.stringify({ base: size, started: now }));\n' +
        '  } catch (e) {}\n' +
        '  // The recorded URL belonged to the process we just replaced, and the new\n' +
        '  // one has not told us anything yet (its token went to its own terminal):\n' +
        '  // drop it so status answers "not captured yet" instead of either\n' +
        '  // advertising a dead token or calling a healthy server stale.\n' +
        '  try { FS.unlinkSync(WEB_AUTH_URL_FILE); } catch (e) {}\n' +
        '  webAuthRun++;\n' +
        '  webAuthPollActive = false;\n' +
        '  log(\'adopted dsh web treated as a NEW generation: its auth URL is unknown here (the token went to the terminal that started it) — run dsh-daemon restart to capture it; this listener also gets a fresh \' + Math.round(STARTUP_GRACE_MS / 1000) + \'s startup grace, so health failures are not counted against it until then\');\n' +
        '}\n' +
        '// Browser-open throttle per generation (see WEB_AUTH_OPENED_FILE).\n' +
        'function browserOpenedThisRun() {\n' +
        '  const started = webStartedAt();\n' +
        '  if (!started) return false;\n' +
        '  try { return FS.readFileSync(WEB_AUTH_OPENED_FILE, \'utf8\').trim() === String(started); } catch (e) { return false; }\n' +
        '}\n' +
        'function markBrowserOpened() {\n' +
        '  try { FS.writeFileSync(WEB_AUTH_OPENED_FILE, String(webStartedAt() || \'\') + \'\\n\'); } catch (e) {}\n' +
        '}\n' +
        '// ---- auth URL self-heal on the healthy tick --------------------------\n' +
        '// The resident watchdog is often not the process that launched the running\n' +
        '// dsh web (a one-shot CLI restart, an update waiter, a manual dsh web), so\n' +
        '// it has to re-check the recorded URL against the current run on every\n' +
        '// healthy tick. Fire-and-forget by design: the tick must never wait for a\n' +
        '// seed chain, and a single in-flight ensure coalesces overlapping ticks.\n' +
        'function ensureWebAuth() {\n' +
        '  if (webEnsureInFlight) return webEnsureInFlight;\n' +
        '  const work = (async function () {\n' +
        '    try {\n' +
        '      // Nothing to seed until this run has printed its token line.\n' +
        '      const cur = currentRunAuthUrl();\n' +
        '      if (!cur) return;\n' +
        '      let recorded = null;\n' +
        '      try { recorded = FS.readFileSync(WEB_AUTH_URL_FILE, \'utf8\').trim() || null; } catch (e) { recorded = null; }\n' +
        '      if (recorded === cur) {\n' +
        '        // Content is right; only the mtime rule can still want a refresh (a\n' +
        '        // URL written before this process started belongs to an older\n' +
        '        // generation even when it happens to match).\n' +
        '        const genStarted = webStartedAt();\n' +
        '        let mtimeMs = 0;\n' +
        '        try { mtimeMs = FS.statSync(WEB_AUTH_URL_FILE).mtimeMs; } catch (e) { mtimeMs = 0; }\n' +
        '        if (!(genStarted && mtimeMs && mtimeMs < genStarted)) return;\n' +
        '      }\n' +
        '      if (webAuthPollActive) return; // a chain is already covering this generation\n' +
        '      // At most ONE self-heal seed per generation: a seed that cannot find\n' +
        '      // the line (and unlinks nothing this time) must not be retried on\n' +
        '      // every tick — that would re-open the "seed times out, tick re-seeds"\n' +
        '      // loop. The next launch resets the key.\n' +
        '      const gen = String(webStartedAt() || \'\');\n' +
        '      if (gen && webEnsureGeneration === gen) return;\n' +
        '      const base = runLogBase();\n' +
        '      if (base === null) return;     // no anchor: never guess from an older run\n' +
        '      if (gen) webEnsureGeneration = gen;\n' +
        '      log(\'web auth URL out of date (\' + (recorded ? \'recorded token is not from the running process\' : \'not recorded for the running process\') + \') — re-seeding\');\n' +
        '      lastWebSeed = seedWebAuth(dshVersion(), base);\n' +
        '      // Release the per-generation quota when that seed comes back EMPTY, so a\n' +
        '      // later tick can retry (a real failure costs >=90s of polling, i.e. it is\n' +
        '      // its own back-off — this cannot thrash). A successful seed leaves the\n' +
        '      // quota spent, which is what stops re-seeding a generation whose line was\n' +
        '      // already captured.\n' +
        '      const usedGen = gen;\n' +
        '      lastWebSeed.then(function (r) {\n' +
        '        if (r && r.url) return;\n' +
        '        if (webEnsureGeneration === usedGen) webEnsureGeneration = null;\n' +
        '      }, function () {\n' +
        '        if (webEnsureGeneration === usedGen) webEnsureGeneration = null;\n' +
        '      });\n' +
        '    } catch (e) {\n' +
        '      log(\'web auth self-heal failed: \' + (e && e.message));\n' +
        '    }\n' +
        '  })();\n' +
        '  webEnsureInFlight = work;\n' +
        '  const clear = function () { if (webEnsureInFlight === work) webEnsureInFlight = null; };\n' +
        '  work.then(clear, clear);\n' +
        '  return work;\n' +
        '}\n' +
        'function openBrowser(url) {\n' +
        '  try {\n' +
        '    if (process.platform === \'win32\') {\n' +
        '      // Start-Process with a URL opens the default browser (hidden console).\n' +
        '      // NOT detached: on Windows Node maps detached to DETACHED_PROCESS,\n' +
        '      // which hangs Start-Process (same empirical finding as the web\n' +
        '      // launch wrapper — see launch() and version-gate.test.js). unref()\n' +
        '      // keeps the short-lived powershell out of the event loop.\n' +
        '      const cmd = \'Start-Process \' + psq(url);\n' +
        '      const c = CP.spawn(\'powershell.exe\', [\'-NoProfile\', \'-NonInteractive\', \'-Command\', cmd], { stdio: \'ignore\', windowsHide: true });\n' +
        '      c.on(\'error\', function (e) { log(\'open browser failed: \' + e.message); });\n' +
        '      c.unref();\n' +
        '      log(\'opening browser: \' + url);\n' +
        '      return;\n' +
        '    }\n' +
        '    // POSIX: detached is fine and desirable (own process group, survives\n' +
        '    // a watchdog exit; `open`/`xdg-open` return right after handing the\n' +
        '    // URL to the desktop).\n' +
        '    const opener = process.platform === \'darwin\' ? \'open\' : \'xdg-open\';\n' +
        '    const c = CP.spawn(opener, [url], { detached: true, stdio: \'ignore\', windowsHide: true });\n' +
        '    c.on(\'error\', function (e) { log(\'open browser failed (\' + opener + \'): \' + e.message); });\n' +
        '    c.on(\'exit\', function (code) { if (code !== 0) log(\'open browser exited \' + code + \' (no GUI?) — access manually: \' + url); });\n' +
        '    c.unref();\n' +
        '    log(\'opening browser: \' + url);\n' +
        '  } catch (e) { log(\'open browser error: \' + (e && e.message)); }\n' +
        '}\n' +
        '// Lock payload is "<epoch-ms>:<pid>" so a crashed owner is detectable\n' +
        '// IMMEDIATELY instead of waiting out the 120s TTL (the 126s outage this\n' +
        '// daemon once measured). Older locks held only the timestamp; those keep\n' +
        '// the conservative TTL behaviour because their owner is unknown.\n' +
        'function readRestartLock() {\n' +
        '  try { return String(FS.readFileSync(RESTART_LOCK, \'utf8\')).trim(); } catch (e) { return null; }\n' +
        '}\n' +
        'function restartLockFresh() {\n' +
        '  const raw = readRestartLock();\n' +
        '  if (!raw) return false;\n' +
        '  const t = Number(raw.split(\':\')[0]);\n' +
        '  return !isNaN(t) && t > 0 && Date.now() - t < RESTART_LOCK_TTL_MS;\n' +
        '}\n' +
        'function restartLockOwnerPid() {\n' +
        '  const raw = readRestartLock();\n' +
        '  if (!raw) return 0;\n' +
        '  const i = raw.indexOf(\':\');\n' +
        '  return i > 0 ? (Number(raw.slice(i + 1)) || 0) : 0;\n' +
        '}\n' +
        '// Fresh AND (owner unknown or still alive). A lock left by a process that\n' +
        '// was killed mid-restart must not block the request-file fallback.\n' +
        'function restartLockHeld() {\n' +
        '  if (!restartLockFresh()) return false;\n' +
        '  const pid = restartLockOwnerPid();\n' +
        '  return !(pid > 0) || alive(pid);\n' +
        '}\n' +
        '// Exclusive claim, shared by the CLI/fast path, the update waiter and the\n' +
        '// request-file consumer. Exactly one owner; a stale or dead-owner lock is\n' +
        '// reclaimed.\n' +
        'function acquireRestartLock() {\n' +
        '  const ts = String(Date.now()) + \':\' + String(process.pid);\n' +
        '  for (let attempt = 0; attempt < 2; attempt++) {\n' +
        '    try { FS.writeFileSync(RESTART_LOCK, ts, { flag: \'wx\' }); return true; }\n' +
        '    catch (e) {\n' +
        '      if (!e || e.code !== \'EEXIST\') return false;\n' +
        '      if (restartLockHeld()) return false;\n' +
        '      try { FS.unlinkSync(RESTART_LOCK); } catch (e2) {}\n' +
        '    }\n' +
        '  }\n' +
        '  return false;\n' +
        '}\n' +
        'function releaseRestartLock() { try { FS.unlinkSync(RESTART_LOCK); } catch (e) {} }\n' +
        'function readRestartRequest() {\n' +
        '  try {\n' +
        '    const j = JSON.parse(FS.readFileSync(RESTART_REQUEST, \'utf8\'));\n' +
        '    return { ts: Number(j.at || j.ts) || 0, nonce: j.nonce ? String(j.nonce) : \'\',\n' +
        '      port: Number(j.port) || 0, source: String(j.source || \'unknown\') };\n' +
        '  } catch (e) { return null; }\n' +
        '}\n' +
        'function clearRestartRequest() { try { FS.unlinkSync(RESTART_REQUEST); } catch (e) {} }\n' +
        '// Delete only OUR request: a newer press while this restart runs owns the\n' +
        '// file and must survive for the next tick.\n' +
        'function clearRestartRequestIf(nonce) {\n' +
        '  if (!nonce) return;\n' +
        '  try {\n' +
        '    const j = JSON.parse(FS.readFileSync(RESTART_REQUEST, \'utf8\'));\n' +
        '    if (String(j.nonce || \'\') === String(nonce)) clearRestartRequest();\n' +
        '  } catch (e) {}\n' +
        '}\n' +
        'function validRestartNonce(nonce) { return /^[A-Za-z0-9_-]{1,64}$/.test(String(nonce || \'\')); }\n' +
        '// Atomic claim: rename is the only cross-process winner election (tickBusy\n' +
        '// serializes a single process, not two generations of the watchdog). The\n' +
        '// file is consumed BEFORE the restart runs, so a crash mid-restart can\n' +
        '// never leave it behind and restart forever.\n' +
        'function claimRestartRequest(nonce) {\n' +
        '  if (!validRestartNonce(nonce)) { log(\'[restart] rejected an invalid request nonce\'); return null; }\n' +
        '  const before = readRestartRequest();\n' +
        '  if (!before || !nonce || String(before.nonce) !== String(nonce)) return null;\n' +
        '  const target = RESTART_REQUEST + \'.consuming.\' + String(nonce) + \'.\' + String(Date.now());\n' +
        '  try { FS.renameSync(RESTART_REQUEST, target); } catch (e) { return null; }\n' +
        '  const after = (function () { try { return JSON.parse(FS.readFileSync(target, \'utf8\')); } catch (e) { return null; } })();\n' +
        '  if (!after || String(after.nonce || \'\') !== String(nonce)) {\n' +
        '    try { FS.renameSync(target, RESTART_REQUEST); } catch (e) {}\n' +
        '    return null;\n' +
        '  }\n' +
        '  return target;\n' +
        '}\n' +
        'function cleanStaleRestartArtifacts() {\n' +
        '  try {\n' +
        '    const now = Date.now();\n' +
        '    FS.readdirSync(STATE_DIR).forEach(function (name) {\n' +
        '      if (name.indexOf(\'.daemon-restart.request.consuming.\') !== 0) return;\n' +
        '      const parts = name.split(\'.\');\n' +
        '      const ts = Number(parts[parts.length - 1]);\n' +
        '      if (Number.isFinite(ts) && now - ts > RESTART_CONSUME_TTL_MS) {\n' +
        '        try { FS.unlinkSync(PATH.join(STATE_DIR, name)); } catch (e) {}\n' +
        '      }\n' +
        '    });\n' +
        '  } catch (e) {}\n' +
        '}\n' +
        'function readRestartStatus() {\n' +
        '  try { return JSON.parse(FS.readFileSync(RESTART_STATUS, \'utf8\')); } catch (e) { return null; }\n' +
        '}\n' +
        // Shared with the plugin side: one monotonic merge + one short-lived
        // lock, inlined verbatim so both writers obey the same rules.
        restartPhaseRank.toString() + '\n' +
        restartPhaseTerminal.toString() + '\n' +
        mergeRestartStatus.toString() + '\n' +
        withRestartStatusLock.toString() + '\n' +
        '// tmp+rename: a reader must never see half a JSON document (which would\n' +
        '// look like "idle" and make the client wait for the next poll).\n' +
        'function writeRestartStatusAtomic(text) {\n' +
        '  const tmp = RESTART_STATUS + \'.tmp.\' + String(process.pid) + \'.\' + String(Date.now());\n' +
        '  FS.writeFileSync(tmp, text);\n' +
        '  try { FS.renameSync(tmp, RESTART_STATUS); }\n' +
        '  catch (e) {\n' +
        '    // Windows cannot always replace an existing file via rename.\n' +
        '    try { FS.unlinkSync(RESTART_STATUS); } catch (e2) {}\n' +
        '    FS.renameSync(tmp, RESTART_STATUS);\n' +
        '  }\n' +
        '}\n' +
        'function markRestartStatus(nonce, phase, extra) {\n' +
        '  if (!nonce) return false;\n' +
        '  // The record is re-read INSIDE the lock and merged, so an advance that\n' +
        '  // landed meanwhile (the fast path\'s spawn diagnostic, or a newer press)\n' +
        '  // is preserved instead of being overwritten by a pre-lock copy. The\n' +
        '  // merge itself enforces: other nonce -> drop, terminal phase -> absorb,\n' +
        '  // phase must move forward on requested < consumed < healthy < settled.\n' +
        '  // Returns TRUE only when the record was really written (a lost lock or a\n' +
        '  // dropped observation is false) — callers must not report success for a\n' +
        '  // write that never happened.\n' +
        '  return !!withRestartStatusLock(FS, RESTART_STATUS_LOCK, RESTART_STATUS_LOCK_WAIT_MS, function () {\n' +
        '    const cur = readRestartStatus();\n' +
        '    const next = mergeRestartStatus(cur, Object.assign({ nonce: String(nonce), phase: phase, at: new Date().toISOString(), port: PORT }, extra || {}));\n' +
        '    if (!next) return false;\n' +
        '    try { writeRestartStatusAtomic(JSON.stringify(next)); } catch (e) { return false; }\n' +
        '    return true;\n' +
        '  });\n' +
        '}\n' +
        '// `healthy` is not "usable": /health answers 200 while the plugin loader is\n' +
        '// still running. Only this generation\'s auth token line marks a settled\n' +
        '// loader (dsh prints it after the loader runs), so the status climbs\n' +
        '// healthy -> settled on it. `settledBy` records WHICH observation settled the\n' +
        '// record — \'token\' (the loader really settled) or \'timeout\' (the bounded auth\n' +
        '// wait expired with no token, so readiness is unknown). The page words the\n' +
        '// two differently instead of claiming "done" for an unverified restart.\n' +
        '// Guards: the record must still be THIS flow\'s nonce, still on the healthy\n' +
        '// rung, and still the SAME web generation — a newer key press and a self-heal\n' +
        '// relaunch each own their own record and must never be settled by a stale\n' +
        '// flow. These checks run before the lock; markRestartStatus re-validates the\n' +
        '// nonce and the terminal/forward-only rules under it, so a concurrent write\n' +
        '// in that gap can only drop this update, never let it regress the record.\n' +
        'function markRestartSettled(nonce, gen, settledBy) {\n' +
        '  if (!nonce) return false;\n' +
        '  const cur = readRestartStatus();\n' +
        '  if (!cur || !cur.nonce || String(cur.nonce) !== String(nonce)) return false;\n' +
        '  if (cur.phase !== \'healthy\') return false;\n' +
        '  const nowGen = webStartedAt() || null;\n' +
        '  if (String(nowGen || \'\') !== String(gen || \'\')) return false;\n' +
        '  if (String(cur.gen || \'\') !== String(gen || \'\')) return false;\n' +
        '  // The real write result: a dropped `settled` (lost lock / absorbed) must\n' +
        '  // not be reported as a success.\n' +
        '  return markRestartStatus(nonce, \'settled\', { gen: nowGen, settledBy: settledBy === \'timeout\' ? \'timeout\' : \'token\' }) === true;\n' +
        '}\n' +
        '// One judgeable outcome line: `dsh-daemon logs` readers grep for this.\n' +
        'function logRestartResult(trigger, ok, nonce) {\n' +
        '  log(\'[restart] \' + (ok ? \'done: healthy\' : \'failed: unhealthy\') + \' on 127.0.0.1:\' + PORT\n' +
        '    + \' (gen \' + (readPid(WEB_PID) || \'?\') + \') trigger=\' + trigger + (nonce ? \' nonce=\' + nonce : \'\'));\n' +
        '}\n' +
        '// ---- auto-update ----------------------------------------------------\n' +
        'function parseV(v) {\n' +
        '  const p = String(v || \'\').trim().split(\'.\').map(function (n) { return parseInt(n, 10) || 0; });\n' +
        '  return [p[0] || 0, p[1] || 0, p[2] || 0];\n' +
        '}\n' +
        'function sameMajor(a, b) { return parseV(a)[0] === parseV(b)[0]; }\n' +
        'function isNewer(a, b) {\n' +
        '  const A = parseV(a), B = parseV(b);\n' +
        '  return A[0] > B[0] || (A[0] === B[0] && (A[1] > B[1] || (A[1] === B[1] && A[2] > B[2])));\n' +
        '}\n' +
        'function readLocalVersion() {\n' +
        '  try { return JSON.parse(FS.readFileSync(PACKAGE_JSON, \'utf8\')).version || null; } catch (e) { return null; }\n' +
        '}\n' +
        '// Which version the RUNNING web loaded, as reported by the plugin itself.\n' +
        '// Null when the marker is absent (pre-0.1.42) or its pid is dead.\n' +
        'function readRuntimeMarker() {\n' +
        '  try { return JSON.parse(FS.readFileSync(RUNTIME_MARKER, \'utf8\')); } catch (e) { return null; }\n' +
        '}\n' +
        '// One registry attempt. Returns { ok, version, requiresDsh, error }; the\n' +
        '// failure is classified (timeout / DNS / HTTP / network) instead of being\n' +
        '// flattened into one string, so status can say what actually went wrong.\n' +
        'async function fetchManifestOnce() {\n' +
        '  const ctrl = new AbortController();\n' +
        '  const t = setTimeout(function () { ctrl.abort(); }, UPDATE_FETCH_TIMEOUT_MS);\n' +
        '  try {\n' +
        '    const res = await fetch(NPM_REGISTRY + \'/\' + PACKAGE_NAME + \'/latest\', { signal: ctrl.signal, headers: { accept: \'application/json\' } });\n' +
        '    if (!res.ok) return { ok: false, error: \'registry HTTP \' + res.status + (res.status === 404 ? \' (package not found?)\' : \'\') };\n' +
        '    const body = await res.json();\n' +
        '    if (!body || typeof body.version !== \'string\' || !body.version) return { ok: false, error: \'registry answered without a version\' };\n' +
        '    let requiresDsh = null;\n' +
        '    try {\n' +
        '      if (body.dsh && body.dsh.requires && body.dsh.requires.dsh) requiresDsh = String(body.dsh.requires.dsh);\n' +
        '    } catch (e) { requiresDsh = null; }\n' +
        '    return { ok: true, version: body.version, requiresDsh: requiresDsh };\n' +
        '  } catch (e) {\n' +
        '    const name = e && e.name ? e.name : \'\';\n' +
        '    const code = e && e.cause && e.cause.code ? e.cause.code : (e && e.code ? e.code : \'\');\n' +
        '    let why = \'network error\';\n' +
        '    if (name === \'AbortError\' || name === \'TimeoutError\') why = \'timeout after \' + Math.round(UPDATE_FETCH_TIMEOUT_MS / 1000) + \'s\';\n' +
        '    else if (code === \'ENOTFOUND\' || code === \'EAI_AGAIN\') why = \'DNS lookup failed (\' + code + \')\';\n' +
        '    else if (code === \'ECONNREFUSED\' || code === \'ECONNRESET\' || code === \'ENETUNREACH\' || code === \'ETIMEDOUT\') why = \'connection failed (\' + code + \')\';\n' +
        '    else if (code) why = \'network error (\' + code + \')\';\n' +
        '    else if (name) why = name + (e && e.message ? \': \' + e.message : \'\');\n' +
        '    return { ok: false, error: why };\n' +
        '  } finally {\n' +
        '    clearTimeout(t);\n' +
        '  }\n' +
        '}\n' +
        '// One retry after a short pause: a wake-up or a Wi-Fi handoff loses the very\n' +
        '// first connection but the second one succeeds.\n' +
        'async function fetchLatestManifest() {\n' +
        '  const first = await fetchManifestOnce();\n' +
        '  if (first.ok) return first;\n' +
        '  log(\'update check attempt 1 failed: \' + first.error + \'; retrying in \' + Math.round(UPDATE_FETCH_RETRY_MS / 1000) + \'s\');\n' +
        '  await sleep(UPDATE_FETCH_RETRY_MS);\n' +
        '  const second = await fetchManifestOnce();\n' +
        '  if (second.ok) return second;\n' +
        '  return { ok: false, error: first.error + \'; retry: \' + second.error };\n' +
        '}\n' +
        'function writeCheck(state) {\n' +
        '  try { FS.writeFileSync(UPDATE_CHECK, JSON.stringify(state)); } catch (e) {}\n' +
        '}\n' +
        'function readCheck() {\n' +
        '  try { return JSON.parse(FS.readFileSync(UPDATE_CHECK, \'utf8\')); } catch (e) { return null; }\n' +
        '}\n' +
        'function isExecutable(p) {\n' +
        '  try {\n' +
        '    if (process.platform === \'win32\') return FS.statSync(p).isFile();\n' +
        '    FS.accessSync(p, FS.constants.X_OK);\n' +
        '    return true;\n' +
        '  } catch (e) { return false; }\n' +
        '}\n' +
        'function findOnPath(name) {\n' +
        '  const dirs = String(process.env.PATH || \'\').split(PATH.delimiter);\n' +
        '  const exts = process.platform === \'win32\' ? [\'.CMD\', \'.EXE\', \'.BAT\', \'\'] : [\'\'];\n' +
        '  for (const d of dirs) {\n' +
        '    if (!d) continue;\n' +
        '    for (const ext of exts) {\n' +
        '      const p = PATH.join(d, name + ext);\n' +
        '      if (isExecutable(p)) return p;\n' +
        '    }\n' +
        '  }\n' +
        '  return \'\';\n' +
        '}\n' +
        // Shared with the plugin side (Function.prototype.toString): the
        // generated artifact must execute the same Windows rules the resolver
        // and the tests do — more than one past bug existed only here.
        pnpmExecKind.toString() + '\n' +
        pnpmSpawnSpec.toString() + '\n' +
        pnpmBinPathCore.toString() + '\n' +
        // Baked absolute path -> install-time candidates -> runtime PATH ->
        // corepack. Returns null when no package manager exists at all;
        // checkUpdate then records `no-package-manager` once instead of an
        // error every 6h tick. The DECISION (including a baked .ps1 rewrite)
        // lives in pnpmBinPathCore; this wrapper only supplies the candidates.
        'function pnpmBinPath() {\n' +
        '  const win = process.platform === \'win32\';\n' +
        '  const exe = win ? \'pnpm.cmd\' : \'pnpm\';\n' +
        '  const cands = [];\n' +
        '  const add = function (p) { if (p && cands.indexOf(p) === -1) cands.push(p); };\n' +
        '  add(PATH.join(PATH.dirname(process.execPath), exe));\n' +
        '  const home = process.env.HOME || process.env.USERPROFILE || \'\';\n' +
        '  add(\'/opt/homebrew/bin/\' + exe);\n' +
        '  if (home) { add(PATH.join(home, \'.local\', \'bin\', exe)); add(PATH.join(home, \'Library\', \'pnpm\', exe)); }\n' +
        '  add(\'/usr/local/bin/\' + exe);\n' +
        '  return pnpmBinPathCore({ win: win, pnpmBin: PNPM_BIN, psPrefix: PNPM_PS_PREFIX, candidates: cands, isExecutable: isExecutable, findOnPath: findOnPath, log: log });\n' +
        '}\n' +
        'function killChildTree(child) {\n' +
        '  if (!child || !child.pid) return;\n' +
        '  const pid = String(child.pid);\n' +
        '  try {\n' +
        '    if (process.platform === \'win32\') {\n' +
        '      CP.execFileSync(\'taskkill\', [\'/PID\', pid, \'/T\', \'/F\'], { stdio: \'ignore\', windowsHide: true });\n' +
        '    } else {\n' +
        '      // detached:true made the child a process-group leader; kill the\n' +
        '      // whole group so a spawned install helper cannot survive us.\n' +
        '      try { process.kill(-child.pid, \'SIGKILL\'); } catch (e) { try { child.kill(\'SIGKILL\'); } catch (e2) {} }\n' +
        '    }\n' +
        '  } catch (e) { try { child.kill(\'SIGKILL\'); } catch (e2) {} }\n' +
        '}\n' +
        'async function runPnpmUpdate(latest, bin) {\n' +
        '  // Pin the explicit target version: pnpm\'s minimum-release-age gate\n' +
        '  // silently skips versions younger than the configured age, which would\n' +
        '  // leave a just-published update unapplied while exiting 0.\n' +
        '  const args = [];\n' +
        '  if (bin.viaCorepack) args.push(\'pnpm\');\n' +
        '  args.push(\'update\', PACKAGE_NAME + \'@\' + latest, \'--registry\', NPM_REGISTRY);\n' +
        '  const win = process.platform === \'win32\';\n' +
        '  // One vector builder for every shape: .cmd through cmd.exe (quoted,\n' +
        '  // /d /s /c), .ps1 through powershell.exe -File, .exe/native directly.\n' +
        '  // shell is ALWAYS false — a shell would re-parse "C:\\Program Files\\…".\n' +
        '  const spec = pnpmSpawnSpec(bin, args, win);\n' +
        '  log(\'running \' + spec.file + \' \' + spec.args.join(\' \') + \' in \' + PROFILE_DIR);\n' +
        '  // launchd/systemd run with a minimal PATH; the pnpm corepack shim\n' +
        '  // resolves node via `env node`, so prepend the node (and pnpm) directory.\n' +
        '  const pathParts = [PATH.dirname(process.execPath)];\n' +
        '  const binPath = String(bin.cmd || \'\');\n' +
        '  if (binPath && (binPath.indexOf(\'/\') !== -1 || binPath.indexOf(\'\\\\\') !== -1)) pathParts.push(PATH.dirname(binPath));\n' +
        '  pathParts.push(process.env.PATH || \'\');\n' +
        '  const env = Object.assign({}, process.env, { PATH: pathParts.join(PATH.delimiter) });\n' +
        '  return await new Promise(function (resolve) {\n' +
        '    let settled = false;\n' +
        '    let timedOut = false;\n' +
        '    let timer = null;\n' +
        '    const finish = function (result) { if (settled) return; settled = true; if (timer) clearTimeout(timer); resolve(result); };\n' +
        '    const child = CP.spawn(spec.file, spec.args, { cwd: PROFILE_DIR, stdio: [\'ignore\', \'pipe\', \'pipe\'], shell: spec.shell, windowsVerbatimArguments: spec.verbatim, env: env, windowsHide: true, detached: !win });\n' +
        '    let out = \'\';\n' +
        '    let err = \'\';\n' +
        '    if (child.stdout) child.stdout.on(\'data\', function (d) { out += d.toString(); if (out.length > 4000) out = out.slice(-4000); });\n' +
        '    if (child.stderr) child.stderr.on(\'data\', function (d) { err += d.toString(); if (err.length > 4000) err = err.slice(-4000); });\n' +
        '    child.on(\'error\', function (e) { log(\'pnpm spawn failed: \' + e.message); finish({ ok: false, timedOut: false, error: \'spawn failed: \' + e.message }); });\n' +
        '    child.on(\'close\', function (code) {\n' +
        '      if (timedOut) { finish({ ok: false, timedOut: true, error: \'killed after timeout\' }); return; }\n' +
        '      if (code !== 0) log(\'pnpm exited \' + code + \': \' + (err.trim() || out.trim()).slice(0, 500));\n' +
        '      finish({ ok: code === 0, timedOut: false, error: code === 0 ? \'\' : \'exit \' + code + \': \' + (err.trim() || out.trim()).slice(0, 300) });\n' +
        '    });\n' +
        '    // A child that never exits (the Windows Notepad case) must not hold\n' +
        '    // the lock until the machine reboots: kill the tree and resolve, so\n' +
        '    // checkUpdate records an error and its finally releases the lock.\n' +
        '    timer = setTimeout(function () {\n' +
        '      timedOut = true;\n' +
        '      log(\'pnpm did not exit within \' + Math.round(UPDATE_PNPM_TIMEOUT_MS / 60000) + \'m — killing it\');\n' +
        '      killChildTree(child);\n' +
        '      setTimeout(function () { finish({ ok: false, timedOut: true, error: \'did not exit after SIGKILL\' }); }, 10000);\n' +
        '    }, UPDATE_PNPM_TIMEOUT_MS);\n' +
        '  });\n' +
        '}\n' +
        'async function activity() {\n' +
        '  try {\n' +
        '    const ctrl = new AbortController();\n' +
        '    const t = setTimeout(function () { ctrl.abort(); }, 5000);\n' +
        '    const res = await fetch(ACTIVITY_URL, { signal: ctrl.signal });\n' +
        '    clearTimeout(t);\n' +
        '    if (!res.ok) return null;\n' +
        '    const body = await res.json();\n' +
        '    return { active: (body.agentsRunning || 0) > 0 || (body.jobsRunning || 0) > 0 };\n' +
        '  } catch (e) { return null; }\n' +
        '}\n' +
        'async function quietThenRestart() {\n' +
        '  log(\'update downloaded; waiting for dsh web to be idle before restarting\');\n' +
        '  let lastBusy = Date.now();\n' +
        '  let unreachableSince = null;\n' +
        '  let quietStreak = 0;\n' +
        '  for (;;) {\n' +
        '    const a = await activity();\n' +
        '    const now = Date.now();\n' +
        '    if (a === null) {\n' +
        '      unreachableSince = unreachableSince === null ? now : unreachableSince;\n' +
        '      if (now - unreachableSince >= DEFER_MAX_MS) {\n' +
        '        log(\'activity endpoint unreachable for \' + Math.round(DEFER_MAX_MS / 1000) + \'s, restarting anyway\');\n' +
        '        break;\n' +
        '      }\n' +
        '    } else {\n' +
        '      unreachableSince = null;\n' +
        '      if (a.active) { lastBusy = now; quietStreak = 0; }\n' +
        '      else {\n' +
        '        quietStreak++;\n' +
        '        if (now - lastBusy >= QUIET_WINDOW_MS && quietStreak >= 2) {\n' +
        '          log(\'dsh web idle, restarting to apply update\');\n' +
        '          break;\n' +
        '        }\n' +
        '      }\n' +
        '    }\n' +
        '    await sleep(30000);\n' +
        '  }\n' +
        '  // Single restart sink: the update waiter takes the SAME exclusive lock as\n' +
        '  // the CLI, the fast path and the request consumer.\n' +
        '  if (!acquireRestartLock()) {\n' +
        '    log(\'[restart] update waiter: another restart is already in flight; leaving the update pending\');\n' +
        '    return;\n' +
        '  }\n' +
        '  try {\n' +
        '    await launch();\n' +
        '    // This waiter is a one-shot CLI process too: await the seed chain so the\n' +
        '    // new generation\'s URL is persisted before this process exits (the old\n' +
        '    // fixed sleep(5000) could not span the loader-settle delay; it is kept\n' +
        '    // only to let dsh web settle before the update state is rewritten).\n' +
        '    await printWebSeedResult();\n' +
        '    await sleep(5000);\n' +
        '    try { FS.unlinkSync(UPDATE_PENDING); } catch (e) {}\n' +
        '    try { FS.writeFileSync(UPDATE_CHECK, JSON.stringify({ checkedAt: new Date().toISOString(), local: readLocalVersion(), latest: readLocalVersion(), action: \'restarted\' })); } catch (e) {}\n' +
        '    log(\'dsh web restarted; update active\');\n' +
        '  } finally {\n' +
        '    releaseRestartLock();\n' +
        '  }\n' +
        '}\n' +
        // ---- update lock ------------------------------------------------------
        // Payload is `<pid>:<epoch-ms>` on ONE line. A legacy lock (only a pid)
        // is still understood; without an owner timestamp the file mtime is the
        // only age evidence. A lock left behind by SIGKILL / sleep / shutdown
        // used to block every later `update --apply` forever, because the old
        // decision was `existsSync` only.
        'function updateLockFacts() {\n' +
        '  let st = null;\n' +
        '  try { st = FS.statSync(UPDATE_LOCK); } catch (e) { return null; }\n' +
        '  let raw = \'\';\n' +
        '  try { raw = String(FS.readFileSync(UPDATE_LOCK, \'utf8\')).trim(); } catch (e) { raw = \'\'; }\n' +
        '  const parts = raw.split(\':\');\n' +
        '  const pid = Number(parts[0]);\n' +
        '  const startedAt = parts.length > 1 ? Number(parts[1]) : NaN;\n' +
        '  const mtimeMs = (st && st.mtimeMs) || 0;\n' +
        '  const hasTs = Number.isFinite(startedAt) && startedAt > 0;\n' +
        '  const ageMs = hasTs ? Math.max(0, Date.now() - startedAt) : (mtimeMs ? Math.max(0, Date.now() - mtimeMs) : null);\n' +
        '  return {\n' +
        '    raw: raw,\n' +
        '    pid: Number.isInteger(pid) && pid > 0 ? pid : 0,\n' +
        '    ageMs: ageMs,\n' +
        '  };\n' +
        '}\n' +
        // Decide whether an existing lock is genuinely held. The ladder is
        // deliberately liveness-first: a readable but dead owner is stale
        // immediately, while an ALIVE owner is never reclaimed by age alone —
        // it can be a genuinely slow `pnpm install`, and a recycled PID is
        // indistinguishable from it. Refusing is the safe side; the age is
        // recorded so the operator can see why it is locked.
        'function inspectUpdateLock() {\n' +
        '  const f = updateLockFacts();\n' +
        '  if (!f) return { held: false, gone: true, raw: null, ownerPid: 0, ageMs: null };\n' +
        '  if (f.pid > 0 && !alive(f.pid)) {\n' +
        '    return { held: false, raw: f.raw, ownerPid: f.pid, ageMs: f.ageMs, reason: \'pid \' + f.pid + \' is gone\' };\n' +
        '  }\n' +
        '  if (!(f.pid > 0)) {\n' +
        '    // No usable owner (garbage/empty). Only an old file is provably\n' +
        '    // stale: a generous TTL, because a slow pnpm install on a bad\n' +
        '    // network can outlive any short one.\n' +
        '    if (f.ageMs !== null && f.ageMs > UPDATE_LOCK_TTL_MS) {\n' +
        '      return { held: false, raw: f.raw, ownerPid: 0, ageMs: f.ageMs, reason: \'unreadable owner, age \' + Math.round(f.ageMs / 60000) + \'m\' };\n' +
        '    }\n' +
        '    return { held: true, raw: f.raw, ownerPid: 0, ageMs: f.ageMs };\n' +
        '  }\n' +
        '  return { held: true, raw: f.raw, ownerPid: f.pid, ageMs: f.ageMs };\n' +
        '}\n' +
        // Remove a lock we have just proven stale. rename() is the single-winner
        // election (a second reclaimer gets ENOENT); the content check makes
        // sure we never delete a lock another process replaced in the gap.
        'function stealUpdateLock(expectedRaw) {\n' +
        '  const trash = UPDATE_LOCK + \'.stale.\' + String(process.pid) + \'.\' + String(Date.now());\n' +
        '  try { FS.renameSync(UPDATE_LOCK, trash); } catch (e) { return false; }\n' +
        '  let raw = \'\';\n' +
        '  try { raw = String(FS.readFileSync(trash, \'utf8\')).trim(); } catch (e) { raw = \'\'; }\n' +
        '  if (raw !== expectedRaw) {\n' +
        '    // It changed under us: put the newer owner\'s content back if the\n' +
        '    // name is free, then leave it alone. Never resurrect an empty\n' +
        '    // string: that would be an unreadable lock with a fresh mtime.\n' +
        '    if (raw) { try { FS.writeFileSync(UPDATE_LOCK, raw, { flag: \'wx\' }); } catch (e) {} }\n' +
        '    try { FS.unlinkSync(trash); } catch (e) {}\n' +
        '    return false;\n' +
        '  }\n' +
        '  try { FS.unlinkSync(trash); } catch (e) {}\n' +
        '  return true;\n' +
        '}\n' +
        'function acquireUpdateLock() {\n' +
        '  const token = String(process.pid) + \':\' + String(Date.now());\n' +
        '  for (let attempt = 0; attempt < 3; attempt++) {\n' +
        '    try {\n' +
        '      FS.writeFileSync(UPDATE_LOCK, token, { flag: \'wx\' });\n' +
        '      return { ok: true, token: token };\n' +
        '    } catch (e) {\n' +
        '      if (!e || e.code !== \'EEXIST\') {\n' +
        '        // The state dir is not writable: degrade to the old unprotected\n' +
        '        // behaviour instead of turning --apply into a permanent refusal.\n' +
        '        log(\'[update] cannot write update lock (\' + ((e && e.code) || e) + \'); continuing without it\');\n' +
        '        return { ok: true, token: null };\n' +
        '      }\n' +
        '    }\n' +
        '    const verdict = inspectUpdateLock();\n' +
        '    if (verdict.gone) continue;\n' +
        '    if (verdict.held) return { ok: false, ownerPid: verdict.ownerPid, ageMs: verdict.ageMs };\n' +
        '    log(\'[update] reclaimed stale lock (\' + verdict.reason + \')\');\n' +
        '    if (!stealUpdateLock(verdict.raw)) continue;\n' +
        '  }\n' +
        '  return { ok: false, ownerPid: 0, ageMs: null };\n' +
        '}\n' +
        // Owner-checked release: only delete the lock while it still holds OUR
        // token. Another updater may have reclaimed and replaced it mid-run;
        // its lock must survive (same discipline as the restart-status lock).
        'function releaseUpdateLock(token) {\n' +
        '  if (!token) return;\n' +
        '  try {\n' +
        '    if (String(FS.readFileSync(UPDATE_LOCK, \'utf8\')).trim() !== token) return;\n' +
        '    FS.unlinkSync(UPDATE_LOCK);\n' +
        '  } catch (e) {}\n' +
        '}\n' +
        updateLockDetail.toString() + '\n' +
        'async function checkUpdate(apply, force) {\n' +
        '  const state = { checkedAt: new Date().toISOString() };\n' +
        '  const prev = readCheck();\n' +
        '  if (prev && prev.lastGoodAt) state.lastGoodAt = prev.lastGoodAt;\n' +
        '  try {\n' +
        '    if (!AUTO_UPDATE && !apply) { state.action = \'disabled\'; writeCheck(state); return; }\n' +
        '    const probe = await fetchLatestManifest();\n' +
        '    if (!probe.ok) { state.action = \'error\'; state.error = probe.error; writeCheck(state); log(\'update check failed: \' + probe.error); return; }\n' +
        '    state.lastGoodAt = new Date().toISOString();\n' +
        '    const latest = probe.version;\n' +
        '    const local = readLocalVersion();\n' +
        '    state.local = local || \'unknown\';\n' +
        '    state.latest = latest;\n' +
        '    if (!local) { state.action = \'error\'; state.error = \'cannot read \' + PACKAGE_JSON; writeCheck(state); return; }\n' +
        '    if (!isNewer(latest, local)) {\n' +
        '      state.action = \'up-to-date\';\n' +
        '      if (local === latest) { try { FS.unlinkSync(UPDATE_PENDING); } catch (e) {} }\n' +
        '      writeCheck(state);\n' +
        '      return;\n' +
        '    }\n' +
        '    if (!sameMajor(latest, local)) {\n' +
        '      state.action = \'manual-major\';\n' +
        '      writeCheck(state);\n' +
        '      log(\'new major version \' + latest + \' available (local \' + local + \'); major updates require manual dsh_daemon_update\');\n' +
        '      return;\n' +
        '    }\n' +
        '    // ---- dsh compatibility gate -------------------------------------\n' +
        '    // Policy (v0.1.29): apply automatically only when the new version\n' +
        '    // DECLARES a dsh range AND the installed dsh satisfies it. An undeclared\n' +
        '    // range or an unreadable local dsh version is a deliberate NO; a human\n' +
        '    // can still force it with `dsh-daemon update --apply`.\n' +
        '    const currentDsh = dshVersion();\n' +
        '    const compat = probe.requiresDsh ? dshRangeSatisfied(currentDsh, probe.requiresDsh) : null;\n' +
        '    state.currentDsh = currentDsh;\n' +
        '    state.requiresDsh = probe.requiresDsh || null;\n' +
        '    let why = null;\n' +
        '    if (!probe.requiresDsh) why = \'the new version declares no dsh compatibility range (dsh.requires.dsh)\';\n' +
        '    else if (compat === null) why = \'cannot read the installed dsh version (requires \' + probe.requiresDsh + \')\';\n' +
        '    else if (compat === false) why = \'requires dsh \' + probe.requiresDsh + \', installed \' + (currentDsh || \'unknown\');\n' +
        '    if (!force && compat !== true) {\n' +
        '      state.action = !probe.requiresDsh ? \'unverified-compat\' : (compat === null ? \'unknown-dsh\' : \'incompatible\');\n' +
        '      writeCheck(state);\n' +
        '      log(\'update \' + latest + \' skipped (\' + state.action + \'): \' + why + \' — not applying automatically; upgrade dsh first, or force with dsh-daemon update --apply\');\n' +
        '      return;\n' +
        '    }\n' +
        '    if (force && compat !== true) {\n' +
        '      state.forced = true;\n' +
        '      log(\'dsh compatibility not satisfied (\' + why + \') — applying anyway because this run was forced\');\n' +
        '    }\n' +
        '    if (!apply) { state.action = \'update-available\'; writeCheck(state); return; }\n' +
        '    // Reclaim a stale lock BEFORE refusing: the old existsSync-only test\n' +
        '    // made one interrupted update block every later --apply forever.\n' +
        '    const lock = acquireUpdateLock();\n' +
        '    if (!lock.ok) {\n' +
        '      state.action = \'locked\';\n' +
        '      if (lock.ownerPid) state.lockOwner = lock.ownerPid;\n' +
        '      if (typeof lock.ageMs === \'number\') state.lockAgeMs = lock.ageMs;\n' +
        '      writeCheck(state);\n' +
        '      return;\n' +
        '    }\n' +
        '    try {\n' +
        '      // No pnpm/corepack means the update cannot be applied on this host.\n' +
        '      // Record it once and stay quiet afterwards: the old code spawned a\n' +
        '      // bare `pnpm`, failed ENOENT every 6h, and then reported a bogus\n' +
        '      // "update FAILED" (issue #13, item 3). npm is deliberately NOT a\n' +
        '      // fallback (it would change profile/lockfile semantics).\n' +
        '      const pnpmBin = pnpmBinPath();\n' +
        '      if (!pnpmBin) {\n' +
        '        state.action = \'no-package-manager\';\n' +
        '        state.error = \'no pnpm or corepack found; automatic updates are disabled until a package manager is installed\';\n' +
        '        writeCheck(state);\n' +
        '        let logged = false;\n' +
        '        try { logged = FS.existsSync(NO_PM_STATE); } catch (e) {}\n' +
        '        if (!logged) {\n' +
        '          log(\'no package manager found (pnpm/corepack) — automatic updates skipped; install pnpm or run dsh_daemon_update manually\');\n' +
        '          try { FS.writeFileSync(NO_PM_STATE, new Date().toISOString()); } catch (e) {}\n' +
        '        }\n' +
        '        return;\n' +
        '      }\n' +
        '      try { FS.unlinkSync(NO_PM_STATE); } catch (e) {}\n' +
        '      log(\'updating \' + PACKAGE_NAME + \' \' + local + \' -> \' + latest + \' via pnpm\');\n' +
        '      const run = await runPnpmUpdate(latest, pnpmBin);\n' +
        '      const nowLocal = readLocalVersion();\n' +
        '      // pnpm may exit non-zero on peer-dependency warnings yet still\n' +
        '      // apply the update; the source of truth is the installed version.\n' +
        '      if (nowLocal !== latest) {\n' +
        '        state.action = \'error\';\n' +
        '        state.error = run && run.timedOut\n' +
        '          ? \'pnpm update did not exit within \' + Math.round(UPDATE_PNPM_TIMEOUT_MS / 60000) + \'m and was killed (local=\' + nowLocal + \')\'\n' +
        '          : \'pnpm update failed or version mismatch (local=\' + nowLocal + \')\' + (run && run.error ? \': \' + run.error : \'\');\n' +
        '        log(\'update FAILED: \' + state.error);\n' +
        '      } else {\n' +
        '        if (!(run && run.ok)) log(\'pnpm exited non-zero but \' + PACKAGE_NAME + \' is now \' + nowLocal + \' — treating as applied\');\n' +
        '        if (UPDATE_MODE === \'download\') {\n' +
        '          state.action = \'pending-restart\';\n' +
        '          try { FS.writeFileSync(UPDATE_PENDING, latest); } catch (e) {}\n' +
        '          log(\'update \' + local + \' -> \' + latest + \' downloaded; restart dsh web to activate\');\n' +
        '        } else {\n' +
        '          state.action = \'restart-scheduled\';\n' +
        '          writeCheck(state);\n' +
        '          log(\'scheduling idle-aware restart...\');\n' +
        '          try {\n' +
        '            const waiter = CP.spawn(process.execPath, [__filename, \'--restart-pending\'], { detached: true, stdio: \'ignore\', windowsHide: true });\n' +
        '            waiter.unref();\n' +
        '          } catch (e) { log(\'failed to spawn restart waiter: \' + e.message); }\n' +
        '          return;\n' +
        '        }\n' +
        '      }\n' +
        '    } finally {\n' +
        '      releaseUpdateLock(lock.token);\n' +
        '    }\n' +
        '  } catch (e) {\n' +
        '    state.action = \'error\';\n' +
        '    state.error = (e && e.message) || String(e);\n' +
        '    log(\'update check error: \' + state.error);\n' +
        '  }\n' +
        '  writeCheck(state);\n' +
        '}\n' +
        '// ---- terminal CLI modes (used by the dsh-daemon command) ------------\n' +
        'function killByPort() {\n' +
        '  let killed = false;\n' +
        '  try {\n' +
        '    if (process.platform === \'win32\') {\n' +
        '      const out = CP.execFileSync(\'netstat\', [\'-ano\'], { encoding: \'utf8\', windowsHide: true });\n' +
        '      const re = new RegExp(\':\' + PORT + \'\\\\s+.*LISTENING\\\\s+(\\\\d+)\');\n' +
        '      const pids = new Set();\n' +
        '      out.split(\'\\n\').forEach(function (line) { const m = re.exec(line); if (m) pids.add(parseInt(m[1], 10)); });\n' +
        '      pids.forEach(function (pid) { try { process.kill(pid, \'SIGKILL\'); killed = true; } catch (e) {} });\n' +
        '    } else {\n' +
        '      const out = CP.execFileSync(\'lsof\', [\'-ti\', \':\' + PORT], { encoding: \'utf8\', windowsHide: true });\n' +
        '      out.trim().split(\'\\n\').forEach(function (line) {\n' +
        '        const pid = parseInt(line.trim(), 10);\n' +
        '        if (pid && pid !== process.pid) { try { process.kill(pid, \'SIGKILL\'); killed = true; } catch (e) {} }\n' +
        '      });\n' +
        '    }\n' +
        '  } catch (e) {}\n' +
        '  return killed;\n' +
        '}\n' +
        'function stopServer(quiet) {\n' +
        '  try { FS.unlinkSync(WEB_STARTED); } catch (e) {}\n' +
        '  const pid = readPid(WEB_PID);\n' +
        '  if (pid && alive(pid)) { try { process.kill(pid, \'SIGKILL\'); } catch (e) {} if (!quiet) console.log(\'  stopped web server (PID \' + pid + \')\'); return true; }\n' +
        '  if (killByPort()) { if (!quiet) console.log(\'  stopped process listening on port \' + PORT); return true; }\n' +
        '  if (!quiet) console.log(\'  no web server is running\');\n' +
        '  return false;\n' +
        '}\n' +
        'async function printStatus() {\n' +
        '  if (!FS.existsSync(INSTALLED)) { console.log(\'🔕 Daemon: not installed\'); console.log(\'   Run dsh_daemon_install (GUI) or dsh-daemon reinstall\'); return; }\n' +
        '  const since = (function () { try { return FS.readFileSync(INSTALLED, \'utf8\').trim(); } catch (e) { return \'unknown\'; } })();\n' +
        '  const port = (function () { try { return FS.readFileSync(PORT_FILE, \'utf8\').trim(); } catch (e) { return String(PORT); } })();\n' +
        '  console.log(\'🔔 Daemon: installed (since \' + since + \')\');\n' +
        '  console.log(\'   Current port: \' + port);\n' +
        '  console.log(\'   Restart:  /dsh-daemon/ui on the GUI host:port (port \' + port + \'); or Settings → General → Updates in the web GUI\');\n' +
        '  // Installed vs loaded (issue #32): after an upgrade without a restart the\n' +
        '  // on-disk version is ahead of the code this web executes; never report it\n' +
        '  // as if the new version were already live.\n' +
        '  var _rt = readRuntimeMarker();\n' +
        '  var _loaded = _rt && typeof _rt.version === \'string\' && _rt.version && alive(_rt.pid)\n' +
        '    ? { loaded: _rt.version, pid: _rt.pid, startedAt: _rt.startedAt } : null;\n' +
        '  runtimeVersionLines(readLocalVersion(), _loaded).forEach(function (l) { console.log(l); });\n' +
        '  // A stale generated script is the one failure mode that cannot heal\n' +
        '  // itself: the plugin rewrites watchdog.js on web boot, so a web that\n' +
        '  // cannot start keeps the OLD script forever (0.1.43 -> 0.1.44 needed a\n' +
        '  // manual `dsh web`). Say it out loud instead of leaving the user to\n' +
        '  // notice that every repair attempt behaves exactly like the bug.\n' +
        '  var _scriptV = readLocalVersion();\n' +
        '  if (_scriptV && GEN_VERSION !== _scriptV) {\n' +
        '    console.log(\'   Script:  ⚠️  generated by v\' + GEN_VERSION + \', package is v\' + _scriptV + \' — run dsh-daemon reinstall\');\n' +
        '  }\n' +
        '  const check = readCheck();\n' +
        '  if (check) console.log(\'   Update: latest \' + (check.latest || \'?\') + \' — \' + (check.action || \'?\') + updateLockDetail(check) + (check.error ? \' (\' + check.error + \')\' : \'\'));\n' +
        '  const wpid = readPid(WATCHDOG_PID);\n' +
        '  if (wpid && alive(wpid)) console.log(\'   Watchdog: ✅ running (PID \' + wpid + \')\');\n' +
        '  else if (wpid) console.log(\'   Watchdog: ⚠️  registered but process not found (will restart on next login)\');\n' +
        '  else console.log(\'   Watchdog: ⏳ not yet started (starts on next login or reboot)\');\n' +
        '  // Registration health: the service manager is what brings dsh web back after a\n' +
        '  // reboot or crash. A stale registration (e.g. a plist left behind by a /tmp\n' +
        '  // staging DSH_HOME) must not hide behind a live nohup-spawned watchdog.\n' +
        '  if (process.platform === \'darwin\') {\n' +
        '    try {\n' +
        '      const regText = FS.readFileSync(REG_PLIST, \'utf8\');\n' +
        '      const regMatch = regText.match(/<string>([^<]*watchdog\\.js)<\\/string>/);\n' +
        '      const regSame = (function () {\n' +
        '        if (!regMatch) return false;\n' +
        '        try { return FS.realpathSync(regMatch[1]) === FS.realpathSync(__filename); } catch (e) { return regMatch[1] === __filename; }\n' +
        '      })();\n' +
        '      if (!regSame) {\n' +
        '        console.log(\'   Registration: ❌ stale — \' + REG_PLIST + \' points at a different watchdog path\');\n' +
        '        console.log(\'      fix: dsh-daemon reinstall\');\n' +
        '      } else {\n' +
        '        let regOut = \'\';\n' +
        '        try { regOut = String(CP.execSync(\'launchctl list \' + REG_LABEL, { encoding: \'utf8\' })); } catch (e) { regOut = \'\'; }\n' +
        '        if (!regOut) {\n' +
        '          console.log(\'   Registration: ❌ not loaded in launchd (fix: dsh-daemon reinstall)\');\n' +
        '        } else {\n' +
        '          const mm = regOut.match(/"LastExitStatus"\\s*=\\s*(-?\\d+)/);\n' +
        '          const regExit = mm ? Number(mm[1]) : 0;\n' +
        '          console.log(regExit === 0\n' +
        '            ? \'   Registration: ✅ loaded (\' + REG_LABEL + \')\'\n' +
        '            : \'   Registration: ⚠️  loaded but last exit \' + regExit + \' — fix: dsh-daemon reinstall\');\n' +
        '        }\n' +
        '      }\n' +
        '    } catch (e) { console.log(\'   Registration: ❌ missing — \' + REG_PLIST + \' (fix: dsh-daemon reinstall)\'); }\n' +
        '  }\n' +
        '  if (FS.existsSync(STOPPED)) console.log(\'   Server:   ⏸  manually stopped — run dsh-daemon start\');\n' +
        '  // healthProbe() (not healthy()) because the 404-vs-fault distinction is\n' +
        '  // what tells the user whether a restart can even help.\n' +
        '  const hp = await healthProbe();\n' +
        '  if (hp.ok) {\n' +
        '    const tp = readPid(WEB_PID);\n' +
        '    // Uptime of the tracked web generation: WEB_STARTED is reset by every\n' +
        '    // launch and by adoption, so its age IS the process age. Omitted when\n' +
        '    // the file is missing (legacy install) instead of inventing a number.\n' +
        '    const upTxt = webUptimeMs() > 0 ? \' · up \' + formatUptime(webUptimeMs()) : \'\';\n' +
        '    console.log(\'   Web server: ✅ healthy on 127.0.0.1:\' + port + (tp ? \' (PID \' + tp + \')\' : \'\') + upTxt);\n' +
        '    const lp = listenerPid();\n' +
        '    if (lp && tp && lp !== tp) console.log(\'                ⚠️  port \' + port + \' is served by PID \' + lp + \', but the tracked PID is \' + tp + \' — run dsh-daemon restart to re-track the real server\');\n' +
        '  }\n' +
        '  else {\n' +
        '    const wpid2 = readPid(WEB_PID);\n' +
        '    const up = webUptimeMs();\n' +
        '    // The give-up state outranks "still starting / unhealthy": the watchdog\n' +
        '    // already knows WHY it stopped restarting. Same file and same wording as\n' +
        '    // the plugin-side doStatus() — keep the two in sync.\n' +
        '    // PID is always the LIVE one (never read from the state file, whose pid\n' +
        '    // would go stale after a restart), and a record written on another port\n' +
        '    // is still shown: the watchdog is in "stopped restarting" either way, so\n' +
        '    // hiding the verdict would make status contradict the daemon.\n' +
        '    const pl = (hp.code === 404 || hp.code === 401 || hp.code === 403) ? readPluginless() : null;\n' +
        '    const plLine = pl ? pluginlessStatusLine(port, wpid2, pl.code) : null;\n' +
        '    if (plLine) {\n' +
        '      console.log(plLine);\n' +
        '    } else if (wpid2 && alive(wpid2) && up > 0 && up < STARTUP_GRACE_MS) {\n' +
        '      console.log(\'   Web server: ⏳ still starting on 127.0.0.1:\' + port + \' (PID \' + wpid2 + \', \' + Math.round(up / 1000) + \'s of \' + Math.round(STARTUP_GRACE_MS / 1000) + \'s startup grace)\');\n' +
        '      console.log(\'                — a slow boot is not a failure; the watchdog only restarts after the grace\');\n' +
        '    } else if (wpid2 && alive(wpid2)) {\n' +
        '      console.log(\'   Web server: ❌ unhealthy on 127.0.0.1:\' + port + \' (PID \' + wpid2 + \' up \' + Math.round(up / 1000) + \'s without serving /health — the watchdog restarts it)\');\n' +
        '    } else if (!(await portListening())) {\n' +
        '      console.log(\'   Web server: ❌ unhealthy on 127.0.0.1:\' + port + \' (nothing listening; no managed web process)\');\n' +
        '    } else {\n' +
        '      console.log(\'   Web server: ❌ unhealthy on 127.0.0.1:\' + port + \' (port is taken by an unmanaged process — check: lsof -ti :\' + port + \')\');\n' +
        '    }\n' +
        '    const tail = webLogTail(3);\n' +
        '    if (tail.length) { console.log(\'   Web log (\' + WEB_LOG + \'):\'); tail.forEach(function (l) { console.log(\'     | \' + l); }); }\n' +
        '    console.log(\'   Details: \' + logsHint() + \'  (raw logs: \' + WEB_LOG + \', \' + WATCHDOG_LOG + \')\');\n' +
        '  }\n' +
        '  // Tell the truth about the auth URL: only a token whose line sits in THIS\n' +
        '  // dsh web generation\'s log slice is valid (contract: status must never\n' +
        '  // advertise a dead token as "valid while this web process runs").\n' +
        '  // Verdict order (identical in the plugin-side doStatus()):\n' +
        '  //   recorded URL == current run URL -> valid\n' +
        '  //   a URL is recorded but is not the current run\'s -> stale\n' +
        '  //   nothing recorded -> not captured yet\n' +
        '  let recordedUrl = null;\n' +
        '  try { recordedUrl = FS.readFileSync(WEB_AUTH_URL_FILE, \'utf8\').trim() || null; } catch (e) { recordedUrl = null; }\n' +
        '  const runUrl = currentRunAuthUrl();\n' +
        '  if (recordedUrl && runUrl && recordedUrl === runUrl) console.log(\'   Web auth URL: \' + recordedUrl + \' (valid while this web process runs)\');\n' +
        '  else if (recordedUrl) console.log(\'   Web auth URL: ⚠️  stale — \' + recordedUrl + \' (from a previous dsh web process; run dsh-daemon restart)\');\n' +
        '  else console.log(\'   Web auth URL: ⏳ not captured yet (dsh web has not printed its token line)\');\n' +
        '}\n' +
        '// One-shot CLI modes must not exit while the seed chain is still pending:\n' +
        '// process.exit() drops its timers, which is how the auth URL used to be lost\n' +
        '// after every `dsh-daemon restart`. The chain has its own upper bound (fast +\n' +
        '// slow window, extended only while the launched process is inside its\n' +
        '// startup grace), so this always returns.\n' +
        '// Reports the auth URL for the generation this CLI just launched (or the\n' +
        '// running one). Waits at most AUTH_WAIT_MS — see awaitWebSeed().\n' +
        '// With a nonce this is also the readiness gate: the token line is printed\n' +
        '// once THIS generation\'s loader has settled, so the record climbs to\n' +
        '// `settled` the moment it appears (settledBy: \'token\'). When no token is\n' +
        '// coming (dsh older than DSH_TOKEN_AUTH_MIN, or a token line that never\n' +
        '// arrives) the bounded auth wait IS the settle point (settledBy:\n' +
        '// \'timeout\') — a restart must never sit in `healthy` forever.\n' +
        '// The expiry settle is FINAL and is deliberately NOT corrected later: this\n' +
        '// wait is the only observation window the flow has, so a loader slower than\n' +
        '// the budget leaves a \'timeout\' record, and the page says the plugins may\n' +
        '// still be loading instead of claiming the GUI is ready. Bounded trade: one\n' +
        '// reload into a possibly-still-starting GUI (= the behaviour before this\n' +
        '// feature), never a fake failure and never a hang.\n' +
        'async function printWebSeedResult(nonce) {\n' +
        '  const gen = webStartedAt() || null;\n' +
        '  let got = null;\n' +
        '  try { got = await awaitWebSeed(AUTH_WAIT_MS); } catch (e) { got = null; }\n' +
        '  const url = (got && got.url) || currentRunAuthUrl();\n' +
        '  if (url) console.log(\'  Web auth URL: \' + url);\n' +
        '  else console.log(\'  Web auth URL: not captured yet — the watchdog fills it in on its next health tick\');\n' +
        '  if (nonce) markRestartSettled(nonce, gen, url ? \'token\' : \'timeout\');\n' +
        '  return url;\n' +
        '}\n' +
        '// The restart itself: stop the tracked web and launch a fresh generation.\n' +
        '// The caller owns the restart lock; this body never touches it.\n' +
        'async function restartBody(trigger, nonce) {\n' +
        '  // launch() stops the tracked process gracefully and waits for the port, so\n' +
        '  // the fresh dsh web cannot die with EADDRINUSE during activation. A\n' +
        '  // listener we do not manage (stale pid file, manual `dsh web`) is cleared\n' +
        '  // here, which is what an explicit restart has always done.\n' +
        '  const tracked = readPid(WEB_PID);\n' +
        '  if (await portListening() && !(tracked && alive(tracked)) && killByPort()) console.log(\'  stopped the unmanaged process on port \' + PORT);\n' +
        '  const launched = await launch();\n' +
        '  if (!launched) console.log(\'  restart skipped: dsh web was launched moments ago\');\n' +
        '  else console.log(\'  launched dsh web (PID \' + (readPid(WEB_PID) || \'?\') + \')\');\n' +
        '  const res = await waitForHealth(STARTUP_GRACE_MS, function (elapsed, pid) {\n' +
        '    console.log(\'  … still starting (\' + Math.round(elapsed / 1000) + \'s/\' + Math.round(STARTUP_GRACE_MS / 1000) + \'s grace, PID \' + pid + \')\');\n' +
        '  });\n' +
        '  if (launched) logRestartResult(trigger, res.ok, nonce);\n' +
        '  else log(\'[restart] skipped: a dsh web was launched less than \' + Math.round(MIN_RESTART_GAP_MS / 1000) + \'s ago; the healthy result belongs to the CURRENT generation\' + (nonce ? \' nonce=\' + nonce : \'\'));\n' +
        '  if (res.ok) console.log(\'✅ dsh web restarted and healthy on port \' + PORT + \' after \' + Math.round(res.ms / 1000) + \'s\');\n' +
        '  else if (res.died) { console.log(\'❌ dsh web exited during startup — last log lines:\'); webLogTail(5).forEach(function (l) { console.log(\'     | \' + l); }); }\n' +
        '  else { console.log(\'⏳ dsh web still starting after \' + Math.round(res.ms / 1000) + \'s — it gets killed and restarted from here; last log lines:\'); webLogTail(5).forEach(function (l) { console.log(\'     | \' + l); }); }\n' +
        '  if (!res.ok) console.log(\'   Details: \' + logsHint() + \'  (raw log: \' + WEB_LOG + \')\');\n' +
        '  // Middle rung of the ladder, NOT the outcome: /health 200 only proves the\n' +
        '  // server answers, while the GUI becomes usable when this generation\'s\n' +
        '  // plugin loader has settled (see printWebSeedResult).\n' +
        '  if (nonce && launched && res.ok) markRestartStatus(nonce, \'healthy\', { gen: webStartedAt() || null });\n' +
        '  // Before this process exits: the token line arrives AFTER /health (the\n' +
        '  // plugin loader settles first), so waiting only for health loses it.\n' +
        '  await printWebSeedResult(nonce);\n' +
        '  return { ok: res.ok, skipped: !launched };\n' +
        '}\n' +
        'async function restartWeb(nonce, trigger) {\n' +
        '  if (nonce && !validRestartNonce(nonce)) { log(\'[restart] rejected an invalid nonce\'); return 0; }\n' +
        '  if (!FS.existsSync(INSTALLED)) { console.log(\'dsh-daemon: daemon not installed — run install first\'); return 1; }\n' +
        '  if (FS.existsSync(STOPPED)) { console.log(\'dsh-daemon: monitoring paused (dsh-daemon stop) — run start first\'); return 1; }\n' +
        '  if (!acquireRestartLock()) { log(\'[restart] skipped: another restart is already in flight\'); return 0; }\n' +
        '  let claimed = null;\n' +
        '  try {\n' +
        '    // Consume BEFORE acting. If this process is killed mid-restart, the\n' +
        '    // request is already gone — a crashed restart can never loop.\n' +
        '    if (nonce) {\n' +
        '      claimed = claimRestartRequest(nonce);\n' +
        '      if (!claimed) { log(\'[restart] request nonce \' + nonce + \' was already claimed or is gone; skipping\'); return 0; }\n' +
        '      markRestartStatus(nonce, \'consumed\', { trigger: trigger, gen: webStartedAt() || null });\n' +
        '    }\n' +
        '    trigger = trigger || \'cli\';\n' +
        '    console.log(\'dsh-daemon: restarting dsh web on port \' + PORT + \'...\');\n' +
        '    log(\'[restart] trigger: \' + trigger);\n' +
        '    let result;\n' +
        '    try {\n' +
        '      result = await restartBody(trigger, nonce);\n' +
        '    } catch (e) {\n' +
        '      markRestartStatus(nonce, \'failed\', { error: \'restart crashed: \' + ((e && e.message) || String(e)) });\n' +
        '      throw e;\n' +
        '    }\n' +
        '    if (result.skipped) {\n' +
        '      // Honest outcome: nothing was restarted (MIN_RESTART_GAP_MS protects a\n' +
        '      // just-launched generation); never report this as healthy.\n' +
        '      markRestartStatus(nonce, \'skipped\', { reason: \'fresh\', gen: webStartedAt() || null });\n' +
        '      return 0;\n' +
        '    }\n' +
        '    // The SUCCESS rungs (healthy -> settled) are owned by restartBody: it knows\n' +
        '    // when /health answered and when the loader settled. Rewriting `healthy`\n' +
        '    // here would drag an already-settled record back to the middle rung.\n' +
        '    if (!result.ok) {\n' +
        '      markRestartStatus(nonce, \'failed\', { gen: webStartedAt() || null, error: \'dsh web did not become healthy after the restart\' });\n' +
        '      return 1;\n' +
        '    }\n' +
        '    return 0;\n' +
        '  } finally {\n' +
        '    if (claimed) { try { FS.unlinkSync(claimed); } catch (e) {} }\n' +
        '    clearRestartRequestIf(nonce);\n' +
        '    releaseRestartLock();\n' +
        '  }\n' +
        '}\n' +
        '// Request-file fallback: the route/tool writes it and every monitoring tick\n' +
        '// honours it. Even if the fast-path spawn is collateral-killed (nohup cannot\n' +
        '// escape kill(-pgid), see the route docs), the button takes effect within one\n' +
        '// tick instead of waiting out the 120s lock TTL.\n' +
        'let lastPendingRestartLog = 0;\n' +
        'async function consumeRestartRequest() {\n' +
        '  if (!FS.existsSync(RESTART_REQUEST)) return false;\n' +
        '  const req = readRestartRequest();\n' +
        '  if (!req) { clearRestartRequest(); log(\'[restart] dropped an unreadable request file\'); return true; }\n' +
        '  if (!validRestartNonce(req.nonce)) {\n' +
        '    clearRestartRequest();\n' +
        '    log(\'[restart] dropped a request with an invalid nonce\');\n' +
        '    return true;\n' +
        '  }\n' +
        '  const waited = req.ts ? Math.max(0, Date.now() - req.ts) : -1;\n' +
        '  if (req.port && String(req.port) !== String(PORT)) {\n' +
        '    clearRestartRequest();\n' +
        '    log(\'[restart] dropped a request for port \' + req.port + \' (this watchdog serves \' + PORT + \')\');\n' +
        '    return true;\n' +
        '  }\n' +
        '  const expired = waited < 0 || waited > RESTART_REQUEST_TTL_MS;\n' +
        '  // Never drop a request while a LIVE owner still holds the lock: the\n' +
        '  // request may simply be waiting (pid reuse can keep a dead owner\'s lock\n' +
        '  // "held" for the full 120s). Drop only once the lock is reclaimable.\n' +
        '  if (restartLockHeld()) {\n' +
        '    if (Date.now() - lastPendingRestartLog > 30000) {\n' +
        '      lastPendingRestartLog = Date.now();\n' +
        '      log(\'[restart] request pending; another restart owns the lock (waited \' + waited + \'ms\' + (expired ? \', expired but the owner is alive\' : \'\') + \')\');\n' +
        '    }\n' +
        '    return true;\n' +
        '  }\n' +
        '  if (expired) {\n' +
        '    clearRestartRequest();\n' +
        '    log(\'[restart] dropped a stale request (age \' + waited + \'ms; the lock was reclaimable)\');\n' +
        '    return true;\n' +
        '  }\n' +
        '  await restartWeb(req.nonce, \'request-file\');\n' +
        '  return true;\n' +
        '}\n' +
        'async function startWeb() {\n' +
        '  // A request written while monitoring was paused must not restart the web\n' +
        '  // one tick after `start`. Clear it BEFORE removing the stopped flag so a\n' +
        '  // concurrently running resident watchdog cannot consume it in between.\n' +
        '  if (FS.existsSync(RESTART_REQUEST)) {\n' +
        '    log(\'[restart] cleared a request written before start (monitoring was paused)\');\n' +
        '    clearRestartRequest();\n' +
        '  }\n' +
        '  cleanStaleRestartArtifacts();\n' +
        '  try { FS.unlinkSync(STOPPED); } catch (e) {}\n' +
        '  console.log(\'dsh-daemon: monitoring resumed\');\n' +
        '  const wpid = readPid(WATCHDOG_PID);\n' +
        '  if (!(wpid && alive(wpid))) {\n' +
        '    try {\n' +
        '      const fd = FS.openSync(WATCHDOG_LOG, \'a\');\n' +
        '      const child = CP.spawn(process.execPath, [__filename], { detached: true, stdio: [\'ignore\', fd, fd], windowsHide: true });\n' +
        '      child.unref();\n' +
        '      console.log(\'  watchdog was not running — started it\');\n' +
        '    } catch (e) { console.log(\'  failed to start watchdog: \' + e.message); }\n' +
        '  }\n' +
        '  if (await healthy()) { console.log(\'  web server already healthy\'); await printWebSeedResult(); return 0; }\n' +
        '  const launched = await launch();\n' +
        '  if (launched) console.log(\'  launched dsh web (PID \' + (readPid(WEB_PID) || \'?\') + \')\');\n' +
        '  else console.log(\'  a dsh web launch happened seconds ago — waiting for that one instead of starting another\');\n' +
        '  // A slow dsh web is normal (big plugin set, cold caches). Wait out the\n' +
        '  // whole startup grace that the watchdog honours, so `dsh-daemon start`\n' +
        '  // reports what is really happening instead of a premature verdict.\n' +
        '  const res = await waitForHealth(STARTUP_GRACE_MS, function (elapsed, pid) {\n' +
        '    console.log(\'  … still starting (\' + Math.round(elapsed / 1000) + \'s/\' + Math.round(STARTUP_GRACE_MS / 1000) + \'s grace, PID \' + pid + \')\');\n' +
        '  });\n' +
        '  if (res.ok) console.log(\'✅ dsh web healthy on port \' + PORT + \' after \' + Math.round(res.ms / 1000) + \'s\');\n' +
        '  else if (res.died) { console.log(\'❌ dsh web exited during startup — last log lines:\'); webLogTail(5).forEach(function (l) { console.log(\'     | \' + l); }); }\n' +
        '  else { console.log(\'⏳ dsh web still starting after \' + Math.round(res.ms / 1000) + \'s (startup grace) — the watchdog takes over from here; last log lines:\'); webLogTail(5).forEach(function (l) { console.log(\'     | \' + l); }); }\n' +
        '  if (!res.ok) console.log(\'   Details: \' + logsHint() + \'  (raw log: \' + WEB_LOG + \')\');\n' +
        '  // Same as --restart: await the seed chain before process.exit() drops it.\n' +
        '  await printWebSeedResult();\n' +
        '  return res.ok ? 0 : 1;\n' +
        '}\n' +
        'async function stopWeb() {\n' +
        '  try { FS.mkdirSync(STATE_DIR, { recursive: true }); } catch (e) {}\n' +
        '  try { FS.writeFileSync(STOPPED, new Date().toISOString()); } catch (e) {}\n' +
        '  console.log(\'dsh-daemon: monitoring paused — the watchdog will not restart the server\');\n' +
        '  // Graceful first: dsh web disposes cleanly and releases its listener, so a\n' +
        '  // following `dsh-daemon start` cannot race a port that is still held.\n' +
        '  let stopped = false;\n' +
        '  const pid = readPid(WEB_PID);\n' +
        '  if (pid && alive(pid)) { await stopWebServer(pid); stopped = true; }\n' +
        '  if (await portListening()) { if (killByPort()) stopped = true; }\n' +
        '  try { FS.unlinkSync(WEB_PID); } catch (e) {}\n' +
        '  try { FS.unlinkSync(WEB_STARTED); } catch (e) {}\n' +
        '  console.log(stopped ? \'  stopped the web server on port \' + PORT + (pid ? \' (PID \' + pid + \')\' : \'\') : \'  no web server is running\');\n' +
        '  return 0;\n' +
        '}\n' +
        'function printCheckResult() {\n' +
        '  const c = readCheck();\n' +
        '  if (!c) { console.log(\'No update state yet — the watchdog will check at startup.\'); return; }\n' +
        '  console.log(\'   Local:  \' + (c.local || \'unknown\'));\n' +
        '  console.log(\'   Latest: \' + (c.latest || \'unknown\'));\n' +
        '  const map = {\'up-to-date\': \'✅ up to date\', \'update-available\': \'📦 newer version available — run dsh-daemon update --apply\', \'manual-major\': \'⚠️  major version change — install manually with dsh-daemon update --apply\', \'pending-restart\': \'⏳ downloaded — restart dsh web to activate\', \'restart-scheduled\': \'🔄 downloaded — idle-aware restart scheduled\', \'restarted\': \'✅ updated\', \'locked\': \'🔒 another update is in progress\' + updateLockDetail(c), \'incompatible\': \'⛔ requires dsh \' + (c.requiresDsh || \'?\') + \', installed \' + (c.currentDsh || \'unknown\') + \' — upgrade dsh first (force: dsh-daemon update --apply)\', \'unknown-dsh\': \'⚠️  cannot read the installed dsh version (requires \' + (c.requiresDsh || \'?\') + \') — automatic update skipped\', \'unverified-compat\': \'⚠️  new version declares no dsh compatibility range — automatic update skipped (force: dsh-daemon update --apply)\', \'error\': \'❌ \' + (c.error || \'update failed\'), \'no-package-manager\': \'🚫 no pnpm/corepack found — automatic updates skipped\', \'disabled\': \'🚫 auto-update is disabled\'};\n' +
        '  console.log(\'   Status: \' + (map[c.action] || c.action));\n' +
        '  if (c.lastGoodAt) console.log(\'   Last successful registry check: \' + c.lastGoodAt);\n' +
        '}\n' +
        '// ---- CLI modes (one-shot, used by dsh_daemon_update) ----------------\n' +
        'const CLI_ARGS = process.argv.slice(2);\n' +
        'const FROM_REQUEST = CLI_ARGS.indexOf(\'--from-request\') !== -1;\n' +
        'const CLI_NONCE = (function () {\n' +
        '  for (let i = 0; i < CLI_ARGS.length; i++) {\n' +
        '    const a = CLI_ARGS[i];\n' +
        '    if (a.indexOf(\'--nonce=\') === 0) return a.slice(\'--nonce=\'.length);\n' +
        '  }\n' +
        '  return \'\';\n' +
        '})();\n' +
        'if (CLI_ARGS.indexOf(\'--restart-pending\') !== -1) {\n' +
        '  quietThenRestart().then(function () { process.exit(0); }).catch(function (e) { log(\'restart waiter failed: \' + (e && e.message)); process.exit(1); });\n' +
        '} else if (CLI_ARGS.indexOf(\'--apply-update\') !== -1) {\n' +
        '  // Explicit --apply is the human override: it applies even when the dsh\n' +
        '  // compatibility gate says no (the decision is then the operator\'s).\n' +
        '  checkUpdate(true, true).then(function () { printCheckResult(); process.exit(0); }).catch(function (e) { log(\'apply-update failed: \' + (e && e.message)); process.exit(1); });\n' +
        '} else if (CLI_ARGS.indexOf(\'--check-update\') !== -1) {\n' +
        '  checkUpdate(false).then(function () { printCheckResult(); process.exit(0); }).catch(function (e) { log(\'check-update failed: \' + (e && e.message)); process.exit(1); });\n' +
        '} else if (CLI_ARGS.indexOf(\'--status\') !== -1) {\n' +
        '  printStatus().then(function () { process.exit(0); }).catch(function (e) { log(\'status failed: \' + (e && e.message)); process.exit(1); });\n' +
        '} else if (CLI_ARGS.indexOf(\'--logs\') !== -1) {\n' +
        '  const logsAt = CLI_ARGS.indexOf(\'--logs\');\n' +
        '  printLogs(CLI_ARGS.slice(logsAt + 1)).then(function (code) { process.exit(code); }).catch(function (e) { console.log(\'logs failed: \' + (e && e.message)); process.exit(1); });\n' +
        '} else if (CLI_ARGS.indexOf(\'--restart\') !== -1) {\n' +
        '  restartWeb(FROM_REQUEST ? CLI_NONCE : undefined, FROM_REQUEST ? \'fast-path\' : \'cli\')\n' +
        '    .then(function (code) { process.exit(code); })\n' +
        '    .catch(function (e) { log(\'restart failed: \' + (e && e.message)); process.exit(1); });\n' +
        '} else if (CLI_ARGS.indexOf(\'--start\') !== -1) {\n' +
        '  startWeb().then(function (code) { process.exit(code); }).catch(function (e) { log(\'start failed: \' + (e && e.message)); process.exit(1); });\n' +
        '} else if (CLI_ARGS.indexOf(\'--stop\') !== -1) {\n' +
        '  stopWeb().then(function (code) { process.exit(code); }).catch(function (e) { log(\'stop failed: \' + (e && e.message)); process.exit(1); });\n' +
        '} else {\n' +
        'const existing = readPid(WATCHDOG_PID);\n' +
        'if (existing && existing !== process.pid && alive(existing) && isWatchdogProcess(existing)) process.exit(0);\n' +
        'if (existing && alive(existing)) log(\'stale watchdog pid \' + existing + \' is not this watchdog — taking over\');\n' +
        'try { FS.writeFileSync(WATCHDOG_PID, String(process.pid)); } catch (e) {}\n' +
        'if (readPid(WATCHDOG_PID) !== process.pid) process.exit(0);\n' +
        'let shuttingDown = false;\n' +
        'function shutdown() { if (shuttingDown) return; shuttingDown = true; try { FS.unlinkSync(WATCHDOG_PID); } catch (e) {} process.exit(0); }\n' +
        'process.on(\'SIGINT\', shutdown);\n' +
        'process.on(\'SIGTERM\', shutdown);\n' +
        'if (process.platform !== \'win32\') process.on(\'SIGHUP\', shutdown);\n' +
        '(async function () {\n' +
        '  log(\'watchdog started (PID \' + process.pid + \', port \' + PORT + \')\');\n' +
        '  cleanStaleRestartArtifacts();\n' +
        '  if (FS.existsSync(RESTART_REQUEST)) {\n' +
        '    // A request from before this boot belongs to a previous generation; the\n' +
        '    // startup health path below owns this boot (and a stale file must not\n' +
        '    // cause a surprise restart after a reinstall).\n' +
        '    log(\'[restart] cleared a request left over from before this watchdog start\');\n' +
        '    clearRestartRequest();\n' +
        '  }\n' +
        '  if (FS.existsSync(STOPPED)) { log(\'web server manually stopped; monitoring paused\'); }\n' +
        '  else if (await healthy()) { log(\'web server already healthy on port \' + PORT); }\n' +
        '  else if (await pluginlessApplies()) {\n' +
        '    // Killing a live web that is only missing its plugin would start a new\n' +
        '    // generation (and open another browser tab) and still not fix it.\n' +
        '    // The tick keeps watching, so a profile that gets fixed clears the\n' +
        '    // state on its own.\n' +
        '    if (!pluginlessSkipLogged) {\n' +
        '      pluginlessSkipLogged = true;\n' +
        '      log(\'pluginless state from a previous run still applies; not launching (fix: dsh_daemon_reinstall)\');\n' +
        '    }\n' +
        '  } else {\n' +
        '    log(\'web server not healthy on port \' + PORT + \' at startup, launching... (details: \' + logsHint() + \')\');\n' +
        '    await launch();\n' +
        '    await sleep(3000);\n' +
        '  }\n' +
        '  let failures = 0;\n' +
        '  let lastStartingLog = 0;\n' +
        '  let last = Date.now();\n' +
        '  let lastUpdateCheck = Date.now();\n' +
        '  // Ticks must never overlap: a probe can take HEALTH_TIMEOUT_MS and a\n' +
        '  // restart waits out SIGTERM plus the port, i.e. longer than INTERVAL_MS.\n' +
        '  // setInterval does not queue callbacks, but the async bodies still run\n' +
        '  // concurrently, and two overlapping ticks both see "the process is gone"\n' +
        '  // and both launch — the double dsh web that produced EADDRINUSE storms.\n' +
        '  let tickBusy = false;\n' +
        '  if (AUTO_UPDATE) { checkUpdate(true); }\n' +
        '  setInterval(async function () {\n' +
        '    if (tickBusy) return;\n' +
        '    tickBusy = true;\n' +
        '    try {\n' +
        '    const now = Date.now();\n' +
        '    const gap = now - last;\n' +
        '    last = now;\n' +
        '    if (!FS.existsSync(INSTALLED)) { log(\'daemon marker removed, exiting\'); shutdown(); return; }\n' +
        '    if (FS.existsSync(STOPPED)) { failures = 0; return; }\n' +
        '    if (await consumeRestartRequest()) { failures = 0; return; }\n' +
        '    if (restartLockHeld()) { failures = 0; return; }\n' +
        '    if (AUTO_UPDATE && now - lastUpdateCheck >= UPDATE_INTERVAL_MS) { lastUpdateCheck = now; checkUpdate(true); }\n' +
        '    if (gap > SLEEP_GAP_MS) {\n' +
        '      if (await pluginlessApplies()) {\n' +
        '        // Same reason as at startup: a wake-up must not relaunch into a\n' +
        '        // known pluginless state (another generation = another tab).\n' +
        '        if (!pluginlessSkipLogged) {\n' +
        '          pluginlessSkipLogged = true;\n' +
        '          log(\'pluginless state from a previous run still applies; not launching after sleep/wake (fix: dsh_daemon_reinstall)\');\n' +
        '        }\n' +
        '        failures = 0; return;\n' +
        '      }\n' +
        '      log(\'sleep/wake detected (gap=\' + Math.round(gap / 1000) + \'s), restarting web server\');\n' +
        '      await launch(); failures = 0; return;\n' +
        '    }\n' +
        '    // One probe per tick, reused: the STATUS CODE is now part of the\n' +
        '    // decision (404 with a listening port = this plugin is not serving,\n' +
        '    // 5xx / refused connection = dsh web is really broken).\n' +
        '    const hp = await healthProbe();\n' +
        '    if (hp.ok) {\n' +
        '      failures = 0;\n' +
        '      // /health serving again proves the plugin is active: drop the give-up\n' +
        '      // state and re-arm the one-shot warnings so a later episode is reported\n' +
        '      // again instead of staying silent for the rest of this generation.\n' +
        '      try { FS.unlinkSync(PLUGINLESS_STATE); } catch (e) {}\n' +
        '      pluginlessLogged = false;\n' +
        '      pluginlessSkipLogged = false;\n' +
        '      noCoreLogged = false;\n' +
        '      // Healthy does not prove the tracked PID is the one serving: a launch\n' +
        '      // race can leave the pid file on a process that is already gone while\n' +
        '      // the winner keeps answering /health. Adopt it instead of ignoring it.\n' +
        '      const tp = readPid(WEB_PID);\n' +
        '      if (!(tp && alive(tp))) {\n' +
        '        const lp = listenerPid();\n' +
        '        if (lp && lp !== process.pid) {\n' +
        '          if (isDshWebProcess(lp) !== false) {\n' +
        '            try { FS.writeFileSync(WEB_PID, String(lp)); } catch (e) {}\n' +
        '            startAdoptedGeneration();\n' +
        '            log(\'adopted the running dsh web (PID \' + lp + \') — the pid file pointed at a process that is gone\');\n' +
        '          } else {\n' +
        '            log(\'port \' + PORT + \' answers /health but a non-dsh process holds it (PID \' + lp + \') — check: lsof -ti :\' + PORT);\n' +
        '          }\n' +
        '        }\n' +
        '      }\n' +
        '      // Keep .web-auth-url tied to the RUNNING process. This watchdog is\n' +
        '      // often not the one that launched it (one-shot CLI restart, update\n' +
        '      // waiter, manual dsh web), so a stale/lost URL would otherwise stay\n' +
        '      // wrong until the next restart. Fire-and-forget: the tick never waits\n' +
        '      // for the seed chain (and ensureWebAuth has its own single-flight).\n' +
        '      ensureWebAuth();\n' +
        '      return;\n' +
        '    }\n' +
        '    else if (webStarting()) {\n' +
        '      // A slow boot must never count as a failure: killing it here is what\n' +
        '      // used to make dsh-daemon unable to start a dsh web that starts fine\n' +
        '      // (just slowly) by hand.\n' +
        '      failures = 0;\n' +
        '      if (now - lastStartingLog >= STARTUP_LOG_EVERY_MS) {\n' +
        '        lastStartingLog = now;\n' +
        '        log(\'dsh web still starting (\' + Math.round(webUptimeMs() / 1000) + \'s of \' + Math.round(STARTUP_GRACE_MS / 1000) + \'s grace, PID \' + readPid(WEB_PID) + \') — not restarting\');\n' +
        '      }\n' +
        '    }\n' +
        '    else {\n' +
        '      const pid = readPid(WEB_PID);\n' +
        '      if (!(pid && alive(pid))) {\n' +
        '        // The process is gone (crash, EADDRINUSE at activation, OOM).\n' +
        '        // Restart now instead of waiting out the failure threshold.\n' +
        '        failures = 0;\n' +
        '        // An unmanaged listener already serving the port must be adopted,\n' +
        '        // never shadowed by a second dsh web (that one can only die with\n' +
        '        // EADDRINUSE — the launch storm).\n' +
        '        if (await portListening()) {\n' +
        '          const lp = listenerPid();\n' +
        '          if (lp && lp !== process.pid && isDshWebProcess(lp) !== false) {\n' +
        '            try { FS.writeFileSync(WEB_PID, String(lp)); } catch (e) {}\n' +
        '            startAdoptedGeneration();\n' +
        '            log(\'adopted the running dsh web (PID \' + lp + \') — pid file pointed at a process that is gone\');\n' +
        '          } else {\n' +
        '            log(\'port \' + PORT + \' is held by an unmanaged process — not launching a second dsh web (check: lsof -ti :\' + PORT + \')\');\n' +
        '          }\n' +
        '          return;\n' +
        '        }\n' +
        '        if (await launch()) { log(\'web server process was not running — restarted it (details: \' + logsHint() + \')\'); }\n' +
        '        return;\n' +
        '      }\n' +
        '      // ---- unusable /health vs. a real fault ---------------------------\n' +
        '      // Only reached past the startup grace with a LIVE tracked process. A\n' +
        '      // /health != 200 alone proves nothing (it is OUR route: 404 when the\n' +
        '      // plugin is not mounted, 401/403 when a newer web server fences it), so ask for\n' +
        '      // POSITIVE evidence that dsh web is alive before deciding: only when\n' +
        '      // dsh web answers on a core static asset is this the pluginless case.\n' +
        '      // If dsh web itself is not serving (coreProbe false) this is a real fault\n' +
        '      // and the original restart path below runs untouched. If it IS serving,\n' +
        '      // restarting cannot repair OUR route — it only mints a new generation\n' +
        '      // (and another browser tab) — so stop and explain.\n' +
        '      // 404 = the plugin is not mounted; 401/403 = a newer web server fences\n' +
        '      // the route. Neither is fixed by a restart. 5xx/timeout stay on the\n' +
        '      // original restart policy below (a plugin that failed at runtime may\n' +
        '      // well come back).\n' +
        '      if (hp.code === 404 || hp.code === 401 || hp.code === 403) {\n' +
        '        const core = await coreProbe();\n' +
        '        if (core.ok) {\n' +
        '          // dsh web is alive, our /health route is the only thing missing =>\n' +
        '          // the plugin is not active in the profile this daemon launches. A\n' +
        '          // restart cannot load a missing plugin; it would only mint a new\n' +
        '          // generation (and another browser tab). Stop, record why, and let\n' +
        '          // status tell the user what to fix.\n' +
        '          failures = 0;\n' +
        '          try {\n' +
        '            const cur = readPluginless();\n' +
        '            // Write on first give-up, and again when the daemon now runs on a\n' +
        '            // different port (the record describes WHERE it happened); while\n' +
        '            // the port is unchanged the record is left alone so `since` keeps\n' +
        '            // meaning "the first give-up". No pid: status reads the live one.\n' +
        '            if (!cur || Number(cur.port) !== Number(PORT) || Number(cur.code) !== Number(hp.code)) {\n' +
        '              const since = (cur && cur.since) ? cur.since : new Date().toISOString();\n' +
        '              FS.writeFileSync(PLUGINLESS_STATE, JSON.stringify({ port: PORT, code: hp.code, since: since }));\n' +
        '              // A fresh/re-homed record re-arms the warning for this generation.\n' +
        '              pluginlessLogged = false;\n' +
        '              pluginlessSkipLogged = false;\n' +
        '            }\n' +
        '          } catch (e) {}\n' +
        '          if (!pluginlessLogged) {\n' +
        '            pluginlessLogged = true;\n' +
        '            log(\'/health is \' + hp.code + \' but dsh web is alive (core static asset answers) — \' + healthRouteHint(hp.code) + \'; a restart cannot fix that, so not restarting (fix: dsh_daemon_reinstall, details: \' + logsHint() + \')\');\n' +
        '          }\n' +
        '          return;\n' +
        '        }\n' +
        '        // /health 404 AND dsh core answers nothing: this port is not dsh at\n' +
        '        // all (dead, or an unmanaged listener). That is a real fault for us,\n' +
        '        // so fall through to the original restart path — with one line that\n' +
        '        // says which probe decided, instead of a bare "health check failed".\n' +
        '        if (!noCoreLogged) {\n' +
        '          noCoreLogged = true;\n' +
        '          log(\'/health is \' + hp.code + \' and dsh core answers nothing either (coreProbe code=\' + core.code + \') — treating the web as broken and restarting (details: \' + logsHint() + \')\');\n' +
        '        }\n' +
        '      }\n' +
        '      failures++;\n' +
        '      log(\'health check failed (\' + failures + \'/\' + FAIL_THRESHOLD + \')\');\n' +
        '      if (failures >= FAIL_THRESHOLD) {\n' +
        '        // Another PID holding the port means the tracked PID is the stale one:\n' +
        '        // adopt the real listener instead of killing a server we do not manage.\n' +
        '        const lp = listenerPid();\n' +
        '        if (lp && lp !== pid && isDshWebProcess(lp) === true) {\n' +
        '          try { FS.writeFileSync(WEB_PID, String(lp)); } catch (e) {}\n' +
        '          log(\'failure threshold reached, but PID \' + pid + \' does not hold the port — adopted the real listener (PID \' + lp + \') instead of restarting\');\n' +
        '          failures = 0;\n' +
        '          return;\n' +
        '        }\n' +
        '        log(\'failure threshold reached, restarting web server (details: \' + logsHint() + \')\');\n' +
        '        await launch(); failures = 0;\n' +
        '      }\n' +
        '    }\n' +
        '    } finally { tickBusy = false; }\n' +
        '  }, INTERVAL_MS);\n' +
        '})().catch(function (err) { log(\'watchdog fatal: \' + (err && err.stack ? err.stack : String(err))); shutdown(); });\n' +
        '}\n';
    }

    function plistContent(cfg, p) {
      return '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
        '<plist version="1.0">\n<dict>\n' +
        '  <key>Label</key>\n  <string>' + LABEL + '</string>\n' +
        '  <key>ProgramArguments</key>\n  <array>\n' +
        '    <string>' + xmlEscape(cfg.nodePath) + '</string>\n' +
        '    <string>' + xmlEscape(p.watchdogJs) + '</string>\n' +
        '  </array>\n' +
        '  <key>EnvironmentVariables</key>\n  <dict>\n' +
        '    <key>DSH_WEB_PORT</key>\n    <string>' + xmlEscape(cfg.port) + '</string>\n' +
        '    <key>DSH_HOME</key>\n    <string>' + xmlEscape(cfg.dshHome) + '</string>\n' +
        // launchd starts the watchdog with a minimal PATH; without this the
        // updater could not find pnpm even when Homebrew/the user installed it
        // (issue #13, item 3).
        '    <key>PATH</key>\n    <string>' + xmlEscape(servicePath(cfg.nodePath, cfg.home)) + '</string>\n' +
        '  </dict>\n' +
        '  <key>RunAtLoad</key>\n  <true/>\n' +
        '  <key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>\n' +
        '  <key>ThrottleInterval</key>\n  <integer>10</integer>\n' +
        '</dict>\n</plist>\n';
    }

    function systemdUnit(cfg, p) {
      return '[Unit]\n' +
        'Description=dsh watchdog (health monitor and auto-restart)\n' +
        'After=network.target\n\n' +
        '[Service]\n' +
        'Type=simple\n' +
        'Environment=DSH_WEB_PORT=' + String(cfg.port) + '\n' +
        'Environment=' + systemdQuote('DSH_HOME=' + cfg.dshHome) + '\n' +
        // Same reason as the plist PATH: systemd user units start with a
        // minimal environment, so pnpm/corepack would not be resolvable.
        'Environment=' + systemdQuote('PATH=' + servicePath(cfg.nodePath, cfg.home)) + '\n' +
        'ExecStart=' + systemdQuote(cfg.nodePath) + ' ' + systemdQuote(p.watchdogJs) + '\n' +
        'Restart=always\n' +
        'RestartSec=10\n' +
        'StartLimitIntervalSec=0\n\n' +
        '[Install]\n' +
        'WantedBy=default.target\n';
    }

    // ---- Windows: VBS launcher + Task Scheduler XML ----------------------
    // Mirrors the wecode Windows daemon: a hidden wscript launcher that sets
    // the daemon env and runs `node watchdog.js`, registered as a logon task
    // with restart-on-failure.
    function vbsContent(cfg, p) {
      const q = 'Chr(34)';
      return [
        'Set shell = CreateObject("WScript.Shell")',
        'shell.Environment("Process")("DSH_WEB_PORT") = "' + String(cfg.port) + '"',
        'shell.Environment("Process")("DSH_HOME") = "' + cfg.dshHome + '"',
        'shell.Run ' + q + ' & "' + cfg.nodePath + '" & ' + q + ' & " " & ' + q + ' & "' + p.watchdogJs + '" & ' + q + ', 0, True',
        '',
      ].join('\r\n');
    }

    function taskXmlContent(cfg, p, username) {
      const e = xmlEscape;
      return '<?xml version="1.0" encoding="UTF-16"?>\n' +
        '<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">\n' +
        '  <RegistrationInfo>\n' +
        '    <Description>dsh watchdog (health monitor and auto-restart)</Description>\n' +
        '  </RegistrationInfo>\n' +
        '  <Triggers>\n' +
        '    <LogonTrigger>\n' +
        '      <Enabled>true</Enabled>\n' +
        '      <UserId>' + e(username) + '</UserId>\n' +
        '    </LogonTrigger>\n' +
        '  </Triggers>\n' +
        '  <Principals>\n' +
        '    <Principal id="Author">\n' +
        '      <UserId>' + e(username) + '</UserId>\n' +
        '      <LogonType>InteractiveToken</LogonType>\n' +
        '      <RunLevel>LeastPrivilege</RunLevel>\n' +
        '    </Principal>\n' +
        '  </Principals>\n' +
        '  <Settings>\n' +
        '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>\n' +
        '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>\n' +
        '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>\n' +
        '    <AllowHardTerminate>true</AllowHardTerminate>\n' +
        '    <StartWhenAvailable>true</StartWhenAvailable>\n' +
        '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>\n' +
        '    <AllowStartOnDemand>true</AllowStartOnDemand>\n' +
        '    <Enabled>true</Enabled>\n' +
        '    <Hidden>false</Hidden>\n' +
        '    <RunOnlyIfIdle>false</RunOnlyIfIdle>\n' +
        '    <WakeToRun>false</WakeToRun>\n' +
        '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>\n' +
        '    <Priority>7</Priority>\n' +
        '    <RestartOnFailure>\n' +
        '      <Interval>PT1M</Interval>\n' +
        '      <Count>999</Count>\n' +
        '    </RestartOnFailure>\n' +
        '  </Settings>\n' +
        '  <Actions Context="Author">\n' +
        '    <Exec>\n' +
        '      <Command>wscript.exe</Command>\n' +
        '      <Arguments>' + e('//B "' + p.vbs + '"') + '</Arguments>\n' +
        '    </Exec>\n' +
        '  </Actions>\n' +
        '</Task>\n';
    }

    // ---- dsh-daemon terminal command (thin wrapper) -----------------------
    // A generated `dsh-daemon` executable on PATH that forwards to the
    // watchdog script (supervision: status/restart/start/stop/update) or to
    // the plugin's /dsh-daemon/command route (registration: install/
    // uninstall/reinstall, which need the harness services).
    // The offline control host that ships next to this file. Prefer the copy in
    // the LOADED package (that is the code the user actually has), fall back to
    // the profile path when __filename is not meaningful (dynamic sandbox).
    function hostCliPath(p) {
      try {
        const selfDir = require('node:path').dirname(__filename);
        const own = String(require('node:path').join(selfDir, 'host-cli.js')).replace(/\\/g, '/');
        if (require('node:fs').existsSync(own)) return own;
      } catch (e) { /* fall through */ }
      return String(p.profilePkgJson).replace(/\/package\.json$/, '') + '/lib/host-cli.js';
    }

    function cliWrapperBash(cfg, p) {
      return '#!/usr/bin/env bash\n' +
        '# dsh-daemon — command-line control for the dsh daemon (generated; regenerate with dsh_daemon_reinstall)\n' +
        'NODE=' + JSON.stringify(cfg.nodePath) + '\n' +
        'WATCHDOG=' + JSON.stringify(p.watchdogJs) + '\n' +
        'HOSTCLI=' + JSON.stringify(hostCliPath(p)) + '\n' +
        'PORT=' + String(cfg.port) + '\n' +
        'case "${1:-help}" in\n' +
        '  status|restart|start|stop)\n' +
        '    exec "$NODE" "$WATCHDOG" "--$1" ;;\n' +
        '  logs)\n' +
        '    # Startup-failure detail: last N lines of the dsh web and watchdog logs.\n' +
        '    shift; exec "$NODE" "$WATCHDOG" --logs "$@" ;;\n' +
        '  update)\n' +
        '    if [ "${2:-}" = "--apply" ]; then exec "$NODE" "$WATCHDOG" --apply-update; else exec "$NODE" "$WATCHDOG" --check-update; fi ;;\n' +
        '  install|uninstall|reinstall)\n' +
        '    env_json=$(env | sed -n \'s/^\\(DSH_DAEMON_[A-Z0-9_]*\\)=\\(.*\\)$/\\"\\1\\":\\"\\2\\"/p\' | paste -sd, -)\n' +
        '    if [ -n "$env_json" ]; then body="{\\"cmd\\":\\"$1\\",\\"env\\":{$env_json}}"; else body="{\\"cmd\\":\\"$1\\"}"; fi\n' +
        '    out=$(curl -s -X POST -H "Content-Type: application/json" -d "$body" "http://127.0.0.1:${PORT}/dsh-daemon/command")\n' +
        '    if [ -n "$out" ]; then\n' +
        '      exec "$NODE" -e "const j=JSON.parse(process.argv[1]);process.stdout.write(j.output||j.error||\'\');process.exit(j.ok?0:1)" "$out"\n' +
        '    fi\n' +
        '    # The web is down: repair offline. This is the ONE case these commands\n' +
        '    # exist for, so it must not depend on the web answering.\n' +
        '    exec "$NODE" "$HOSTCLI" "$1" ;;\n' +
        '  help|-h|--help)\n' +
        '    echo "Usage: dsh-daemon <status|restart|start|stop|logs|install|uninstall|reinstall|update [--apply]|help>"\n' +
        '    echo "  logs [-n N] [--web|--watchdog]   show dsh web + watchdog logs (startup failures)" ;;\n' +
        '  *)\n' +
        '    echo "dsh-daemon: unknown command \'$1\' (see \'dsh-daemon help\')" >&2; exit 2 ;;\n' +
        'esac\n';
    }

    function cliWrapperCmd(cfg, p) {
      return '@echo off\r\n' +
        'rem dsh-daemon - command-line control for the dsh daemon (generated; regenerate with dsh_daemon_reinstall)\r\n' +
        'set "NODE=' + cfg.nodePath + '"\r\n' +
        'set "WATCHDOG=' + p.watchdogJs + '"\r\n' +
        'set "HOSTCLI=' + hostCliPath(p) + '"\r\n' +
        'set "PORT=' + String(cfg.port) + '"\r\n' +
        'if "%1"=="install" goto http\r\n' +
        'if "%1"=="uninstall" goto http\r\n' +
        'if "%1"=="reinstall" goto http\r\n' +
        'if "%1"=="update" (\r\n' +
        '  if "%2"=="--apply" ("%NODE%" "%WATCHDOG%" --apply-update) else ("%NODE%" "%WATCHDOG%" --check-update)\r\n' +
        '  exit /b %errorlevel%\r\n' +
        ')\r\n' +
        'if "%1"=="status" ("%NODE%" "%WATCHDOG%" --status) & exit /b %errorlevel%\r\n' +
        'if "%1"=="restart" ("%NODE%" "%WATCHDOG%" --restart) & exit /b %errorlevel%\r\n' +
        'if "%1"=="start" ("%NODE%" "%WATCHDOG%" --start) & exit /b %errorlevel%\r\n' +
        'if "%1"=="stop" ("%NODE%" "%WATCHDOG%" --stop) & exit /b %errorlevel%\r\n' +
        'if "%1"=="logs" ("%NODE%" "%WATCHDOG%" --logs %2 %3) & exit /b %errorlevel%\r\n' +
        'if "%1"=="help" (echo Usage: dsh-daemon status^|restart^|start^|stop^|logs^|install^|uninstall^|reinstall^|update [--apply]^|help & echo   logs [-n N] [--web^|--watchdog]   show dsh web + watchdog logs & exit /b 0)\r\n' +
        'echo dsh-daemon: unknown command "%1" 1>&2 & exit /b 2\r\n' +
        ':http\r\n' +
        'rem install/uninstall/reinstall must work even when the web is DOWN (that\r\n' +
        'rem is the case they exist for): try the web route, else repair offline\r\n' +
        'rem through the host CLI that ships with the installed package.\r\n' +
        '"%NODE%" -e "const cp=require(\'child_process\');const cmd=process.argv[1];const host=process.argv[2];const env={};for(const k of Object.keys(process.env)){if(k.startsWith(\'DSH_DAEMON_\'))env[k]=process.env[k]}const body=JSON.stringify({cmd,env});const offline=()=>{const r=cp.spawnSync(process.execPath,[host,cmd],{stdio:\'inherit\'});process.exit(r.status==null?1:r.status)};fetch(\'http://127.0.0.1:%PORT%/dsh-daemon/command\',{method:\'POST\',headers:{\'content-type\':\'application/json\'},body}).then(r=>r.json()).then(j=>{process.stdout.write(j.output||j.error||\'\');process.exit(j.ok?0:1)}).catch(offline)" %1 "%HOSTCLI%"\r\n' +
        'exit /b %errorlevel%\r\n';
    }

    async function cliWrapperPath(cfg) {
      const win = await isWindows();
      // DSH_DAEMON_CLI_DIR overrides the write target so tests and
      // sandboxed installs never pollute the real node bin directory
      // (the CLI wrapper is always placed on PATH, but a test harness
      // points it at a temp dir instead).
      const override = process.env.DSH_DAEMON_CLI_DIR;
      if (override) {
        return String(override).replace(/\\/g, '/') + (win ? '/dsh-daemon.cmd' : '/dsh-daemon');
      }
      // process.execPath on Windows uses backslashes; normalize to forward
      // slashes so the separator scan below works on both platforms
      // (paths() already normalizes everything else the same way).
      const nodePath = String(cfg.nodePath).replace(/\\/g, '/');
      const nodeDir = nodePath.slice(0, nodePath.lastIndexOf('/'));
      // Homebrew node lives in a version-pinned Cellar directory: the CLI must
      // not be written there (not on PATH, deleted by `brew upgrade node`).
      // ~/.local/bin is the conventional user-local bin dir.
      if (!win && /\/Cellar\/[^/]+\//.test(nodePath)) {
        return String(cfg.home) + '/.local/bin/dsh-daemon';
      }
      // The default target is the node bin directory: user-managed node
      // installs (nvm/fnm/volta, pnpm's shims, …) keep it writable AND on
      // PATH. System node (/usr/bin/node, /usr/local/bin/node, …) lives in
      // a root-owned, package-manager territory — the write fails outright
      // (and would be wiped by the next system upgrade even if it didn't).
      // Fall back to ~/.local/bin, the conventional user-local bin dir.
      if (!win) {
        const writable = await sh('test -w ' + sq(nodeDir), 5000);
        if (writable.exitCode !== 0) {
          return String(cfg.home) + '/.local/bin/dsh-daemon';
        }
      }
      return nodeDir + (win ? '/dsh-daemon.cmd' : '/dsh-daemon');
    }

    async function dirOnPath(dir) {
      const pathv = await shOut('echo $PATH');
      return String(pathv || '').split(':').indexOf(String(dir)) >= 0;
    }

    async function generateCliWrapper(cfg, p) {
      const win = await isWindows();
      const target = await cliWrapperPath(cfg);
      // The ~/.local/bin fallback may not exist yet on a fresh system-node
      // install (some distros only add it to PATH once it exists); node bin
      // dirs always exist, so only the fallback target needs creating.
      if (!win && target.indexOf(String(cfg.home) + '/.local/bin/') === 0) {
        await shellMkdir(String(cfg.home) + '/.local/bin');
      }
      if (win) {
        await writeFile(target, cliWrapperCmd(cfg, p));
      } else {
        await writeFile(target, cliWrapperBash(cfg, p));
        await sh('chmod +x ' + sq(target));
      }
      return target;
    }

    // ---- regenerate on version change -----------------------------------
    // Auto-update refreshes the npm package but not the already-generated
    // watchdog script. This compares the script's GEN_VERSION against the
    // installed package version and, when they differ, rewrites watchdog.js
    // and the dsh-daemon CLI wrapper from the current generator, then
    // restarts the watchdog so the new script takes effect. Called on every
    // plugin boot; no-ops when the daemon is not installed or already current.
    // ---- registration drift repair -----------------------------------------
    // The service-manager registration is what restores dsh web after a reboot or a
    // crash. A previous install could bake a since-vanished watchdog path into it
    // (observed in the wild: a /tmp/dshd-*-staging DSH_HOME that got cleaned), leaving
    // the LaunchAgent/systemd unit permanently broken while a nohup-spawned watchdog
    // keeps the web server alive — so the breakage is silent. Re-emit the registration
    // whenever the recorded path is missing or no longer matches the current one.
    // A pre-0.1.36 registration has no PATH. That is deliberately NOT drift
    // (rewriting could clobber a hand-edited plist/unit), but it is invisible
    // otherwise, so say it once per registration state.
    async function registrationAdvisory(pp, kind) {
      const token = kind + ':no-path';
      const prev = ((await readFileSafe(pp.pathAdvisory)) || '').trim();
      if (prev === token) return;
      await appendLog(pp, '[plugin] registration lacks PATH (pre-0.1.36); run dsh_daemon_reinstall');
      try { await writeFile(pp.pathAdvisory, token + '\n'); } catch (e) { /* advisory only */ }
    }
    // ---- macOS: keep the resident watchdog owned by launchd ---------------
    // TCC (Documents/Desktop/FDA) is attributed to the *responsible process*.
    // A LaunchAgent-launched node is its own responsible process; a watchdog
    // nohup'ed from inside the web process inherits the web's TCC identity.
    // When that web is later replaced (or exits), every web the orphan watchdog
    // launches gets the orphan's identity -> EPERM on ~/Documents. So on macOS
    // every supervisor (re)start must go through launchctl, and a live watchdog
    // launchd does not own must be stopped first (otherwise the launchd instance
    // sees the pid file in the single-instance guard and exits 0 immediately).
    function launchctlForSupervisor() {
      const forced = String(process.env.DSH_DAEMON_TEST_LAUNCHCTL || '').trim();
      if (forced) return forced;
      if (typeof process !== 'undefined' && String(process.platform) === 'darwin') return '/bin/launchctl';
      return '';
    }
    function supervisorJobStatus(label) {
      const CP = nodeModule('node:child_process');
      const lc = launchctlForSupervisor();
      if (!CP || !lc) return { ok: false, registered: false, pid: 0, reason: 'launchctl unavailable' };
      const r = launchdRun(CP, lc, ['list', label || LABEL], 5000, true);
      if (!r || r.error || r.signal || typeof r.status !== 'number') {
        return { ok: false, registered: false, pid: 0, reason: launchdProbeReason(r) };
      }
      if (r.status === 113) return { ok: true, registered: false, pid: 0, reason: '' };
      if (r.status !== 0) return { ok: false, registered: false, pid: 0, reason: launchdProbeReason(r) };
      return { ok: true, registered: true, pid: launchdPidFromList(r.stdout), reason: '' };
    }
    async function isWatchdogPidOnMac(pid) {
      const n = Number(pid);
      if (!(n > 0)) return false;
      if (!(await pidAlive(n))) return false;
      const cmd = await shOut('ps -p ' + n + ' -o command= 2>/dev/null', 5000);
      return String(cmd || '').indexOf('watchdog.js') !== -1;
    }
    async function stopWatchdogPid(pid) {
      const n = Number(pid);
      if (!(n > 0)) return;
      await sh('kill -TERM ' + n + ' 2>/dev/null; sleep 1; kill -KILL ' + n + ' 2>/dev/null; true', 8000);
    }
    // Start (or restart) the resident watchdog under launchd and verify the
    // job is actually the live PID named by the pid file. `reloadPlist` must be
    // true after rewriting the plist (launchd keeps the old job definition).
    async function startWatchdogViaLaunchd(p, opts) {
      const reloadPlist = !!(opts && opts.reloadPlist);
      const CP = nodeModule('node:child_process');
      const lc = launchctlForSupervisor();
      if (!CP || !lc) return { ok: false, stage: 'resolve', reason: 'launchctl unavailable' };
      const uid = (typeof process.getuid === 'function') ? process.getuid() : 0;
      const domainLabel = 'gui/' + uid + '/' + LABEL;
      const before = supervisorJobStatus(LABEL);
      const pidInFile = Number(((await readFileSafe(p.watchdogPid)) || '').trim());
      // Stop a live watchdog launchd does not own before starting the job.
      if (pidInFile > 0 && pidInFile !== before.pid && await isWatchdogPidOnMac(pidInFile)) {
        await stopWatchdogPid(pidInFile);
        await shellRm(p.watchdogPid);
      }
      let r = null;
      if (reloadPlist || !(before.ok && before.registered)) {
        // Unload stops an old launchd-owned instance; then load the new plist.
        launchdRun(CP, lc, ['unload', p.plist], 6000, false);
        if (before.pid > 0 && await isWatchdogPidOnMac(before.pid)) await stopWatchdogPid(before.pid);
        const stale = Number(((await readFileSafe(p.watchdogPid)) || '').trim());
        if (stale && !(await pidAlive(stale))) await shellRm(p.watchdogPid);
        r = launchdRun(CP, lc, ['load', '-w', p.plist], 8000, true);
        if (!r || r.error || r.signal || r.status !== 0) {
          return { ok: false, stage: 'load', reason: launchdProbeReason(r) };
        }
      } else {
        r = launchdRun(CP, lc, ['kickstart', '-k', domainLabel], 8000, true);
        if (!r || r.error || r.signal || r.status !== 0) {
          // Older launchd/edge cases: kickstart unavailable -> unload + load.
          launchdRun(CP, lc, ['unload', p.plist], 6000, false);
          if (before.pid > 0 && await isWatchdogPidOnMac(before.pid)) await stopWatchdogPid(before.pid);
          r = launchdRun(CP, lc, ['load', '-w', p.plist], 8000, true);
          if (!r || r.error || r.signal || r.status !== 0) {
            return { ok: false, stage: 'kickstart', reason: launchdProbeReason(r) };
          }
        }
      }
      const deadline = Date.now() + 6000;
      let last = null;
      for (;;) {
        const st = supervisorJobStatus(LABEL);
        last = st;
        if (st.ok && st.pid > 0 && await pidAlive(st.pid)) {
          const filePid = Number(((await readFileSafe(p.watchdogPid)) || '').trim());
          if (filePid === st.pid) return { ok: true, pid: st.pid, mode: 'launchd' };
        }
        if (Date.now() >= deadline) break;
        await sleep(150);
      }
      return {
        ok: false,
        stage: 'wait',
        reason: 'launchd job has no running watchdog PID' +
          (last && last.ok ? '' : ': ' + ((last && last.reason) || 'unknown')),
      };
    }
    async function repairRegistrationIfDrifted(full, pp) {
      // DSH_DAEMON_NO_SYSTEM=1 skips only the service-manager calls below; the
      // registration FILE is still repaired so the drift logic stays testable.
      const skipSystem = noSystem();
      try {
        const plat = await platform();
        if (plat === 'mac') {
          const want = '<string>' + xmlEscape(pp.watchdogJs) + '</string>';
          const plist = await readFileSafe(pp.plist);
          // ProgramArguments[0] is the node binary. `brew upgrade node` deletes
          // the version-pinned Cellar path older installs baked there; the old
          // check only looked at the watchdog path, so the registration stayed
          // silently broken (issue #13, item 2).
          let registeredNode = '';
          if (plist) {
            const m = plist.match(/<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/);
            if (m) registeredNode = xmlUnescape(m[1]);
          }
          const nodeGone = !!(registeredNode && !(await existsFile(registeredNode)));
          const hasPath = !plist || plist.indexOf('<key>PATH</key>') !== -1;
          if (plist && plist.indexOf(want) !== -1 && !nodeGone) {   // registration is current
            if (!hasPath) await registrationAdvisory(pp, 'mac');
            else await shellRm(pp.pathAdvisory);   // PATH restored: re-arm the advisory
            // The LaunchAgent definition is current, but the live watchdog may
            // be an orphan started by the old web-side nohup fallback (its TCC
            // identity follows the old web, not launchd). Reconcile ownership
            // even on otherwise-current boots, or the next auto-restart would
            // keep handing out the wrong identity.
            if (!skipSystem) {
              try {
                const wpid = Number(((await readFileSafe(pp.watchdogPid)) || '').trim());
                const alive = wpid > 0 && await pidAlive(wpid);
                const st = supervisorJobStatus(LABEL);
                const stopped = await existsFile(pp.stopped);
                const needsReconcile = st.ok && (
                  (alive && st.pid !== wpid) ||
                  (!alive && !st.pid && !stopped)
                );
                if (needsReconcile) {
                  const res = await startWatchdogViaLaunchd(pp, { reloadPlist: false });
                  await appendLog(pp, '[plugin] reconciled watchdog supervisor (launchd ' +
                    (st.registered ? 'job pid=' + (st.pid || 'not-running') : 'job not loaded') +
                    ', live pid=' + (alive ? wpid : 'none') + ' -> ' +
                    (res.ok ? 'launchd pid ' + res.pid : 'failed: ' + res.reason) + ')');
                }
              } catch (e) {
                await appendLog(pp, '[plugin] watchdog supervisor reconcile failed: ' + ((e && e.message) || String(e)));
              }
            }
            return;
          }
          await shellMkdir(String(pp.plist).replace(/\/[^/]*$/, ''));
          await writeFile(pp.plist, plistContent(full, pp));
          await shellRm(pp.pathAdvisory);
          const why = nodeGone ? 'node path gone: ' + registeredNode
            : (plist ? 'watchdog path mismatch' : 'plist missing');
          if (skipSystem) {
            await appendLog(pp, '[plugin] repaired stale LaunchAgent (' + why + ', launchctl exit -1)');
          } else {
            const res = await startWatchdogViaLaunchd(pp, { reloadPlist: true });
            await appendLog(pp, '[plugin] repaired stale LaunchAgent (' + why + ', ' +
              (res.ok ? 'launchd pid ' + res.pid : 'launchd start failed: ' + res.reason) + ')');
          }
        } else if (plat === 'linux') {
          const unit = await readFileSafe(pp.unit);
          // The baked node path can vanish (nvm/fnm cleanup, Homebrew Cellar
          // upgrade). Treat "ExecStart node does not exist" as drift too.
          const args = unit ? systemdExecStartArgs(unit) : null;
          const registeredNode = args && args[0] ? args[0] : '';
          const registeredJs = args && args[1] ? args[1] : '';
          const nodeGone = !!(registeredNode && !(await existsFile(registeredNode)));
          const current = !!unit && registeredNode === String(full.nodePath) && registeredJs === String(pp.watchdogJs);
          const hasPath = !unit || /^Environment="?PATH=/m.test(unit);
          if (current && !nodeGone) {     // registration is current
            if (!hasPath) await registrationAdvisory(pp, 'linux');
            else await shellRm(pp.pathAdvisory);   // PATH restored: re-arm the advisory
            return;
          }
          await shellMkdir(pp.unitDir);
          await writeFile(pp.unit, systemdUnit(full, pp));
          await shellRm(pp.pathAdvisory);
          if (!skipSystem) await sh('systemctl --user daemon-reload 2>/dev/null; true');
          if (!skipSystem) await sh('systemctl --user enable --now ' + sq(SYSTEMD_UNIT + '.service') + ' 2>/dev/null; true');
          const why = nodeGone ? ' (node path gone: ' + registeredNode + ')' : '';
          await appendLog(pp, '[plugin] repaired stale systemd unit' + why);
        }
      } catch (e) {
        // Best-effort: never break boot, but do not stay silent either — an
        // empty catch here is exactly why a broken registration went unnoticed.
        await appendLog(pp, '[plugin] registration repair failed: ' + ((e && e.message) || String(e)));
      }
    }

    async function regenerateWatchdogIfStale() {
      // Test harnesses and development loads must not rewrite the real
      // daemon: DSH_DAEMON_AUTOREGEN=0 opts out of the boot-time sync.
      try {
        if (String(process.env.DSH_DAEMON_AUTOREGEN) === '0') return;
      } catch (e) {
        // Reading process.env cannot realistically throw, but if it does there
        // is still a log path worth trying — never break boot either way.
        try {
          const h = await homeAndDshHome();
          await appendLog(paths(h), '[plugin] could not read DSH_DAEMON_AUTOREGEN: ' + ((e && e.message) || String(e)));
        } catch (e2) { /* no log path available */ }
        return;
      }
      let cfg;
      let p;
      let upToDate = false;
      let persisted = { settings: {}, source: 'none' };
      try {
        const h = await homeAndDshHome();
        cfg = { home: h.home, dshHome: h.dshHome, port: DEFAULT_PORT };
        p = paths(cfg);
        const existing = await readFileSafe(p.watchdogJs);
        if (!existing) return; // daemon not installed
        const m = existing.match(/const GEN_VERSION = ['"]([^'"]+)['"]/);
        upToDate = !!(m && m[1] === currentVersion());
        persisted = await readPersistedSettings(p);
      } catch (e) {
        // Not installed / unreadable is normal; a discovery failure is not, and
        // used to be swallowed by an empty catch (issue #13, item 1).
        if (p) await appendLog(p, '[plugin] discovery failed: ' + ((e && e.message) || String(e)) + ' — drift repair skipped');
        return;
      }

      try {
        // Reuse the INSTALL port (issue #9). discover() treats an explicit
        // portArg as authoritative (it wins over ctx.webServer.port, DSH_WEB_PORT
        // and DEFAULT_PORT), and this boot hook used to forward the cfg.port
        // placeholder — DEFAULT_PORT — so every package upgrade rewrote the
        // generated script with `const PORT = 3080`, clobbered `.daemon-port`,
        // and left the watchdog health-checking a port nothing served: the web
        // was "unhealthy" forever and got restarted in a loop.
        //
        // `.daemon-port` is the contract written by install/reinstall. When it is
        // missing or unreadable (daemon registered before that file existed),
        // pass undefined so discover() can infer the live port from ctx.webServer
        // instead of guessing DEFAULT_PORT.
        const savedRaw = Number(((await readFileSafe(p.portFile)) || '').trim());
        const savedPort = Number.isInteger(savedRaw) && savedRaw >= 1 && savedRaw <= 65535 ? savedRaw : undefined;
        // Discover afresh first (process env, PATH, the running dsh); only if
        // that fails fall back to the persisted dshBin. Persisting it must not
        // shadow a dsh the user has since moved or replaced.
        let full;
        try {
          full = await discover(savedPort);
        } catch (e) {
          if (!persisted.settings.dshBin) throw e;
          full = await discover(savedPort, { DSH_DAEMON_DSH_BIN: persisted.settings.dshBin });
        }
        const pp = paths(full);
        // Registration drift is repaired even when the watchdog script itself is current:
        // an older install can have baked a since-deleted path (e.g. a /tmp staging home)
        // into the service registration, which the version check above cannot see.
        await repairRegistrationIfDrifted(full, pp);
        // Only a READABLE config means "settings current". A missing or corrupt
        // record is healed even when the script is up to date (the salvage above
        // keeps the old values instead of falling back to defaults).
        if (upToDate && persisted.source === 'config') return;
        // Persist the resolved settings BEFORE the early return too: the very
        // first boot after upgrading from a pre-config.json install heals the
        // record from the existing watchdog (salvage) and logs any change.
        const uopts = await updateConfig(undefined, pp, { persisted, dshBin: full.dshBin });
        const changes = diffSettings(persisted.settings, uopts);
        for (const c of changes) {
          await appendLog(pp, '[plugin] setting ' + c.key + ': ' + redactSettingValue(c.from) + ' -> ' + redactSettingValue(c.to));
        }
        await persistConfig(pp, uopts);
        if (upToDate) return; // script already current; the drift repair + config write were the work
        await shellMkdir(pp.dir, pp.logDir);
        await writeFile(pp.watchdogJs, watchdogScript(full, pp, uopts));
        await writeFile(pp.installed, new Date().toISOString());
        await writeFile(pp.portFile, String(full.port));
        let cliPath = null;
        try {
          cliPath = await generateCliWrapper(full, pp);
        } catch (e) { /* CLI is optional; watchdog is the load-bearing piece */ }
        // Restart the watchdog so the regenerated script is what runs.
        const plat = await platform();
        if (plat === 'mac' && !noSystem()) {
          // macOS: never nohup the resident watchdog from this web process.
          // A watchdog started here would inherit this web's TCC identity and
          // hand it to every future web it launches (the old fallback's bug).
          const viaLaunchd = await startWatchdogViaLaunchd(pp, { reloadPlist: false });
          if (!viaLaunchd.ok) {
            await shellRm(pp.watchdogPid);
            await sh('nohup ' + sq(full.nodePath) + ' ' + sq(pp.watchdogJs) + ' >> ' + sq(pp.watchdogLog) + ' 2>&1 &');
            await appendLog(pp, '[plugin] launchd watchdog restart failed (' + viaLaunchd.reason +
              '); fell back to nohup — macOS TCC identity will follow this web process');
          }
        } else {
          const wpid = ((await readFileSafe(pp.watchdogPid)) || '').trim();
          if (wpid && await pidAlive(wpid)) {
            if (await isWindows()) await sh('taskkill /PID ' + wpid + ' /F 2>$null', 8000);
            else await sh('kill -TERM ' + wpid + ' 2>/dev/null; sleep 1; kill -KILL ' + wpid + ' 2>/dev/null; true', 8000);
          }
          await shellRm(pp.watchdogPid);
          if (plat === 'mac') {
            await sh('nohup ' + sq(full.nodePath) + ' ' + sq(pp.watchdogJs) + ' >> ' + sq(pp.watchdogLog) + ' 2>&1 &');
          } else if (plat === 'linux') {
            await sh('nohup ' + sq(full.nodePath) + ' ' + sq(pp.watchdogJs) + ' >> ' + sq(pp.watchdogLog) + ' 2>&1 &');
          } else if (plat === 'win') {
            await sh('schtasks /Run /TN ' + TASK_NAME + ' 2>$null', 10000);
          }
        }
        // Log the regeneration (and the CLI path when one was written).
        const cliNote = cliPath ? '; CLI ' + cliPath : '';
        await appendLog(pp, '[plugin] regenerated watchdog (' + (currentVersion()) + ')' + cliNote);
      } catch (e) {
        // Best-effort, but not silent: the boot hook must never throw, yet a
        // failed regeneration has to leave a trace in the watchdog log.
        if (p) await appendLog(p, '[plugin] regenerate failed: ' + ((e && e.message) || String(e)));
      }
    }

    // ---- install / uninstall --------------------------------------------
    // DSH_DAEMON_NO_SYSTEM=1 skips real system registration (launchctl,
    // schtasks, systemd) so test harnesses and sandboxed installs can
    // exercise the full generation logic without touching the host. The
    // watchdog is still started directly (nohup) so behaviour stays real.
    function noSystem() {
      try { return String(process.env.DSH_DAEMON_NO_SYSTEM) === '1'; } catch (e) { return false; }
    }
    async function doInstall(portArg, envOverrides) {
      const lines = [];
      const say = (m) => lines.push(m);
      const cfg = await discover(portArg, envOverrides);
      // A registration baked with an ephemeral DSH_HOME (e.g. /tmp/dshd-*) rots as soon as
      // that temp dir is cleaned: the LaunchAgent keeps pointing at a deleted watchdog
      // script and supervision silently disappears, while status keeps reporting the
      // nohup-spawned watchdog as healthy. Register against the canonical home instead;
      // DSH_DAEMON_ALLOW_EPHEMERAL_HOME=1 opts out, and test runs (DSH_DAEMON_NO_SYSTEM=1)
      // are never redirected.
      const allowEphemeralHome = String(process.env.DSH_DAEMON_ALLOW_EPHEMERAL_HOME || '') === '1';
      const EPHEMERAL_HOME = /^(?:\/tmp\/|\/private\/tmp\/|\/var\/folders\/)/;
      if (!noSystem() && !allowEphemeralHome && EPHEMERAL_HOME.test(String(cfg.dshHome))) {
        const canonical = String(cfg.home).replace(/\/+$/, '') + '/.dsh';
        say('   \u26a0\ufe0f  DSH_HOME looks ephemeral: ' + cfg.dshHome);
        say('      registering with ' + canonical + ' instead (set DSH_DAEMON_ALLOW_EPHEMERAL_HOME=1 to keep it)');
        cfg.dshHome = canonical;
      }
      const p = paths(cfg);
      // Resolve settings (request overrides -> process env -> config.json ->
      // defaults) and persist the resolved values so the boot-time regenerate
      // cannot silently revert them (issue #13, item 4).
      const persisted = await readPersistedSettings(p);
      const uopts = await updateConfig(envOverrides, p, { persisted, dshBin: cfg.dshBin });
      await persistConfig(p, uopts);
      const settingChanges = diffSettings(persisted.settings, uopts);
      for (const c of settingChanges) {
        await appendLog(p, '[plugin] setting ' + c.key + ': ' + redactSettingValue(c.from) + ' -> ' + redactSettingValue(c.to));
      }
      const plat = await platform();
      const isMac = plat === 'mac';
      const isLinux = plat === 'linux';
      const isWin = plat === 'win';
      say('📦 Installing dsh daemon...');
      say('   Captured DSH_WEB_PORT=' + cfg.port + ' for the daemon service');
      say('   dsh CLI: ' + cfg.dshBin);
      say('   node: ' + cfg.nodePath);
      say('   pnpm: ' + (cfg.pnpmBin
        ? String(cfg.pnpmBin).replace(PNPM_POWERSHELL_PREFIX, 'powershell -File ')
        : 'not found (automatic updates disabled until one is installed)'));
      await shellMkdir(p.dir, p.logDir);
      await writeFile(p.watchdogJs, watchdogScript(cfg, p, uopts));
      say('   Wrote watchdog script: ' + p.watchdogJs);
      say('   Auto-update: ' + (uopts.autoUpdate ? 'enabled (every ' + formatDuration(uopts.updateIntervalMs) + ', mode ' + uopts.updateMode + ')' : 'disabled'));
      say('   Web launch flags: ' + (dshNoOpenSupported(cfg.dshVersion)
        ? '--no-open (dsh ' + (cfg.dshVersion || '?') + ' >= ' + DSH_NO_OPEN_MIN + ')'
        : 'none (dsh ' + (cfg.dshVersion || 'unknown') + ' predates ' + DSH_NO_OPEN_MIN + ') — no browser popup on this dsh anyway'));
      say('   Web auth: ' + (dshTokenAuthSupported(cfg.dshVersion)
        ? 'token mode (dsh ' + (cfg.dshVersion || '?') + ' >= ' + DSH_TOKEN_AUTH_MIN + ') — watchdog opens the launch-token URL once per launch to seed the 30d cookie' + (uopts.openBrowser ? '' : ' (browser open disabled via DSH_DAEMON_OPEN_BROWSER=0; URL written to ' + p.webAuthUrl + ')')
        : 'not applicable (dsh ' + (cfg.dshVersion || 'unknown') + ' predates ' + DSH_TOKEN_AUTH_MIN + ')'));
      await writeFile(p.installed, new Date().toISOString());
      await writeFile(p.portFile, String(cfg.port));
      // Never clear the manual-stop marker here (issue #13, item 5): a
      // reinstall is an uninstall+install, and silently resuming monitoring
      // after `dsh_daemon_stop` can launch dsh web against the user's wish.
      // Only start (and uninstall with purge) clears it.
      if (isMac) {
        await writeFile(p.plist, plistContent(cfg, p));
        say('   Wrote LaunchAgent: ' + p.plist);
        if (noSystem()) {
          say('   [test] skipped launchd registration (DSH_DAEMON_NO_SYSTEM=1)');
          await sh('nohup ' + sq(cfg.nodePath) + ' ' + sq(p.watchdogJs) + ' >> ' + sq(p.watchdogLog) + ' 2>&1 &');
          say('   Started watchdog for the current session');
        } else {
          const res = await startWatchdogViaLaunchd(p, { reloadPlist: true });
          if (!res.ok && res.stage === 'load') throw new Error('launchctl load failed: ' + res.reason);
          say('   Registered with launchd (RunAtLoad + KeepAlive)');
          if (res.ok) {
            say('   Watchdog started for the current session (launchd PID ' + res.pid + ')');
          } else {
            await shellRm(p.watchdogPid);
            await sh('nohup ' + sq(cfg.nodePath) + ' ' + sq(p.watchdogJs) + ' >> ' + sq(p.watchdogLog) + ' 2>&1 &');
            say('   ⚠️  launchd did not start the watchdog (' + res.reason +
              ') — started it directly; its TCC identity follows this shell, not launchd');
          }
        }
      } else if (isLinux) {
        if (noSystem()) {
          say('   [test] skipped systemd/cron registration (DSH_DAEMON_NO_SYSTEM=1)');
        } else {
          const probe = await sh('systemctl --user status 2>/dev/null; echo ok', 8000);
          if (probe.exitCode === 0) {
            try {
              await sh('mkdir -p ' + sq(p.unitDir));
              await writeFile(p.unit, systemdUnit(cfg, p));
              say('   Wrote systemd user unit: ' + p.unit);
              await sh('systemctl --user daemon-reload', 15000);
              await sh('systemctl --user enable --now ' + SYSTEMD_UNIT, 20000);
              say('   Registered with systemd (Restart=always)');
              say('   ℹ️  For service start without a user session: loginctl enable-linger');
            } catch (err) {
              await sh('rm -f ' + sq(p.unit) + '; true');
              say('   systemd registration failed, falling back to cron: ' + (err && err.message));
              await cronInstall(cfg, p, say);
            }
          } else {
            await cronInstall(cfg, p, say);
          }
        }
        await sh('nohup ' + sq(cfg.nodePath) + ' ' + sq(p.watchdogJs) + ' >> ' + sq(p.watchdogLog) + ' 2>&1 &');
        say('   Started watchdog for the current session');
      } else if (isWin) {
        const username = await shOut('whoami', 8000);
        await writeFile(p.vbs, vbsContent(cfg, p));
        say('   Wrote watchdog launcher: ' + p.vbs);
        if (noSystem()) {
          say('   [test] skipped Task Scheduler registration (DSH_DAEMON_NO_SYSTEM=1)');
          await sh('Start-Process -FilePath ' + psq(cfg.nodePath) + ' -ArgumentList ' + psq(p.watchdogJs) + ' -WindowStyle Hidden');
          say('   Started watchdog for the current session');
        } else {
          await writeFile(p.taskXml, taskXmlContent(cfg, p, username || ''));
          // schtasks requires the task XML in UTF-16LE with a BOM; fs writes
          // UTF-8, so re-encode in-place with PowerShell.
          const enc = await sh('$p=' + psq(p.taskXml) + '; $c=[IO.File]::ReadAllText($p); [IO.File]::WriteAllText($p, $c, [Text.Encoding]::Unicode)');
          if (enc.exitCode !== 0) throw new Error('failed to encode task XML as UTF-16: ' + (enc.stderr || enc.stdout));
          say('   Wrote Task Scheduler XML: ' + p.taskXml);
          await sh('schtasks /Delete /TN ' + TASK_NAME + ' /F 2>$null', 10000);
          const create = await sh('schtasks /Create /TN ' + TASK_NAME + ' /XML ' + psq(p.taskXml) + ' /F', 20000);
          if (create.exitCode !== 0) throw new Error('schtasks /Create failed (exit ' + create.exitCode + '): ' + (create.stderr || create.stdout));
          say('   Registered with Task Scheduler (task: ' + TASK_NAME + ', restart-on-failure enabled)');
          const run = await sh('schtasks /Run /TN ' + TASK_NAME, 10000);
          if (run.exitCode !== 0) say('   ⚠️  schtasks /Run failed (exit ' + run.exitCode + '), task will start at next logon');
          else say('   Started watchdog task for the current session');
        }
      } else {
        throw new Error('Unsupported platform: ' + plat);
      }
      try {
        const cliPath = await generateCliWrapper(cfg, p);
        say('   Wrote CLI: ' + cliPath + ' — run `dsh-daemon help`');
        const localBin = String(cfg.home) + '/.local/bin';
        if (cliPath.indexOf(localBin + '/') === 0 && !(await dirOnPath(localBin))) {
          say('   ⚠️  ' + localBin + ' is not on PATH — add it to your shell profile');
          say('      (e.g. echo \'export PATH="$HOME/.local/bin:$PATH"\' >> ~/.bashrc) and reopen the terminal');
        }
      } catch (e) {
        say('   ⚠️  failed to write the dsh-daemon CLI: ' + (e && e.message));
      }
      if (await existsFile(p.stopped)) {
        say('   ⏸ monitoring stays paused (.daemon-stopped kept) — run dsh_daemon_start to resume');
      }
      const paused = await existsFile(p.stopped);
      say('');
      if (paused) {
        say('✅ Daemon installed, but monitoring is PAUSED (.daemon-stopped is still present):');
        say('   • Nothing is started on login and the watchdog will not restart dsh web');
        say('   • Run dsh_daemon_start when you want auto-start/self-heal back');
      } else {
        say('✅ Daemon installed. The dsh web server will now:');
        say('   • Start automatically on login');
        say('   • Restart automatically after sleep/wake');
        say('   • Self-heal if the server becomes unresponsive');
      }
      say('');
      say('Available tools:');
      say('   dsh_daemon_status      — show daemon + watchdog + server status');
      say('   dsh_daemon_logs        — show dsh web + watchdog logs (startup failures)');
      say('   dsh_daemon_start       — resume monitoring (clears stopped flag)');
      say('   dsh_daemon_stop        — pause monitoring (watchdog will not restart)');
      say('   dsh_daemon_reinstall   — refresh registration after upgrade or port change');
      say('   dsh_daemon_uninstall   — remove daemon registration');
      say('');
      say('Terminal: dsh-daemon logs — last log lines when dsh web fails to start.');
      say('');
      say('Port changes: pass port to dsh_daemon_install/reinstall, or set DSH_WEB_PORT.');
      return lines.join('\n');
    }

    async function cronInstall(cfg, p, say) {
      const line = '@reboot ' + cfg.nodePath + ' ' + p.watchdogJs + ' >> ' + p.watchdogLog + ' 2>&1';
      const current = await shOut('crontab -l 2>/dev/null', 8000);
      if (current.split('\n').some((l) => l.indexOf(p.watchdogJs) !== -1)) {
        say('   cron @reboot entry already exists');
      } else {
        const next = current ? current + '\n' + line + '\n' : line + '\n';
        const r = await sh('printf \'%s\n\' ' + sq(next) + ' | crontab -', 8000);
        if (r.exitCode !== 0) {
          say('   ⚠️  crontab update failed: ' + (r.stderr || r.stdout));
          say('   Auto-start on reboot unavailable; run dsh_daemon_install again after each reboot');
        } else say('   Added cron @reboot entry (no systemd detected)');
      }
    }

    // Default purge=true: a bare/forgotten call is an UNINSTALL and must remove
    // config.json and the manual-stop marker. reinstall explicitly passes
    // false so the settings and a user's `dsh_daemon_stop` survive the
    // uninstall+install pair (issue #13, items 4 and 5).
    async function doUninstall(purge) {
      const shouldPurge = purge === undefined ? true : !!purge;
      const lines = [];
      const say = (m) => lines.push(m);
      const { home, dshHome } = await homeAndDshHome();
      const p = paths({ home, dshHome });
      const plat = await platform();
      const isMac = plat === 'mac';
      const isLinux = plat === 'linux';
      const isWin = plat === 'win';
      say('🗑  Uninstalling dsh daemon...');
      const wpid = ((await readFileSafe(p.watchdogPid)) || '').trim();
      if (wpid) {
        if (isWin) {
          await sh('taskkill /PID ' + wpid + ' /F 2>$null', 8000);
        } else {
          await sh('kill -TERM ' + wpid + ' 2>/dev/null; sleep 1; kill -KILL ' + wpid + ' 2>/dev/null; true', 8000);
        }
        say('   Stopped watchdog (PID ' + wpid + ')');
      }
      if (isMac) {
        if (noSystem()) {
          say('   [test] skipped launchd unload (DSH_DAEMON_NO_SYSTEM=1)');
          await shellRm(p.plist);
        } else {
          await sh('launchctl unload -w ' + sq(p.plist) + ' 2>/dev/null; true');
          await shellRm(p.plist);
          say('   Removed LaunchAgent plist and unloaded from launchd');
        }
      } else if (isLinux) {
        if (noSystem()) {
          say('   [test] skipped systemd/cron removal (DSH_DAEMON_NO_SYSTEM=1)');
          await shellRm(p.unit);
        } else if (await existsFile(p.unit)) {
          await sh('systemctl --user disable --now ' + SYSTEMD_UNIT + ' 2>/dev/null; true', 15000);
          await shellRm(p.unit);
          await sh('systemctl --user daemon-reload 2>/dev/null; true', 15000);
          say('   Removed systemd user unit');
        } else {
          try {
            const cur = await shOut('crontab -l 2>/dev/null', 8000);
            const next = cur.split('\n').filter((l) => l.indexOf('dsh-watchdog') === -1 && l.indexOf('watchdog.js') === -1).join('\n');
            await sh('printf \'%s\n\' ' + sq(next) + ' | crontab -', 8000);
            say('   Removed cron @reboot entry');
          } catch (e) { /* no cron */ }
        }
      } else if (isWin) {
        if (noSystem()) {
          say('   [test] skipped Task Scheduler removal (DSH_DAEMON_NO_SYSTEM=1)');
        } else {
          await sh('schtasks /End /TN ' + TASK_NAME + ' 2>$null', 8000);
          await sh('schtasks /Delete /TN ' + TASK_NAME + ' /F 2>$null', 8000);
          say('   Removed Task Scheduler entry (' + TASK_NAME + ')');
        }
      }
      try {
        const cfg = await discover();
        const cliPath = await cliWrapperPath(cfg);
        await shellRm(cliPath);
        say('   Removed CLI: ' + cliPath);
      } catch (e) { /* nothing to remove */ }
      // Generation bookkeeping leaves together: pid + start time + token anchor +
      // auth URL describe ONE dsh web process. Deleting the anchor but keeping
      // `.dsh-web.started` (as this list used to) made status report the previous
      // generation's age as if the current one had been up that long.
      const stateFiles = [p.installed, p.portFile, p.restartLock, p.webPid, p.webStarted, p.watchdogPid, p.watchdogJs, p.webLauncher, p.vbs, p.taskXml, p.updateCheck, p.updatePending, p.updateLock, p.webAuthUrl, p.webLogOffset, p.webAuthOpened, p.pluginless, p.noPm, p.pathAdvisory, p.restartRequest, p.restartStatus, p.restartStatusLock, p.restartSpawn];
      // The runtime marker describes a dsh web process that may still be running
      // (uninstall stops the watchdog, not the web). Keep it unless the caller
      // asked for a full purge, so a surviving web still reports `Loaded: <v>`
      // instead of degrading to `unknown`; the reader only trusts a live pid.
      if (shouldPurge) stateFiles.push(p.stopped, p.config, p.runtime);
      await shellRm(...stateFiles);
      if (shouldPurge && !(await isWindows())) {
        // Per-attempt staging files from interrupted atomic writes, plus the
        // fixed config.json.tmp name used by v0.1.36 round-2 installs.
        try { await sh('rm -f ' + sq(p.config + '.tmp') + ' ' + sq(p.config) + '.*.tmp'); } catch (e) { /* best-effort */ }
      }
      if (!shouldPurge) {
        if (await existsFile(p.stopped)) say('   ⏸ kept .daemon-stopped (monitoring stays paused)');
        if (await existsFile(p.config)) say('   kept config.json (installation settings survive)');
      }
      say('');
      say('✅ Daemon uninstalled. dsh web returns to manual behavior.');
      return lines.join('\n');
    }

    // ---- status / start / stop / logs ------------------------------------
    // systemctl prints a pointer to the detail command when a unit fails
    // ("See 'systemctl status' / 'journalctl -xe'"); every daemon failure path
    // prints the same kind of pointer to `dsh-daemon logs`, plus the raw paths
    // so the details are reachable even without the generated CLI on PATH.
    function logsCommandHint(p) {
      return 'dsh-daemon logs -n 100  (raw logs: ' + p.logDir + '/dsh-web.log, ' + p.logDir + '/watchdog.log)';
    }
    // ---- "port answers but /health is unusable" = dsh alive, our route not -
    // /health is registered by THIS plugin (the webServer.register call near the
    // bottom of this file), so a profile where the plugin is not active answers
    // 404 while dsh web itself is perfectly alive. The generated watchdog used
    // to read that as "unhealthy", restart forever, and every restart minted a
    // new generation -> a new browser tab. When it gives up it records the fact
    // in .daemon-pluginless; both status surfaces read that file so the user
    // sees the cause instead of "still starting"/"unhealthy".
    //
    // parsePluginlessState() and pluginlessStatusLine() are INJECTED verbatim
    // into the generated watchdog (watchdogScript(), via .toString()), so the
    // template printStatus() and doStatus() below parse the same file with the
    // same rules and print the SAME line. Keep them self-contained: they run
    // inside the generated script, which has none of this module's state.
    function parsePluginlessState(raw) {
      if (!raw) return null;
      var o = null;
      try { o = JSON.parse(String(raw)); } catch (e) { return null; }
      if (!o || typeof o !== 'object') return null;
      // Only OUR give-up record counts; a hand-written or foreign file is ignored.
      // The give-up branch writes exactly the codes a restart cannot fix, so the
      // reader accepts the same set — a wider reader could surface a verdict for
      // a state the writer never produces.
      var oc = Number(o.code);
      if (oc !== 404 && oc !== 401 && oc !== 403) return null;
      // The record says WHERE and WHEN the give-up happened, never WHO: a pid in
      // this file goes stale on the next restart (and can be reused by another
      // process), so both status surfaces read the LIVE pid instead. An older
      // file that still carries `pid` is read fine — the field is just ignored.
      var port = Number(o.port);
      return {
        code: oc,
        port: Number.isFinite(port) && port > 0 ? port : null,
        since: typeof o.since === 'string' && o.since ? o.since : null,
      };
    }
    // Why OUR /health route is unusable while dsh core still answers. The code
    // matters: 404 = the plugin is not mounted, 401/403 = the route sits behind
    // the web server's auth fence, anything else = the route itself failed.
    // Self-contained (string+number arithmetic only): it is injected verbatim
    // into the generated script via toString().
    // Compact, human-scale age ("up 3d 4h" / "up 2h 15m" / "up 12m 30s").
    // Pure and dependency-free: injected into the generated script via toString().
    function formatUptime(ms) {
      var s = Math.floor(Number(ms) / 1000);
      if (!(s > 0)) return '';
      var d = Math.floor(s / 86400);
      var h = Math.floor((s % 86400) / 3600);
      var m = Math.floor((s % 3600) / 60);
      if (d > 0) return d + 'd ' + h + 'h';
      if (h > 0) return h + 'h ' + m + 'm';
      if (m > 0) return m + 'm ' + (s % 60) + 's';
      return s + 's';
    }
    function healthRouteHint(code) {
      if (Number(code) === 404) {
        return 'the dsh-daemon plugin is not active in the profile this daemon launches';
      }
      if (Number(code) === 401 || Number(code) === 403) {
        return 'the route is behind the web server\'s auth fence, so the cookie-less health probe is rejected';
      }
      return 'the route did not answer 200 (server-side fault or a timeout)';
    }
    // The one wording for "dsh web is alive, this plugin's /health is unusable".
    // Printed by the generated printStatus() and by doStatus() — keep both on
    // this single function so the template and the plugin can never drift apart.
    function pluginlessStatusLine(port, pid, code) {
      var c = Number(code) || 404;
      return '   Web server: ⚠️  alive but /health is ' + c + ' on 127.0.0.1:' + port +
        (pid ? ' (PID ' + pid + ')' : '') +
        ' — ' + healthRouteHint(c) + ', so restarting cannot fix it' +
        '; fix: dsh_daemon_reinstall (details: dsh-daemon logs)';
    }
    /** Size of a file in bytes, via the fs service with a shell fallback. */
    async function fileSize(absPath) {
      try {
        const fs = ctx.fs;
        if (fs) {
          const st = await fs.stat(await fs.resolve(absPath));
          if (st && typeof st.size === 'number') return st.size;
        }
      } catch (e) { /* fall through to the shell */ }
      const win = await isWindows();
      const out = await shOut(win
        ? '(Get-Item -LiteralPath ' + psq(absPath) + ').Length'
        : 'wc -c < ' + sq(absPath) + ' 2>/dev/null', 10000);
      const n = parseInt(String(out).trim(), 10);
      return Number.isFinite(n) ? n : null;
    }
    // Auth URL that belongs to the RUNNING dsh web process, or null.
    // Plugin-side twin of currentRunAuthUrl() in the generated watchdog — the
    // verdict rules MUST stay identical (test/web-auth-refresh.test.js pins
    // them): only a token line at/after the run anchor counts, an absent OR
    // mismatched anchor means "cannot tell" (never guess from an older run),
    // the LAST matching line of the window wins, and on win32 the log is
    // recreated per run so size < base means the whole file is this run.
    //
    // Both sides reduce the SAME window ([max(anchor, EOF - 8MB), EOF)) to one
    // line, because generic shell output is capped at ~64KB (dsh bash-local
    // maxOutputBytes) and a raw tail would be truncated arbitrarily:
    //   posix: `tail -c +<anchor+1> | grep -o <pattern> | tail -1` (tiny output)
    //   win32: a .NET byte-range read from the anchor with the same 8MB cap
    //          (no -Raw of the whole log, no line-count window that would turn
    //          stale once a generation logs more than a few thousand lines)
    // The pattern carries OUR PORT: the last `dsh web:` line of the window may
    // belong to another dsh web instance (another --port), and dropping it only
    // afterwards in extractTokenUrl would make status report "stale" where the
    // watchdog reports the current URL. Host is deliberately NOT hardcoded.
    async function currentRunAuthUrl(p, port) {
      const pnum = String(port || '').replace(/[^0-9]/g, '');
      if (!pnum) return null;
      const raw = await readFileSafe(p.webLogOffset);
      if (!raw) return null;
      let meta = null;
      try { meta = JSON.parse(raw); } catch (e) { return null; }
      const base = meta && typeof meta.base === 'number' && meta.base >= 0 ? meta.base : null;
      if (base === null) return null;
      // Same generation test as runLogBase() on the watchdog side: the anchor
      // must describe the generation WEB_STARTED names, otherwise it is stale
      // bookkeeping from a previous process (e.g. a reset without a rewrite).
      const startedAt = Number(((await readFileSafe(p.webStarted)) || '').trim());
      if (!Number.isFinite(startedAt) || startedAt <= 0 || meta.started !== startedAt) return null;
      const size = await fileSize(p.webLog);
      if (!size) return null;
      const start = size < base ? 0 : base; // win32 truncation -> whole file
      if (size <= start) return null;
      const win = await isWindows();
      let script = null;
      if (win) {
        // .NET regex: whitespace-free runs, so a match can never cross lines.
        const pattern = 'dsh web: http\\S*:' + pnum + '/\\S*\\?token=\\S*';
        script = '$fs=$null;'
          + 'try{'
          + '$fs=[System.IO.File]::OpenRead(' + psq(p.webLog) + ');'
          + '$size=$fs.Length;'
          + 'if($size -gt ' + start + '){'
          + '$from=[Math]::Max(' + start + ',$size-' + WEB_AUTH_SCAN_MAX_BYTES + ');'
          + '$len=[int]($size-$from);'
          + '$fs.Position=$from;'
          + '$buf=New-Object byte[] $len;'
          + '$n=$fs.Read($buf,0,$len);'
          + '$txt=[System.Text.Encoding]::UTF8.GetString($buf,0,$n);'
          + '$m=[regex]::Matches($txt,' + psq(pattern) + ');'
          + 'if($m.Count -gt 0){$m[$m.Count-1].Value}'
          + '}'
          + '}finally{if($fs){$fs.Dispose()}}';
      } else {
        // BRE: `?` and `*` behave as literals/quantifiers as written; the only
        // quantifier we rely on is `*` on a negated class.
        const pattern = 'dsh web: http[^ ]*:' + pnum + '/[^ ]*?token=[^ ]*';
        // Same window as the watchdog's backward scan: [max(anchor, EOF-8MB), EOF).
        const from = Math.max(start, size - WEB_AUTH_SCAN_MAX_BYTES);
        script = 'tail -c +' + String(from + 1) + ' ' + sq(p.webLog)
          + ' 2>/dev/null | grep -a -o -e ' + sq(pattern) + ' | tail -n 1';
      }
      const text = (await shOut(script, 20000)).trim();
      if (!text) return null;
      return extractTokenUrl(text, port);
    }
    async function doStatus() {
      const lines = [];
      const say = (m) => lines.push(m);
      const { home, dshHome } = await homeAndDshHome();
      const p = paths({ home, dshHome });
      if (!(await existsFile(p.installed))) {
        say('🔕 Daemon: not installed');
        say('   Run dsh_daemon_install to enable auto-start and auto-restart');
        return lines.join('\n');
      }
      const since = ((await readFileSafe(p.installed)) || 'unknown').trim();
      const port = ((await readFileSafe(p.portFile)) || String(DEFAULT_PORT)).trim();
      say('🔔 Daemon: installed (since ' + since + ')');
      say('   Current port: ' + port);
      // Bookmarkable browser restart entry (issue #11); the Web GUI also shows a
      // row in Settings → General → Updates (lib/client.js).
      say('   Restart:  /dsh-daemon/ui on the GUI host:port (port ' + port + '); or Settings → General → Updates in the web GUI');
      const profile = (await envVal('DSH_DAEMON_PROFILE')) || 'web';
      const pkgJsonRaw = await readFileSafe(paths({ home, dshHome }, profile).profilePkgJson);
      let local = 'unknown';
      if (pkgJsonRaw) {
        try { local = JSON.parse(pkgJsonRaw).version || 'unknown'; } catch (e) { /* keep unknown */ }
      }
      // Installed vs loaded (issue #32): identical => one line, otherwise say
      // plainly which version this web is still executing and that a restart is
      // what activates the installed one.
      const rtMarker = await readRuntimeMarker(p);
      const rtLoaded = rtMarker && typeof rtMarker.version === 'string' && rtMarker.version
        && rtMarker.pid && await pidAlive(rtMarker.pid)
        ? { loaded: rtMarker.version, pid: rtMarker.pid, startedAt: rtMarker.startedAt } : null;
      for (const line of runtimeVersionLines(local, rtLoaded)) say(line);
      const pending = ((await readFileSafe(p.updatePending)) || '').trim();
      const check = await readCheckState();
      if (pending) {
        say('   Update: ⏳ v' + pending + ' downloaded — restart dsh web to activate');
      } else if (check) {
        const when = check.checkedAt ? ' (checked ' + String(check.checkedAt).replace('T', ' ').replace(/\.\d+Z$/, 'Z') + ')' : '';
        const map = {
          'up-to-date': '✅ up to date',
          'update-available': '📦 newer version ' + (check.latest || '') + ' available — run dsh_daemon_update with apply:true',
          'manual-major': '⚠️  new major version ' + (check.latest || '') + ' — run dsh_daemon_update manually',
          'pending-restart': '⏳ v' + (check.latest || '') + ' downloaded — restart dsh web to activate',
          'restart-scheduled': '🔄 v' + (check.latest || '') + ' downloaded — idle-aware restart scheduled',
          'restarted': '✅ updated to ' + (check.latest || ''),
          'locked': '🔒 update in progress' + updateLockDetail(check),
          'error': '⚠️  update check failed: ' + (check.error || 'error'),
          'disabled': '🚫 auto-update disabled',
        };
        say('   Update: ' + (map[check.action] || String(check.action)) + when);
      }
      const wpid = ((await readFileSafe(p.watchdogPid)) || '').trim();
      if (wpid && await pidAlive(wpid)) say('   Watchdog: ✅ running (PID ' + wpid + ')');
      else if (wpid) say('   Watchdog: ⚠️  registered but process not found (will restart on next login)');
      else say('   Watchdog: ⏳ not yet started (starts on next login or reboot)');
      if (await existsFile(p.stopped)) say('   Server:   ⏸  manually stopped — run dsh_daemon_start to resume monitoring');
      const webPid = ((await readFileSafe(p.webPid)) || '').trim();
      const win = await isWindows();
      const code = await shOut(win
        ? 'curl.exe -s -o NUL -w "%{http_code}" --max-time 5 http://127.0.0.1:' + port + '/health'
        : "curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:" + port + '/health');
      if (code === '200') {
        let alive = false;
        if (webPid) alive = await pidAlive(webPid);
        // Same source and same wording as the template's printStatus().
        const startedRaw = Number(((await readFileSafe(p.webStarted)) || '').trim());
        const healthyUpMs = Number.isFinite(startedRaw) && startedRaw > 0 ? Date.now() - startedRaw : 0;
        const upTxt = healthyUpMs > 0 ? ' · up ' + formatUptime(healthyUpMs) : '';
        say('   Web server: ✅ healthy on 127.0.0.1:' + port + (alive ? ' (PID ' + webPid + ')' : '') + upTxt);
      } else {
        // A booting dsh web reports no /health yet: say so instead of claiming
        // the server is broken while it is inside its startup grace.
        const startedAt = Number(((await readFileSafe(p.webStarted)) || '').trim());
        const upMs = Number.isFinite(startedAt) && startedAt > 0 ? Date.now() - startedAt : 0;
        // Display the SAME effective value the watchdog/restart route use
        // (env > persisted > default), not just the env half.
        const graceMs = await effectiveStartupGraceMs(p);
        const pidAliveNow = webPid ? await pidAlive(webPid) : false;
        // /health is OUR route: 404 while dsh itself answers proves this plugin is
        // not active in the profile the daemon launches, so a restart cannot fix
        // it. The generated watchdog records that in .daemon-pluginless once it
        // gives up; the verdict below and its wording MUST stay in sync with the
        // template printStatus() (one shared pluginlessStatusLine, one shared
        // parsePluginlessState — see the comment above them).
        // The pid shown is the LIVE one from .dsh-web.pid: the state file records
        // only where/when the give-up happened, and a record from another port is
        // still reported (the daemon is stopped either way).
        // Any non-200 health with a give-up record means the watchdog is in
        // "stopped restarting" — not just the 404 case.
        const pluginless = (code === '404' || code === '401' || code === '403')
          ? parsePluginlessState(await readFileSafe(p.pluginless)) : null;
        const pluginlessLine = pluginless
          ? pluginlessStatusLine(port, Number(webPid) || null, pluginless.code)
          : null;
        if (pluginlessLine) {
          say(pluginlessLine);
        } else if (pidAliveNow && upMs > 0 && upMs < graceMs) {
          say('   Web server: ⏳ still starting on 127.0.0.1:' + port + ' (PID ' + webPid + ', ' + Math.round(upMs / 1000) + 's of ' + Math.round(graceMs / 1000) + 's startup grace)');
          say('                — a slow boot is not a failure; the watchdog only restarts after the grace');
        } else if (pidAliveNow) {
          say('   Web server: ❌ unhealthy on 127.0.0.1:' + port + ' (HTTP ' + (code || 'timeout') + ', PID ' + webPid + ' up ' + Math.round(upMs / 1000) + 's without serving /health — the watchdog restarts it)');
        } else {
          say('   Web server: ❌ unhealthy on 127.0.0.1:' + port + ' (HTTP ' + (code || 'timeout') + '; no managed web process running)');
        }
        const webTail = await shOut(win
          ? 'Get-Content -Tail 3 -Path ' + psq(p.logDir + '/dsh-web.log')
          : 'tail -n 3 ' + sq(p.logDir + '/dsh-web.log') + ' 2>/dev/null', 5000);
        if (webTail) {
          say('   Web log (' + p.logDir + '/dsh-web.log):');
          for (const l of webTail.split('\n')) say('     | ' + l);
        }
        say('   Details: ' + logsCommandHint(p));
      }
      // Auth URL: say whether the recorded one belongs to the RUNNING dsh web
      // process. Verdict order is identical to the generated watchdog's
      // printStatus() (keep them in sync):
      //   recorded == current run URL -> valid
      //   a URL is recorded but is not the current run's -> stale
      //   nothing recorded -> not captured yet
      // A dead token must never be advertised as "valid while this web process
      // runs" — that is the bug this whole anchor exists for.
      const recordedUrl = ((await readFileSafe(p.webAuthUrl)) || '').trim();
      const runUrl = await currentRunAuthUrl(p, port);
      if (recordedUrl && runUrl && recordedUrl === runUrl) say('   Web auth URL: ' + recordedUrl + ' (valid while this web process runs)');
      else if (recordedUrl) say('   Web auth URL: ⚠️  stale — ' + recordedUrl + ' (from a previous dsh web process; run dsh-daemon restart)');
      else say('   Web auth URL: ⏳ not captured yet (dsh web has not printed its token line)');
      // Raw context, printed for every verdict (healthy / unhealthy / pluginless):
      // a "dsh web still starting" line here is a historical log echo, not the
      // verdict — hiding it would cost diagnostic visibility for the sake of a
      // substring assertion.
      const tail = await shOut(win
        ? 'Get-Content -Tail 5 -Path ' + psq(p.watchdogLog)
        : 'tail -n 5 ' + sq(p.watchdogLog) + ' 2>/dev/null', 5000);
      if (tail) {
        say('');
        say('   Last watchdog log lines:');
        for (const l of tail.split('\n')) say('     ' + l);
      }
      return lines.join('\n');
    }

    async function doStart() {
      const lines = [];
      const say = (m) => lines.push(m);
      const win = await isWindows();
      const { home, dshHome } = await homeAndDshHome();
      const p = paths({ home, dshHome });
      await shellRm(p.stopped);
      say('▶️  Monitoring resumed (stopped flag cleared).');
      const wpid = ((await readFileSafe(p.watchdogPid)) || '').trim();
      const startPlat = await platform();
      if (!(wpid && await pidAlive(wpid))) {
        const nodePath = await shOut('node -e "console.log(process.execPath)"');
        let startedByLaunchd = false;
        if (startPlat === 'mac' && !noSystem()) {
          if (await existsFile(p.plist)) {
            const res = await startWatchdogViaLaunchd(p, { reloadPlist: false });
            if (res.ok) {
              say('   Watchdog was not running — started it via launchd (PID ' + res.pid + ').');
              startedByLaunchd = true;
            } else {
              say('   ⚠️  launchd could not start the watchdog (' + res.reason + ') — falling back to a direct start.');
            }
          } else {
            say('   ⚠️  LaunchAgent plist is missing (' + p.plist + ') — falling back to a direct start; run dsh_daemon_install to restore it.');
          }
        }
        if (!startedByLaunchd) {
          if (win) {
            await sh('Start-Process -FilePath ' + psq(nodePath) + ' -ArgumentList ' + psq(p.watchdogJs) + ' -WindowStyle Hidden');
          } else {
            await sh('nohup ' + sq(nodePath) + ' ' + sq(p.watchdogJs) + ' >> ' + sq(p.watchdogLog) + ' 2>&1 &');
          }
          say('   Watchdog was not running — started it.');
        }
      } else if (startPlat === 'mac' && !noSystem()) {
        // A live PID that launchd does not own is an orphan from an older
        // nohup/regeneration path. Take it over now so future restarts inherit
        // launchd's (node's) TCC identity instead of the orphan's chain.
        const st = supervisorJobStatus(LABEL);
        if (st.ok && st.pid !== Number(wpid) && await isWatchdogPidOnMac(Number(wpid))) {
          const res = await startWatchdogViaLaunchd(p, { reloadPlist: false });
          if (res.ok) say('   Replaced watchdog PID ' + wpid + ' (outside launchd) with launchd-owned PID ' + res.pid + '.');
          else say('   ⚠️  could not move the resident watchdog under launchd (' + res.reason + ').');
        }
      }
      const port = ((await readFileSafe(p.portFile)) || String(DEFAULT_PORT)).trim();
      const healthy = (await shOut(win
        ? 'curl.exe -s -o NUL -w "%{http_code}" --max-time 5 http://127.0.0.1:' + port + '/health'
        : "curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:" + port + '/health')) === '200';
      if (!healthy) {
        // Launch on the SAME port that was just probed: `.daemon-port` is the
        // daemon's contract, while discover() infers the CURRENT session's port.
        // Using discover() here meant "probe A, start B" whenever the two differ
        // (and B is often already taken by that very session => EADDRINUSE).
        const portNum = Number(port);
        const cfg = await discover(Number.isInteger(portNum) && portNum > 0 && portNum < 65536 ? portNum : undefined);
        const webLog = p.logDir + '/dsh-web.log';
        await shellMkdir(p.logDir);
        const webArgs = ['web', '--port', String(cfg.port)];
        if (dshNoOpenSupported(cfg.dshVersion)) webArgs.push('--no-open');
        // Anchor the generation the same way the watchdog's doLaunch() does:
        // without it the auth chain (and status) cannot tell which token line
        // belongs to this process, so a plugin-launched dsh web would never get
        // its URL captured. base = log size BEFORE the launch.
        const startedAt = Date.now();
        let logBase = 0;
        if (!win) logBase = (await fileSize(webLog)) || 0;
        let r;
        if (win) {
          // Rotate + hand a REAL file handle to dsh web through the launcher
          // (Start-Process cannot redirect a long-running child: its pipe is
          // pumped by the wrapper, which exits at once, so the token line —
          // printed after the plugin loader settles — was always dropped).
          // The log is recreated by the launcher, so this run starts at 0.
          await sh('if (Test-Path ' + psq(webLog) + ') { Move-Item -Force ' + psq(webLog) + ' ' + psq(webLog + '.1') + ' }');
          const profileName = (await envVal('DSH_DAEMON_PROFILE')) || 'web';
          const webCwd = String(cfg.dshHome + '/profiles/' + profileName).replace(/\\/g, '/');
          // dsh web's cwd is now set explicitly by the launcher (the watchdog
          // pins the same path), so it must exist: a missing profile dir makes
          // the launcher's spawn fail with ENOENT while Start-Process still
          // returns 0 (see the PID check below).
          await shellMkdir(webCwd);
          // A stale pid file from the previous generation would make the launch
          // look successful; the launcher writes this one itself.
          await shellRm(p.webPid);
          let launcherError = null;
          try {
            await writeFile(p.webLauncher, webLauncherSource({
              node: cfg.nodePath,
              args: [cfg.dshBin].concat(webArgs),
              log: webLog,
              pid: p.webPid,
              cwd: webCwd,
            }));
          } catch (e) {
            launcherError = (e && e.message) || String(e);
            say('   ⚠️  Cannot write the web launcher (' + p.webLauncher + '): ' + launcherError);
          }
          // Embedded double quotes: Start-Process joins -ArgumentList with
          // spaces and does NOT re-quote (Windows PowerShell 5.1), so a path
          // containing a space would otherwise be split into two arguments.
          r = launcherError
            ? { exitCode: 1, stderr: 'web launcher not written: ' + launcherError, stdout: '' }
            : await sh('Start-Process -FilePath ' + psq(cfg.nodePath) + ' -ArgumentList ' + psq('"' + p.webLauncher + '"') + ' -WindowStyle Hidden', 20000);
          // Start-Process returning 0 only proves PowerShell started; the
          // LAUNCHER is what reports a real dsh web process. Wait for its PID
          // file instead of announcing a success nobody observed.
          if (r.exitCode === 0) {
            let launchedPid = '';
            for (let i = 0; i < 40 && !launchedPid; i++) {
              launchedPid = ((await readFileSafe(p.webPid)) || '').trim();
              if (!launchedPid) await sleep(200);
            }
            if (!launchedPid) r = { exitCode: 1, stdout: '', stderr: 'the launcher reported no dsh web PID within 8s' };
          }
        } else {
          r = await sh('nohup ' + sq(cfg.nodePath) + ' ' + sq(cfg.dshBin) + ' ' + webArgs.map(sq).join(' ') + ' >> ' + sq(webLog) + ' 2>&1 & echo $! > ' + sq(p.webPid) + '; true');
        }
        if (r.exitCode !== 0) {
          say('   ⚠️  Failed to launch web server: ' + (r.stderr || r.stdout));
          say('   Details: ' + logsCommandHint(p));
        } else {
          say('   Web server not running — launched it (PID written to ' + p.webPid + ').');
          try {
            await writeFile(p.webStarted, String(startedAt));
            await writeFile(p.webLogOffset, JSON.stringify({ base: logBase, started: startedAt }));
          } catch (e) { /* the anchor is best-effort; the watchdog rewrites it */ }
          // dsh web can take a while to serve /health. Report the real state
          // instead of an immediate verdict: the watchdog now waits out the same
          // startup grace before it would ever restart the process.
          let ok = false;
          for (let i = 0; i < 30 && !ok; i++) {
            await sleep(1000);
            ok = (await shOut(win
              ? 'curl.exe -s -o NUL -w "%{http_code}" --max-time 5 http://127.0.0.1:' + port + '/health'
              : "curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:" + port + '/health')) === '200';
            if (!ok) {
              const launchedPid = ((await readFileSafe(p.webPid)) || '').trim();
              if (!(launchedPid && await pidAlive(launchedPid))) break;
            }
          }
          if (ok) say('   ✅ dsh web healthy on port ' + port + '.');
          else say('   ⏳ dsh web is still starting — that is normal for a large plugin set; check again with dsh_daemon_status.');
          if (!ok) say('   Details: ' + logsCommandHint(p));
        }
        await sleep(500);
      } else {
        say('   Web server already healthy on port ' + port + '.');
      }
      return lines.join('\n');
    }

    async function doStop() {
      const lines = [];
      const say = (m) => lines.push(m);
      const win = await isWindows();
      const { home, dshHome } = await homeAndDshHome();
      const p = paths({ home, dshHome });
      await shellMkdir(p.dir);
      await writeFile(p.stopped, new Date().toISOString());
      say('⏸  Stopped flag written — the watchdog will not restart the server.');
      const webPid = ((await readFileSafe(p.webPid)) || '').trim();
      if (webPid && await pidAlive(webPid)) {
        if (win) {
          await sh('taskkill /PID ' + webPid + ' /F 2>$null', 8000);
        } else {
          await sh('kill -TERM ' + webPid + ' 2>/dev/null; sleep 1; kill -KILL ' + webPid + ' 2>/dev/null; true', 8000);
        }
        await shellRm(p.webPid);
        say('   Stopped the daemon-managed web server (PID ' + webPid + ').');
      } else {
        say('   No daemon-managed web server is running.');
      }
      return lines.join('\n');
    }

    async function doUpdate(apply) {
      const lines = [];
      const say = (m) => lines.push(m);
      const win = await isWindows();
      const { home, dshHome } = await homeAndDshHome();
      const profile = (await envVal('DSH_DAEMON_PROFILE')) || 'web';
      const p = paths({ home, dshHome }, profile);
      const nodePath = await shOut('node -e "console.log(process.execPath)"');
      const q = win ? psq : sq;
      const flag = apply ? '--apply-update' : '--check-update';
      say(apply ? '🔍 Checking and applying updates...' : '🔍 Checking for updates...');
      const r = await sh(q(nodePath) + ' ' + q(p.watchdogJs) + ' ' + flag, 180000);
      if (r.exitCode !== 0) say('   ⚠️  update command failed: ' + (r.stderr || r.stdout || ('exit ' + r.exitCode)));
      await sleep(400);
      const check = await readCheckState();
      if (check) {
        say('   Local:  ' + (check.local || 'unknown'));
        say('   Latest: ' + (check.latest || 'unknown'));
        const map = {
          'up-to-date': '✅ up to date',
          'update-available': '📦 newer version available — run with apply:true to install',
          'manual-major': '⚠️  major version change — install manually with apply:true',
          'pending-restart': '⏳ downloaded — restart dsh web to activate',
          'restart-scheduled': '🔄 downloaded — idle-aware restart scheduled',
          'restarted': '✅ updated',
          'locked': '🔒 another update is in progress' + updateLockDetail(check),
          'error': '❌ ' + (check.error || 'update failed'),
          'incompatible': '⛔ requires dsh ' + (check.requiresDsh || '?') + ', installed ' + (check.currentDsh || 'unknown') + ' — upgrade dsh first (or force with apply:true)',
          'unknown-dsh': '⚠️  cannot read the installed dsh version (requires ' + (check.requiresDsh || '?') + ') — automatic update skipped',
          'unverified-compat': '⚠️  new version declares no dsh compatibility range — automatic update skipped (force with apply:true)',
          'disabled': '🚫 auto-update is disabled (DSH_DAEMON_AUTO_UPDATE=0)',
          'no-package-manager': '🚫 no pnpm/corepack found — automatic updates skipped (install pnpm, or run with apply:true after installing it)',
        };
        say('   Status: ' + (map[check.action] || String(check.action)));
      } else {
        say('   No update state yet — the watchdog will check at startup.');
      }
      return lines.join('\n');
    }

    // Log tails for a failed (or still starting) dsh web. This is the
    // model-callable equivalent of the `dsh-daemon logs` terminal command that
    // every failure message points at, so a startup failure can be diagnosed
    // without a shell: the same two files the daemon owns, plus the health,
    // PID and launch-age facts that make the tail interpretable.
    async function doLogs(args) {
      const lines = [];
      const say = (m) => lines.push(m);
      const n = Math.min(Math.max(parseInt(args && args.lines, 10) || 50, 1), 10000);
      const src = String((args && args.source) || 'all').toLowerCase();
      const win = await isWindows();
      const { home, dshHome } = await homeAndDshHome();
      const p = paths({ home, dshHome });
      if (!(await existsFile(p.installed))) {
        say('🔕 Daemon: not installed — no log files have been created yet');
        say('   Logs live in ' + p.logDir + ' after dsh_daemon_install');
        return lines.join('\n');
      }
      const port = ((await readFileSafe(p.portFile)) || String(DEFAULT_PORT)).trim();
      const code = await shOut(win
        ? 'curl.exe -s -o NUL -w "%{http_code}" --max-time 5 http://127.0.0.1:' + port + '/health'
        : "curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:" + port + '/health');
      const webPid = ((await readFileSafe(p.webPid)) || '').trim();
      const webPidAlive = webPid ? await pidAlive(webPid) : false;
      const startedAt = Number(((await readFileSafe(p.webStarted)) || '').trim());
      say('📄 dsh web startup diagnostics (port ' + port + ')');
      say('   /health: ' + (code === '200' ? '✅ 200' : '❌ ' + (code || 'timeout')));
      say('   web PID: ' + (webPid ? webPid + (webPidAlive ? ' (alive)' : ' (not running)') : 'none') +
        (Number.isFinite(startedAt) && startedAt > 0 ? ' — last launch ' + Math.round((Date.now() - startedAt) / 1000) + 's ago' : ''));
      if (await existsFile(p.stopped)) say('   ⏸ monitoring paused (dsh_daemon_stop) — the watchdog will not restart the server');
      const readTail = async (file) => await shOut(win
        ? 'Get-Content -Tail ' + n + ' -Path ' + psq(file)
        : 'tail -n ' + n + ' ' + sq(file) + ' 2>/dev/null', 8000);
      const sections = [];
      if (src !== 'watchdog') sections.push(['dsh-web.log', p.logDir + '/dsh-web.log']);
      if (src !== 'web') sections.push(['watchdog.log', p.logDir + '/watchdog.log']);
      for (const [label, file] of sections) {
        const tail = await readTail(file);
        say('');
        say('--- ' + label + ' (last ' + n + ' lines, ' + file + ') ---');
        if (tail) for (const l of tail.split('\n')) say('  | ' + l);
        else say('  (empty or not created yet)');
      }
      say('');
      say('   Terminal equivalent: dsh-daemon logs' + (n === 50 ? '' : ' -n ' + n) +
        (src === 'web' ? ' --web' : src === 'watchdog' ? ' --watchdog' : ''));
      return lines.join('\n');
    }

    // ---- tool definitions -------------------------------------------------
    const tools = [
      {
        name: 'dsh_daemon_install',
        description: 'Register the dsh web server as an auto-start, self-healing background service: writes a watchdog script and a macOS LaunchAgent (or systemd/cron on Linux, VBS + Task Scheduler on Windows) so `dsh web` starts on login, restarts after sleep/wake, and self-heals via /health checks every 10s. Starts the watchdog immediately. The currently running session is untouched.',
        parameters: {
          port: { type: 'number', description: 'Web server port to supervise (default: the current dsh web port, usually 3080).' },
        },
        output: { schema: { type: 'string' }, render: (args, value) => [{ type: 'text', text: String(value) }] },
        async execute(args) { return await doInstall(args && args.port); },
      },
      {
        name: 'dsh_daemon_uninstall',
        description: 'Remove the dsh daemon registration: stop the watchdog, unload and delete the LaunchAgent plist (or systemd unit / cron entry, Task Scheduler task on Windows), and remove all daemon state files. The currently running session is untouched.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (args, value) => [{ type: 'text', text: String(value) }] },
        async execute() { return await doUninstall(true); },
      },
      {
        name: 'dsh_daemon_reinstall',
        description: 'Recreate the dsh daemon registration after upgrading dsh or changing the port (equivalent to uninstall then install).',
        parameters: {
          port: { type: 'number', description: 'Web server port to supervise (default: the current dsh web port, usually 3080).' },
        },
        output: { schema: { type: 'string' }, render: (args, value) => [{ type: 'text', text: String(value) }] },
        async execute(args) {
          const out = await doUninstall(false);
          return out + '\n\n' + await doInstall(args && args.port);
        },
      },
      {
        name: 'dsh_daemon_status',
        description: 'Show dsh daemon status: installed since, port, watchdog PID and liveness, manual-stop flag, web server health on the supervised port, and the last watchdog log lines. When the web server is unhealthy it prints a Details line pointing at dsh_daemon_logs.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (args, value) => [{ type: 'text', text: String(value) }] },
        async execute() { return await doStatus(); },
      },
      {
        name: 'dsh_daemon_logs',
        description: 'Show why dsh web did not start: the tail of the dsh web log (its stdout/stderr) and of the watchdog log, plus the current /health code, web PID and launch age. This is what every daemon failure message points at (terminal equivalent: `dsh-daemon logs`). Use it after a failed install/start/restart or an unhealthy dsh_daemon_status.',
        parameters: {
          lines: { type: 'number', description: 'Trailing lines per log (default 50, max 10000).' },
          source: { type: 'string', description: 'Which logs: "all" (default), "web" (dsh web stdout/stderr) or "watchdog".' },
        },
        output: { schema: { type: 'string' }, render: (args, value) => [{ type: 'text', text: String(value) }] },
        async execute(args) { return await doLogs(args); },
      },
      {
        name: 'dsh_daemon_start',
        description: 'Resume daemon monitoring: clears the stopped flag, makes sure the watchdog runs, and launches the web server if it is not healthy.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (args, value) => [{ type: 'text', text: String(value) }] },
        async execute() { return await doStart(); },
      },
      {
        name: 'dsh_daemon_stop',
        description: 'Pause daemon monitoring: writes the stopped flag so the watchdog will not restart the server, then stops the daemon-managed web server if one is running. Never touches the currently running session.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (args, value) => [{ type: 'text', text: String(value) }] },
        async execute() { return await doStop(); },
      },
      {
        name: 'dsh_daemon_update',
        description: 'Check for a newer dsh-daemon version and apply it. With apply=false (default) reports what the registry has; with apply=true downloads the update via pnpm in the profile directory (same-major only, matching the watchdog auto-update policy) and, in restart mode, schedules an idle-aware dsh web restart. Major version changes always require this manual tool.',
        parameters: {
          apply: { type: 'boolean', description: 'Apply the update after checking (default false = check only).' },
        },
        output: { schema: { type: 'string' }, render: (args, value) => [{ type: 'text', text: String(value) }] },
        async execute(args) { return await doUpdate(!!(args && args.apply)); },
      },
      {
        name: 'dsh_daemon_restart',
        description: 'Restart the daemon-managed dsh web server. This server is serving the CURRENT session: the GUI disconnects and reconnects, and a turn in flight may be interrupted. TELL THE USER YOU ARE ABOUT TO RESTART THEIR SESSION BEFORE CALLING; this call returns immediately and the watchdog `--restart` runs after ~10s (macOS: launchctl is asked first, a detached spawn is the fallback), which gives the turn time to deliver that notice. Use only when a restart is really wanted (e.g. after a plugin update asks for one).',
        parameters: {},
        output: { schema: { type: 'string' }, render: (args, value) => [{ type: 'text', text: String(value) }] },
        async execute() { return await doRestart(); },
      },
    ];
    for (const tool of tools) {
      const def = defineTool(tool);
      const dispose = registerTool(def);
      ctx.effect(() => dispose);
    }

    // ---- browser restart entry (v0.1.36, issue #11) ----------------------
    // After a plugin update DSH says a restart is required, but the Web GUI had
    // no restart control. These three authenticated routes and the client row in
    // lib/client.js close that gap; the terminal CLI is no longer needed.
    //
    // The trigger is deliberately the SAME one the CLI uses: spawn the generated
    // watchdog with `--restart` (it owns the restart lock, the pid/port bookkeeping
    // and the wait-for-health). Nothing here signals dsh web directly — that
    // would kill the process before it can finish answering this very request.
    // 3s, like `dsh-restart-bg.sh`: give the initiating request time to flush and
    // the turn/UI time to show the warning before the watchdog stops the server.
    const RESTART_RESPONSE_DELAY_MS = 3000;
    // Deliberately long: the tool returns immediately, and the next model step
    // (the warning to the user) usually takes more than 2s of LLM latency. 10s
    // gives that message a chance to reach the user before the restart lands.
    const RESTART_TOOL_DELAY_MS = 10000;
    const RESTART_LOCK_TTL_MS = 120000;
    // The request TTL (150s) is generated into the watchdog, which is the only
    // consumer (see watchdogScript); a plugin-scope copy here was dead and read
    // as 90s, contradicting the docs.
    const RESTART_POLL_FLOOR_MS = 8 * 60 * 1000;
    // Budget for the short-lived status read-modify-write lock. The critical
    // section is two file operations, so contention only ever lasts micro-
    // seconds; the margin is for a peer that is being stopped, and past it the
    // update is skipped (status is diagnostic, never fatal).
    const RESTART_STATUS_LOCK_WAIT_MS = 200;

    function newRestartNonce() {
      return String(Date.now()) + '-' + Math.random().toString(36).slice(2, 10);
    }

    // Test-only acceleration: the real 3s delay is asserted from the CONSTANT;
    // integration-ish tests may shorten the timer so they do not sleep 3s per case.
    function restartResponseDelayMs() {
      const v = Number(process.env.DSH_DAEMON_TEST_RESTART_DELAY_MS);
      return Number.isFinite(v) && v >= 0 && String(process.env.DSH_DAEMON_TEST_SPAWN_LOG || '').trim()
        ? v : RESTART_RESPONSE_DELAY_MS;
    }

    function appendWatchdogLog(p, line) {
      const FS = nodeModule('node:fs');
      if (FS) {
        try {
          FS.mkdirSync(String(p.watchdogLog).replace(/\/[^/]*$/, ''), { recursive: true });
          FS.appendFileSync(p.watchdogLog, '[' + new Date().toISOString() + '] [plugin] ' + line + '\n');
          return true;
        } catch (e) { /* fall through */ }
      }
      try {
        Promise.resolve(sh('printf ' + sq('%s\\n') + ' ' + sq('[' + new Date().toISOString() + '] [plugin] ' + line) + ' >> ' + sq(p.watchdogLog))).catch(() => {});
        return true;
      } catch (e) { return false; }
    }

    function restartLockState(raw) {
      const text = String(raw == null ? '' : raw).trim();
      if (!text) return { fresh: false, pid: 0, ageMs: -1, remainingMs: 0 };
      const at = Number(text.split(':')[0]);
      if (!Number.isFinite(at) || at <= 0) return { fresh: false, pid: 0, ageMs: -1, remainingMs: 0 };
      const pid = text.indexOf(':') > 0 ? (Number(text.slice(text.indexOf(':') + 1)) || 0) : 0;
      const ageMs = Date.now() - at;
      return { fresh: ageMs >= 0 && ageMs < RESTART_LOCK_TTL_MS, pid, ageMs, remainingMs: Math.max(0, RESTART_LOCK_TTL_MS - ageMs) };
    }

    async function readRestartStatus(p) {
      const raw = await readFileSafe(p.restartStatus);
      if (!raw) return null;
      try { return JSON.parse(raw); } catch (e) { return null; }
    }

    // Atomic status write: a reader must never see a truncated JSON document
    // (that parses as "idle" and makes the client wait a whole poll cycle).
    // Callers hold the status lock, so two writers cannot interleave their
    // renames.
    function writeRestartStatusSync(FS, file, text) {
      const tmp = file + '.tmp.' + String(process.pid) + '.' + String(Date.now());
      try {
        FS.writeFileSync(tmp, text);
        try { FS.renameSync(tmp, file); }
        catch (e) {
          // Windows cannot always replace an existing file via rename.
          try { FS.unlinkSync(file); } catch (e2) {}
          FS.renameSync(tmp, file);
        }
        return true;
      } catch (e) {
        try { FS.unlinkSync(tmp); } catch (e2) {}
        return false;
      }
    }
    async function writeRestartStatusFile(p, value) {
      const text = JSON.stringify(value);
      const FS = nodeModule('node:fs');
      if (FS && writeRestartStatusSync(FS, p.restartStatus, text)) return;
      await writeFile(p.restartStatus, text);
    }

    // The single funnel for every `.daemon-restart.status` write. The record is
    // re-read INSIDE the lock and handed to `mutate`; a caller never gets to
    // merge into a snapshot taken before the lock (that was the regression:
    // spawn result merged into a pre-advance copy and wrote the old phase back).
    // `mutate` is synchronous: it returns the record to write, or null to drop
    // the observation. Returns the written record, or null when nothing landed
    // (lock busy, dropped by the monotonic rules, or unwritable state dir).
    async function updateRestartStatus(p, mutate) {
      const FS = nodeModule('node:fs');
      if (!FS) {
        // Dynamic sandbox: no node:fs, so no lock can be taken. This branch is
        // therefore reached ONLY by wholesale new-nonce writes (the `requested`
        // record): there is no read-modify-write and nothing to regress. The
        // fast path's spawn diagnostic must not come through here — see
        // recordSpawnResult, which writes a sidecar file instead, because in a
        // real-fs sandbox deployment the watchdog owns the very same path.
        const cur = await readRestartStatus(p);
        const next = mutate(cur);
        if (!next) return null;
        try { await writeRestartStatusFile(p, next); } catch (e) { return null; }
        return next;
      }
      const out = withRestartStatusLock(FS, p.restartStatusLock, RESTART_STATUS_LOCK_WAIT_MS, function () {
        let cur = null;
        try { cur = JSON.parse(FS.readFileSync(p.restartStatus, 'utf8')); } catch (e) { cur = null; }
        const next = mutate(cur);
        if (!next) return null;
        return writeRestartStatusSync(FS, p.restartStatus, JSON.stringify(next)) ? next : null;
      });
      return out || null;
    }

    // The grace may live in config.json after #15 (persisted install settings).
    // Priority mirrors #15: override (handled by #15) > env > config > default,
    // and the default comes from SETTING_DEFAULTS so the two cannot drift.
    async function effectiveStartupGraceMs(p) {
      const envGrace = await envVal('DSH_DAEMON_STARTUP_GRACE');
      if (envGrace) return parseDuration(envGrace, SETTING_DEFAULTS.startupGraceMs);
      try {
        // Same reader as the watchdog installer: on a corrupt config.json it
        // salvages the value from the existing watchdog (a raw JSON.parse here
        // would silently fall back to 5m and the client could time out before
        // the real grace).
        const persisted = await readPersistedSettings(p);
        const n = Number(persisted && persisted.settings && persisted.settings.startupGraceMs);
        if (Number.isFinite(n) && n > 0) return n;
      } catch (e) { /* missing or damaged config: use the default */ }
      return SETTING_DEFAULTS.startupGraceMs;
    }

    function htmlEscape(v) {
      return String(v == null ? '' : v)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    // Origin policy for the restart routes. `auth: 'required'` already limits
    // them to an authenticated GUI session; the Origin comparison is the CSRF
    // half. A browser sends Origin on every cross-site POST *and* on same-origin
    // POSTs, so the rule cannot be "reject any Origin" (that is the CLI-only
    // /dsh-daemon/command guard) — it must compare Origin with this request's
    // own Host. A request WITHOUT Origin is allowed only because the session
    // cookie is still demanded by `auth: 'required'`; a cross-site attacker
    // cannot suppress Origin from a browser POST.
    function restartOriginAllowed(req) {
      const headers = (req && req.headers) || {};
      const origin = headers.origin;
      if (!origin) return true;
      const host = headers.host;
      if (!host) return false;
      let parsed;
      try { parsed = new URL(String(origin)); } catch (e) { return false; }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      return parsed.host.toLowerCase() === String(host).trim().toLowerCase();
    }

    // Guarded require: this file is also evaluated in the dynamic sandbox, where
    // require may be unavailable or restricted (see currentVersion()).
    function nodeModule(name) {
      try { if (typeof require === 'function') return require(name); } catch (e) { /* sandbox-guarded */ }
      return null;
    }

    async function shellToolAvailable(name) {
      try { return !!(await shOut('command -v ' + name + ' 2>/dev/null', 5000)).trim(); } catch (e) { return false; }
    }

    // dsr's fallback ladder (2026-11-08 measurement): nohup only blocks SIGHUP,
    // NOT the shell runtime's kill(-pgid) when the host dsh web is stopped. A new
    // session is mandatory, so python3/perl/setsid come before nohup. macOS has
    // no `setsid` binary — python3 and perl are the real escape hatches there.
    async function pickShellLauncher() {
      if (await shellToolAvailable('python3')) return 'python3';
      if (await shellToolAvailable('perl')) return 'perl';
      if (await shellToolAvailable('setsid')) return 'setsid';
      return 'nohup';
    }

    function shellRestartCommand(launcher, p, nonce) {
      const node = (typeof process !== 'undefined' && process.execPath) ? process.execPath : 'node';
      const target = sq(node) + ' ' + sq(p.watchdogJs) + ' --restart --from-request --nonce=' + sq(nonce);
      const log = sq(p.watchdogLog);
      if (launcher === 'python3') {
        const code = "import subprocess,sys; f=open(sys.argv[1],'ab'); "
          + 'subprocess.Popen(sys.argv[2:], stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.STDOUT, '
          + 'start_new_session=True, close_fds=True)';
        return 'python3 -c ' + sq(code) + ' ' + log + ' ' + target;
      }
      if (launcher === 'perl') {
        return 'perl -MPOSIX -e ' + sq('POSIX::setsid(); exec @ARGV') + ' -- ' + target + ' >> ' + log + ' 2>&1 &';
      }
      if (launcher === 'setsid') return 'setsid -f ' + target + ' >> ' + log + ' 2>&1';
      return 'nohup ' + target + ' >> ' + log + ' 2>&1 &';
    }

    // ---- launchd-owned restart -------------------------------------------
    // A restart started by the outgoing web process keeps that process as its
    // responsible process under macOS TCC: `spawn(..., detached)` only detaches
    // the process group, not the attribution. Handing the SAME watchdog
    // invocation to launchd (launchctl submit) makes the restart a launchd job,
    // so it owns its own identity and survives this process being stopped.
    //
    // launchd is a PREFERENCE, never a requirement. Every gate below degrades to
    // the unchanged native -> pickShellLauncher/shellRestartCommand ladder, and
    // a failed submit says why in watchdog.log instead of failing the restart.
    // Cleanup (remove/sweep) is best-effort by design: it must never slow a
    // restart down or turn it into an error.
    //
    // Tests must never touch the host launchctl: DSH_DAEMON_TEST_SPAWN_LOG
    // WITHOUT DSH_DAEMON_TEST_LAUNCHCTL simulates the submit and reports
    // success; DSH_DAEMON_TEST_LAUNCHCTL points at a fake executable whose exit
    // code drives the real fallback branch.
    const RESTART_LAUNCHD_LABEL_PREFIX = 'com.deepseek-ai.dsh-restart-';
    // Plugin-scope validation: the nonce ends up in a launchd label AND in an
    // argv element. Anything outside this alphabet is rejected outright and
    // must never reach launchctl, not even quoted.
    const RESTART_LAUNCHD_NONCE_RE = /^[A-Za-z0-9_-]{1,64}$/;
    // A job stays in `launchctl list` after its process exits, so the sweep
    // (placed before the NEXT submit, since this process is about to die) drops
    // pid-less jobs whose nonce timestamp is older than this.
    const RESTART_LAUNCHD_STALE_MS = 10 * 60 * 1000;
    const RESTART_LAUNCHD_SUBMIT_TIMEOUT_MS = 5000;
    const RESTART_LAUNCHD_CLEANUP_TIMEOUT_MS = 2000;
    // P0-1: a submit exit code is not trustworthy (measured on macOS: a
    // missing program, a call with no arguments and a second submit of the
    // same label all exit 0, and the job never starts). Registration is
    // verified with "launchctl list <label>", startup with its "PID". Both
    // waits are bounded because the request file is the backstop — and a job
    // that DID register must never trigger the native fallback, or two
    // watchdogs would fight over one restart.
    const RESTART_LAUNCHD_VERIFY_TIMEOUT_MS = 2000;
    const RESTART_LAUNCHD_PID_WAIT_MS = 1200;
    const RESTART_LAUNCHD_PID_POLL_MS = 100;

    function validRestartNonce(nonce) {
      return typeof nonce === 'string' && RESTART_LAUNCHD_NONCE_RE.test(nonce);
    }

    function launchdLabel(nonce) {
      return RESTART_LAUNCHD_LABEL_PREFIX + nonce;
    }

    function restartPlatform() {
      const override = String(process.env.DSH_DAEMON_TEST_PLATFORM || '').trim();
      if (override) return override;
      return (typeof process !== 'undefined' && process.platform) ? String(process.platform) : '';
    }

    function testSpawnLog() {
      return String(process.env.DSH_DAEMON_TEST_SPAWN_LOG || '').trim();
    }

    // JSONL test trace. Existing native/shell records are written by the
    // fallback below in their original shape; launchd attempts are separate
    // records so a case can assert both halves of a fallback.
    function appendSpawnAttempt(record) {
      const log = testSpawnLog();
      const FS = nodeModule('node:fs');
      if (!log || !FS) return;
      try { FS.appendFileSync(log, JSON.stringify(record) + '\n'); } catch (e) { /* best-effort */ }
    }

    // Sync gate in contract order. Returns the plan to submit, or the reason to
    // fall back. `silent` marks platforms/settings where launchd is simply not
    // part of the story (non-darwin, NO_SYSTEM), so even watchdog.log stays
    // quiet and existing behaviour is untouched.
    function launchdPlan(p, nonce, CP) {
      const platform = restartPlatform();
      if (platform !== 'darwin') {
        return { eligible: false, silent: true, mode: 'launchd:skipped', reason: 'platform=' + (platform || 'unknown') };
      }
      if (noSystem()) {
        return { eligible: false, silent: true, mode: 'launchd:skipped', reason: 'DSH_DAEMON_NO_SYSTEM=1' };
      }
      if (!validRestartNonce(nonce)) {
        return { eligible: false, mode: 'launchd:invalid-nonce', reason: 'nonce does not match /^[A-Za-z0-9_-]{1,64}$/' };
      }
      const cp = CP || nodeModule('node:child_process');
      if (!cp) {
        return { eligible: false, mode: 'launchd:no-child-process', reason: 'node:child_process unavailable' };
      }
      if (String(process.env.DSH_DAEMON_TEST_NO_LAUNCHCTL || '').trim() === '1') {
        return { eligible: false, mode: 'launchd:no-launchctl', reason: 'DSH_DAEMON_TEST_NO_LAUNCHCTL=1' };
      }
      const forced = String(process.env.DSH_DAEMON_TEST_LAUNCHCTL || '').trim();
      const label = launchdLabel(nonce);
      return {
        eligible: true,
        cp,
        label,
        cwd: p.dir,
        launchctlPath: forced,
        // No real launchctl in a test-log-only run.
        simulated: !forced && !!testSpawnLog(),
        // argv ONLY: launchctl is never handed to a shell, so no quoting or
        // metacharacter can turn the nonce into syntax.
        argv: ['submit', '-l', label, '-o', p.watchdogLog, '-e', p.watchdogLog, '--',
          process.execPath, p.watchdogJs, '--restart', '--from-request', '--nonce=' + nonce],
      };
    }

    async function resolveLaunchctlPath(plan) {
      if (plan && plan.launchctlPath) return plan.launchctlPath;
      try {
        const out = String(await shOut('command -v launchctl 2>/dev/null', 5000) || '').trim();
        if (out) return out.split('\n')[0].trim();
      } catch (e) { /* fall through to the fixed path */ }
      // P2: a minimal/sandboxed shell can fail the probe while the fixed
      // darwin location is still there and readable.
      try {
        const FS = nodeModule('node:fs');
        if (FS && restartPlatform() === 'darwin' && FS.existsSync('/bin/launchctl')) return '/bin/launchctl';
      } catch (e) { /* best-effort */ }
      return '';
    }

    function launchdRun(CP, launchctlPath, args, timeoutMs, capture, cwd) {
      try {
        return CP.spawnSync(launchctlPath, args, {
          cwd: cwd || undefined, timeout: timeoutMs, windowsHide: true,
          // stderr is captured too: a launchctl failure's first stderr line is
          // the only usable diagnostic (its exit code alone is ambiguous).
          stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'ignore',
          encoding: capture ? 'utf8' : undefined,
        });
      } catch (e) { return { error: e, status: null }; }
    }

    // Age encoded in a nonce minted by newRestartNonce(): `<epoch-ms>-<rand>`.
    // A nonce without that prefix is left alone (age unknown => never removed).
    function launchdNonceAgeMs(label) {
      const nonce = label.slice(RESTART_LAUNCHD_LABEL_PREFIX.length);
      if (!validRestartNonce(nonce)) return -1;
      const m = /^(\d{10,16})-/.exec(nonce);
      if (!m) return -1;
      return Date.now() - Number(m[1]);
    }

    function launchdRemove(CP, launchctlPath, label, cwd) {
      // A second submit with the same label is silently ignored (measured), so
      // the label is always removed first; a missing job is an error we ignore.
      launchdRun(CP, launchctlPath, ['remove', label], RESTART_LAUNCHD_CLEANUP_TIMEOUT_MS, false, cwd);
    }

    function launchdSweepStaleLabels(CP, launchctlPath, keepLabel, cwd) {
      try {
        const r = launchdRun(CP, launchctlPath, ['list'], RESTART_LAUNCHD_CLEANUP_TIMEOUT_MS, true, cwd);
        if (!r || r.error || r.status !== 0 || typeof r.stdout !== 'string') return;
        for (const line of r.stdout.split('\n')) {
          const cols = line.trim().split(/\s+/);
          // `PID\tStatus\tLabel`; a pid of `-` means the job is not running.
          if (cols.length < 3 || cols[0] === 'PID') continue;
          const pid = cols[0];
          const label = cols[cols.length - 1];
          if (!label || label === keepLabel) continue;
          if (label.indexOf(RESTART_LAUNCHD_LABEL_PREFIX) !== 0) continue;
          if (pid && pid !== '-') continue;
          if (!(launchdNonceAgeMs(label) > RESTART_LAUNCHD_STALE_MS)) continue;
          launchdRemove(CP, launchctlPath, label, cwd);
        }
      } catch (e) { /* cleanup is best-effort and never fatal */ }
    }

    function launchdFailureReason(r) {
      if (!r) return 'spawnSync returned nothing';
      if (r.error) return String(r.error.code || r.error.message || r.error);
      if (r.signal) return 'killed by ' + r.signal;
      return 'exit=' + String(r.status) + launchdStderrDetail(r);
    }

    // First stderr line, bounded: launchctl's own message (or spawnSync's) is
    // the only useful part of an otherwise opaque failure.
    function launchdStderrDetail(r) {
      const text = (r && typeof r.stderr === 'string') ? r.stderr.trim() : '';
      if (!text) return '';
      const first = text.split('\n')[0].trim();
      return first ? ' (' + first.slice(0, 200) + ')' : '';
    }

    function launchdProbeReason(r) {
      if (!r) return 'no result';
      if (r.error) return String(r.error.code || r.error.message || r.error);
      if (r.signal) return 'killed by ' + r.signal;
      return 'exit=' + String(r.status) + launchdStderrDetail(r);
    }

    // Three-state probe (P1-1): only a numeric status means the answer is
    // authoritative (0 = listed, 113 = no such job). A timeout / spawn error /
    // odd status is UNKNOWN, never "absent" — treating it as absent would let
    // the native fallback steal a restart launchd really did register.
    function launchdListLabel(CP, launchctlPath, label, cwd) {
      const r = launchdRun(CP, launchctlPath, ['list', label], RESTART_LAUNCHD_VERIFY_TIMEOUT_MS, true, cwd);
      if (!r || r.error || r.signal || typeof r.status !== 'number') {
        return { ok: false, text: '', status: null, reason: launchdProbeReason(r) };
      }
      const text = typeof r.stdout === 'string' ? r.stdout : '';
      // launchctl prints the job description on stdout; 113 prints its "could
      // not find service" note on stderr instead. A 0 with EMPTY stdout is not
      // an authoritative answer either: only 113 means "no such job", so an
      // empty listing must stay UNKNOWN rather than unlock the native fallback.
      if (r.status === 0) {
        if (!text.trim()) return { ok: false, text: '', status: 0, reason: 'empty listing' };
        return { ok: true, text, status: 0, reason: '' };
      }
      if (r.status !== 113) {
        return { ok: false, text, status: r.status, reason: launchdProbeReason(r) };
      }
      return { ok: true, text, status: 113, reason: '' };
    }

    // A registered-but-not-running job has no "PID" key (or a "-"); a running
    // one carries a quoted PID assignment. LastExitStatus is deliberately NOT
    // matched.
    function launchdPidFromList(text) {
      const m = /["']?PID["']?\s*=\s*(\d+)/.exec(String(text || ''));
      return m ? Number(m[1]) : 0;
    }

    // Bounded wait: launchd may have registered the job before its process
    // exists. Never reports "absent" without a numeric-status probe; an
    // unknown probe just keeps waiting until the deadline.
    async function launchdWaitForPid(CP, launchctlPath, label, cwd, nonce) {
      const deadline = Date.now() + RESTART_LAUNCHD_PID_WAIT_MS;
      let probeFailed = false;
      let lastReason = '';
      for (;;) {
        const probe = launchdListLabel(CP, launchctlPath, label, cwd);
        if (!probe.ok) {
          probeFailed = true;
          lastReason = probe.reason;
        } else {
          // A successful probe is the latest truth: forget earlier unknown
          // answers so the final unverified log names the last real outcome.
          probeFailed = false;
          lastReason = '';
          if (probe.text.indexOf('--nonce=' + nonce) === -1) {
            // Numeric-status listing without our nonce: the job is gone.
            return { pid: 0, vanished: true, probeFailed: false, reason: 'job no longer listed (exit=' + String(probe.status) + ')' };
          }
          const pid = launchdPidFromList(probe.text);
          if (pid) return { pid, vanished: false, probeFailed: false, reason: '' };
        }
        if (Date.now() >= deadline) return { pid: 0, vanished: false, probeFailed, reason: lastReason };
        // Injected timer: `std:timer` (ctx.std.timer) on dsh >= 0.4.0-alpha.2, `timer` before that.
        await sleep(RESTART_LAUNCHD_PID_POLL_MS);
      }
    }

    // P0-2: the resident watchdog ticks every ~10s and may consume the request
    // file BEFORE this delayed fast path runs (route +3s, tool +10s). Submitting
    // then would start a SECOND watchdog for one restart. Returns null to
    // proceed, or the honest outcome to report instead of submitting.
    // failed/skipped belong here too: they are terminal records OF THIS NONCE,
    // i.e. the resident watchdog already claimed and finished the request — a
    // second watchdog would only race it.
    const RESIDENT_OWNED_PHASES = { consumed: 1, healthy: 1, settled: 1, failed: 1, skipped: 1 };
    async function launchdClaimState(p, nonce) {
      const mine = String(nonce);
      let status = null;
      try { status = await readRestartStatus(p); } catch (e) { status = null; }
      const statusNonce = status && status.nonce != null ? String(status.nonce) : '';
      const phase = String((status && status.phase) || '');
      let requestNonce = '';
      try {
        const raw = await readFileSafe(p.restartRequest);
        if (raw) {
          const parsed = JSON.parse(raw);
          requestNonce = parsed && parsed.nonce != null ? String(parsed.nonce) : '';
        }
      } catch (e) { requestNonce = ''; }
      if (statusNonce && statusNonce !== mine) {
        return { mode: 'launchd:superseded', reason: 'newer restart owns the record' };
      }
      if (statusNonce === mine) {
        // Any phase past "requested" means someone already claimed the
        // request; a missing request file with our record means the same.
        if (RESIDENT_OWNED_PHASES[phase] || !requestNonce) {
          return {
            mode: 'resident-watchdog',
            reason: 'resident watchdog already consumed this restart' + (phase ? ' (phase=' + phase + ')' : ''),
          };
        }
      }
      if (requestNonce && requestNonce !== mine) {
        return { mode: 'launchd:superseded', reason: 'another restart request is armed' };
      }
      return null;
    }

    // Submits the restart job to launchd. Never throws: a throw is a fallback
    // reason like any other.
    async function tryLaunchdRestart(p, nonce, CP) {
      const plan = launchdPlan(p, nonce, CP);
      if (!plan || plan.eligible !== true) {
        const refused = plan || { eligible: false, mode: 'launchd:skipped', reason: 'no plan' };
        // A refusal that is about THIS restart is recorded; the platform /
        // NO_SYSTEM skips are not, so those configurations keep their exact
        // pre-launchd trace.
        if (!refused.silent) appendSpawnAttempt({ mode: refused.mode, reason: refused.reason, nonce });
        return refused;
      }
      if (plan.simulated) {
        appendSpawnAttempt({ mode: 'launchd:submit', label: plan.label, argv: plan.argv, simulated: true, nonce });
        return { eligible: true, ok: true, mode: 'launchd:submit', label: plan.label, simulated: true };
      }
      // P0-2: never race the resident watchdog for the same request.
      const claim = await launchdClaimState(p, nonce);
      if (claim) {
        if (claim.mode === 'resident-watchdog') {
          appendWatchdogLog(p, '[restart] resident watchdog already consumed this restart; not submitting to launchd');
          return { eligible: true, ok: true, mode: 'resident-watchdog', reason: claim.reason };
        }
        appendWatchdogLog(p, '[restart] launchd submit skipped (' + claim.reason + '); not falling back');
        return { eligible: true, ok: false, terminal: true, mode: claim.mode, reason: claim.reason };
      }
      const launchctlPath = await resolveLaunchctlPath(plan);
      if (!launchctlPath) {
        appendSpawnAttempt({ mode: 'launchd:no-launchctl', reason: 'launchctl not found', nonce });
        return { eligible: true, ok: false, mode: 'launchd:no-launchctl', reason: 'launchctl not found' };
      }
      launchdSweepStaleLabels(plan.cp, launchctlPath, plan.label, plan.cwd);
      launchdRemove(plan.cp, launchctlPath, plan.label, plan.cwd);
      const r = launchdRun(plan.cp, launchctlPath, plan.argv, RESTART_LAUNCHD_SUBMIT_TIMEOUT_MS, true, plan.cwd);
      if (r && !r.error && !r.signal && r.status === 0) {
        // P0-1/P1-1: exit 0 is not proof, and a probe that could not run is
        // not proof of absence. Only a NUMERIC-status probe that lacks our
        // nonce may send the restart back to the native path.
        let probe = launchdListLabel(plan.cp, launchctlPath, plan.label, plan.cwd);
        let registered = probe.ok && probe.text.indexOf('--nonce=' + nonce) !== -1;
        if (probe.ok && !registered) {
          // Absent on the first look may just be registration lag: retry once.
          await sleep(120);
          probe = launchdListLabel(plan.cp, launchctlPath, plan.label, plan.cwd);
          registered = probe.ok && probe.text.indexOf('--nonce=' + nonce) !== -1;
        }
        if (probe.ok && !registered) {
          // Definitive absence (numeric status, our nonce missing) twice:
          // nothing was registered, so the native fallback is safe.
          appendSpawnAttempt({ mode: 'launchd:unregistered', label: plan.label, reason: 'label not registered', nonce });
          return { eligible: true, ok: false, mode: 'launchd:unregistered', reason: 'label not registered', label: plan.label };
        }
        if (!probe.ok) {
          // Unknown registration state: launchd may well be running the job,
          // so falling back would race a second watchdog. Report unverified.
          appendWatchdogLog(p, '[restart] launchd job registered but could not be verified (' + probe.reason + '); the request file will apply it');
          appendSpawnAttempt({ mode: 'launchd:submit', label: plan.label, argv: plan.argv, unverified: true, nonce });
          return { eligible: true, ok: true, mode: 'launchd:submit', label: plan.label, unverified: true };
        }
        // Registered: wait briefly for the process. An unknown probe or a job
        // that disappeared is still NOT a fallback case (the job may have
        // started); only a verified registration is required to get here.
        const waited = await launchdWaitForPid(plan.cp, launchctlPath, plan.label, plan.cwd, nonce);
        if (waited.pid) {
          appendSpawnAttempt({ mode: 'launchd:submit', label: plan.label, argv: plan.argv, pid: waited.pid, nonce });
          return { eligible: true, ok: true, mode: 'launchd:submit', label: plan.label, pid: waited.pid };
        }
        const detail = waited.vanished
          ? 'the job disappeared before it started'
          : waited.probeFailed
            ? 'its state could not be verified (' + String(waited.reason || 'probe failed') + ')'
            : 'did not start within ~1.2s';
        appendWatchdogLog(p, '[restart] launchd job registered but ' + detail + '; the request file will apply it');
        appendSpawnAttempt({ mode: 'launchd:submit', label: plan.label, argv: plan.argv, unverified: true, nonce });
        return { eligible: true, ok: true, mode: 'launchd:submit', label: plan.label, unverified: true };
      }
      const reason = launchdFailureReason(r);
      appendSpawnAttempt({ mode: 'launchd:failed', label: plan.label, argv: plan.argv, reason, exitCode: (r && r.status != null) ? r.status : null, nonce });
      return { eligible: true, ok: false, mode: 'launchd:failed', reason, label: plan.label };
    }

    // Fast path: the native detached spawn IS setsid() on POSIX, so it is kept
    // exactly as before. When `require` is unavailable (dynamic sandbox) or the
    // shell ladder is forced, the same watchdog invocation is launched through
    // python3/perl/setsid/nohup — and the request file remains the correctness
    // backstop either way.
    async function spawnWatchdogRestart(p, nonce) {
      const testLog = String(process.env.DSH_DAEMON_TEST_SPAWN_LOG || '').trim();
      const CP = nodeModule('node:child_process');
      const FS = nodeModule('node:fs');
      // macOS: let launchd own the restart job. Every "no" below is a reason to
      // fall back, never an error; "attempted" keeps the diagnostic honest
      // about which path the restart finally took.
      let launchd = { eligible: false, silent: true, mode: 'launchd:skipped', reason: 'not attempted' };
      try {
        launchd = await tryLaunchdRestart(p, nonce, CP);
      } catch (e) {
        launchd = { eligible: false, mode: 'launchd:failed', reason: 'launchd attempt threw: ' + String((e && e.message) || e) };
      }
      if (launchd && launchd.ok) {
        const out = { ok: true, mode: launchd.mode };
        if (launchd.label) out.label = launchd.label;
        if (launchd.pid) out.pid = launchd.pid;
        if (launchd.unverified) out.unverified = true;
        // No "attempted" here: mode already names launchd:submit. The field is
        // reserved for fallback results, where it distinguishes "launchd was
        // tried first" from a plain native restart.
        return out;
      }
      // A newer restart owns the record: this nonce has nothing left to
      // restart, and starting a watchdog natively would fight the winner.
      if (launchd && launchd.terminal) {
        return { ok: false, mode: launchd.mode, reason: launchd.reason };
      }
      const attempted = launchd && launchd.mode && launchd.mode !== 'launchd:skipped' ? launchd.mode : undefined;
      if (launchd && !launchd.silent) {
        const why = String(launchd.reason || launchd.mode);
        // A failed submit and a submit that registered nothing are both
        // "submit did not take", not "launchctl unavailable".
        const submitFailed = attempted === 'launchd:failed' || attempted === 'launchd:unregistered';
        appendWatchdogLog(p, submitFailed
          ? '[restart] launchd submit failed (' + why + '); falling back to native'
          : '[restart] launchd unavailable (' + why + '); falling back to native');
      }
      if (testLog) {
        let record;
        if (process.env.DSH_DAEMON_TEST_FORCE_SHELL === '1' || !CP || !FS) {
          const launcher = await pickShellLauncher();
          record = {
            mode: 'shell', launcher, command: shellRestartCommand(launcher, p, nonce),
            warned: launcher === 'nohup', nonce,
          };
        } else {
          record = { mode: 'native', argv: [p.watchdogJs, '--restart', '--from-request', '--nonce=' + nonce], detached: true, nonce };
        }
        if (FS) { try { FS.appendFileSync(testLog, JSON.stringify(record) + '\n'); } catch (e) { /* best-effort */ } }
        const out = { ok: true, mode: record.mode === 'native' ? 'native' : 'ladder:' + record.launcher };
        if (attempted) out.attempted = attempted;
        return out;
      }
      if (CP && FS && typeof process !== 'undefined') {
        let fd = 'ignore';
        try { fd = FS.openSync(p.watchdogLog, 'a'); } catch (e) { fd = 'ignore'; }
        try {
          const child = CP.spawn(process.execPath, [p.watchdogJs, '--restart', '--from-request', '--nonce=' + nonce], {
            cwd: p.dir, detached: true, stdio: ['ignore', fd, fd], windowsHide: true,
          });
          child.unref();
          return attempted ? { ok: true, mode: 'native', attempted } : { ok: true, mode: 'native' };
        } catch (e) {
          return attempted ? { ok: false, mode: 'native:error', attempted } : { ok: false, mode: 'native:error' };
        } finally {
          if (fd !== 'ignore') { try { FS.closeSync(fd); } catch (e) { /* child owns the dup */ } }
        }
      }
      try {
        const launcher = await pickShellLauncher();
        if (launcher === 'nohup') {
          appendWatchdogLog(p, '[restart] WARNING: no python3/perl/setsid; falling back to nohup, which kill(-pgid) can still take down — the request file is the backstop');
        }
        await sh(shellRestartCommand(launcher, p, nonce), 15000);
        return attempted ? { ok: true, mode: 'ladder:' + launcher, attempted } : { ok: true, mode: 'ladder:' + launcher };
      } catch (e) {
        return attempted ? { ok: false, mode: 'ladder:failed', attempted } : { ok: false, mode: 'ladder:failed' };
      }
    }

    // The fast path's spawn outcome is DIAGNOSTIC: it is merged into whatever
    // record is on disk when the write happens, and it never carries a `phase`,
    // so it can neither move nor regress the ladder. The old code merged into
    // the record it had read before spawning AND required `phase ===
    // 'requested'`, which (a) dropped the diagnostic whenever the watchdog had
    // already advanced (the common case) and (b) wrote the stale phase back
    // when the advance landed inside its read-modify-write window — the page
    // then polled forever and reported a timeout for a successful restart.
    //
    // In the no-node:fs deployment (dynamic sandbox) there is no lock at all, so
    // this path must not touch the status record: the real-fs watchdog writes
    // the SAME file there, and an unlocked merge would resurrect the exact
    // regression. The diagnostic goes to its own sidecar file instead, which
    // makes this branch structurally incapable of regressing a phase; the
    // status route joins the sidecar back in by nonce.
    async function recordSpawnResult(p, nonce, result) {
      const spawn = {
        mode: result && result.mode ? String(result.mode) : 'unknown',
        ok: !!(result && result.ok),
      };
      // P2: optional honesty fields, only present when the fast path set them.
      if (result && result.attempted) spawn.attempted = String(result.attempted);
      if (result && result.unverified) spawn.unverified = true;
      try {
        if (!nodeModule('node:fs')) {
          await writeFile(p.restartSpawn, JSON.stringify({
            nonce: String(nonce), at: new Date().toISOString(), spawn: spawn,
          }));
          return;
        }
        await updateRestartStatus(p, function (cur) {
          if (!cur || String(cur.nonce) !== String(nonce)) return null;
          return mergeRestartStatus(cur, { spawn: spawn });
        });
      } catch (e) { /* status is diagnostic, never fatal */ }
    }

    // Delete a previous request's sidecar spawn diagnostic (only the no-node:fs
    // path writes it; the nonce guard below would already ignore a stale one,
    // but a new press should not leave the old file behind).
    function clearSpawnSidecar(p) {
      const FS = nodeModule('node:fs');
      if (!FS) return;
      try { FS.unlinkSync(p.restartSpawn); } catch (e) { /* absent */ }
    }

    // Respond first, restart shortly after: the response must flush before the
    // watchdog stops this very process. The timer never keeps the process alive
    // on its own (the web server already does). A request file is already on
    // disk, so even a collateral-killed spawn still restarts within one tick.
    function scheduleWatchdogRestart(p, nonce, delayMs) {
      const delay = Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : RESTART_RESPONSE_DELAY_MS;
      const timer = setTimeout(() => {
        void spawnWatchdogRestart(p, nonce).then((result) => {
          appendWatchdogLog(p, '[restart] spawn nonce=' + nonce + ' mode=' + result.mode + ' ok=' + result.ok);
          return recordSpawnResult(p, nonce, result);
        }).catch(() => { /* the request file is still the backstop */ });
      }, delay);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }

    // Same counters the update waiter uses; the Web UI asks for them BEFORE a
    // restart so a busy machine gets a second confirmation instead of a silent
    // turn kill.
    function activityCounts() {
      const out = { agentsRunning: 0, jobsRunning: 0 };
      try {
        const agents = ctx.agents;
        if (agents && typeof agents.list === 'function') {
          for (const agent of agents.list()) {
            if (agent && agent.status === 'running') out.agentsRunning++;
          }
        }
      } catch (e) { /* keep 0 */ }
      try {
        const jobs = ctx.jobs;
        if (jobs && typeof jobs.list === 'function') {
          for (const job of jobs.list()) {
            const st = job && (job.status || job.state);
            if (st === 'running' || st === 'pending') out.jobsRunning++;
          }
        }
      } catch (e) { /* keep 0 */ }
      return out;
    }

    async function restartTarget() {
      const { home, dshHome } = await homeAndDshHome();
      const p = paths({ home, dshHome });
      if (!(await existsFile(p.watchdogJs))) {
        return {
          ok: false, status: 409, action: 'dsh_daemon_install',
          error: 'dsh-daemon is not installed (no watchdog script at ' + p.watchdogJs + '). Run dsh_daemon_install, then retry.',
        };
      }
      if (await existsFile(p.stopped)) {
        return {
          ok: false, status: 409, action: 'dsh_daemon_start',
          error: 'daemon monitoring is paused (.daemon-stopped exists). Run dsh_daemon_start, then retry.',
        };
      }
      // An installed marker is not a running daemon: without a live watchdog the
      // request file is never consumed and the caller would wait out the whole
      // poll window. Fail fast with an actionable step instead.
      const watchdogPid = ((await readFileSafe(p.watchdogPid)) || '').trim();
      if (!(Number(watchdogPid) > 0) || !(await pidAlive(watchdogPid))) {
        return {
          ok: false, status: 409, action: 'dsh_daemon_start',
          error: 'the dsh-daemon watchdog process is not running (no live .dsh-watchdog.pid), so a restart request would never be consumed. Run dsh_daemon_start (or dsh_daemon_reinstall), then retry.',
        };
      }
      // dsr's precheck: a fresh lock means the watchdog will yield to the owner,
      // so stacking a second restart would only make two restarts fight.
      const lock = restartLockState(await readFileSafe(p.restartLock));
      if (lock.fresh) {
        const ownerAlive = !lock.pid || await pidAlive(lock.pid);
        if (ownerAlive) {
          return {
            ok: false, status: 409, retryAfterMs: lock.remainingMs,
            error: 'another restart is already in progress (about ' + Math.ceil(lock.remainingMs / 1000) + 's left). Wait for it to finish.',
          };
        }
      }
      // `healthy` counts as in flight too: the readiness gate keeps the record on
      // that rung for up to the watchdog's bounded auth wait (~20s). Accepting a
      // second press there is the worst of both worlds — a real restart kills a
      // GUI that is seconds from being ready, and a MIN_RESTART_GAP skip writes
      // `skipped` while the first caller already sees a nonce mismatch, so NEITHER
      // page reloads. A `settled` record is finished and must not block.
      const status = await readRestartStatus(p);
      if (status && (status.phase === 'requested' || status.phase === 'consumed' || status.phase === 'healthy')) {
        const at = Date.parse(String(status.at || ''));
        const age = Number.isFinite(at) ? Date.now() - at : 0;
        if (age >= 0 && age < RESTART_LOCK_TTL_MS) {
          return {
            ok: false, status: 409, retryAfterMs: Math.max(0, RESTART_LOCK_TTL_MS - age),
            error: 'a restart request is already in progress (phase ' + status.phase + '). Wait for it to finish.',
          };
        }
      }
      const port = ((await readFileSafe(p.portFile)) || String(DEFAULT_PORT)).trim();
      return { ok: true, p, port };
    }

    async function handleDshDaemonRestart(req, res) {
      const json = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      if (!req || req.method !== 'POST') {
        res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', allow: 'POST' });
        res.end(JSON.stringify({ ok: false, error: 'use POST' }));
        return;
      }
      if (!restartOriginAllowed(req)) {
        json(403, { ok: false, error: 'cross-origin request rejected: Origin does not match this request\'s Host' });
        return;
      }
      try {
        const target = await restartTarget();
        if (!target.ok) {
          json(target.status, {
            ok: false, error: target.error, action: target.action,
            retryAfterMs: target.retryAfterMs,
          });
          return;
        }
        const nonce = newRestartNonce();
        const at = new Date().toISOString();
        const port = Number(target.port) || 0;
        // Pre-protocol watchdogs parse the lock as Number("ts:pid") => NaN (they
        // treat every lock as stale) and do not know the request file at all.
        // The fast path still works there, so do not block — but never claim the
        // fallback exists when it does not.
        const installedWatchdog = (await readFileSafe(target.p.watchdogJs)) || '';
        const fallbackAvailable = installedWatchdog.indexOf('RESTART_REQUEST') !== -1;
        const gen = Number(((await readFileSafe(target.p.webStarted)) || '0').trim()) || null;
        // Arm BOTH durable artifacts before answering: the status file lets the
        // caller verify THIS restart by nonce, and the request file guarantees
        // the watchdog applies it even if the fast-path spawn is killed.
        // A NEW nonce owns the file: this is the one write that deliberately
        // replaces a previous (possibly terminal) record, so it is a wholesale
        // write — but still through the funnel, so it cannot interleave with a
        // watchdog step for the old record.
        const armed = await updateRestartStatus(target.p, function () {
          return { nonce, phase: 'requested', at, port, source: 'web' };
        });
        if (!armed) {
          // The record is the caller's ONLY way to judge the outcome. Without it
          // the page would poll, get a 409 for its own (never written) nonce and
          // sit on "another restart took over" forever without reloading. Refuse
          // the request instead of scheduling a restart nobody can judge.
          json(503, {
            ok: false,
            error: 'restart status is not writable right now (another status write is in flight, or the state dir is not writable); nothing was restarted. Retry in a moment.',
            action: 'retry',
          });
          return;
        }
        clearSpawnSidecar(target.p);
        await writeFile(target.p.restartRequest, JSON.stringify({
          nonce, port, at: Date.now(), source: 'web',
        }));
        const graceMs = await effectiveStartupGraceMs(target.p);
        json(202, {
          ok: true, restarting: true, requested: true, nonce, port,
          inMs: restartResponseDelayMs(),
          busy: activityCounts(),
          pollTimeoutMs: Math.max(RESTART_POLL_FLOOR_MS, graceMs + 2 * 60 * 1000),
          gen,
          fallback: fallbackAvailable,
          message: fallbackAvailable
            ? 'restart requested; the final result is reported by /dsh-daemon/restart-status'
            : 'restart requested, but the installed watchdog predates the request-file fallback: this restart has NO watchdog-tick backstop and no status update. Run dsh_daemon_reinstall once to enable it (the fast path still works).',
        });
        if (!fallbackAvailable) {
          appendWatchdogLog(target.p, '[restart] DEGRADED: installed watchdog predates the request-file protocol; run dsh_daemon_reinstall (nonce=' + nonce + ')');
        }
        scheduleWatchdogRestart(target.p, nonce, restartResponseDelayMs());
      } catch (e) {
        json(500, { ok: false, error: 'restart failed: ' + ((e && e.message) || String(e)) });
      }
    }

    // GET /dsh-daemon/restart-status?nonce=... — non-sensitive progress of the
    // restart this caller requested. The client uses the phase, not /health
    // alone, so a fast stop+relaunch is not mistaken for "no restart happened".
    async function handleDshDaemonRestartStatus(req, res) {
      const json = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      if (!req || req.method !== 'GET') {
        res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', allow: 'GET' });
        res.end(JSON.stringify({ ok: false, error: 'use GET' }));
        return;
      }
      if (!restartOriginAllowed(req)) {
        json(403, { ok: false, error: 'cross-origin request rejected: Origin does not match this request\'s Host' });
        return;
      }
      try {
        const { home, dshHome } = await homeAndDshHome();
        const p = paths({ home, dshHome });
        const st = await readRestartStatus(p);
        if (!st) { json(200, { ok: true, phase: 'idle' }); return; }
        const query = String((req.url || '').split('?')[1] || '');
        const asked = (query.split('&').map((kv) => kv.split('=')).find((kv) => kv[0] === 'nonce') || [])[1] || '';
        const nonce = decodeURIComponent(asked);
        if (nonce && String(st.nonce || '') !== nonce) {
          // A different nonce owns the file. That is only "a newer press took
          // over" when its nonce really IS newer: nonces embed the press time
          // (`newRestartNonce`), so an older — or unparsable — owner means the
          // caller's OWN `requested` write never landed. Reporting that as
          // `superseded` would leave the page on a terminal "another restart
          // took over" line that never reloads, for a restart it cannot judge.
          // The client degrades (reload + "outcome unknown") on `false`.
          const askedAt = Number(String(nonce).split('-')[0]);
          const ownerAt = Number(String(st.nonce || '').split('-')[0]);
          const superseded = !(Number.isFinite(askedAt) && Number.isFinite(ownerAt)) || ownerAt > askedAt;
          json(409, {
            ok: false, phase: 'mismatch', superseded,
            error: 'this status belongs to a newer restart request',
          });
          return;
        }
        // The no-node:fs path cannot lock the record, so its spawn diagnostic
        // lives in a sidecar; join it back in, but only for THIS nonce.
        let spawn = st.spawn || undefined;
        if (!spawn) {
          const sidecar = await readFileSafe(p.restartSpawn);
          if (sidecar) {
            try {
              const alt = JSON.parse(sidecar);
              if (alt && String(alt.nonce || '') === String(st.nonce || '') && alt.spawn) spawn = alt.spawn;
            } catch (e) { /* best-effort sidecar */ }
          }
        }
        // Non-sensitive only: no paths, no state-file names.
        json(200, {
          ok: true, nonce: String(st.nonce || ''), phase: String(st.phase || 'unknown'),
          at: st.at || null, port: st.port || null,
          gen: st.gen || null,
          // Which observation settled the record ('token' = the loader really
          // settled, 'timeout' = the bounded auth wait expired first). The client
          // and the page word the outcome from it, so an unverified restart never
          // gets displayed as "done".
          settledBy: st.settledBy || undefined,
          error: st.error ? String(st.error) : undefined,
          spawn: spawn,
        });
      } catch (e) {
        json(500, { ok: false, error: 'restart-status failed: ' + ((e && e.message) || String(e)) });
      }
    }

    // ---- client compatibility probe --------------------------------------
    // The browser half must choose the settings slot BEFORE it registers (the
    // two slots render in different places, and registering both would show two
    // rows on new dsh). This route tells it which slot this dsh actually has.
    //
    // The version is resolved ONCE per plugin instance: the `runningDshBin()`
    // fallback shells out (realpath), so it must never run per request. The
    // promise — including a null "unknown" result — is the cache.
    let clientInfoVersionPromise = null;
    let clientInfoVersionResolver = null;
    // Test seams for the two real resolution sources (see
    // setClientInfoVersionSources). Null in production.
    let clientInfoEntryOverride = null;
    let clientInfoRunningBinResolver = null;

    // Read the version from a package.json whose `name` really is
    // @deepseek-ai/dsh. Walking up (no spawn) is safe for the normal
    // `.../@deepseek-ai/dsh/lib/bin.js` entry; a shim entry simply finds no
    // matching package and falls through to `runningDshBin()`.
    async function dshVersionFromEntry(entry) {
      const e = String(entry || '').replace(/\\/g, '/');
      if (!e || e.indexOf('/') === -1) return null;
      let dir = e.slice(0, e.lastIndexOf('/'));
      for (let i = 0; i < 5 && dir; i++) {
        const raw = await readFileSafe(dir + '/package.json');
        if (raw) {
          try {
            const pkg = JSON.parse(raw);
            if (pkg && pkg.name === '@deepseek-ai/dsh' && typeof pkg.version === 'string' && pkg.version) {
              return pkg.version;
            }
          } catch (err) { /* not the package root */ }
        }
        const parent = dir.slice(0, dir.lastIndexOf('/'));
        if (!parent || parent === dir) break;
        dir = parent;
      }
      return null;
    }

    async function resolveClientInfoVersionOnce() {
      // Fast path first: in the normal static composition the plugin runs inside
      // the dsh web process, so argv[1] is .../@deepseek-ai/dsh/lib/bin.js and
      // the sibling package.json is one read away. This keeps the answer well
      // inside the client's 3s probe budget on a cold machine.
      try {
        const entry = clientInfoEntryOverride != null
          ? String(clientInfoEntryOverride)
          : String((process.argv && process.argv[1]) || '');
        if (entry) {
          const v = await dshVersionFromEntry(entry);
          if (v) return String(v);
        }
      } catch (e) { /* fall through to the resumable bin path */ }
      try {
        // Shim / pnpm-shim / dynamic-sandbox fallback: resolve the real dsh bin
        // first. This can spawn `node -e realpath`, so it is NOT the fast path.
        const bin = clientInfoRunningBinResolver ? await clientInfoRunningBinResolver() : await runningDshBin();
        if (bin) {
          const v = await dshVersionOf(bin);
          if (v) return String(v);
        }
      } catch (e) { /* unknown */ }
      return null;
    }

    // Memoized: the FIRST caller resolves, every later caller shares the same
    // promise. A failed/unknown resolution is cached too — the flat slot works
    // on both old and new dsh, so re-probing on every settings render would buy
    // nothing and shell out repeatedly.
    function resolveClientInfoVersion() {
      if (clientInfoVersionPromise) return clientInfoVersionPromise;
      clientInfoVersionPromise = (async () => {
        if (clientInfoVersionResolver) {
          try {
            const v = await clientInfoVersionResolver();
            return v == null ? null : String(v);
          } catch (e) { return null; }
        }
        return resolveClientInfoVersionOnce();
      })();
      return clientInfoVersionPromise;
    }

    // Test seam: replace the resolver so a unit test can count calls without a
    // real dsh install. Passing a non-function resets to the real resolver.
    function setClientInfoVersionResolver(fn) {
      clientInfoVersionResolver = typeof fn === 'function' ? fn : null;
      clientInfoEntryOverride = null;
      clientInfoRunningBinResolver = null;
      clientInfoVersionPromise = null;
    }

    // Test seam for the two real sources: `entry` replaces process.argv[1] and
    // `runningBin` replaces runningDshBin(). This lets a test exercise the shim
    // fallback and the "nothing readable" path without a real dsh install.
    function setClientInfoVersionSources(opts) {
      const o = opts || {};
      clientInfoEntryOverride = o.entry == null ? null : String(o.entry);
      clientInfoRunningBinResolver = typeof o.runningBin === 'function' ? o.runningBin : null;
      clientInfoVersionResolver = null;
      clientInfoVersionPromise = null;
    }

    // Prewarm: start resolving when the plugin boots, so the browser's first
    // GET (bounded at 3s in lib/client.js) normally reads a settled cache
    // instead of paying the resolver's cold path. The normal fast path is one
    // package.json read; a shim install pays its single runningDshBin() spawn
    // here, at boot, rather than inside the first settings render.
    void resolveClientInfoVersion();

    // GET /dsh-daemon/client-info — the slot decision for the browser half.
    //
    // Response is { ok, groupedSettingsSlot } — deliberately NO dshVersion: the
    // client only needs the boolean, and exposing the exact dsh version is
    // unnecessary fingerprinting surface.
    //
    // Unknown version ⇒ groupedSettingsSlot:false (the FLAT slot). That is the
    // conservative-but-working answer: `settings.general.item` exists and is
    // still rendered in both 0.2.2 and 0.3.0, so an unreadable version gets a
    // working row (possibly in the un-grouped list) instead of no row at all.
    async function handleDshDaemonClientInfo(req, res) {
      const json = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      if (!req || req.method !== 'GET') {
        res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', allow: 'GET' });
        res.end(JSON.stringify({ ok: false, error: 'use GET' }));
        return;
      }
      if (!restartOriginAllowed(req)) {
        json(403, { ok: false, error: 'cross-origin request rejected: Origin does not match this request\'s Host' });
        return;
      }
      try {
        const raw = await resolveClientInfoVersion();
        json(200, {
          ok: true,
          groupedSettingsSlot: dshGroupedSettingsSlotSupported(raw == null ? null : String(raw)),
        });
      } catch (e) {
        json(500, { ok: false, error: 'client-info failed: ' + ((e && e.message) || String(e)) });
      }
    }

    function renderControlPage(info) {
      const port = htmlEscape(info.port);
      const pid = info.webPid ? htmlEscape(info.webPid) : '未记录';
      const installed = info.installed ? '✅ 已安装' : '❌ 未安装（先运行 dsh_daemon_install）';
      const monitoring = info.stopped ? '⏸ 已暂停（先运行 dsh_daemon_start）' : '✅ 运行中';
      const disabled = info.installed && !info.stopped ? '' : ' disabled';
      return [
        '<!doctype html>',
        '<html lang="zh-CN">',
        '<head>',
        '<meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        '<title>dsh-daemon · 重启 dsh web</title>',
        '<style>',
        ':root { color-scheme: light dark; }',
        'body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "PingFang SC", "Microsoft YaHei", sans-serif; background: Canvas; color: CanvasText; }',
        'main { width: min(560px, calc(100vw - 32px)); padding: 24px; border: 1px solid color-mix(in srgb, CanvasText 18%, transparent); border-radius: 16px; }',
        'h1 { font-size: 20px; margin: 0 0 4px; }',
        'p { margin: 8px 0; opacity: .8; }',
        '.status { font: 13px/1.7 ui-monospace, SFMono-Regular, Menlo, monospace; padding: 10px 12px; border-radius: 10px; background: color-mix(in srgb, CanvasText 6%, transparent); margin: 16px 0; white-space: pre-wrap; }',
        'button { width: 100%; padding: 14px 18px; font: 600 16px/1.2 inherit; border-radius: 12px; border: 0; background: #2563eb; color: #fff; cursor: pointer; }',
        'button:disabled { opacity: .55; cursor: not-allowed; }',
        '.msg { min-height: 1.6em; margin-top: 12px; font-size: 13px; opacity: .9; }',
        '</style>',
        '</head>',
        '<body>',
        '<main>',
        '<h1>重启 dsh web</h1>',
        '<p>更新插件后 DSH 会提示需要重启。这里可以直接重启守护进程管理的 dsh web，不必再打开终端。</p>',
        '<p>点击后本页会短暂断开；以 watchdog 写下的本次重启结果（nonce）为准：等到新进程的插件加载完成（settled）再自动刷新；若超出等待上限，会如实说明「插件可能仍在加载」。登录状态保持。</p>',
        '<div class="status">安装: ' + installed + '\n端口: ' + port + '\ndsh web PID: ' + pid + '\n监控: ' + monitoring + '\n入口: <span id="entry"></span></div>',
        '<button id="go"' + disabled + '>重启 dsh web</button>',
        '<div class="msg" id="msg"></div>',
        '</main>',
        '<script>',
        '(function () {',
        '  var go = document.getElementById("go");',
        '  var msg = document.getElementById("msg");',
        '  var entry = document.getElementById("entry");',
        '  if (entry && window.location) entry.textContent = location.origin + "/dsh-daemon/ui";',
        '  var POLL_MS = 1000;',
        '  var FIRST_POLL_MS = 500;',
        '  // `healthy` only means /health answered 200 — the GUI is usable once this',
        '  // generation\'s plugin loader has settled (the watchdog reports `settled`).',
        '  // Keep the two copies of this logic in step with lib/client.js.',
        '  var SETTLE_GRACE_MS = 60000;',
        '  function fail(text) { go.disabled = false; go.textContent = "重试"; msg.textContent = text; }',
        '  // settledBy: "token" = the loader really settled, "timeout" = the bounded',
        '  // auth wait expired first (readiness unknown). Never word the second as done.',
        '  function plan(phase, settledBy) {',
        '    if (phase === "settled") return settledBy === "timeout"',
        '      ? { reload: true, text: "已重启；插件可能仍在加载（超出等待上限），正在刷新页面…" }',
        '      : { reload: true, text: "重启完成，正在刷新页面…" };',
        '    if (phase === "degraded") return { reload: true, text: "已等待 60 秒仍未收到插件就绪信号；先刷新页面，若界面仍在加载请稍候再刷新一次。" };',
        '    if (phase === "failed") return { reload: false, text: "重启失败：dsh web 未恢复健康，请查看 dsh-daemon logs（dsh_daemon_logs）。" };',
        '    if (phase === "skipped") return { reload: false, text: "当前进程刚启动不足 15 秒，本次未重启（已是最新）。" };',
        '    // The record holds no newer nonce than ours, i.e. our own `requested`',
        '    // write never landed: unknown outcome, and it must still reload.',
        '    if (phase === "unknown") return { reload: true, text: "重启结果未知（状态记录里没有本次请求的 nonce），正在刷新页面…" };',
        '    return null;',
        '  }',
        '  function watch(state) {',
        '    function retry() {',
        '      if (Date.now() - state.started > state.timeoutMs) {',
        '        fail(state.fallback === false',
        '          ? "重启结果未知：旧 watchdog 不支持请求文件兜底与结果记录。请查看 dsh-daemon logs，并运行 dsh_daemon_reinstall 启用兜底。"',
        '          : "重启超时：未收到完成结果，请查看 dsh-daemon logs（dsh_daemon_logs）。");',
        '        return;',
        '      }',
        '      setTimeout(tick, POLL_MS);',
        '    }',
        '    function tick() {',
        '      fetch("/dsh-daemon/restart-status?nonce=" + encodeURIComponent(state.nonce), { cache: "no-store" })',
        '        .then(function (res) { return res.json().catch(function () { return null; }).then(function (body) { return { status: res.status, body: body }; }); })',
        '        .then(function (result) {',
        '          var body = result.body;',
        '          if (result.status === 409 || (body && body.phase === "mismatch")) {',
        '            // superseded:false = the record has no newer nonce than mine, so',
        '            // MY `requested` write never landed: unknown, and it must reload.',
        '            if (body && body.superseded === false) {',
        '              var unknown = plan("unknown", state.settledBy);',
        '              msg.textContent = unknown.text;',
        '              setTimeout(function () { location.reload(); }, 1200);',
        '              return;',
        '            }',
        '            fail("已有更新的重启请求接管了本次重启，请等待它完成后再刷新。");',
        '            return;',
        '          }',
        '          if (!body || body.ok === false) { retry(); return; }',
        '          if (body.settledBy === "token" || body.settledBy === "timeout") state.settledBy = body.settledBy;',
        '          var step = plan(body.phase, state.settledBy);',
        '          if (!step && body.phase === "healthy") {',
        '            if (!state.settlingSince) state.settlingSince = Date.now();',
        '            if (Date.now() - state.settlingSince > SETTLE_GRACE_MS) step = plan("degraded");',
        '          }',
        '          if (!step) {',
        '            if (body.spawn && body.spawn.ok === false) msg.textContent = "快路径启动失败，等待 watchdog 通过请求文件接手…";',
        '            else if (body.phase === "healthy") msg.textContent = "重启完成，正在等待插件就绪…";',
        '            else msg.textContent = body.phase === "consumed" ? "服务正在重启…" : "已请求重启，等待 watchdog 处理…";',
        '            retry(); return;',
        '          }',
        '          if (!step.reload) { fail(step.text); return; }',
        '          msg.textContent = step.text;',
        '          setTimeout(function () { location.reload(); }, 1200);',
        '        }).catch(function () { retry(); });',
        '    }',
        '    setTimeout(tick, FIRST_POLL_MS);',
        '  }',
        '  function askBusy(busy) {',
        '    if (!confirm("重启 dsh web 会中断当前正在运行的回合，确定继续？")) return false;',
        '    var n = (busy && ((busy.agentsRunning || 0) + (busy.jobsRunning || 0))) || 0;',
        '    if (n > 0 && !confirm("有 " + n + " 个回合/作业正在运行，重启会中断它们。仍然继续？")) return false;',
        '    return true;',
        '  }',
        '  if (!go) return;',
        '  go.addEventListener("click", function () {',
        '    go.disabled = true;',
        '    go.textContent = "检查中…";',
        '    fetch("/dsh-daemon/activity", { cache: "no-store" }).then(function (r) { return r.json(); })',
        '      .catch(function () { return null; })',
        '      .then(function (busy) {',
        '        if (!askBusy(busy)) { go.disabled = false; go.textContent = "重启 dsh web"; return; }',
        '        go.textContent = "重启中…";',
        '        msg.textContent = "已请求重启，等待 watchdog 处理…";',
        '        fetch("/dsh-daemon/restart", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: "{}" })',
        '          .then(function (res) { return res.json().catch(function () { return null; }).then(function (body) { if (!res.ok) throw new Error((body && body.error) || ("HTTP " + res.status)); return body; }); })',
        '          .then(function (body) { watch({ nonce: body.nonce, fallback: body.fallback !== false, timeoutMs: body.pollTimeoutMs || 480000, started: Date.now() }); })',
        '          .catch(function (err) { fail("重启请求失败：" + ((err && err.message) || err)); });',
        '      });',
        '  });',
        '})();',
        '</script>',
        '</body>',
        '</html>',
      ].join('\n');
    }

    async function handleDshDaemonUi(req, res) {
      if (!req || (req.method !== 'GET' && req.method !== 'HEAD')) {
        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD' });
        res.end('use GET');
        return;
      }
      try {
        const { home, dshHome } = await homeAndDshHome();
        const p = paths({ home, dshHome });
        const info = {
          installed: await existsFile(p.watchdogJs),
          stopped: await existsFile(p.stopped),
          port: ((await readFileSafe(p.portFile)) || String(DEFAULT_PORT)).trim(),
          webPid: ((await readFileSafe(p.webPid)) || '').trim(),
        };
        const html = renderControlPage(info);
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'x-frame-options': 'DENY',
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        });
        res.end(req.method === 'HEAD' ? undefined : html);
      } catch (e) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('dsh-daemon: failed to render the control page: ' + ((e && e.message) || String(e)));
      }
    }

    async function doRestart() {
      const target = await restartTarget();
      if (!target.ok) {
        return '❌ ' + target.error + (target.action ? '\n   Run ' + target.action + ' first.' : '');
      }
      const nonce = newRestartNonce();
      const at = new Date().toISOString();
      const port = Number(target.port) || 0;
      // Same wholesale new-nonce write as the web route (see above).
      const armed = await updateRestartStatus(target.p, function () {
        return { nonce, phase: 'requested', at, port, source: 'tool' };
      });
      if (!armed) {
        return '❌ Restart not scheduled: the restart status record is not writable right now '
          + '(another status write is in flight, or the state dir is not writable). Nothing was restarted — retry in a moment.';
      }
      clearSpawnSidecar(target.p);
      await writeFile(target.p.restartRequest, JSON.stringify({ nonce, port, at: Date.now(), source: 'tool' }));
      scheduleWatchdogRestart(target.p, nonce, RESTART_TOOL_DELAY_MS);
      return [
        '🔄 Restart requested for dsh web on port ' + target.port + ' (nonce ' + nonce + '), about ' + Math.round(RESTART_TOOL_DELAY_MS / 1000) + 's from now.',
        '   This web server is serving the CURRENT session: the GUI disconnects, reconnects and the page reloads.',
        '   The request file is armed, so the watchdog applies it within one tick even if the spawned process is killed.',
        '   Final result: ' + logsCommandHint(target.p) + ' → look for "[restart] done:" (or /dsh-daemon/restart-status?nonce=' + nonce + ').',
      ].join('\n');
    }

    // Last-resort rejection sink for the two async route handlers: never leave a
    // floating promise, and never try to answer after the response was sent.
    function failDshDaemonRoute(res) {
      try {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end(JSON.stringify({ ok: false, error: 'internal error' }));
        }
      } catch (e) { /* the connection is already gone */ }
    }

    const ws = ctx.webServer;
    if (ws && typeof ws.register === 'function') {
      // POST /dsh-daemon/restart — what the Web GUI button calls.
      ctx.effect(() => ws.register({
        kind: 'exact',
        path: '/dsh-daemon/restart',
        // A browser carries the GUI session cookie; 'required' therefore means
        // "an authenticated GUI session only". See restartOriginAllowed() for
        // the same-origin half of the CSRF guard.
        auth: 'required',
        handler: (req, res) => {
          void handleDshDaemonRestart(req, res).catch(() => { failDshDaemonRoute(res); });
        },
      }));
      // GET /dsh-daemon/ui — bookmarkable control page (no client-row needed).
      ctx.effect(() => ws.register({
        kind: 'exact',
        path: '/dsh-daemon/ui',
        auth: 'required',
        handler: (req, res) => {
          void handleDshDaemonUi(req, res).catch(() => { failDshDaemonRoute(res); });
        },
      }));
      // GET /dsh-daemon/restart-status — the nonce-scoped outcome of THIS restart.
      ctx.effect(() => ws.register({
        kind: 'exact',
        path: '/dsh-daemon/restart-status',
        auth: 'required',
        handler: (req, res) => {
          void handleDshDaemonRestartStatus(req, res).catch(() => { failDshDaemonRoute(res); });
        },
      }));
      // GET /dsh-daemon/client-info — which settings slot this dsh renders.
      // 'required' like every other browser route: it is fetched by the settings
      // page with the GUI session cookie, and the answer is not sensitive but
      // there is no reason to expose it anonymously.
      ctx.effect(() => ws.register({
        kind: 'exact',
        path: '/dsh-daemon/client-info',
        auth: 'required',
        handler: (req, res) => {
          void handleDshDaemonClientInfo(req, res).catch(() => { failDshDaemonRoute(res); });
        },
      }));
    }

    // ---- health endpoint ------------------------------------------------
    // The watchdog health-checks http://127.0.0.1:<port>/health every 10s;
    // deepseek-harness's web server has no such route (unknown paths fall
    // through to a 404), so the plugin claims it here. A 200 means the
    // plugin (and therefore the web app it lives in) is up and serving.
    if (ws && typeof ws.register === 'function') {
      ctx.effect(() => ws.register({
        kind: 'exact',
        path: '/health',
        // The watchdog probes this without any cookie, so it MUST bypass the
        // browser-auth fence. dsh builds carrying WebAuthPolicy (master after the
        // 0.2.2-rc.3 tag; the tag itself predates it) default every registered route
        // to WebAuthPolicy 'required' (authPolicy(): `auth ?? "required"`), so
        // omitting `auth` turned /health into a 401 → the health probe could
        // never succeed and the daemon restart-stormed. Core plugins
        // (authentication-token's CONNECT_PATH, hmr, modules) use 'anonymous'
        // for exactly this.
        auth: 'anonymous',
        handler: (req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        },
      }));
    }

    // ---- activity endpoint ------------------------------------------------
    // Lets the watchdog defer an update restart while dsh web is in active
    // use (agent turns running or background jobs). Serves only two counters;
    // no session or user data crosses the wire.
    if (ws && typeof ws.register === 'function') {
      ctx.effect(() => ws.register({
        kind: 'exact',
        path: '/dsh-daemon/activity',
        // Cookie-less like /health (the watchdog's idle-window probe): same
        // auth-fence opt-out, or a 401 makes the updater think dsh web is
        // unreachable and defer every restart by DEFER_MAX_MS.
        auth: 'anonymous',
        handler: (req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(activityCounts()));
        },
      }));
      // Command route: lets the `dsh-daemon` terminal command run the
      // registration operations (install/uninstall/reinstall) through the
      // plugin, so the CLI and the GUI tools share one implementation.
      ctx.effect(() => ws.register({
        kind: 'exact',
        path: '/dsh-daemon/command',
        // The `dsh-daemon install|uninstall|reinstall` CLI reaches this endpoint
        // with curl and therefore sends no cookie, so the auth fence would
        // answer 401 (WebAuthPolicy builds: master after the 0.2.2-rc.3 tag) and the CLI would fail to parse the
        // body. It is anonymous for that reason, with a cheap CSRF guard: a
        // browser cross-origin POST to 127.0.0.1 carries an Origin header,
        // while the CLI's curl does not — reject any Origin-bearing request.
        auth: 'anonymous',
        handler: (req, res) => {
          if (req.headers && req.headers.origin) {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'cross-origin requests are not allowed on this endpoint' }));
            return;
          }
          let body = '';
          req.on('data', (chunk) => {
            body += chunk;
            if (body.length > 8192) req.destroy();
          });
          req.on('end', () => {
            (async () => {
              let cmd = '';
              let portArg;
              let envOverrides;
              try {
                const j = JSON.parse(body || '{}');
                cmd = j && j.cmd;
                portArg = j && j.port;
                // Forward DSH_DAEMON_* from the invoking shell (the CLI
                // collects them) so `DSH_DAEMON_UPDATE_INTERVAL=1m
                // dsh-daemon reinstall` configures the watchdog correctly.
                envOverrides = (j && j.env && typeof j.env === 'object') ? j.env : undefined;
              } catch (e) { /* cmd stays empty */ }
              let ok = false;
              let output = '';
              let error = '';
              try {
                if (cmd === 'install') { output = await doInstall(portArg, envOverrides); ok = true; }
                else if (cmd === 'uninstall') { output = await doUninstall(true); ok = true; }
                else if (cmd === 'reinstall') { output = await doUninstall(false) + '\n\n' + await doInstall(portArg, envOverrides); ok = true; }
                else { error = 'unknown command: ' + String(cmd); }
              } catch (e) { error = (e && e.message) || String(e); }
              res.writeHead(ok ? 200 : 500, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ ok, output, error }));
            })().catch((e) => {
              res.writeHead(500, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ ok: false, output: '', error: String((e && e.message) || e) }));
            });
          });
        },
      }));
      // After an auto-update the npm package is new but the generated
      // watchdog script is not; bring it in sync (see regenerateWatchdogIfStale).
      // Deliberately deferred: boot must not wait on shell/fs work.
      void Promise.resolve().then(() => regenerateWatchdogIfStale()).catch(() => {});
      // Record which plugin version this web process loaded (issue #32), so the
      // status surfaces can distinguish it from the on-disk package version.
      void Promise.resolve().then(async () => writeRuntimeMarker(paths(await homeAndDshHome()))).catch(() => {});
    }
}

const plugin = {
  name: "dsh-daemon",
  // Hard dependencies: declared inject makes `ctx.<service>` property access
  // legal in both the dynamic sandbox and a static composition row (the
  // deployment's own plugins, e.g. tool-bash, declare the same services).
  inject: ["tools", "shell", "fs", "webServer", "agents", "jobs"],
  apply,
};
if (typeof module !== 'undefined' && module.exports) {
  if (String(process.env.DSH_DAEMON_TEST_HOOK) === '1') {
    // Dev/test hook: the pure version-gate functions (the same ones the
    // generated watchdog inlines via toString()) — see test/version-gate.test.js.
    // The restart-status merge + lock are here for the same reason: they are
    // inlined into the generated watchdog, and their unit behaviour (monotonic
    // merge, dead-owner reclaim) is worth pinning directly.
    plugin.__test = { DSH_NO_OPEN_MIN, DSH_TOKEN_AUTH_MIN, DSH_GROUPED_SETTINGS_MIN, LOADED_VERSION, runtimeVersionLines, parseSemver, preGt, versionGte, dshNoOpenSupported, dshTokenAuthSupported, dshGroupedSettingsSlotSupported, extractTokenUrl, parseShimTarget, resolveDshBinThroughShim, stableNodePath, cellarPrefixOf, pnpmCandidates, resolvePnpmBin, normalizePnpmCandidate, pnpmExecKind, pnpmSpawnSpec, pnpmBinPathCore, PNPM_POWERSHELL_PREFIX, updateLockDetail, servicePath, systemdQuote, systemdExecStartArgs, restartPhaseRank, restartPhaseTerminal, mergeRestartStatus, withRestartStatusLock, webLauncherSource };
  }
  module.exports = plugin;
}
return plugin;
