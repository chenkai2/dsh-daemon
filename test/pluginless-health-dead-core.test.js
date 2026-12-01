// pluginless-health: I — the port is held by something that is NOT dsh.
//
//   I  /manifest.webmanifest 404 + / 404 + /health 404 (a non-dsh process holds
//      the port) => dsh web is NOT serving, so it MUST still restart (>=2
//      starts) and must never be classified as pluginless. I guards the
//      dangerous direction of this change: an over-wide liveness criterion
//      would wedge the watchdog into never restarting again.
//
// Nothing answers the core liveness evidence (manifest 404, / 404) and /health
// is 404 too. This is a real fault: the watchdog must keep restarting and must
// never conclude "the plugin is missing". The window and the fixture live in
// test/lib/pluginless-harness.js; see its header for the contract (per-file temp
// HOME and port, no shared state).
'use strict';
const fs = require('node:fs');
const {
  VERDICT_ALIVE_404, anchorSuffix, brief, captureEvidence, createChecker, createSandbox, runWindow, verdictLines,
} = require('./lib/pluginless-harness');

const sb = createSandbox();
const t = createChecker();
const check = t.check;

(async () => {
  try {
    await sb.boot();

    // ===== I: the port is held by something that is NOT dsh ================
    const i = await runWindow(sb, 'I', { FAKE_MANIFEST: '404', FAKE_ROOT: '404', FAKE_HEALTH: '404', FAKE_OTHER: '404' },
      (b) => sb.starts().length - b.starts >= 2);
    check('I precondition: nothing valid answers (manifest=404, /=404, /health=404) while the port listens',
      i.up && i.probed['/manifest.webmanifest'] === 404 && i.probed['/'] === 404 && i.probed['/health'] === 404,
      'listening=' + i.up + ' probed=' + JSON.stringify(i.probed));
    check('I1 a non-dsh listener still gets restarted: start events >= 2 (the fix must not wedge it)',
      i.anchored && i.starts >= 2,
      'anchored=' + i.anchored + ' starts=' + i.starts
      + ' events=' + JSON.stringify(sb.webEvents().slice(-5)) + anchorSuffix(i.anchored));
    check('I2 the failure threshold path really ran',
      i.delta.indexOf('failure threshold reached, restarting web server') >= 0, brief(i.delta, 6));
    check('I3 no .daemon-pluginless: a dead core is a real fault, not "plugin missing"',
      i.anchored && !i.stateExists,
      'anchored=' + i.anchored + anchorSuffix(i.anchored)
      + ' raw=' + (i.stateExists ? JSON.stringify(sb.readDaemon('.daemon-pluginless')) : '<absent>'));
    check('I4 the log never claims `dsh web is alive` for a listener that fails the core probe',
      i.delta.indexOf('dsh web is alive') < 0, brief(i.delta, 6));
    const iCliStatus = await sb.runCli(['--status'], 60000);
    const iVerdicts = verdictLines(iCliStatus.out);
    check('I5 status does not claim the pluginless verdict either',
      iVerdicts.length === 1 && iVerdicts[0].indexOf(VERDICT_ALIVE_404) < 0,
      'verdicts=' + JSON.stringify(iVerdicts));
  } catch (e) {
    t.unexpected(e);
  } finally {
    // Read the evidence BEFORE dispose(): dispose() removes the sandbox (and with
    // it watchdog.log), so a tail read afterwards prints `<empty>` and a red run
    // loses the only on-disk log. Same order as the pre-split single file.
    const evidence = captureEvidence(sb, t.failures);
    await sb.dispose();
    if (t.failures) {
      console.log('\n--- watchdog.log tail (evidence) ---');
      console.log(evidence);
    }
    console.log(t.failures ? '\nFAILED (' + t.failures + ')'
      : '\npluginless-health-dead-core tests passed (I: a non-dsh listener fails the core probe,'
        + ' so it keeps being restarted and is never called pluginless)');
    console.log('sandbox: ' + sb.tmp + (fs.existsSync(sb.tmp) ? ' (kept)' : ' (removed)'));
    process.exit(t.failures ? 1 : 0);
  }
})();