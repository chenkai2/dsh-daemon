// Stable node path on macOS/Homebrew (issue #13, item 2; v0.1.36)
//
// discover() realpaths node so it does not pin an nvm/fnm shim. Under Homebrew
// that realpath is /opt/homebrew/Cellar/node/<version>/bin/node, which
// `brew upgrade node` / `brew cleanup` deletes — and that path was baked into
// the LaunchAgent ProgramArguments[0], the generated CLI's NODE= and the CLI's
// own write target. These are unit tests for the pure helper and for the two
// rendered artifacts; they run on Linux CI too (no mac-only call).
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');

process.env.DSH_DAEMON_TEST_HOOK = '1';
const root = path.join(__dirname, '..');
delete require.cache[require.resolve(path.join(root, 'lib', 'index.js'))];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daemon-nodepath-'));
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
      async writeText(target, content) { return { version: 'v1' }; },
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
    assert.ok(t && t.stableNodePath && t.plistContent && t.cliWrapperPath,
      '__test must expose stableNodePath/plistContent/cliWrapperPath (DSH_DAEMON_TEST_HOOK=1)');

    const CELLAR = '/opt/homebrew/Cellar/node/26.13.1_2/bin/node';

    // ---- pure helper: Cellar -> stable symlink ---------------------------
    const linkOnly = { '/opt/homebrew/bin/node': true };
    check('Cellar node 替换为 <prefix>/bin/node',
      (await t.stableNodePath(CELLAR, (p) => !!linkOnly[p])) === '/opt/homebrew/bin/node');
    const optOnly = { '/opt/homebrew/opt/node/bin/node': true };
    check('<prefix>/bin/node 缺失时用 <prefix>/opt/node/bin/node',
      (await t.stableNodePath(CELLAR, (p) => !!optOnly[p])) === '/opt/homebrew/opt/node/bin/node');
    check('两个稳定链接都不存在时保留原 realpath',
      (await t.stableNodePath(CELLAR, () => false)) === CELLAR);
    check('非 Cellar 路径原样返回（nvm/fnm/系统 node 不受影响）',
      (await t.stableNodePath('/Users/me/.nvm/versions/node/v22/bin/node', () => false)) === '/Users/me/.nvm/versions/node/v22/bin/node');
    check('Windows 反斜杠路径不会被误判为 Cellar',
      (await t.stableNodePath('C:\\Program Files\\nodejs\\node.exe', () => false)) === 'C:\\Program Files\\nodejs\\node.exe');
    // A pathological Windows path that DOES contain \Cellar\ must not be
    // rewritten: the POSIX rewrite would return C:/bin/node and drop .exe.
    check('Windows 形态的 \\Cellar\\ 路径原样返回（不丢 .exe）',
      (await t.stableNodePath('C:\\Cellar\\node\\v1\\bin\\node.exe', (p) => p === 'C:/bin/node'))
        === 'C:\\Cellar\\node\\v1\\bin\\node.exe');
    check('platform=win32 时 Cellar 分支不生效',
      (await t.stableNodePath('/opt/homebrew/Cellar/node/v1/bin/node', () => true, 'win32'))
        === '/opt/homebrew/Cellar/node/v1/bin/node');

    // ---- rendered LaunchAgent: ProgramArguments[0] is the stable path ----
    const cfg = { home, dshHome, nodePath: '/opt/homebrew/bin/node', dshBin: '/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/lib/bin.js', pnpmBin: '', port: 3088 };
    const p = t.paths(cfg);
    const plist = t.plistContent(cfg, p);
    check('plist ProgramArguments[0] 用稳定 node 路径',
      plist.indexOf('<key>ProgramArguments</key>\n  <array>\n    <string>' + cfg.nodePath + '</string>') !== -1,
      plist.split('\n').slice(5, 12).join(' | '));
    check('plist 里不出现 Cellar 版本目录',
      plist.indexOf('/Cellar/') === -1);

    // ---- generated CLI target: never inside Cellar -----------------------
    const cellarCfg = Object.assign({}, cfg, { nodePath: CELLAR });
    check('Cellar node ⇒ CLI 写到 ~/.local/bin/dsh-daemon',
      (await t.cliWrapperPath(cellarCfg)) === home + '/.local/bin/dsh-daemon',
      await t.cliWrapperPath(cellarCfg));
    // A writable user-managed node dir keeps the pre-existing default target
    // (the old behaviour must not regress into always using ~/.local/bin).
    const userNodeDir = path.join(tmp, 'my-node', 'bin');
    fs.mkdirSync(userNodeDir, { recursive: true });
    const userCfg = Object.assign({}, cfg, { nodePath: userNodeDir + '/node' });
    check('稳定 node ⇒ CLI 仍写到 node bin 目录（原有行为）',
      (await t.cliWrapperPath(userCfg)) === userNodeDir + '/dsh-daemon',
      await t.cliWrapperPath(userCfg));

    // ---- discovered node is already stabilized before rendering ----------
    // Stable helper applied in discover() means a Homebrew realpath cannot even
    // reach plistContent / cliWrapperBash; assert the source wiring too.
    const src = fs.readFileSync(path.join(root, 'lib', 'index.js'), 'utf8');
    check('discover() 在 realpath 之后调用 stableNodePath',
      /nodePath = await stableNodePath\(nodePath, existsFile\)/.test(src));
  } finally {
    try { execFileSync('/bin/bash', ['-c', 'chmod -R u+w ' + JSON.stringify(tmp) + ' 2>/dev/null; rm -rf ' + JSON.stringify(tmp)]); } catch (e) { /* best-effort */ }
  }

  console.log('');
  if (failures > 0) { console.error('node-path-stability tests FAILED (' + failures + ')'); process.exit(1); }
  console.log('node-path-stability tests passed (Cellar → stable symlink, plist arg0, CLI target)');
})().catch((e) => { console.error('node-path-stability tests crashed: ' + (e && e.stack || e)); process.exit(1); });
