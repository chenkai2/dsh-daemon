// runner-self.test.js — the test runner itself must be covered.
//
// The runner's whole point is that a failing file can no longer hide the files
// after it. That claim is only worth something if it is tested, so this file
// builds a throw-away "suite" (pass / fail / crash / hang / pass) in a temp
// directory and drives `test/run-suite.js --dir <that dir>` against it.
//
// What is pinned here:
//   1. every fixture EXECUTES (a pass, a fail, a crash and a hang must not stop
//      the files behind them — that is exactly the `&&` bug this runner fixes);
//   2. the summary counts and the exit code are right;
//   3. the hang is reported as TIMEOUT (never as FAIL) and the run continues
//      afterwards, and the summary says how long it ran before being killed;
//   4. `--list` prints the plan and runs nothing;
//   5. per-file timeout budgets: a file over ITS OWN budget times out while the
//      other files keep the default, `--timeout` beats that budget, and the
//      summary's slow tail names the right files in the right order.
//   6. `--jobs N`: validation (exit 2), real concurrency (wall clock, not a
//      claim), the per-file verdicts surviving it (a hang still TIMEOUTs while
//      its sibling passes), completion-order output blocks that stay
//      contiguous, a plan-order summary, `--only`, `DSH_TEST_JOBS`, and
//      `--jobs` being allowed under CI while `--timeout`/`--budget` stay refused.
//
// Fast and port-free on purpose: it is part of BOTH npm test and npm run test:ci.
// All budgets here are milliseconds: the override path is exercised with
// `--budget <stem>=<ms>`, so nothing waits minutes for a verdict.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const runner = path.join(__dirname, 'run-suite.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daemon-runner-'));
const fixtures = path.join(tmp, 'fixtures');
const marker = path.join(tmp, 'ran.log');
fs.mkdirSync(fixtures, { recursive: true });

let failures = 0;
function check(name, cond, extra) {
  if (cond) { console.log('  [ok]   ' + name); return; }
  failures += 1;
  console.log('  [FAIL] ' + name + (extra === undefined ? '' : '  -> ' + extra));
}
function brief(s, n = 6) {
  return String(s || '').trim().split('\n').filter(Boolean).slice(-n).join(' | ');
}

// Each fixture appends its own name to $FIXTURE_MARKER before doing anything
// else, so the marker log is the execution order — the proof that a later file
// really ran.
const fixtureHead = (name) => [
  "'use strict';",
  "const fs = require('node:fs');",
  'fs.appendFileSync(process.env.FIXTURE_MARKER, ' + JSON.stringify(name) + " + '\\n');",
].join('\n');

const files = {
  // Sorted by name, so this is also the execution order:
  '01-pass.test.js': fixtureHead('01-pass') + "\nconsole.log('fixture 01 output');\nprocess.exit(0);\n",
  '02-fail.test.js': fixtureHead('02-fail') + "\nconsole.log('fixture 02 output: this file fails on purpose');\nprocess.exit(3);\n",
  '03-crash.test.js': fixtureHead('03-crash') + "\nconsole.log('fixture 03 output: crashing');\nthrow new Error('fixture 03 crashed on purpose');\n",
  // Never exits: the runner must time it out, kill it, and move on.
  '04-hang.test.js': fixtureHead('04-hang') + "\nconsole.log('fixture 04 output: hanging');\nsetInterval(function () {}, 1000);\n",
  '05-pass.test.js': fixtureHead('05-pass') + "\nconsole.log('fixture 05 output');\nprocess.exit(0);\n",
};
for (const [name, body] of Object.entries(files)) {
  fs.writeFileSync(path.join(fixtures, name), body);
}

// A fixture that works for `ms` and then exits 0. Under its budget it would
// PASS, so a TIMEOUT is unambiguously "the runner killed it", not "it failed".
const sleepFixture = (name, ms) => fixtureHead(name)
  + '\nsetTimeout(function () { process.exit(0); }, ' + ms + ');\n';

// --- per-file budget fixtures ------------------------------------------------
// 02 outlives ITS budget (200 ms below) while 01 and 03 run under the default,
// which is the whole point of a per-file budget: the override must not be a
// global cap in disguise.
const budgetDir = path.join(tmp, 'budget');
fs.mkdirSync(budgetDir, { recursive: true });
for (const [name, body] of Object.entries({
  '01-quick.test.js': sleepFixture('01-quick', 0),
  '02-outlives-budget.test.js': sleepFixture('02-outlives-budget', 700),
  '03-quick.test.js': sleepFixture('03-quick', 0),
})) fs.writeFileSync(path.join(budgetDir, name), body);

