// pnpm resolution and service PATH (issue #13, item 3; v0.1.36)
//
// Under launchd/systemd the watchdog ran with a minimal PATH and used to spawn
// a bare `pnpm`: every 6h tick logged `pnpm spawn failed: spawn pnpm ENOENT`
// and then reported `update FAILED: … version mismatch`. v0.1.36 resolves the
// binary at install time (and bakes the service PATH), keeps the same candidate
// list at runtime, falls back to `corepack pnpm`, and records
// `no-package-manager` ONCE when nothing exists. npm is deliberately not a
// fallback (it would change profile/lockfile semantics).
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');

process.env.DSH_DAEMON_TEST_HOOK = '1';
const root = path.join(__dirname, '..');
delete require.cache[require.resolve(path.join(root, 'lib', 'index.js'))];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daemon-pnpm-'));
const home = path.join(tmp, 'home');
const dshHome = path.join(home, '.dsh');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

(async () => {
  let failures = 0;
  function check(name, cond, extra) {
    if (cond) { console.log('  [ok]   ' + name); return; }
    failures += 1;
    console.log('  [FAIL] ' + name + (extra === undefined ? '' : '  -> ' + extra));
  }
  try {
    delete process.env.DSH_DAEMON_CLI_DIR;
    Object.assign(process.env, { HOME: home, DSH_HOME: dshHome, DSH_DAEMON_NO_SYSTEM: '1', DSH_DAEMON_AUTOREGEN: '0' });
    fs.mkdirSync(home, { recursive: true });
    const plugin = require(path.join(root, 'lib', 'index.js'));
    await plugin.apply(makeCtx());
    const t = plugin.__test;
    assert.ok(t && t.resolvePnpmBin && t.pnpmCandidates && t.servicePath && t.watchdogScript && t.plistContent && t.systemdUnit,
      '__test must expose the pnpm/PATH helpers (DSH_DAEMON_TEST_HOOK=1)');

    const CELLAR = '/opt/homebrew/Cellar/node/26.13.1_2/bin/node';
    const existsOne = (one) => async (p) => p === one;

    // ---- resolver precedence --------------------------------------------
    check('node 目录里的 pnpm 优先',
      (await t.resolvePnpmBin({ nodePath: '/Users/me/.nvm/versions/node/v22/bin/node', home,
        exists: existsOne('/Users/me/.nvm/versions/node/v22/bin/pnpm'), which: async () => '' })) === '/Users/me/.nvm/versions/node/v22/bin/pnpm');
    check('Homebrew Cellar node ⇒ <brew-prefix>/bin/pnpm',
      (await t.resolvePnpmBin({ nodePath: CELLAR, home, exists: existsOne('/opt/homebrew/bin/pnpm'), which: async () => '' })) === '/opt/homebrew/bin/pnpm');
    check('~/.local/bin/pnpm',
      (await t.resolvePnpmBin({ nodePath: '/usr/bin/node', home, exists: existsOne(home + '/.local/bin/pnpm'), which: async () => '' })) === home + '/.local/bin/pnpm');
    check('~/Library/pnpm/pnpm',
      (await t.resolvePnpmBin({ nodePath: '/usr/bin/node', home, exists: existsOne(home + '/Library/pnpm/pnpm'), which: async () => '' })) === home + '/Library/pnpm/pnpm');
    check('/usr/local/bin/pnpm',
      (await t.resolvePnpmBin({ nodePath: '/usr/bin/node', home, exists: existsOne('/usr/local/bin/pnpm'), which: async () => '' })) === '/usr/local/bin/pnpm');
    check('候选都不存在时用 command -v pnpm 的结果',
      (await t.resolvePnpmBin({ nodePath: '/usr/bin/node', home, exists: async () => false, which: async (n) => n === 'pnpm' ? '/custom/bin/pnpm' : '' })) === '/custom/bin/pnpm');
    check('只有 corepack 时返回 corepack（watchdog 会跑 corepack pnpm …）',
      (await t.resolvePnpmBin({ nodePath: '/usr/bin/node', home, exists: async () => false, which: async (n) => n === 'corepack' ? '/usr/bin/corepack' : '' })) === 'corepack');
    check('pnpm 与 corepack 都没有时返回空串（记录 no-package-manager）',
      (await t.resolvePnpmBin({ nodePath: '/usr/bin/node', home, exists: async () => false, which: async () => '' })) === '');
    check('Windows 候选带 .cmd 后缀',
      (await t.resolvePnpmBin({ nodePath: 'C:/node/bin/node.exe', home, win: true, exists: existsOne('C:/node/bin/pnpm.cmd'), which: async () => '' })) === 'C:/node/bin/pnpm.cmd');

    // ---- Windows: a PowerShell shim is NOT an executable ------------------
    // Real report: `where pnpm` answered pnpm.ps1, the installer baked it, and
    // cmd.exe /c handed it to the file association => Notepad opened and the
    // update never ran. The resolver must prefer the sibling .cmd and, when
    // there is none, mark the script for an explicit powershell.exe -File run.
    const PS1 = 'C:/Users/x/AppData/Roaming/npm/pnpm.ps1';
    const PS1_CMD = 'C:/Users/x/AppData/Roaming/npm/pnpm.cmd';
    // Pre-fix the new helpers do not exist; guard so every assertion reports
    // [FAIL] instead of aborting the file with a TypeError.
    const fn = (name) => (typeof t[name] === 'function' ? t[name] : null);
    check('Windows: which(pnpm) 返回 .ps1 且同目录有 .cmd => 取 .cmd',
      (await t.resolvePnpmBin({ nodePath: 'C:/node/bin/node.exe', home, win: true,
        exists: existsOne(PS1_CMD), which: async (n) => n === 'pnpm' ? PS1 : '' })) === PS1_CMD);
    check('Windows: which(pnpm) 返回 .ps1 且没有 .cmd => powershell: 标记（绝不返回裸 .ps1）',
      (await t.resolvePnpmBin({ nodePath: 'C:/node/bin/node.exe', home, win: true,
        exists: async () => false, which: async (n) => n === 'pnpm' ? PS1 : '' })) === t.PNPM_POWERSHELL_PREFIX + PS1);
    check('Windows: normalizePnpmCandidate 对 .CMD 原样通过（不误伤）',
      (fn('normalizePnpmCandidate') ? await t.normalizePnpmCandidate('C:/nodejs/pnpm.CMD', { win: true, exists: async () => false }) : null) === 'C:/nodejs/pnpm.CMD');
    check('Windows: 无扩展名路径优先同目录 .cmd/.exe',
      (fn('normalizePnpmCandidate') ? await t.normalizePnpmCandidate('C:/nodejs/pnpm', { win: true, exists: existsOne('C:/nodejs/pnpm.cmd') }) : null) === 'C:/nodejs/pnpm.cmd');
    check('POSIX 不受影响（.ps1 只是普通文件名）',
      (fn('normalizePnpmCandidate') ? await t.normalizePnpmCandidate('/usr/local/bin/pnpm', { win: false, exists: async () => false }) : null) === '/usr/local/bin/pnpm');

    // ---- runtime pnpmBinPathCore: baked .ps1 rewrite + corepack -----------
    const core = (pnpmBin, existing, onPath) => {
      const logs = [];
      if (!fn('pnpmBinPathCore')) return { got: null, logs: logs };
      const got = t.pnpmBinPathCore({
        win: true,
        pnpmBin: pnpmBin,
        psPrefix: t.PNPM_POWERSHELL_PREFIX,
        candidates: [],
        isExecutable: (f) => existing.indexOf(f) !== -1,
        findOnPath: (n) => (onPath && onPath[n]) || '',
        log: (m) => logs.push(m),
      });
      return { got: got, logs: logs };
    };
    const spawnSpec = fn('pnpmSpawnSpec') || (() => ({ args: [] }));
    const bakedCmd = core(PS1, [PS1, PS1_CMD], {});
    check('运行时：老版本烘焙的 .ps1 改写成同目录 .cmd', bakedCmd.got && bakedCmd.got.cmd === PS1_CMD && bakedCmd.got.kind === 'cmd',
      JSON.stringify(bakedCmd.got));
    check('运行时：改写会记一行 baked pnpm is a PowerShell script', bakedCmd.logs.join(' | ').indexOf('[update] baked pnpm is a PowerShell script; using ' + PS1_CMD) !== -1,
      bakedCmd.logs.join(' | '));
    const bakedPs = core(PS1, [PS1], {});
    check('运行时：烘焙的 .ps1 无 .cmd => kind=ps1（powershell -File）', bakedPs.got && bakedPs.got.kind === 'ps1' && bakedPs.got.script === PS1,
      JSON.stringify(bakedPs.got));
    check('运行时：ps1 分支日志写明 powershell.exe -File', bakedPs.logs.join(' | ').indexOf('powershell.exe -File ' + PS1) !== -1,
      bakedPs.logs.join(' | '));
    const marked = core(t.PNPM_POWERSHELL_PREFIX + PS1, [PS1], {});
    check('运行时：powershell: 标记同样进入 ps1 分支', marked.got && marked.got.kind === 'ps1',
      JSON.stringify(marked.got));
    const missing = core('C:/gone/pnpm.cmd', [], { pnpm: 'C:/path/pnpm.cmd' });
    check('运行时：烘焙路径不存在时回退到 PATH 扫描', missing.got && missing.got.cmd === 'C:/path/pnpm.cmd',
      JSON.stringify(missing.got));
    const viaCore = core('', [], { corepack: 'C:/nodejs/corepack.cmd' });
    check('运行时：只有 corepack 时 viaCorepack=true', viaCore.got && viaCore.got.viaCorepack === true,
      JSON.stringify(viaCore.got));

    // ---- argv construction: never shell:true, quote paths with spaces -----
    const args = ['update', '@chenkai114/dsh-daemon@0.1.40', '--registry', 'https://registry.npmjs.org'];
    const specPs = spawnSpec({ cmd: PS1, script: PS1, kind: 'ps1' }, args, true);
    check('argv(.ps1): powershell.exe -NoProfile -ExecutionPolicy Bypass -File',
      specPs.file === 'powershell.exe' && specPs.args &&
      specPs.args.slice(0, 5).join(' ') === '-NoProfile -ExecutionPolicy Bypass -File ' + PS1 &&
      specPs.args.slice(5).join(' ') === args.join(' '), JSON.stringify(specPs));
    check('argv(.ps1): shell=false（旧实现是 shell:true + .ps1 => 记事本）', specPs.shell === false);
    check('argv(.cmd): 走 cmd.exe /d /s /c，路径与整体都加引号',
      (function () {
        const s = spawnSpec({ cmd: 'C:/Program Files/nodejs/pnpm.CMD', kind: 'cmd' }, args, true);
        // ComSpec may be set on Windows; the basename is what matters.
        return String(s.file).toLowerCase().endsWith('cmd.exe') && s.shell === false && s.verbatim === true &&
          s.args[0] === '/d' && s.args[1] === '/s' && s.args[2] === '/c' &&
          s.args[3].indexOf('""C:/Program Files/nodejs/pnpm.CMD" "update"') === 0 &&
          s.args[3].endsWith('""');
      })(), JSON.stringify(spawnSpec({ cmd: 'C:/Program Files/nodejs/pnpm.CMD', kind: 'cmd' }, args, true)));
    const specExe = spawnSpec({ cmd: 'C:/nodejs/pnpm.exe', kind: 'exe' }, args, true);
    check('argv(.exe): 直接执行，shell=false', specExe.file === 'C:/nodejs/pnpm.exe' && specExe.shell === false && specExe.args.length === args.length);
    const specPosix = spawnSpec({ cmd: '/usr/local/bin/pnpm', kind: 'native' }, args, false);
    check('argv(POSIX): 直接执行，shell=false', specPosix.file === '/usr/local/bin/pnpm' && specPosix.shell === false);

    // ---- service PATH ----------------------------------------------------
    const svcPath = t.servicePath(CELLAR, home);
    const parts = svcPath.split(':');
    check('service PATH 以 node 目录开头', parts[0] === '/opt/homebrew/Cellar/node/26.13.1_2/bin', svcPath);
    // B1: launchd's PATH is REPLACED by this value. The default launchd PATH
    // contains /usr/sbin:/sbin and lsof lives only in /usr/sbin on macOS, so
    // omitting them silently breaks stop/restart/adoption and the supervised
    // web's shell tool (netstat/ifconfig/pmset). Keep both.
    check('service PATH 含 Homebrew / ~/.local/bin / ~/Library/pnpm / usr-local / 系统目录（含 /usr/sbin、/sbin）',
      ['/opt/homebrew/bin', home + '/.local/bin', home + '/Library/pnpm', '/usr/local/bin', '/usr/bin', '/usr/sbin', '/bin', '/sbin']
        .every((d) => parts.indexOf(d) !== -1), svcPath);
    check('service PATH 去重（Cellar 前缀与 /opt/homebrew/bin 不重复出现）',
      parts.filter((d) => d === '/opt/homebrew/bin').length === 1, svcPath);

    // ---- rendered artifacts ---------------------------------------------
    const cfg = { home, dshHome, nodePath: '/opt/homebrew/bin/node', dshBin: '/fake/dsh/lib/bin.js', dshShim: '', pnpmBin: '', port: 3088 };
    const p = t.paths(cfg);
    const plist = t.plistContent(cfg, p);
    check('plist EnvironmentVariables 写入 PATH',
      plist.indexOf('<key>PATH</key>') !== -1 && plist.indexOf(plist.match(/<key>PATH<\/key>\s*<string>([^<]*)</)[1]) !== -1,
      plist.split('\n').filter((l) => l.indexOf('PATH') !== -1).join(' | '));
    const unit = t.systemdUnit(cfg, p);
    check('systemd unit 写入 Environment=PATH=（可带引号）',
      /^Environment="?PATH=.+"?$/m.test(unit), unit.split('\n').filter((l) => l.indexOf('PATH') !== -1).join(' | '));
    const script = t.watchdogScript(cfg, p, {});
    // exec-bit check: a non-executable file in PATH must not be spawned.
    check('生成脚本的 findOnPath 检查可执行位（X_OK）',
      script.indexOf('function isExecutable(') !== -1 && script.indexOf('FS.constants.X_OK') !== -1);
    check('生成脚本烘焙绝对 PNPM_BIN', script.indexOf('const PNPM_BIN = "";') !== -1);
    check('生成脚本有 pnpm 运行时扫描（烘焙路径 → 候选 → PATH → corepack）',
      script.indexOf('function findOnPath(') !== -1 && script.indexOf('function pnpmBinPath()') !== -1 && script.indexOf('viaCorepack') !== -1);
    check('找不到包管理器时写 no-package-manager 状态',
      script.indexOf("state.action = 'no-package-manager'") !== -1);
    check('no-package-manager 只记一次（.daemon-no-pm 状态文件）',
      script.indexOf("const NO_PM_STATE = PATH.join(STATE_DIR, '.daemon-no-pm')") !== -1 &&
      /if \(!logged\) \{[\s\S]*?FS\.writeFileSync\(NO_PM_STATE/.test(script));
    check('不再裸 spawn pnpm（旧实现 return { cmd: \'pnpm\' } 的回归守卫）',
      script.indexOf("return { cmd: 'pnpm', shell: win }") === -1);
    // Windows: the generated artifact must carry the SAME vector builder the
    // unit tests above exercise. A `.ps1` must never reach cmd.exe, and the
    // child must always be spawned with shell:false.
    check('生成脚本内联 pnpmSpawnSpec / pnpmBinPathCore',
      script.indexOf('function pnpmSpawnSpec(') !== -1 && script.indexOf('function pnpmBinPathCore(') !== -1);
    check('生成脚本的 pnpm 子进程 shell 恒为 false（不再 shell: win）',
      script.indexOf('shell: spec.shell') !== -1 &&
      script.indexOf('shell: bin.shell') === -1 &&
      script.indexOf('shell: win, viaCorepack') === -1);
    check('生成脚本对 .ps1 走 powershell.exe -File',
      script.indexOf("'-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'") !== -1);
    check('生成脚本对 .cmd 走 cmd.exe /d /s /c + 引号',
      script.indexOf("args: ['/d', '/s', '/c'") !== -1 &&
      script.indexOf("'cmd.exe'") !== -1 &&
      script.indexOf("'\"' + line + '\"'") !== -1);
    check('生成脚本对 pnpm 子进程有总超时并 kill 进程树',
      script.indexOf('UPDATE_PNPM_TIMEOUT_MS') !== -1 &&
      script.indexOf('function killChildTree(') !== -1 &&
      script.indexOf('process.kill(-child.pid') !== -1);
    check('生成脚本把「烘焙的是 .ps1」写进日志（不默默使用）',
      script.indexOf('[update] baked pnpm is a PowerShell script; using ') !== -1);
    // For real: no npm fallback anywhere in the update path. The previous
    // `indexOf("'install'") === -1 || …` form was vacuously true when the
    // script had no 'install' string at all, so it tested nothing.
    check('没有 npm 回退：不 spawn/exec npm', !/CP\.(?:spawn|execFileSync|execSync)\(\s*['"](?:npm|npm\.cmd)['"]/.test(script));
    check('没有 npm 回退：不执行 npm install/update 命令',
      !/\bnpm(?:\.cmd)?\s+(?:install|update)\b/.test(script));
    check('更新仍然只走 pnpm（或 corepack pnpm）',
      script.indexOf("args.push('update', PACKAGE_NAME + '@' + latest") !== -1 &&
      script.indexOf("if (bin.viaCorepack) args.push('pnpm');") !== -1);
    check('corepack 回退以 `pnpm` 作为第一个参数',
      script.indexOf("if (bin.viaCorepack) args.push('pnpm');") !== -1);

    // ---- systemd quoting / ExecStart parsing (spaces in $HOME or node dir) --
    check('systemdQuote 对含空格路径加引号',
      t.systemdQuote('/opt/My Node/bin/node') === '"/opt/My Node/bin/node"',
      t.systemdQuote('/opt/My Node/bin/node'));
    check('systemdQuote 对安全 token 保持裸写', t.systemdQuote('/opt/homebrew/bin/node') === '/opt/homebrew/bin/node');
    const parsed = t.systemdExecStartArgs('ExecStart="/opt/My Node/bin/node" "/home/a b/watchdog.js"\n');
    check('ExecStart 解析支持带引号/空格的 node 路径',
      parsed && parsed[0] === '/opt/My Node/bin/node' && parsed[1] === '/home/a b/watchdog.js',
      JSON.stringify(parsed));
    const parsedEscaped = t.systemdExecStartArgs('ExecStart=/opt/My\\ Node/bin/node /home/a\\ b/watchdog.js\n');
    check('ExecStart 解析支持反斜杠转义的空格',
      parsedEscaped && parsedEscaped[0] === '/opt/My Node/bin/node' && parsedEscaped[1] === '/home/a b/watchdog.js',
      JSON.stringify(parsedEscaped));
    // systemd treats % as a specifier even inside quotes; HOME containing % must
    // round-trip as %% on write and back to % when parsed for drift comparison.
    check('systemdQuote 把 % 转义为 %%', t.systemdQuote('/home/a%b/node') === '"/home/a%%b/node"',
      t.systemdQuote('/home/a%b/node'));
    const parsedPercent = t.systemdExecStartArgs('ExecStart=' + t.systemdQuote('/home/a%b/node') + ' /w\n');
    check('%% 往返解析回字面 %（drift 比较不抖）',
      parsedPercent && parsedPercent[0] === '/home/a%b/node', JSON.stringify(parsedPercent));
  } finally {
    try { execFileSync('/bin/bash', ['-c', 'chmod -R u+w ' + JSON.stringify(tmp) + ' 2>/dev/null; rm -rf ' + JSON.stringify(tmp)]); } catch (e) { /* best-effort */ }
  }

  console.log('');
  if (failures > 0) { console.error('pnpm-resolution tests FAILED (' + failures + ')'); process.exit(1); }
  console.log('pnpm-resolution tests passed (install-time resolution, runtime fallback, corepack, no-package-manager once, PATH in plist/unit)');
})().catch((e) => { console.error('pnpm-resolution tests crashed: ' + (e && e.stack || e)); process.exit(1); });
