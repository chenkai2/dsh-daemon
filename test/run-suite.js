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
//    class for another. Timeouts apply per file, not per run.
//  * Per-file timeout BUDGETS, not one global cap. The slow files are the five
//    `pluginless-health-*` windows (~1-2 min each against every other file's
//    < 3 s) — they were ONE 6-minute file until the windows were split apart,
//    so a single cap has to be either too tight for them on a loaded box or too
//    loose to report a hung trivial file quickly. The table below gives those
//    files headroom; everything else keeps the 15 min default. Precedence is
//    documented on resolveTimeout().
//  * File discovery, not a list: `test/*.test.js`, sorted. Adding a test file
//    needs no edit here and no edit to package.json. The only per-mode tables
//    are the skip sets below, each with the reason it exists.
//  * Children run in their own process group (POSIX) so a timeout kills the
//    test's own daemons too. A test that leaves a `dsh web` behind would
//    poison the next file.
//  * `--jobs N` runs up to N files at a time — as N CHILD PROCESSES, never
//    worker_threads and never two test files loaded into one process.
//    `test/lib/pluginless-harness.js` points HOME / DSH_HOME / PATH /
//    FAKE_WEB_MARKER at its sandbox through process.env, and it refuses a
//    second createSandbox() in the same process for exactly that reason: two
//    files sharing one process would share whichever fake web answered last.
//    The process boundary is the isolation the suite already depends on, and it
//    is also what makes a per-file timeout able to kill a test's own process
//    group. So `--jobs N` is a bounded pool over the SAME spawns the serial
//    runner makes: same argv, same budgets, same PASS/FAIL/TIMEOUT verdicts.
//    Each file's stdout+stderr is buffered and printed as ONE block when that
//    file finishes (completion order), so a `▶`/`===`/`[FAIL]` line never lands
//    in the middle of another file's output. The summary stays in plan order.
//
// USAGE
// =====
//   node test/run-suite.js                 # full suite      (npm test)
//   node test/run-suite.js --ci            # CI suite        (npm run test:ci)
//   node test/run-suite.js --jobs 3        # up to 3 files in flight
//   node test/run-suite.js --list          # print the plan, run nothing
//   node test/run-suite.js --only web-auth # run files whose path matches
//   node test/run-suite.js --timeout 600000
//   node test/run-suite.js --budget web-auth=60000  # one-off per-file budget
//   node test/run-suite.js --slowest 5     # summary lists the N slowest files
//   node test/run-suite.js --dir /tmp/fx   # test-only: discover *.test.js there
//
// `--timeout` / `--budget` are local escape hatches and are refused (exit 2)
// when CI or GITHUB_ACTIONS is set: the publish gate must use the declared
// budgets, not a flag a commit can quietly widen.
// `--jobs` is NOT such a hatch: it is allowed under CI, because that is where
// it is used (the publish workflow). It cannot widen a budget or a verdict, and
// the gate that chose the CI value is recorded in README.md / publish.yml.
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
// How long a finished child may keep its stdout/stderr pipes open before the
// runner stops waiting for them. `close` is the event that guarantees the
// output is fully drained (`exit` can fire while stdio is still open, which is
// how a truncated last block would happen), so `close` is the normal path; this
// bound only covers the pathological case of a grandchild that inherited the
// pipes and outlives the test, which must not turn a PASS into a TIMEOUT.
const STDIO_CLOSE_GRACE_MS = 2000;
// How many entries the final summary's slow tail lists. `--slowest <n>` changes
// it, `--slowest 0` turns it off.
const DEFAULT_SLOWEST = 3;
// Upper bound for `--jobs`. Every file can spawn a watchdog, a fake `dsh web`
// and HTTP probes; past 8 the box (and, in CI, a 2-core runner) spends its time
// context-switching and the per-file durations inflate — which is what the
// acceptance gate in README.md measures before a value is used in publish.yml.
const MAX_JOBS = 8;