// --- slow-tail fixtures ------------------------------------------------------
// Distinct durations with wide gaps: the slowest-N line must order them by
// measured time, and must leave the fast ones out.
//
// The gaps are deliberately large (1200 / 400 / 50 ms, i.e. 3x and 8x) because
// the durations are MEASURED, and under `--jobs 5` the neighbours are five real
// test processes fighting for the CPU. With the old 500 / 250 / 60 ms set a
// loaded box inverted the top two (`03-middle` overtaking `02-slowest`) and this
// file went red for a reason that had nothing to do with the summary code.
// Multiplicative jitter preserves order, so 3x is enough headroom; absolute
// jitter is common to all four fixtures and cancels out. Total added wall clock
// is ~0.85s.
const slowDir = path.join(tmp, 'slow');
fs.mkdirSync(slowDir, { recursive: true });
for (const [name, body] of Object.entries({
  '01-instant.test.js': sleepFixture('01-instant', 0),
  '02-slowest.test.js': sleepFixture('02-slowest', 1200),
  '03-middle.test.js': sleepFixture('03-middle', 400),
  '04-fast.test.js': sleepFixture('04-fast', 50),
})) fs.writeFileSync(path.join(slowDir, name), body);

// --- `--jobs` fixtures -------------------------------------------------------
// Two files that EACH sleep 1.2s. Serially that is >= 2.4s of wall clock;
// two-at-a-time is ~1.3s. The gap is the only honest proof that `--jobs`
// actually overlaps the children instead of just relabelling a serial loop.
const PAR_SLEEP_MS = 1200;
const parDir = path.join(tmp, 'parallel');
fs.mkdirSync(parDir, { recursive: true });
for (const name of ['01-sleep.test.js', '02-sleep.test.js']) {
  fs.writeFileSync(path.join(parDir, name), fixtureHead(name.replace('.test.js', ''))
    // Proves the runner exported DSH_TEST_JOBS to the CHILD, which is what the
    // pluginless harness scales its anchor wait from.
    + "\nconsole.log('child sees DSH_TEST_JOBS=' + process.env.DSH_TEST_JOBS);\n"
    + 'setTimeout(function () { process.exit(0); }, ' + PAR_SLEEP_MS + ');\n');
}

// A hang in the middle of a concurrent batch: it must still be the ONLY file
// that TIMEOUTs, and its neighbours must still PASS.
const jobsHangDir = path.join(tmp, 'jobs-hang');
fs.mkdirSync(jobsHangDir, { recursive: true });
// Each fixture prints its OWN line, so `blockContiguous` can prove the output
// landed inside this file's block rather than merely that a header exists.
const chattySleep = (name, ms) => fixtureHead(name)
  + "\nconsole.log('[" + name + "] start');\n"
  + 'setTimeout(function () { process.exit(0); }, ' + ms + ');\n';
for (const [name, body] of Object.entries({
  '01-pass.test.js': chattySleep('01-pass', 300),
  '02-hang.test.js': fixtureHead('02-hang') + "\nconsole.log('fixture 02-hang output: hanging');\nsetInterval(function () {}, 1000);\n",
  '03-pass.test.js': chattySleep('03-pass', 300),
})) fs.writeFileSync(path.join(jobsHangDir, name), body);

// stdout and stderr are kept apart on purpose: the validations below are
// STDERR lines and a "did the runner warn?" assertion has to read stderr, not
// a merged blob where a stdout line could satisfy it.
function runScript(script, args, extraEnv) {
  const env = Object.assign({}, process.env, { FIXTURE_MARKER: marker });
  // This file legitimately exercises the LOCAL escape hatches (--timeout,
  // --budget), and the runner refuses those when CI is set. Clear the CI flags
  // so the fixtures behave identically on a laptop and on GitHub Actions
  // (where CI=true), then let a test re-add them when IT wants the CI path.
  delete env.CI;
  delete env.GITHUB_ACTIONS;
  Object.assign(env, extraEnv || {});
  // Wall clock of the whole child, for the `--jobs` concurrency assertion.
  const startedAt = Date.now();
  const r = spawnSync(process.execPath, [script].concat(args), {
    cwd: root,
    encoding: 'utf8',
    timeout: 120000,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    code: typeof r.status === 'number' ? r.status : 1,
    out: String(r.stdout || ''),
    err: String(r.stderr || ''),
    text: String(r.stdout || '') + String(r.stderr || ''),
    timedOut: r.signal === 'SIGTERM',
    ms: Date.now() - startedAt,
  };
}
function runRunner(args, extraEnv) { return runScript(runner, args, extraEnv); }
function ranFiles() {
  try { return fs.readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean); } catch (e) { return []; }
}

// The per-file verdict banner the runner prints, e.g.
//   === FAIL (exit 3)  fixtures/02-fail.test.js  [65ms]
// Returns 'PASS' | 'FAIL' | 'TIMEOUT' | null for that fixture.
function verdict(runText, name) {
  for (const line of String(runText).split('\n')) {
    if (!line.startsWith('=== ') || line.indexOf(name) < 0) continue;
    if (line.indexOf('TIMEOUT') >= 0) return 'TIMEOUT';
    if (line.indexOf('PASS') >= 0) return 'PASS';
    if (line.indexOf('FAIL') >= 0) return 'FAIL';
  }
  return null;
}

