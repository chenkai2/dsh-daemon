// Fixture for the diagnostics-ordering check in pluginless-health-giveup-404.
//
// It is NOT a *.test.js, so the runner never discovers it; the giveup-404 file
// spawns it twice. It exercises the shared teardown helper with a genuinely
// failed check (the real createChecker(), so `failures > 0`), and reports what
// the failing file would print:
//
//   node test/lib/pluginless-diagnostics.fixture.js
//       -> evidence captured BEFORE dispose()      => the tail, non-empty
//   node test/lib/pluginless-diagnostics.fixture.js --legacy-after-dispose
//       -> evidence captured AFTER dispose()       => '<empty>' (PR #20's bug)
//
// The second mode exists so the check pins the MECHANISM, not just the happy
// path: a green "the tail is non-empty" proves nothing if dispose() happens not
// to delete the log.
//
// Output: one `DIAG {json}` line on stdout (plus the injected [FAIL] line, which
// the caller ignores). Exit code is always 0 — the caller asserts on the JSON.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { captureEvidence, createChecker, createSandbox } = require('./pluginless-harness');

const LEGACY_AFTER_DISPOSE = process.argv.indexOf('--legacy-after-dispose') >= 0;
// The line the real watchdog writes when it gives up on a 404, verbatim from a
// passing run — the check looks for `not restarting` inside it.
const LOG_LINE = '[2026-12-01T00:00:00.000Z] [watchdog] /health is 404 but dsh web is alive '
  + '(core static asset answers) — the dsh-daemon plugin is not active in the profile this daemon '
  + 'launches — not restarting (fix with dsh_daemon_reinstall, then dsh-daemon restart)';

(async () => {
  const sb = createSandbox();
  fs.mkdirSync(path.dirname(sb.watchdogLog), { recursive: true });
  fs.writeFileSync(sb.watchdogLog, LOG_LINE + '\n');

  const t = createChecker();
  // A real failure through the real checker: this fixture is about the
  // failures > 0 path of the shared teardown.
  t.check('injected failure (this fixture EXPECTS a [FAIL] line)', false, 'injected on purpose');

  let evidence;
  if (LEGACY_AFTER_DISPOSE) {
    await sb.dispose();
    evidence = captureEvidence(sb, t.failures); // the pre-review order, on purpose
  } else {
    evidence = captureEvidence(sb, t.failures); // read, then remove
    await sb.dispose();
  }

  process.stdout.write('DIAG ' + JSON.stringify({
    evidence,
    failures: t.failures,
    sandboxGone: !fs.existsSync(sb.tmp),
  }) + '\n');
})();