// ---------------------------------------------------------------------------
// Per-file timeout budgets. Keyed by file STEM (`pluginless-health-giveup-404`
// matches `test/pluginless-health-giveup-404.test.js`, and a `--dir` fixture's
// basename), so a budget cannot silently stop matching after a rename of the
// directory.
//
// This table replaces the global cap for the slow files only. Every entry
// carries the reason it exists: this is the only place that answers "why does
// this file get 8 minutes?" when someone reads it at 2am.
//
// WHY FIVE ENTRIES INSTEAD OF ONE
// ===============================
// `pluginless-health` used to be a single 5m57s file holding five independent
// observation windows (G/H/I/J/M) plus two follow-ups on the give-up state
// (K/L). Splitting it into one file per window is what makes it possible to run
// them concurrently later; until that lands they still run serially, so the
// SUITE total is unchanged while each window now names itself on a TIMEOUT
// instead of one banner for all of them. The give-up file is the slowest
// because it also owns K (a real `--restart` plus its 15s restart-gap wait) and
// L (a boot against the recorded give-up state plus another 15s gap wait).
//
// Measured on an idle machine (mode `ci`, 2026-12-01, one file at a time):
//   pluginless-health-giveup-404         1m58s   (G + K + L)
//   pluginless-health-503-restarts       1m02s   (H)
//   pluginless-health-dead-core          1m02s   (I)
//   pluginless-health-404-not-pluginless 1m02s   (J)
//   pluginless-health-401-not-pluginless 1m02s   (M)
//   web-auth-refresh                     1m07s
//   restart-request                        47s   (up to 1m24s when the box is loaded)
//   all other files                      < 3s
//
// Every window holds one minute of deliberate observation (OBSERVE_MS) before
// it is allowed to conclude "it stopped restarting", so the floor is ~1m no
// matter how fast the box is; a budget is ~4x the measured time, which is the
// same ratio the old single entry used (5m57s -> 25m).
// ---------------------------------------------------------------------------
const PER_FILE_TIMEOUT_MS = {
  // G (a /health 404 with a live core must stop restarting) plus K/L, the two
  // follow-ups that start from G's end state: K does a real `--restart` (and
  // waits out MIN_RESTART_GAP_MS first) and L boots a fresh watchdog against the
  // recorded give-up state. ~1m58s, i.e. roughly twice the other four windows.
  'pluginless-health-giveup-404': 8 * 60 * 1000,
  // H: a real fault keeps the restart policy (>= 2 starts in one window).
  'pluginless-health-503-restarts': 5 * 60 * 1000,
  // I: a non-dsh listener holds the port, so it must still be restarted.
  'pluginless-health-dead-core': 5 * 60 * 1000,
  // J: the deliberately accepted-wide rule (manifest 404 + / 401 => give up).
  'pluginless-health-404-not-pluginless': 5 * 60 * 1000,
  // M: /health 401 (auth fence) reaches the same give-up verdict as a 404.
  'pluginless-health-401-not-pluginless': 5 * 60 * 1000,
};

// Every child currently running (one under `--jobs 1`, up to N otherwise), so
// Ctrl-C can take their process groups down with us instead of leaving a
// `dsh web` behind on a fixed port.
const runningChildren = new Set();
function killAllGroups(signal) {
  for (const child of runningChildren) {
    try {
      if (!child || !child.pid) continue;
      if (process.platform !== 'win32') process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch (e) { /* already gone */ }
  }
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
    '                             [--timeout <ms>] [--budget <stem>=<ms>]...',
    '                             [--slowest <n>] [--dir <path>] [--jobs <n>]',
    '',
    '  --ci            run the CI plan (npm run test:ci): skips the long/stateful files',
    '  --only <substr> only files whose path contains <substr> (local iteration)',
    '  --list          print the resolved plan and exit without running anything',
    '  --jobs <n>      run up to n files at a time (integer 1..' + MAX_JOBS + ', default 1;',
    '                  each file is still its own child process, and its output is',
    '                  printed as one block when it finishes)',
    '  --timeout <ms>  one timeout for EVERY file; overrides the per-file budgets below',
    '  --budget <s>=<ms>  one-off per-file budget (repeatable), e.g. --budget web-auth=60000',
    '  --slowest <n>   final summary lists the n slowest files (default ' + DEFAULT_SLOWEST + ', 0 = off)',
    '  --dir <path>    test-only: discover *.test.js in <path> instead of test/',
    '',
    'Timeout precedence (highest first): --timeout, then --budget, then the',
    'PER_FILE_TIMEOUT_MS table in this file, then the default '
      + DEFAULT_TIMEOUT_MS + ' ms (15 min).',
    '',
    '--timeout and --budget are LOCAL escape hatches: under CI (CI or',
    'GITHUB_ACTIONS set) both are refused with exit 2. The publish gate always',
    'uses PER_FILE_TIMEOUT_MS; to move a budget, change that table (with a',
    'reason) and open a PR.',
    '',
    '--jobs IS allowed under CI (that is where it is used). It cannot change a',
    'budget or a verdict, only how many files are in flight.',
  ].join('\n');
}