// "This file's output is ONE block": its own output line must sit strictly
// BETWEEN its `▶` header and its own `===` verdict, with no sibling header in
// between. This is the readable-log promise of `--jobs N`: a banner or a
// `[FAIL]` line can never land in the middle of another file's output, even
// though the files themselves run at the same time.
//
// `needle` is not optional in spirit: without it this helper would also pass a
// runner that printed the header and the verdict and simply DROPPED the child's
// stdout — exactly the regression the buffering could introduce. The caller
// therefore names the line only that fixture prints, and the index comparison
// below is what makes "output ended up in someone else's block" go red.
function blockContiguous(runText, name, needle) {
  const lines = String(runText || '').split('\n');
  const start = lines.findIndex((l) => l.startsWith('▶ ') && l.indexOf(name) >= 0);
  if (start < 0) return false;
  // First line carrying this fixture's own output AFTER its header. If it only
  // appears after a sibling's header (or before its own), the block is broken.
  let outAt = -1;
  if (needle) {
    outAt = lines.findIndex((l, i) => i > start && l.indexOf(needle) >= 0);
    if (outAt < 0) return false;
  }
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('▶ ')) return false;
    if (lines[i].startsWith('=== ')) {
      return lines[i].indexOf(name) >= 0 && (!needle || outAt < i);
    }
  }
  return false;
}

