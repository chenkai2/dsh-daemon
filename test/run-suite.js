#!/usr/bin/env node
'use strict';

// dsh-daemon test runner.
//
// WHY THIS EXISTS
// ===============
// `npm test` / `npm run test:ci` used to be one long `&&` chain of `node
// test/*.test.js` entries. A `&&` chain stops at the FIRST non-zero exit, so a
// single failing (or flaky) file silently skipped every file after it — in this
// repo's review rounds `npm run test:ci` exited 1 inside `web-auth-refresh` and
// a PR's own `restart-entry` / `health-route-auth` / `pluginless-health` tests
// never ran, while the log still looked like a full run. This runner gives every
// file its own process and its own verdict, keeps going after a failure, and
// exits non-zero only after the summary.
//
// DESIGN NOTES (this is infrastructure people debug at 2am)
// =========================================================
//  * Serial by default. The tests bind TCP ports and several spawn a real
//    watchdog / `dsh web`; parallelising them by default would trade one flaky
//    class for another. `--timeout` applies per file, not per run.
//  * File discovery, not a list: `test/*.test.js`, sorted. Adding a test file
//    needs no edit here and no edit to package.json. The only per-mode tables
//    are the skip sets below, each with the reason it exists.
//  * Children run in their own process group (POSIX) so a timeout kills the
//    test's own daemons too. A test that leaves a `dsh web` behind would
//    poison the next file.
//
// USAGE
// =====
//   node test/run-suite.js                 # full suite      (npm test)
//   node test/run-suite.js --ci            # CI suite        (npm run test:ci)
//   node test/run-suite.js --list          # print the plan, run nothing
//   node test/run-suite.js --only web-auth # run files whose path matches
//   node test/run-suite.js --timeout 600000
//   node test/run-suite.js --dir /tmp/fx   # test-only: discover *.test.js there
//
// Exit code: 0 only when every planned file passed.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const DEFAULT_DIR = __dirname;
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
// Grace between SIGTERM and SIGKILL when a file times out. Long enough for a
// test to run its own `finally` cleanup, short enough to not stall a run.
const KILL_GRACE_MS = 5000;

// The child currently running, so Ctrl-C can take its process group down with
// us instead of leaving a `dsh web` behind on a fixed port.
let currentChild = null;
function killCurrentGroup(signal) {
  try {
    if (!currentChild || !currentChild.pid) return;
    if (process.platform !== 'win32') process.kill(-currentChild.pid, signal);
    else currentChild.kill(signal);
  } catch (e) { /* already gone */ }
}

// ---------------------------------------------------------------------------
// Mode definitions. A mode is "which files are skipped, and why".
//
// Keys are file stems (`startup-grace` matches `test/startup-grace.test.js`) so
// a skip cannot silently stop matching after a rename of the directory.
// ---------------------------------------------------------------------------

const SKIP_REASONS_COMMON = {};

// Full suite (`npm test`): everything runs. `harness.js` is not a `.test.js`,
// so it is a special step below, not a discovered file.
const MODES = {
  full: {
    label: 'full',
    npmScript: 'npm test',
    skip: SKIP_REASONS_COMMON,
    special: ['harness'],
  },
  ci: {
    label: 'ci',
    npmScript: 'npm run test:ci',
    skip: Object.assign({}, SKIP_REASONS_COMMON, {
      // These three behave like small integration suites: they install a real
      // generated watchdog and let it relaunch a `dsh web` on a timer, so they
      // are slow, stateful (leftover pids / log anchors) and — unlike the rest
      // of test:ci — not hermetic enough for the publish gate.
      'startup-grace': 'spawns a real watchdog + long-lived dsh web and asserts timer behaviour; too slow/stateful for the publish gate',
      'restart-loop': 'runs several real restart cycles against a spawned daemon; slow and stateful',
      'update-gate': 'drives the update gate across real process restarts; slow and stateful',
      // `test/harness.js` reads the host's own daemon state (`dsh_daemon_status`,
      // real launchd/systemd/cron), which CI does not have.
      harness: 'test/harness.js inspects the host daemon (launchd/systemd/cron); CI has none',
    }),
    special: [],
  },
};