function parseArgs(argv) {
  const opts = {
    mode: 'full',
    only: null,
    list: false,
    // How many files may be in flight. 1 = today's serial runner, which is what
    // local runs get unless asked otherwise: the tests bind fixed ports and
    // spawn real daemons, so concurrency is opt-in, not the default.
    jobs: 1,
    // null means "no --timeout given": that is what lets the per-file table win
    // over the default. An explicit --timeout (even 15 min) overrides every
    // per-file budget, which is the documented escape hatch.
    timeoutMs: null,
    budgets: new Map(),
    slowest: DEFAULT_SLOWEST,
    dir: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const takeValue = (name) => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new Error(name + ' needs a value');
      i += 1;
      return v;
    };
    const takeMs = (name, raw) => {
      const ms = Number(raw);
      if (!Number.isFinite(ms) || ms <= 0) {
        throw new Error(name + ' needs a positive number of ms, got ' + raw);
      }
      return ms;
    };
    // Not Number(raw): `Number('')` is 0 and `Number(' 2 ')` is 2, and a value
    // like `2.5` or `1e3` must be a loud exit 2 rather than a silent rounding.
    // Digits only, then a range check.
    const takeJobs = (name, raw) => {
      const text = String(raw).trim();
      if (!/^[0-9]+$/.test(text)) {
        throw new Error(name + ' needs an integer between 1 and ' + MAX_JOBS
          + ', got ' + JSON.stringify(raw));
      }
      const n = Number(text);
      if (n < 1 || n > MAX_JOBS) {
        throw new Error(name + ' needs an integer between 1 and ' + MAX_JOBS
          + ', got ' + JSON.stringify(raw));
      }
      return n;
    };
    if (arg === '--ci') opts.mode = 'ci';
    else if (arg === '--list') opts.list = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--only') opts.only = takeValue('--only');
    else if (arg === '--dir') opts.dir = path.resolve(takeValue('--dir'));
    else if (arg === '--jobs') opts.jobs = takeJobs('--jobs', takeValue('--jobs'));
    else if (arg === '--timeout') opts.timeoutMs = takeMs('--timeout', takeValue('--timeout'));
    else if (arg === '--budget') {
      const raw = takeValue('--budget');
      const eq = raw.indexOf('=');
      if (eq <= 0) throw new Error('--budget needs <file-stem>=<ms>, got ' + raw);
      // Accept `web-auth`, `web-auth.test.js` and `test/web-auth.test.js`.
      const stem = path.basename(raw.slice(0, eq)).replace(/\.test\.js$/, '');
      opts.budgets.set(stem, takeMs('--budget ' + stem, raw.slice(eq + 1)));
    } else if (arg === '--slowest') {
      const raw = takeValue('--slowest');
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0) throw new Error('--slowest needs a non-negative integer, got ' + raw);
      opts.slowest = n;
    } else throw new Error('unknown argument: ' + arg);
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Argument / table validation. ALL of it runs before ANY branch (including
// --list): an override that is silently ignored is worse than one that is
// refused, because the header prints the budget you asked for and nobody can
// tell it never applied.
// ---------------------------------------------------------------------------

// A budget of 0 (or a typo'd `NaN`) times a file out instantly, and a negative
// one does something even less useful. The table is code, so this is the one
// place that can check it.
function validateBudgetTable() {
  for (const stem of Object.keys(PER_FILE_TIMEOUT_MS)) {
    const ms = PER_FILE_TIMEOUT_MS[stem];
    if (!Number.isFinite(ms) || ms <= 0) {
      throw new Error('PER_FILE_TIMEOUT_MS[' + JSON.stringify(stem) + '] must be a positive '
        + 'number of ms, got ' + JSON.stringify(ms));
    }
  }
}

// The overrides exist for a human on a loaded laptop. In CI they would let one
// commit quietly widen every budget (--timeout is the bigger hammer, so gating
// only --budget would be decoration). Precedent in this repo: prepublishOnly
// refuses to publish outside GITHUB_ACTIONS.
// `--jobs` is deliberately NOT in this list: it is used BY the publish gate, and
// unlike a budget it cannot make a red run look green — a TIMEOUT is still a
// TIMEOUT and a failing file still fails.
function refuseOverridesInCi(opts) {
  const ci = process.env.CI || process.env.GITHUB_ACTIONS;
  if (!ci) return;
  const used = [];
  if (opts.timeoutMs !== null) used.push('--timeout');
  if (opts.budgets.size) used.push('--budget');
  if (!used.length) return;
  throw new Error(used.join(' and ') + ' refused under CI (CI/GITHUB_ACTIONS is set): '
    + 'the publish gate runs PER_FILE_TIMEOUT_MS from test/run-suite.js. '
    + 'Change that table (with the reason) and open a PR instead of widening a budget here.');
}

// `--budget <stem>=<ms>` must name a file THIS RUN will execute. Two ways to get
// that wrong, both silent before:
//   * a typo (`--budget pluginless-healht=…`) — nothing would apply;
//   * a file the mode/--only filter drops (`--ci --budget harness=…`, where
//     ci skips the harness step) — nothing would apply either.
// Both are exit 2: a budget you believe in but that is not in force is how
// "green locally, red in CI" happens.
function checkBudgetTargets(plan, opts) {
  if (!opts.budgets.size) return;
  const planned = new Set(plan.plannedStems);
  const unknown = Array.from(opts.budgets.keys()).filter((s) => !planned.has(s));
  if (!unknown.length) return;
  const runsNow = plan.plannedStems.length
    ? plan.plannedStems.join(', ')
    : '(nothing)';
  throw new Error('--budget names file(s) this run will not execute: ' + unknown.join(', ')
    + '\n  planned this run: ' + runsNow
    + '\n  (mode ' + plan.mode.label + (opts.only ? ', --only ' + JSON.stringify(opts.only) : '')
    + '; a typo and a filtered-out file look the same here)');
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

function shortLabel(absPath, dir) {
  const rel = path.relative(dir, absPath) || path.basename(absPath);
  return path.join(path.basename(dir), rel); // "test/foo.test.js" for the default dir
}

// The ONE place timeout precedence lives:
//   1. an explicit `--timeout` on the command line — overrides everything (it is
//      the escape hatch: "this box is slow, give every file 40 minutes");
//   2. a one-off `--budget <stem>=<ms>`;
//   3. the PER_FILE_TIMEOUT_MS table above (each entry with its reason);
//   4. the 15 min default.
// Returns the effective ms plus a short source tag, which the run header,
// `--list`, the TIMEOUT banner and the summary all print. A TIMEOUT must say
// WHICH budget it hit, otherwise "which timeout was that?" is a grep exercise.
function resolveTimeout(stem, opts) {
  if (opts.timeoutMs !== null) return { ms: opts.timeoutMs, source: '--timeout' };
  if (stem && opts.budgets.has(stem)) return { ms: opts.budgets.get(stem), source: '--budget' };
  if (stem && Object.prototype.hasOwnProperty.call(PER_FILE_TIMEOUT_MS, stem)) {
    return { ms: PER_FILE_TIMEOUT_MS[stem], source: 'per-file' };
  }
  return { ms: DEFAULT_TIMEOUT_MS, source: 'default' };
}

function buildPlan(opts) {
  const mode = MODES[opts.mode];
  const dir = opts.dir || DEFAULT_DIR;
  const entries = [];
  const skipped = [];

  const matchesOnly = (label) => !opts.only || label.includes(opts.only);
  const push = (entry) => {
    const t = resolveTimeout(entry.stem, opts);
    entries.push(Object.assign({ timeoutMs: t.ms, timeoutSource: t.source }, entry));
  };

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
      push({ label: step.label, argv: step.argv, kind: 'special', why: step.why, stem: key });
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
    push({
      label,
      argv: [opts.dir ? path.join(dir, name) : path.join('test', name)],
      kind: 'test',
      stem,
    });
  }

  // Two different sets, deliberately:
  //   discoveredStems — every file on disk (+ special steps): what the budget
  //                     TABLE is checked against (a renamed file must warn);
  //   plannedStems    — what THIS run executes: what --budget is checked
  //                     against (a budget for a filtered-out file is a no-op).
  return {
    mode, dir, entries, skipped, discovered: names.length,
    discoveredStems: names.map((n) => n.replace(/\.test\.js$/, '')).concat(Object.keys(SPECIAL_STEPS)),
    plannedStems: entries.map((e) => e.stem).filter(Boolean),
  };
}

function printPlan(plan, opts) {
  const out = [];
  out.push('mode: ' + plan.mode.label + '  (' + plan.mode.npmScript + ')');
  out.push('dir:  ' + plan.dir);
  out.push('jobs: ' + opts.jobs
    + (opts.jobs > 1 ? '  (up to ' + opts.jobs + ' files in flight, one child process each)' : ''));
  if (opts.only) out.push('only: ' + JSON.stringify(opts.only));
  out.push('per-file timeout: ' + formatTimeoutPolicy(opts));
  out.push('');
  out.push('plan (' + plan.entries.length + ' step' + (plan.entries.length === 1 ? '' : 's')
    + ', ' + plan.skipped.length + ' skipped, ' + plan.discovered + ' *.test.js discovered):');
  plan.entries.forEach((e, i) => {
    // Only annotate entries that do NOT use the default, so the plan stays
    // readable and the overrides are the thing that stands out.
    const budget = e.timeoutSource === 'default'
      ? ''
      : '   [timeout ' + fmtDuration(e.timeoutMs) + ' from ' + e.timeoutSource + ']';
    out.push('  ' + String(i + 1).padStart(2) + '. ' + e.label + budget + (e.why ? '   # ' + e.why : ''));
  });
  const declared = Object.keys(PER_FILE_TIMEOUT_MS);
  if (declared.length) {
    out.push('');
    out.push('per-file budgets declared in this runner (default ' + fmtDuration(DEFAULT_TIMEOUT_MS) + '):');
    for (const stem of declared) {
      out.push('  ' + stem + ': ' + fmtDuration(PER_FILE_TIMEOUT_MS[stem]));
    }
  }
  if (plan.skipped.length) {
    out.push('');
    out.push('skipped by ' + plan.mode.label + ' mode:');
    for (const s of plan.skipped) out.push('  - ' + s.label + ': ' + s.reason);
  }
  process.stdout.write(out.join('\n') + '\n');
}

// One-line description of the resolved timeout policy, shared by the run header
// and `--list`, so both answer "what is actually being applied?".
function formatTimeoutPolicy(opts) {
  if (opts.timeoutMs !== null) {
    return fmtDuration(opts.timeoutMs) + ' for every file (--timeout, overrides per-file budgets)';
  }
  const declared = Object.keys(PER_FILE_TIMEOUT_MS);
  const extra = opts.budgets.size
    ? '; --budget: ' + Array.from(opts.budgets, (kv) => kv[0] + ' ' + fmtDuration(kv[1])).join(', ')
    : '';
  return fmtDuration(DEFAULT_TIMEOUT_MS) + ' default; per-file: '
    + (declared.length
      ? declared.map((s) => s + ' ' + fmtDuration(PER_FILE_TIMEOUT_MS[s])).join(', ')
      : 'none')
    + extra;
}

// A declared budget whose file was renamed or deleted must not fail silently:
// the file would quietly fall back to the 15 min default and the table would be
// a lie. Only meaningful for the repo's own suite (a --dir fixture run has
// different file names on purpose).
function warnStaleBudgets(plan) {
  const known = new Set(plan.discoveredStems);
  for (const stem of Object.keys(PER_FILE_TIMEOUT_MS)) {
    if (known.has(stem)) continue;
    process.stderr.write('run-suite: warn: per-file budget "' + stem
      + '" matches no test file (renamed or deleted?) — it falls back to the default\n');
  }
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

// Where a child's output goes. Serial (`--jobs 1`) streams: a silently buffered
// test is a test whose hang you cannot see, and that is also the shape every
// log of this suite has had. Under `--jobs N` several files write at once, so
// each child's stdout+stderr goes into its own buffer and the caller prints
// that buffer as ONE contiguous block when the file finishes — merging stderr
// into the same buffer on purpose, because an interleaved warning from another
// file is exactly the unreadable log this avoids.
function makeSink(buffer) {
  if (!buffer) {
    return {
      out: (chunk) => process.stdout.write(chunk),
      err: (chunk) => process.stderr.write(chunk),
      flush: () => {},
    };
  }
  return {
    out: (chunk) => { buffer.push(chunk); },
    err: (chunk) => { buffer.push(chunk); },
    flush: () => { for (const chunk of buffer) process.stdout.write(chunk); buffer.length = 0; },
  };
}

// Run one entry to completion (or timeout). `sink` decides whether the output is
// streamed (serial) or buffered and flushed by the caller (concurrent).
function runEntry(entry, sink, jobs) {
  return new Promise((resolve) => {
    const timeoutMs = entry.timeoutMs;
    const started = Date.now();
    let timedOut = false;
    let hardKillTimer = null;
    let finished = false;
    // `close` bookkeeping (see the handlers below): declared here so `finish`
    // can always clear the grace timer, whatever order the events arrive in.
    let exitInfo = null;
    let closed = false;
    let closeGraceTimer = null;

    const child = spawn(process.execPath, entry.argv, {
      cwd: ROOT,
      // DSH_TEST_JOBS is how a child learns it is running beside siblings: the
      // pluginless harness scales its anchor wait from it (a missed anchor under
      // load must not read like a real regression). Exported for serial runs too,
      // so a test can never mistake "unset" for "concurrent".
      env: Object.assign({}, process.env, { DSH_TEST_JOBS: String(jobs) }),
      stdio: ['ignore', 'pipe', 'pipe'],
      // Own process group on POSIX so `kill(-pid)` also reaps the watchdog /
      // `dsh web` processes a test may have spawned.
      detached: process.platform !== 'win32',
    });
    runningChildren.add(child);

    const killGroup = (signal) => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
        else if (child.pid) child.kill(signal);
      } catch (e) { /* already gone */ }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      sink.out('\n--- TIMEOUT after ' + fmtDuration(timeoutMs) + ' (budget from '
        + entry.timeoutSource + '): killing ' + entry.label + ' (process group) ---\n');
      killGroup('SIGTERM');
      hardKillTimer = setTimeout(() => {
        sink.out('--- still alive after ' + fmtDuration(KILL_GRACE_MS) + ': SIGKILL ---\n');
        killGroup('SIGKILL');
      }, KILL_GRACE_MS);
    }, timeoutMs);

    child.stdout.on('data', (chunk) => sink.out(chunk));
    child.stderr.on('data', (chunk) => sink.err(chunk));

    const finish = (result) => {
      if (finished) return;
      finished = true;
      runningChildren.delete(child);
      clearTimeout(timer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
      if (closeGraceTimer) clearTimeout(closeGraceTimer);
      resolve(Object.assign({ ms: Date.now() - started, timedOut }, result));
    };

    child.on('error', (err) => finish({ status: 'FAIL', detail: 'spawn failed: ' + err.message, code: null }));

    // The verdict is taken from `close`, not `exit`. Node's docs are explicit
    // that at `exit` the stdio streams may still be open, and a `'data'` event
    // that lands after we have already resolved would be dropped — in `--jobs`
    // mode that means the last chunk of a file's block silently disappearing
    // from the log. `close` fires once the process has ended AND its pipes are
    // drained, so it is the only event that can promise "the block is complete".
    const settle = (code, signal) => {
      if (timedOut) finish({ status: 'TIMEOUT', detail: '', code, signal });
      else if (code === 0) finish({ status: 'PASS', detail: '', code, signal });
      else finish({ status: 'FAIL', detail: 'exit ' + (code === null ? signal : code), code, signal });
    };

    // A timed-out file exited on SIGTERM; make sure nothing in its group
    // survived before the next file starts.
    const reapGroup = () => {
      if (!hardKillTimer) return;
      killGroup('SIGKILL');
      clearTimeout(hardKillTimer);
      hardKillTimer = null;
    };

    child.on('exit', (code, signal) => {
      exitInfo = { code, signal };
      reapGroup();
      if (closed) return;
      // Bounded: a leaked pipe must not hold the run hostage (see
      // STDIO_CLOSE_GRACE_MS). Say so instead of pretending the block is exact.
      closeGraceTimer = setTimeout(() => {
        if (closed) return;
        closed = true;
        sink.out('\n--- stdout/stderr still open ' + fmtDuration(STDIO_CLOSE_GRACE_MS)
          + ' after exit (a child inherited the pipe?): not waiting any longer ---\n');
        settle(exitInfo.code, exitInfo.signal);
      }, STDIO_CLOSE_GRACE_MS);
    });

    child.on('close', (code, signal) => {
      closed = true;
      if (closeGraceTimer) clearTimeout(closeGraceTimer);
      reapGroup();
      // Prefer the exit status over close's (they agree unless we only got
      // `close`, e.g. a spawn failure path).
      const info = exitInfo || { code, signal };
      settle(info.code, info.signal);
    });
  });
}