// The order of the summary table, which must stay PLAN order (not completion
// order) or "slowest" and "which file is #3" become unreadable.
function summaryOrder(runText) {
  const names = [];
  let inTable = false;
  for (const line of String(runText || '').split('\n')) {
    if (/^ result\s+time\s+file$/.test(line)) { inTable = true; continue; }
    if (!inTable) continue;
    if (/^ [A-Z]+ +\S+ +\S+\.test\.js$/.test(line)) {
      names.push(line.trim().split(/\s+/).slice(2).join(' ').replace(/^.*\//, ''));
    }
  }
  return names;
}

(async () => {
  // ===== 1. --list prints the plan and runs nothing ========================
  try { fs.unlinkSync(marker); } catch (e) { /* absent */ }
  const listed = runRunner(['--dir', fixtures, '--list']);
  check('--list 退出码 0', listed.code === 0, 'code=' + listed.code + ' out=' + brief(listed.text));
  check('--list 列出每一个 fixture',
    Object.keys(files).every((name) => listed.text.indexOf(name) >= 0),
    brief(listed.text, 10));
  check('--list 一个文件都没跑（marker 不存在或为空）', ranFiles().length === 0,
    'ran=' + JSON.stringify(ranFiles()));
  check('--list 明确说明这是计划而不是运行结果', /^plan \(/m.test(listed.text), brief(listed.text, 4));

  // ===== 2. a fail / crash / hang does not stop the files after it ========
  const run = runRunner(['--dir', fixtures, '--timeout', '2000']);
  const ran = ranFiles();
  check('跑到 01-pass', ran.indexOf('01-pass') >= 0, 'ran=' + JSON.stringify(ran));
  check('失败文件 02 之后仍然继续（03/04/05 都执行了）',
    ran.indexOf('03-crash') >= 0 && ran.indexOf('04-hang') >= 0 && ran.indexOf('05-pass') >= 0,
    'ran=' + JSON.stringify(ran));
  check('执行顺序就是文件名顺序（没有并行/乱序）',
    ran.join(',') === '01-pass,02-fail,03-crash,04-hang,05-pass',
    'ran=' + JSON.stringify(ran));
  check('每个 fixture 恰好执行一次', ran.length === Object.keys(files).length,
    'ran=' + JSON.stringify(ran));

  // ===== 3. per-file verdicts are reported individually ===================
  check('01-pass 报 PASS', verdict(run.text, '01-pass.test.js') === 'PASS', brief(run.text, 12));
  check('02-fail 报 FAIL 且带退出码 3',
    verdict(run.text, '02-fail.test.js') === 'FAIL' && /FAIL \(exit 3\)[^\n]*02-fail\.test\.js/.test(run.text),
    brief(run.text, 12));
  check('03-crash 也报 FAIL（崩溃同样只是这一行的结果）',
    verdict(run.text, '03-crash.test.js') === 'FAIL', brief(run.text, 12));
  check('04-hang 报 TIMEOUT', verdict(run.text, '04-hang.test.js') === 'TIMEOUT', brief(run.text, 12));
  check('超时文件之后的 05-pass 仍然 PASS',
    verdict(run.text, '05-pass.test.js') === 'PASS', brief(run.text, 12));

  // ===== 4. summary table + exit code ====================================
  // 01 + 05 pass; 02 (exit 3) and 03 (crash) fail; 04 times out.
  check('汇总计数正确：2 passed, 2 failed, 1 timed out',
    /2 passed, 2 failed, 1 timed out/.test(run.text), brief(run.text, 6));
  check('有失败时退出码非 0', run.code !== 0 && !run.timedOut,
    'code=' + run.code + ' timedOut=' + run.timedOut);
  check('失败文件在 failing files 里被点名',
    /failing files:.*02-fail\.test\.js/.test(run.text) && /failing files:.*03-crash\.test\.js/.test(run.text),
    brief(run.text, 6));
  // A TIMEOUT is not a FAIL: it gets its own summary block, with the time it ran
  // and the budget it hit — otherwise "slow machine" reads as "broken test".
  check('TIMEOUT 不算进 failing files（不能和 FAIL 混为一谈）',
    !/failing files:.*04-hang\.test\.js/.test(run.text), brief(run.text, 6));
  check('汇总单独列出超时的文件、跑了多久、踩的是哪条预算',
    /timed out \(killed, NOT a test failure/.test(run.text)
      && /04-hang\.test\.js: ran \S+ before SIGTERM, budget 2\.0s from --timeout/.test(run.text),
    brief(run.text, 8));
  // "2 passed, 0 failed, 1 timed out" is easy to scan as green; the verdict line
  // is the one a tired reader actually sees.
  check('汇总有一行整轮 verdict，且不把超时读成绿',
    /RESULT: NOT GREEN — 2 failed, 1 timed out/.test(run.out), brief(run.out, 6));

  // ===== 5. the runner's own output is streamed, not swallowed ===========
  check('失败文件自己的输出出现在结果里（不是只报一个退出码）',
    run.text.indexOf('fixture 02 output: this file fails on purpose') >= 0, brief(run.text, 8));
  check('超时前那个文件的输出也在（hang 之前打的字没有丢）',
    run.text.indexOf('fixture 04 output: hanging') >= 0, brief(run.text, 8));

  // ===== 6. per-file budgets ============================================
  // 02 sleeps 700 ms; only 02 gets a 200 ms budget. It must time out, 01 and 03
  // must still run under the default, and the exit code must be the timeout.
  try { fs.unlinkSync(marker); } catch (e) { /* absent */ }
  const budgeted = runRunner(['--dir', budgetDir, '--budget', '02-outlives-budget=200']);
  check('per-file 预算：超出自己预算的文件报 TIMEOUT（不是 FAIL）',
    verdict(budgeted.text, '02-outlives-budget.test.js') === 'TIMEOUT', brief(budgeted.text, 10));
  check('per-file 预算：banner 写清踩的是哪条预算和来源',
    /=== TIMEOUT .*02-outlives-budget\.test\.js.*# killed at its 200ms budget \(--budget\)/.test(budgeted.text),
    brief(budgeted.text, 10));
  check('per-file 预算：超时之后仍然继续跑下一个文件',
    ranFiles().join(',') === '01-quick,02-outlives-budget,03-quick',
    'ran=' + JSON.stringify(ranFiles()));
  check('per-file 预算：其余文件不受影响（仍然 PASS）',
    verdict(budgeted.text, '01-quick.test.js') === 'PASS'
      && verdict(budgeted.text, '03-quick.test.js') === 'PASS',
    brief(budgeted.text, 10));
  check('per-file 预算：汇总 2 passed, 0 failed, 1 timed out，退出码非 0',
    /2 passed, 0 failed, 1 timed out/.test(budgeted.text) && budgeted.code !== 0 && !budgeted.timedOut,
    'code=' + budgeted.code + ' ' + brief(budgeted.text, 6));

  // ===== 7. --timeout beats the per-file budget =========================
  // Same fixture and the same tiny budget, plus an explicit --timeout: the 700 ms
  // sleeper must now finish normally, which only happens if --timeout won.
  try { fs.unlinkSync(marker); } catch (e) { /* absent */ }
  const cliWins = runRunner([
    '--dir', budgetDir, '--budget', '02-outlives-budget=200', '--timeout', '5000',
  ]);
  check('--timeout 压过 per-file 预算：同一文件变成 PASS',
    verdict(cliWins.text, '02-outlives-budget.test.js') === 'PASS', brief(cliWins.text, 10));
  check('--timeout 压过 per-file 预算：整轮全绿且退出码 0',
    cliWins.code === 0 && /3 passed, 0 failed, 0 timed out/.test(cliWins.text),
    'code=' + cliWins.code + ' ' + brief(cliWins.text, 6));
  check('--timeout 生效时运行头明说是它覆盖了一切',
    /per-file timeout .*\(--timeout, overrides per-file budgets\)/.test(cliWins.text),
    brief(cliWins.text, 4));
  check('--timeout 与 --budget 同时给：明说 --budget 被忽略（不静默丢弃）',
    /note: --timeout overrides --budget; ignoring 02-outlives-budget/.test(cliWins.err),
    brief(cliWins.err, 3));
  check('全绿时 verdict 行写 OK 并带上文件数',
    /RESULT: OK — 3 passed/.test(cliWins.out), brief(cliWins.out, 4));

  // ===== 8. slow tail in the summary ====================================
  // Durations are 1200 / 400 / 50 / ~0 ms (3x and 8x apart, see the fixture
  // block above): the line must order by measured time and leave the fast files
  // out. The assertion stays strict — the gaps, not the assertion, absorb load.
  const slowed = runRunner(['--dir', slowDir, '--slowest', '2']);
  // Parse into names, not "does this substring appear in whatever line we found":
  // on a missing line the old indexOf assertions were vacuously true.
  const slowNames = (() => {
    const m = String(slowed.out).match(/^ slowest (\d+): (.*)$/m);
    if (!m) return { count: null, names: [] };
    return { count: Number(m[1]), names: m[2].split(', ').map((s) => s.replace(/ \S+$/, '')) };
  })();
  check('slowest-N：正好列出 N=2 个，且按耗时从慢到快（解析出名单再比）',
    slowNames.count === 2 && slowNames.names.join(',') === '02-slowest.test.js,03-middle.test.js',
    'count=' + slowNames.count + ' names=' + JSON.stringify(slowNames.names));
  check('slowest-N：快文件不在名单里（名单非空所以不是空转）',
    slowNames.names.length === 2
      && slowNames.names.indexOf('01-instant.test.js') < 0
      && slowNames.names.indexOf('04-fast.test.js') < 0,
    JSON.stringify(slowNames.names));
  check('slowest-N：这轮本身仍然全绿', slowed.code === 0 && /4 passed, 0 failed, 0 timed out/.test(slowed.text),
    'code=' + slowed.code + ' ' + brief(slowed.text, 6));
  const noSlow = runRunner(['--dir', slowDir, '--slowest', '0']);
  // "no line" alone also passes on a runner that ignores the flag entirely, so
  // pin the positive half in the same assertion: the run still executed all four
  // files, still counted them, and still exited 0.
  check('--slowest 0 只是关掉名单，不影响执行与判定',
    !/^ slowest \d+: /m.test(noSlow.out)
      && noSlow.code === 0
      && /4 passed, 0 failed, 0 timed out/.test(noSlow.out)
      && (noSlow.out.match(/^=== PASS /gm) || []).length === 4,
    'code=' + noSlow.code + ' pass=' + (noSlow.out.match(/^=== PASS /gm) || []).length
      + ' ' + brief(noSlow.out, 6));

  // ===== 9. overrides are validated, never silently ignored =============
  // A budget you believe in but that is not in force is how "green locally, red
  // in CI" happens: every one of these used to exit 0 without a word.

  // (a) --list used to return before ANY validation.
  const listTypo = runRunner(['--list', '--budget', 'pluginless-healht=60000']);
  check('--list 也校验 --budget 拼错：exit 2，且不把伪造预算当生效值打印',
    listTypo.code === 2
      && /--budget names file\(s\) this run will not execute: pluginless-healht/.test(listTypo.err)
      && listTypo.out.indexOf('pluginless-healht') < 0,
    'code=' + listTypo.code + ' out=' + brief(listTypo.out, 3) + ' err=' + brief(listTypo.err, 3));

  // (b) the target set must be "this run's plan", not "every file on disk".
  const filteredOut = runRunner(['--dir', budgetDir, '--only', '01-quick', '--budget', '03-quick=100']);
  check('--budget 指向被 --only 过滤掉的文件：exit 2（不是静默不生效）',
    filteredOut.code === 2 && /will not execute: 03-quick/.test(filteredOut.err),
    'code=' + filteredOut.code + ' ' + brief(filteredOut.err, 3));
  const ciSkipped = runRunner(['--ci', '--budget', 'harness=1000']);
  check('--ci --budget harness：harness 不在 CI 计划里 → exit 2',
    ciSkipped.code === 2 && /will not execute: harness/.test(ciSkipped.err),
    'code=' + ciSkipped.code + ' ' + brief(ciSkipped.err, 3));

  // (c) the local escape hatches must not exist inside the publish gate.
  const ciTimeout = runRunner(['--list', '--timeout', '5000'], { CI: '1' });
  check('CI 下 --timeout 直接 exit 2，并指向 PER_FILE_TIMEOUT_MS',
    ciTimeout.code === 2 && /--timeout refused under CI/.test(ciTimeout.err)
      && /PER_FILE_TIMEOUT_MS/.test(ciTimeout.err),
    'code=' + ciTimeout.code + ' ' + brief(ciTimeout.err, 3));
  const ciBudget = runRunner(['--dir', budgetDir, '--budget', '01-quick=1000'], { GITHUB_ACTIONS: 'true' });
  check('CI 下 --budget 同样 exit 2（只 gate 一个等于装饰）',
    ciBudget.code === 2 && /--budget refused under CI/.test(ciBudget.err),
    'code=' + ciBudget.code + ' ran=' + JSON.stringify(ranFiles()));
  const ciPlain = runRunner(['--list'], { CI: '1' });
  check('CI 下不带逃生门参数照常工作（gate 只针对 flag，不影响发布门禁）',
    ciPlain.code === 0 && /^plan \(/m.test(ciPlain.out), 'code=' + ciPlain.code + ' ' + brief(ciPlain.out, 4));

  // ===== 10. a file near its budget says so in the summary ==============
  // 700 ms of work against a 1000 ms budget: a passive warning for whoever reads
  // the log, instead of waiting for the eventual TIMEOUT.
  const near = runRunner(['--dir', budgetDir, '--budget', '02-outlives-budget=1000']);
  check('用掉预算 60% 以上的文件在汇总里自报用量',
    /02-outlives-budget\.test\.js: used \d+% of its 1\.0s budget \(--budget\)/.test(near.out)
      && verdict(near.out, '02-outlives-budget.test.js') === 'PASS',
    brief(near.out, 8));
  check('自报只针对过线的文件，快文件不刷屏',
    !/01-quick\.test\.js: used /.test(near.out) && !/03-quick\.test\.js: used /.test(near.out),
    brief(near.out, 6));

  // ===== 11. the declared budget table still matches real files =========
  // This is the cheap guard for "renamed the file, forgot the table": the runner
  // warns on stderr, so asserting NO warn on the real tree is the pin.
  const repoList = runRunner(['--list']);
  check('预算表每个 key 都对应真实文件：--list 成功、打印预算、且没有 stale warn',
    repoList.code === 0
      && /per-file budgets declared in this runner/.test(repoList.out)
      && !/matches no test file/.test(repoList.err),
    'code=' + repoList.code + ' err=' + brief(repoList.err, 3));

  // ===== 12. the two table guards actually fire ========================
  // The real table is (correctly) healthy, so break a COPY: this is the only way
  // to prove the guard is not dead code. Each transform is exact-string based and
  // fails loudly (exit 0 instead of 2, or no warn) if the source is reformatted.
  const copyRoot = path.join(tmp, 'runner-copies');
  function injectCopy(name, transform) {
    const dir = path.join(copyRoot, name, 'test');
    fs.mkdirSync(dir, { recursive: true });
    const src = fs.readFileSync(runner, 'utf8');
    const out = transform(src);
    // No match means the source was reformatted: return null so the assertions
    // below go red instead of the whole file dying with an exception.
    if (out === src) return null;
    fs.writeFileSync(path.join(dir, 'run-suite.js'), out);
    return path.join(dir, 'run-suite.js');
  }
  const zeroBudget = injectCopy('zero-budget',
    (s) => s.replace("'pluginless-health-giveup-404': 8 * 60 * 1000,", "'pluginless-health-giveup-404': 0,"));
  const zeroRun = zeroBudget ? runScript(zeroBudget, ['--list']) : null;
  check('预算表值非法（0）→ exit 2 并点名 key（0 会让文件立刻 TIMEOUT）',
    !!zeroRun && zeroRun.code === 2
      && /PER_FILE_TIMEOUT_MS\["pluginless-health-giveup-404"\] must be a positive number of ms, got 0/.test(zeroRun.err),
    zeroRun ? 'code=' + zeroRun.code + ' ' + brief(zeroRun.err, 3) : 'transform matched nothing');
  const ghostBudget = injectCopy('ghost-budget',
    (s) => s.replace("'pluginless-health-giveup-404': 8 * 60 * 1000,",
      "'pluginless-health-giveup-404': 8 * 60 * 1000,\n  'ghost-file': 90000,"));
  const ghostRun = ghostBudget ? runScript(ghostBudget, ['--list']) : null;
  check('预算表指向不存在的文件 → 警告（stale warn 本身也被钉住）',
    !!ghostRun && ghostRun.code === 0 && /per-file budget "ghost-file" matches no test file/.test(ghostRun.err),
    ghostRun ? 'code=' + ghostRun.code + ' err=' + brief(ghostRun.err, 3) : 'transform matched nothing');
  // ===== 13. --jobs: concurrency that keeps every per-file verdict ======
  // The isolation boundary stays the PROCESS (one child per file); `--jobs`
  // only decides how many of those children exist at once. Nothing here proves
  // a worker pool "looks nice" — it proves the wall clock, the verdicts, the
  // exit code, the summary order and the log shape all survive it.

  // (a) An unusable value must be exit 2, never a silent fall back to 1.
  for (const bad of ['0', '-1', 'abc', '2.5', '9', '', '1e3']) {
    const r = runRunner(['--jobs', bad, '--list']);
    check('--jobs ' + JSON.stringify(bad) + ' → exit 2，并写明取值范围',
      r.code === 2 && /--jobs needs an integer between 1 and 8/.test(r.err) && r.out.indexOf('plan (') < 0,
      'code=' + r.code + ' out=' + brief(r.out, 2) + ' err=' + brief(r.err, 2));
  }
  const jobsNoValue = runRunner(['--list', '--jobs']);
  check('--jobs 没给值 → exit 2（不是默认 1）',
    jobsNoValue.code === 2 && /--jobs needs a value/.test(jobsNoValue.err),
    'code=' + jobsNoValue.code + ' ' + brief(jobsNoValue.err, 2));

  // (b) --list prints the jobs value and still runs nothing.
  try { fs.unlinkSync(marker); } catch (e) { /* absent */ }
  const jobsList = runRunner(['--dir', fixtures, '--jobs', '3', '--list']);
  check('--list 打印 jobs: 3，且一个 fixture 都没跑',
    jobsList.code === 0 && /^jobs: 3/m.test(jobsList.out) && ranFiles().length === 0,
    'code=' + jobsList.code + ' ran=' + JSON.stringify(ranFiles()) + ' out=' + brief(jobsList.out, 4));
  const jobsListSerial = runRunner(['--dir', fixtures, '--list']);
  check('--list 不给 --jobs 时明确写 jobs: 1（默认值可见，不靠猜）',
    jobsListSerial.code === 0 && /^jobs: 1$/m.test(jobsListSerial.out), brief(jobsListSerial.out, 4));

  // (c) --jobs is ALLOWED under CI (the publish gate uses it); the local
  //     escape hatches next to it are still refused, which is the asymmetry
  //     that must not quietly become "all flags allowed".
  const ciJobs = runRunner(['--list', '--jobs', '3'], { CI: '1' });
  check('CI 下 --jobs 允许（发布门禁就是靠它提速的）',
    ciJobs.code === 0 && /^jobs: 3/m.test(ciJobs.out),
    'code=' + ciJobs.code + ' ' + brief(ciJobs.err, 2));
  const ciJobsRun = runRunner(['--dir', parDir, '--jobs', '2', '--timeout', '5000'], { GITHUB_ACTIONS: 'true' });
  check('CI 下 --jobs 放行但 --timeout 仍被拒：两者不是一起被打开',
    ciJobsRun.code === 2 && /--timeout refused under CI/.test(ciJobsRun.err) && ranFiles().length === 0,
    'code=' + ciJobsRun.code + ' err=' + brief(ciJobsRun.err, 2));

  // (d) Real overlap: two 1.2s files under --jobs 2 must finish in well under
  //     their sum. Margin is generous on purpose (CI runners are 2 vCPU and
  //     this file itself may be running beside siblings).
  try { fs.unlinkSync(marker); } catch (e) { /* absent */ }
  const par = runRunner(['--dir', parDir, '--jobs', '2']);
  check('--jobs 2：两个文件都执行且都 PASS',
    par.code === 0 && ranFiles().length === 2 && (par.out.match(/^=== PASS /gm) || []).length === 2,
    'code=' + par.code + ' ran=' + JSON.stringify(ranFiles()) + ' ' + brief(par.out, 6));
  check('--jobs 2：墙钟明显快于串行和（2×' + PAR_SLEEP_MS + 'ms），即真的并发',
    par.ms < 2000, 'wall=' + par.ms + 'ms (串行和约 ' + (2 * PAR_SLEEP_MS) + 'ms)');
  check('--jobs 2：确实等到了慢文件（不是「快得可疑」的假绿）',
    par.ms >= PAR_SLEEP_MS, 'wall=' + par.ms + 'ms');
  check('--jobs 2：运行头写明并发度，且说明输出按块打印',
    /jobs: 2/.test(par.out) && /printed as one block when it finishes/.test(par.out),
    brief(par.out, 3));
  check('DSH_TEST_JOBS 传给每个子进程（值就是本轮并发度）',
    (par.out.match(/child sees DSH_TEST_JOBS=2/g) || []).length === 2,
    brief(par.out, 8));
  const serialPar = runRunner(['--dir', parDir, '--only', '01-sleep']);
  check('--jobs 1 时子进程看到的是 1（串行路径也显式导出，不靠「未设置」）',
    /child sees DSH_TEST_JOBS=1/.test(serialPar.out) && serialPar.code === 0,
    brief(serialPar.out, 6));

  // (e) A hang inside a concurrent batch is still ONLY that file's TIMEOUT,
  //     and its siblings still PASS.
  try { fs.unlinkSync(marker); } catch (e) { /* absent */ }
  const jobHang = runRunner(['--dir', jobsHangDir, '--jobs', '2', '--budget', '02-hang=600']);
  check('--jobs 2 下 hang 仍然报 TIMEOUT（不是 FAIL），邻居不受影响',
    verdict(jobHang.text, '02-hang.test.js') === 'TIMEOUT'
      && verdict(jobHang.text, '01-pass.test.js') === 'PASS'
      && verdict(jobHang.text, '03-pass.test.js') === 'PASS',
    brief(jobHang.text, 12));
  check('--jobs 2 下超时汇总仍然点名预算、且不算进 failing files',
    /2 passed, 0 failed, 1 timed out/.test(jobHang.text)
      && /timed out \(killed, NOT a test failure/.test(jobHang.text)
      && /02-hang\.test\.js: ran \S+ before SIGTERM, budget 600ms from --budget/.test(jobHang.text)
      && !/failing files:.*02-hang/.test(jobHang.text),
    brief(jobHang.text, 8));
  check('--jobs 2 下超时退出码非 0',
    jobHang.code !== 0 && !jobHang.timedOut, 'code=' + jobHang.code);
  check('--jobs 2 下每个文件的输出仍然是一整块（自己的输出落在自己的 ▶ 与 verdict 之间）',
    blockContiguous(jobHang.text, '01-pass.test.js', '[01-pass] start')
      && blockContiguous(jobHang.text, '02-hang.test.js', 'fixture 02-hang output: hanging')
      && blockContiguous(jobHang.text, '03-pass.test.js', '[03-pass] start'),
    brief(jobHang.text, 14));

  // ...and that assertion must not be vacuous. Break a COPY of the runner so the
  // buffered child output is never flushed (headers and verdicts still print,
  // so every file still "PASS"es): the block check has to go red on the copy.
  const dropFlush = injectCopy('drop-flush', (src) => src.replace(
    '        sink.flush();\n        record(i, entry, r);',
    '        record(i, entry, r);'));
  const dropFlushRun = dropFlush
    ? runScript(dropFlush, ['--dir', jobsHangDir, '--jobs', '2', '--budget', '02-hang=600'])
    : null;
  check('夹具自己的输出被丢掉时 blockContiguous 会红（断言不是空转）',
    !!dropFlushRun
      && verdict(dropFlushRun.text, '01-pass.test.js') === 'PASS'
      && dropFlushRun.text.indexOf('[01-pass] start') < 0
      && !blockContiguous(dropFlushRun.text, '01-pass.test.js', '[01-pass] start'),
    dropFlushRun
      ? 'code=' + dropFlushRun.code + ' hasOut=' + (dropFlushRun.text.indexOf('[01-pass] start') >= 0)
        + ' ' + brief(dropFlushRun.text, 8)
      : 'transform matched nothing');

  // (f) Mixed results under concurrency: same counts, same RESULT line, same
  //     non-zero exit, and a summary in PLAN order rather than completion order.
  try { fs.unlinkSync(marker); } catch (e) { /* absent */ }
  const parMixed = runRunner(['--dir', fixtures, '--jobs', '2', '--timeout', '2000']);
  check('--jobs 2 下混合结果：计数 / RESULT / 退出码与串行一致',
    /2 passed, 2 failed, 1 timed out/.test(parMixed.text)
      && /RESULT: NOT GREEN — 2 failed, 1 timed out/.test(parMixed.out)
      && parMixed.code !== 0 && !parMixed.timedOut,
    'code=' + parMixed.code + ' ' + brief(parMixed.out, 6));
  check('--jobs 2 下汇总表按计划顺序（不按完成顺序），每个文件恰好一行',
    summaryOrder(parMixed.out).join(',')
      === '01-pass.test.js,02-fail.test.js,03-crash.test.js,04-hang.test.js,05-pass.test.js',
    'order=' + JSON.stringify(summaryOrder(parMixed.out)));
  check('--jobs 2 下五个文件都执行了（并发没有丢文件）',
    ranFiles().length === 5, 'ran=' + JSON.stringify(ranFiles()));

  // (g) --only composes with --jobs (and is still a filter, not a no-op).
  try { fs.unlinkSync(marker); } catch (e) { /* absent */ }
  const onlyJobs = runRunner(['--dir', fixtures, '--only', 'pass', '--jobs', '2', '--timeout', '2000']);
  check('--only 与 --jobs 组合：只跑匹配的两个文件，且都 PASS',
    onlyJobs.code === 0
      && ranFiles().slice().sort().join(',') === '01-pass,05-pass'
      && /2 passed, 0 failed, 0 timed out/.test(onlyJobs.text),
    'code=' + onlyJobs.code + ' ran=' + JSON.stringify(ranFiles()) + ' ' + brief(onlyJobs.text, 6));

 console.log(failures ? `\nFAILED (${failures})` : '\nrunner-self tests passed (discovery, continuation past fail/crash/timeout, summary counts, --list, per-file budgets, --timeout precedence, slow tail, override validation + CI gate, budget self-report, table guards, --jobs concurrency + validation + block/summary order)');
  console.log('sandbox: ' + tmp);
  process.exit(failures ? 1 : 0);
})();