// Steps that are not `test/*.test.js` but belong in the plan. `argv` is what
// gets spawned; `label` is what gets reported.
const SPECIAL_STEPS = {
  harness: {
    label: 'test/harness.js dsh_daemon_status',
    file: path.join('test', 'harness.js'),
    argv: [path.join('test', 'harness.js'), 'dsh_daemon_status'],
    why: 'special step: exercises the real registered tool through the mock host; not a *.test.js',
  },
};

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function usage() {
  return [
    'usage: node test/run-suite.js [--ci] [--only <substr>] [--list]',
    '                             [--timeout <ms>] [--dir <path>]',
    '',
    '  --ci            run the CI plan (npm run test:ci): skips the long/stateful files',
    '  --only <substr> only files whose path contains <substr> (local iteration)',
    '  --list          print the resolved plan and exit without running anything',
    '  --timeout <ms>  per-file timeout, default ' + DEFAULT_TIMEOUT_MS + ' ms (15 min)',
    '  --dir <path>    test-only: discover *.test.js in <path> instead of test/',
  ].join('\n');
}

function parseArgs(argv) {
  const opts = {
    mode: 'full', only: null, list: false, timeoutMs: DEFAULT_TIMEOUT_MS, dir: null, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const takeValue = (name) => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new Error(name + ' needs a value');
      i += 1;
      return v;
    };
    if (arg === '--ci') opts.mode = 'ci';
    else if (arg === '--list') opts.list = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--only') opts.only = takeValue('--only');
    else if (arg === '--dir') opts.dir = path.resolve(takeValue('--dir'));
    else if (arg === '--timeout') {
      const raw = takeValue('--timeout');
      const ms = Number(raw);
      if (!Number.isFinite(ms) || ms <= 0) throw new Error('--timeout needs a positive number of ms, got ' + raw);
      opts.timeoutMs = ms;
    } else throw new Error('unknown argument: ' + arg);
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

function shortLabel(absPath, dir) {
  const rel = path.relative(dir, absPath) || path.basename(absPath);
  return path.join(path.basename(dir), rel); // "test/foo.test.js" for the default dir
}

function buildPlan(opts) {
  const mode = MODES[opts.mode];
  const dir = opts.dir || DEFAULT_DIR;
  const entries = [];
  const skipped = [];

  const matchesOnly = (label) => !opts.only || label.includes(opts.only);

  // Special steps only belong to the repo's own test directory.
  if (!opts.dir) {
    // Iterate EVERY known special step, not just the ones this mode runs, so a
    // mode that skips one (ci skips `harness`) says so in --list instead of
    // silently omitting it.
    for (const key of Object.keys(SPECIAL_STEPS)) {
      const step = SPECIAL_STEPS[key];
      if (mode.skip[key]) { skipped.push({ label: step.label, reason: mode.skip[key] }); continue; }
      if (!mode.special.includes(key)) continue;
      if (!matchesOnly(step.label)) continue;
      entries.push({ label: step.label, argv: step.argv, kind: 'special', why: step.why });
    }
  }

  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.test.js')).sort();
  } catch (e) {
    throw new Error('cannot list test directory ' + dir + ': ' + e.message);
  }

  for (const name of names) {
    const stem = name.replace(/\.test\.js$/, '');
    const label = opts.dir ? path.join(path.basename(dir), name) : path.join('test', name);
    if (mode.skip[stem]) { skipped.push({ label, reason: mode.skip[stem] }); continue; }
    if (!matchesOnly(label)) continue;
    // Relative to ROOT for the repo's own suite (readable ps output); absolute
    // for --dir fixtures, which may live anywhere.
    entries.push({ label, argv: [opts.dir ? path.join(dir, name) : path.join('test', name)], kind: 'test' });
  }

  return { mode, dir, entries, skipped, discovered: names.length };
}

