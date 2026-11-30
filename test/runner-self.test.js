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
//
// Fast and port-free on purpose: it is part of BOTH npm test and npm run test:ci.
// All budgets here are milliseconds: the override path is exercised with
// `--budget <stem>=<ms>`, so nothing waits minutes for a verdict.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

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
const slowDir = path.join(tmp, 'slow');
fs.mkdirSync(slowDir, { recursive: true });
for (const [name, body] of Object.entries({
  '01-instant.test.js': sleepFixture('01-instant', 0),
  '02-slowest.test.js': sleepFixture('02-slowest', 500),
  '03-middle.test.js': sleepFixture('03-middle', 250),
  '04-fast.test.js': sleepFixture('04-fast', 60),
})) fs.writeFileSync(path.join(slowDir, name), body);

function runRunner(args) {
  const out = { code: 0, text: '', timedOut: false };
  try {
    out.text = execFileSync(process.execPath, [runner].concat(args), {
      cwd: root,
      encoding: 'utf8',
      timeout: 120000,
      env: Object.assign({}, process.env, { FIXTURE_MARKER: marker }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    out.code = typeof e.status === 'number' ? e.status : 1;
    out.text = String(e.stdout || '') + String(e.stderr || '');
    out.timedOut = e.signal === 'SIGTERM';
  }
  return out;
}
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

  // ===== 8. slow tail in the summary ====================================
  // Durations are 500 / 250 / 60 / ~0 ms: the line must order by measured time
  // and leave the fast files out.
  const slowed = runRunner(['--dir', slowDir, '--slowest', '2']);
  const slowLine = (String(slowed.text).match(/^ slowest \d+: .*$/m) || [])[0] || '';
  check('slowest-N：列出 N 条，且按耗时从慢到快',
    /^ slowest 2: 02-slowest\.test\.js \S+, 03-middle\.test\.js \S+$/.test(slowLine), slowLine || brief(slowed.text, 6));
  check('slowest-N：没有挤进慢名单的快文件不在里面',
    slowLine.indexOf('01-instant') < 0 && slowLine.indexOf('04-fast') < 0, slowLine);
  check('slowest-N：这轮本身仍然全绿', slowed.code === 0 && /4 passed, 0 failed, 0 timed out/.test(slowed.text),
    'code=' + slowed.code + ' ' + brief(slowed.text, 6));
  const noSlow = runRunner(['--dir', slowDir, '--slowest', '0']);
  check('--slowest 0 关掉慢名单', !/^ slowest \d+: /m.test(noSlow.text), brief(noSlow.text, 6));

  console.log(failures ? `\nFAILED (${failures})` : '\nrunner-self tests passed (discovery, continuation past fail/crash/timeout, summary counts, --list, per-file budgets, --timeout precedence, slow tail)');
  console.log('sandbox: ' + tmp);
  process.exit(failures ? 1 : 0);
})();
