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
//   3. the hang is reported as TIMEOUT and the run continues afterwards;
//   4. `--list` prints the plan and runs nothing.
//
// Fast and port-free on purpose: it is part of BOTH npm test and npm run test:ci.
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
  check('失败文件在汇总里被点名',
    /failing files:.*02-fail\.test\.js/.test(run.text) && /failing files:.*04-hang\.test\.js/.test(run.text),
    brief(run.text, 6));

  // ===== 5. the runner's own output is streamed, not swallowed ===========
  check('失败文件自己的输出出现在结果里（不是只报一个退出码）',
    run.text.indexOf('fixture 02 output: this file fails on purpose') >= 0, brief(run.text, 8));
  check('超时前那个文件的输出也在（hang 之前打的字没有丢）',
    run.text.indexOf('fixture 04 output: hanging') >= 0, brief(run.text, 8));

  console.log(failures ? `\nFAILED (${failures})` : '\nrunner-self tests passed (discovery, continuation past fail/crash/timeout, summary counts, --list)');
  console.log('sandbox: ' + tmp);
  process.exit(failures ? 1 : 0);
})();