function printPlan(plan, opts) {
  const out = [];
  out.push('mode: ' + plan.mode.label + '  (' + plan.mode.npmScript + ')');
  out.push('dir:  ' + plan.dir);
  if (opts.only) out.push('only: ' + JSON.stringify(opts.only));
  out.push('');
  out.push('plan (' + plan.entries.length + ' step' + (plan.entries.length === 1 ? '' : 's')
    + ', ' + plan.skipped.length + ' skipped, ' + plan.discovered + ' *.test.js discovered):');
  plan.entries.forEach((e, i) => {
    out.push('  ' + String(i + 1).padStart(2) + '. ' + e.label + (e.why ? '   # ' + e.why : ''));
  });
  if (plan.skipped.length) {
    out.push('');
    out.push('skipped by ' + plan.mode.label + ' mode:');
    for (const s of plan.skipped) out.push('  - ' + s.label + ': ' + s.reason);
  }
  process.stdout.write(out.join('\n') + '\n');
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

function fmtDuration(ms) {
  if (ms < 1000) return ms + 'ms';
  const s = ms / 1000;
  if (s < 60) return s.toFixed(1) + 's';
  // Round the TOTAL first: rounding the remainder alone printed "5m60s".
  const whole = Math.round(s);
  return Math.floor(whole / 60) + 'm' + String(whole % 60).padStart(2, '0') + 's';
}

// Run one entry to completion (or timeout). Output is streamed as it arrives:
// a silently buffered test is a test whose hang you cannot see.
function runEntry(entry, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    let timedOut = false;
    let hardKillTimer = null;
    let finished = false;

    const child = spawn(process.execPath, entry.argv, {
      cwd: ROOT,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Own process group on POSIX so `kill(-pid)` also reaps the watchdog /
      // `dsh web` processes a test may have spawned.
      detached: process.platform !== 'win32',
    });
    currentChild = child;

    const killGroup = (signal) => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
        else if (child.pid) child.kill(signal);
      } catch (e) { /* already gone */ }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      process.stdout.write('\n--- TIMEOUT after ' + fmtDuration(timeoutMs) + ': killing ' + entry.label
        + ' (process group) ---\n');
      killGroup('SIGTERM');
      hardKillTimer = setTimeout(() => {
        process.stdout.write('--- still alive after ' + fmtDuration(KILL_GRACE_MS) + ': SIGKILL ---\n');
        killGroup('SIGKILL');
      }, KILL_GRACE_MS);
    }, timeoutMs);

    child.stdout.on('data', (chunk) => process.stdout.write(chunk));
    child.stderr.on('data', (chunk) => process.stderr.write(chunk));

    const finish = (result) => {
      if (finished) return;
      finished = true;
      currentChild = null;
      clearTimeout(timer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
      resolve(Object.assign({ ms: Date.now() - started, timedOut }, result));
    };

    child.on('error', (err) => finish({ status: 'FAIL', detail: 'spawn failed: ' + err.message, code: null }));
    child.on('exit', (code, signal) => {
      if (hardKillTimer) {
        // A timed-out file exited on SIGTERM; make sure nothing in its group
        // survived before the next file starts.
        killGroup('SIGKILL');
        clearTimeout(hardKillTimer);
        hardKillTimer = null;
      }
      if (timedOut) finish({ status: 'TIMEOUT', detail: '', code, signal });
      else if (code === 0) finish({ status: 'PASS', detail: '', code, signal });
      else finish({ status: 'FAIL', detail: 'exit ' + (code === null ? signal : code), code, signal });
    });
  });
}

function printResult(entry, r) {
  const tag = r.status === 'PASS' ? 'PASS'
    : r.status === 'TIMEOUT' ? 'TIMEOUT'
      : 'FAIL (' + r.detail + ')';
  const line = '\n=== ' + tag + '  ' + entry.label + '  [' + fmtDuration(r.ms) + ']\n';
  process.stdout.write(line);
}