function printResult(entry, r) {
  const tag = r.status === 'PASS' ? 'PASS'
    : r.status === 'TIMEOUT' ? 'TIMEOUT'
      : 'FAIL (' + r.detail + ')';
  // A TIMEOUT is not a FAIL, and the banner has to say so without the reader
  // having to look up the timeout policy: name the budget it hit and where that
  // budget came from.
  const note = r.status === 'TIMEOUT'
    ? '   # killed at its ' + fmtDuration(entry.timeoutMs) + ' budget (' + entry.timeoutSource + ')'
    : '';
  const line = '\n=== ' + tag + '  ' + entry.label + '  [' + fmtDuration(r.ms) + ']' + note + '\n';
  process.stdout.write(line);
}

function printSummary(results, plan, totalMs, slowestN) {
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
  // One verdict line that cannot be scanned as green: "0 failed, 1 timed out"
  // reads like a pass on a quick look, and the exit code is a number nobody
  // reads in a log.
  lines.push(' RESULT: ' + (failed || timedOut
    ? 'NOT GREEN — ' + [failed ? failed + ' failed' : '', timedOut ? timedOut + ' timed out' : '']
      .filter(Boolean).join(', ') + ' (see below)'
    : 'OK — ' + passed + ' passed'));
  // The slow tail is what tells the next person whether a budget is stale: if
  // the overridden file is now #3 and something else is #1, the table is wrong.
  if (slowestN > 0 && results.length > 1) {
    const slowest = results.slice().sort((a, b) => b.ms - a.ms).slice(0, slowestN);
    lines.push(' slowest ' + slowest.length + ': ' + slowest
      .map((r) => path.basename(r.entry.label) + ' ' + fmtDuration(r.ms)).join(', '));
  }
  if (plan.skipped.length) {
    lines.push(' skipped: ' + plan.skipped.map((s) => path.basename(s.label)).join(', '));
  }
  // A file that used more than 60% of its budget is the early warning that the
  // budget is about to be too small — cheaper to notice here than as a TIMEOUT
  // on someone else's run. TIMEOUT is excluded: that is already reported.
  const nearBudget = results
    .filter((r) => r.status !== 'TIMEOUT' && r.ms / r.entry.timeoutMs > 0.6)
    .sort((a, b) => (b.ms / b.entry.timeoutMs) - (a.ms / a.entry.timeoutMs));
  if (nearBudget.length) {
    lines.push('');
    lines.push(' using >60% of their budget (a budget that is going stale looks like this):');
    for (const r of nearBudget) {
      lines.push('   ' + r.entry.label + ': used ' + Math.round(100 * r.ms / r.entry.timeoutMs)
        + '% of its ' + fmtDuration(r.entry.timeoutMs) + ' budget (' + r.entry.timeoutSource + ')');
    }
  }
  // Keep the two outcomes on separate lines: a TIMEOUT means "the file hung or
  // the box was too slow", a FAIL means "the file said no". Lumping them under
  // "failing files" is what made a slow machine read like a broken test.
  if (timedOut) {
    lines.push('');
    lines.push(' timed out (killed, NOT a test failure — hung file or overloaded box):');
    for (const r of results.filter((x) => x.status === 'TIMEOUT')) {
      lines.push('   ' + r.entry.label + ': ran ' + fmtDuration(r.ms) + ' before SIGTERM,'
        + ' budget ' + fmtDuration(r.entry.timeoutMs) + ' from ' + r.entry.timeoutSource);
    }
  }
  if (failed) {
    lines.push('');
    lines.push(' failing files: ' + results.filter((r) => r.status === 'FAIL')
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

  // Validation, in the order a mistake would be made. Deliberately BEFORE the
  // --list branch below: `--list --budget typo=…` used to print the typo'd
  // budget as if it were in force and say nothing.
  try {
    validateBudgetTable();
    refuseOverridesInCi(opts);
  } catch (e) {
    process.stderr.write('run-suite: ' + e.message + '\n');
    return 2;
  }

  let plan;
  try {
    plan = buildPlan(opts);
  } catch (e) {
    process.stderr.write('run-suite: ' + e.message + '\n');
    return 2;
  }

  try {
    checkBudgetTargets(plan, opts);
  } catch (e) {
    process.stderr.write('run-suite: ' + e.message + '\n');
    return 2;
  }

  if (!opts.dir) warnStaleBudgets(plan);

  // --timeout wins over --budget by design; say so instead of dropping the
  // budget in silence (the header alone does not mention it).
  if (opts.timeoutMs !== null && opts.budgets.size) {
    process.stderr.write('run-suite: note: --timeout overrides --budget; ignoring '
      + Array.from(opts.budgets.keys()).join(', ') + '\n');
  }

  if (opts.list) { printPlan(plan, opts); return 0; }

  if (!plan.entries.length) {
    process.stderr.write('run-suite: no test files matched'
      + (opts.only ? ' --only ' + JSON.stringify(opts.only) : '') + ' in ' + plan.dir + '\n');
    return 2;
  }

  process.stdout.write('dsh-daemon suite: ' + plan.entries.length + ' file'
    + (plan.entries.length === 1 ? '' : 's') + ', mode ' + plan.mode.label
    + ', node ' + process.version + ', jobs: ' + opts.jobs
    + ', per-file timeout ' + formatTimeoutPolicy(opts) + '\n');
  if (opts.jobs > 1) {
    process.stdout.write('concurrency: up to ' + opts.jobs + ' files in flight, one child process each;'
      + " a file's stdout+stderr is printed as one block when it finishes (completion order)\n");
  }
  if (plan.skipped.length) {
    process.stdout.write('skipped (' + plan.mode.label + '): '
      + plan.skipped.map((s) => path.basename(s.label)).join(', ')
      + '  — run with --list to see why\n');
  }

  const started = Date.now();
  // Results are stored by PLAN POSITION, so the summary table is always in plan
  // order even though the output blocks appear in completion order.
  const results = new Array(plan.entries.length);
  const record = (index, entry, r) => {
    printResult(entry, r);
    results[index] = Object.assign({ entry }, r);
  };

  if (opts.jobs === 1) {
    // The serial path is the pre-`--jobs` runner: output is streamed as it
    // arrives, one `▶` line before each file, same banners, same summary. Its
    // output is NOT byte-identical to the old runner — the header (and `--list`)
    // now carry one extra `jobs: N` field, and children see `DSH_TEST_JOBS`.
    // Everything else, i.e. the per-file verdicts, the TIMEOUT section, the
    // summary and the exit code, is unchanged.
    for (let i = 0; i < plan.entries.length; i += 1) {
      const entry = plan.entries[i];
      process.stdout.write('\n▶ ' + entry.label + '\n');
      const r = await runEntry(entry, makeSink(null), 1);
      record(i, entry, r);
    }
  } else {
    // One entry to a process. Reorder only the OUTPUT, never the isolation:
    // each file is spawned exactly as the serial runner spawns it.
    const order = plan.entries.map((entry, i) => ({ entry, i }));
    // Special steps (test/harness.js) run ALONE, before the batch: they read the
    // HOST's daemon state (launchd/systemd/cron), so running one beside five
    // sandbox daemons would make its verdict depend on the neighbours. They are
    // serial rather than dropped, because they are still part of the plan.
    const special = order.filter((x) => x.entry.kind === 'special');
    const batch = order.filter((x) => x.entry.kind !== 'special');
    for (const { entry, i } of special) {
      process.stdout.write('\n▶ ' + entry.label + '  (special step: runs alone, before the batch)\n');
      const r = await runEntry(entry, makeSink(null), opts.jobs);
      record(i, entry, r);
    }
    // A simple index-feeding pool: `next` is handed out synchronously, so two
    // workers can never pick the same entry, and the pool never exceeds N.
    let next = 0;
    const worker = async () => {
      for (;;) {
        const slot = next;
        next += 1;
        if (slot >= batch.length) return;
        const { entry, i } = batch[slot];
        const buffer = [];
        const sink = makeSink(buffer);
        const r = await runEntry(entry, sink, opts.jobs);
        // One contiguous block per file: its header, its own output, its verdict.
        process.stdout.write('\n▶ ' + entry.label + '\n');
        sink.flush();
        record(i, entry, r);
      }
    };
    const width = Math.min(opts.jobs, batch.length);
    await Promise.all(Array.from({ length: width }, () => worker()));
  }
  const totalMs = Date.now() - started;
  printSummary(results, plan, totalMs, opts.slowest);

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
  killAllGroups('SIGKILL');
  process.stdout.write('\nrun-suite: interrupted\n');
  process.exit(130);
});
