#!/usr/bin/env node
'use strict';

// Offline control host for dsh-daemon.
//
// WHY THIS EXISTS
// ===============
// The generated `dsh-daemon` wrapper used to route `install|uninstall|reinstall`
// over HTTP to the running web plugin (`POST /dsh-daemon/command`). That is
// exactly backwards for the one case those commands exist for: when the web
// cannot start, `dsh-daemon reinstall` — the documented repair step — died with
// a bare `TypeError: fetch failed`, and nothing could rewrite the stale
// `watchdog.js`. The same hole made a broken generated script unfixable: only
// the web plugin regenerates `watchdog.js` (on boot), so a web that cannot boot
// pins the old script forever (0.1.43 → 0.1.44 required a manual `dsh web`).
//
// This host boots the INSTALLED package without a web server, using a minimal
// context (the same shape test/harness.js uses), and runs one tool. The wrapper
// falls back to it whenever the HTTP command route is unreachable.
//
// Usage: node lib/host-cli.js <install|uninstall|reinstall|status|logs|start|stop|restart> [jsonArgs]
// Exit code: the tool's own success (0) / failure (1). Output goes to stdout.

const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// The boot-time regeneration hook must not run here: this command is the
// repair path itself, and starting a second regeneration mid-command would
// restart the watchdog twice (and race the tool we are about to call).
process.env.DSH_DAEMON_AUTOREGEN = '0';

const COMMANDS = {
  install: 'dsh_daemon_install',
  uninstall: 'dsh_daemon_uninstall',
  reinstall: 'dsh_daemon_reinstall',
  status: 'dsh_daemon_status',
  logs: 'dsh_daemon_logs',
  start: 'dsh_daemon_start',
  stop: 'dsh_daemon_stop',
  restart: 'dsh_daemon_restart',
};

function parseArgs(argv) {
  const out = {};
  for (const raw of argv) {
    const m = /^--([A-Za-z0-9_-]+)(?:=(.*))?$/.exec(raw);
    if (!m) continue;
    const key = m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    out[key] = m[2] === undefined ? true : m[2];
  }
  if (out.port !== undefined) {
    const n = Number(out.port);
    if (Number.isFinite(n)) out.port = n;
  }
  if (out.lines !== undefined) {
    const n = Number(out.lines);
    if (Number.isFinite(n)) out.lines = n;
  }
  return out;
}

function runShellOn(command, timeoutMs, workdir) {
  const win = process.platform === 'win32';
  // The plugin builds PowerShell commands on win32 (that is what the real DSH
  // shell service does there) and POSIX shell commands everywhere else.
  const file = win ? 'powershell.exe' : '/bin/bash';
  const args = win ? ['-NoProfile', '-NonInteractive', '-Command', command] : ['-c', command];
  let stdout = '';
  let stderr = '';
  let exitCode = 0;
  try {
    stdout = cp.execFileSync(file, args, {
      encoding: 'utf8',
      timeout: timeoutMs || 30000,
      cwd: workdir || process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    exitCode = e.status === undefined || e.status === null ? 1 : e.status;
    stdout = e.stdout ? e.stdout.toString() : '';
    stderr = e.stderr ? e.stderr.toString() : '';
    if (exitCode === 0) exitCode = 1;
  }
  return { exitCode, stdout: { text: stdout, truncated: false }, stderr: { text: stderr, truncated: false } };
}

function createContext() {
  const registered = [];
  const routes = [];
  const services = {
    shell: {
      resolve(request) {
        return { ...request, workdir: request.workdir || process.cwd(), timeoutMs: request.timeoutMs || 30000 };
      },
      async run(spec) {
        return runShellOn(String(spec.command), spec.timeoutMs, spec.workdir);
      },
    },
    fs: {
      async resolve(p) { return { path: p }; },
      async writeText(target, content) {
        fs.mkdirSync(path.dirname(target.path), { recursive: true });
        fs.writeFileSync(target.path, content, 'utf8');
        return { version: 'v1' };
      },
      async readText(target) { return fs.readFileSync(target.path, 'utf8'); },
      async stat(target) {
        try {
          const s = fs.statSync(target.path);
          return { size: s.size, mtime: s.mtime };
        } catch (e) {
          return undefined;
        }
      },
      async listDir(target) { return fs.readdirSync(target.path).map((name) => ({ name })); },
    },
    timer: {
      timeout(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); },
      interval(fn, ms) { const id = setInterval(fn, ms); return () => clearInterval(id); },
    },
    webServer: {
      // discover() only uses this as the "live port" hint; the tool argument
      // (`.daemon-port`) always wins.
      port: Number(process.env.DSH_WEB_PORT) || 3080,
      register(route) { routes.push(route); return () => {}; },
    },
    agents: { list() { return []; } },
    jobs: { list() { return []; } },
    sandboxPolicy: {
      resolve(request = {}) { return { mode: request.mode || 'danger-full-access', workspaceRoot: process.cwd() }; },
    },
    tools: {
      register(def) { registered.push(def); return () => {}; },
    },
  };
  const ctx = {
    shell: services.shell,
    fs: services.fs,
    timer: services.timer,
    webServer: services.webServer,
    agents: services.agents,
    jobs: services.jobs,
    sandboxPolicy: services.sandboxPolicy,
    tools: services.tools,
    get(name) { return services[name]; },
    on() { return () => {}; },
    effect(fn) { const r = fn(); return typeof r === 'function' ? r : () => {}; },
    provide() { return () => {}; },
    inject() { return () => {}; },
    timeout: services.timer.timeout,
  };
  return { ctx, registered, routes };
}

async function main(argv) {
  const command = String(argv[0] || '').toLowerCase();
  const toolName = COMMANDS[command];
  if (!toolName) {
    process.stderr.write('dsh-daemon host-cli: unknown command "' + command + '"\n'
      + 'usage: node lib/host-cli.js <' + Object.keys(COMMANDS).join('|') + '> [--port N] [--lines N] [--source web|watchdog|all]\n');
    process.exit(2);
  }
  const { ctx, registered } = createContext();
  const plugin = require('./index.js');
  plugin.apply(ctx);
  const tool = registered.find((t) => t && t.name === toolName);
  if (!tool) {
    process.stderr.write('dsh-daemon host-cli: tool ' + toolName + ' was not registered (package mismatch?)\n');
    process.exit(1);
  }
  const args = parseArgs(argv.slice(1));
  const out = await tool.execute(args, {});
  process.stdout.write(String(out) + '\n');
  // Uninstall/install leave no background work behind, but the process must not
  // linger on a stray timer either.
  process.exit(0);
}

main(process.argv.slice(2)).catch((e) => {
  process.stderr.write('dsh-daemon host-cli: ' + ((e && e.stack) || e) + '\n');
  process.exit(1);
});