function printSummary(results, plan, totalMs) {
  const passed = results.filter((r) => r.status === 'PASS').length;
  const timedOut = results.filter((r) => r.status === 'TIMEOUT').length;
  const failed = results.length - passed - timedOut;

  const labelWidth = Math.max(4, ...results.map((r) => r.entry.label.length));
  const rule = '─'.repeat(Math.min(78, labelWidth + 24));
  const lines = ['', rule];
  lines.push(' ' + 'result'.padEnd(9) + ' ' + 'time'.padEnd(7) + ' ' + 'file');
  lines.push(rule);
  for (const r of results) {
    const tag = r.status === 'PASS' ? 'PASS'
      : r.status === 'TIMEOUT' ? 'TIMEOUT'
        : 'FAIL';
    lines.push(' ' + tag.padEnd(9) + ' ' + fmtDuration(r.ms).padEnd(7) + ' ' + r.entry.label);
  }
  lines.push(rule);
  lines.push(' ' + passed + ' passed, ' + failed + ' failed, ' + timedOut + ' timed out'
    + '  (total ' + fmtDuration(totalMs) + ', mode ' + plan.mode.label + ')');
  if (plan.skipped.length) {
    lines.push(' skipped: ' + plan.skipped.map((s) => path.basename(s.label)).join(', '));
  }
  if (failed || timedOut) {
    lines.push('');
    lines.push(' failing files: ' + results.filter((r) => r.status !== 'PASS')
      .map((r) => r.entry.label).join(', '));
  }
  lines.push('');
  process.stdout.write(lines.join('\n') + '\n');
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write('run-suite: ' + e.message + '\n\n' + usage() + '\n');
    return 2;
  }
  if (opts.help) { process.stdout.write(usage() + '\n'); return 0; }

  let plan;
  try {
    plan = buildPlan(opts);
  } catch (e) {
    process.stderr.write('run-suite: ' + e.message + '\n');
    return 2;
  }

  if (opts.list) { printPlan(plan, opts); return 0; }

  if (!plan.entries.length) {
    process.stderr.write('run-suite: no test files matched'
      + (opts.only ? ' --only ' + JSON.stringify(opts.only) : '') + ' in ' + plan.dir + '\n');
    return 2;
  }

  process.stdout.write('dsh-daemon suite: ' + plan.entries.length + ' file'
    + (plan.entries.length === 1 ? '' : 's') + ', mode ' + plan.mode.label
    + ', node ' + process.version + ', per-file timeout ' + fmtDuration(opts.timeoutMs) + '\n');
  if (plan.skipped.length) {
    process.stdout.write('skipped (' + plan.mode.label + '): '
      + plan.skipped.map((s) => path.basename(s.label)).join(', ')
      + '  — run with --list to see why\n');
  }

  const started = Date.now();
  const results = [];
  for (const entry of plan.entries) {
    process.stdout.write('\n▶ ' + entry.label + '\n');
    const r = await runEntry(entry, opts.timeoutMs);
    printResult(entry, r);
    results.push(Object.assign({ entry }, r));
  }
  const totalMs = Date.now() - started;
  printSummary(results, plan, totalMs);

  return results.every((r) => r.status === 'PASS') ? 0 : 1;
}

main().then((code) => {
  process.exitCode = code;
}).catch((e) => {
  process.stderr.write('run-suite: unexpected error: ' + (e && e.stack ? e.stack : e) + '\n');
  process.exitCode = 1;
});

// Ctrl-C: take the running child's process group with us, otherwise a half-run
// test keeps its ports busy for the next suite.
process.on('SIGINT', () => {
  killCurrentGroup('SIGKILL');
  process.stdout.write('\nrun-suite: interrupted\n');
  process.exit(130);
});
