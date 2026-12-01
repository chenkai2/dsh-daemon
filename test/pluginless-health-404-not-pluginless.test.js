// pluginless-health: J — the ACCEPTED-WIDE side of the liveness criterion.
//
//   J  /manifest.webmanifest 404 but / answers 401 => the generous / rule calls
//      this "dsh is alive", so it is classified pluginless and the loop stops.
//      That is a DELIBERATE, known-wide trade-off; J pins it so the accepted
//      width is tested instead of being an untested blank.
//
// The generous / rule (401/403 count as "the core auth fence answered") treats
// this as dsh being alive, so the combination is classified pluginless and the
// loop stops. That is a deliberate trade-off — on a real host it additionally
// requires OUR web process to still be alive — and this case exists so the width
// is tested instead of untested: narrowing the rule later turns J red and sends
// the decision back to a human. The window and the fixture live in
// test/lib/pluginless-harness.js; see its header for the contract (per-file temp
// HOME and port, no shared state).
'use strict';
const fs = require('node:fs');
const {
  GIVE_UP_LINE_MATCH, VERDICT_ALIVE_404, anchorSuffix, brief, captureEvidence, createChecker, createSandbox, runWindow,
  verdictLines,
} = require('./lib/pluginless-harness');

const sb = createSandbox();
const t = createChecker();
const check = t.check;

(async () => {
  try {
    await sb.boot();

    // ===== J: the ACCEPTED-WIDE side of the criterion ======================
    const j = await runWindow(sb, 'J', { FAKE_MANIFEST: '404', FAKE_ROOT: '401', FAKE_HEALTH: '404', FAKE_OTHER: '200' },
      (b) => GIVE_UP_LINE_MATCH(sb.logText().slice(b.log)));
    check('J precondition: /manifest.webmanifest=404 while /=401 and /health=404',
      j.up && j.probed['/manifest.webmanifest'] === 404 && j.probed['/'] === 401 && j.probed['/health'] === 404,
      'listening=' + j.up + ' probed=' + JSON.stringify(j.probed));
    check('J1 KNOWN-WIDE rule (deliberately accepted): a 401 on / still counts as liveness => start events === 1',
      j.anchored && j.starts === 1,
      'anchored=' + j.anchored + ' starts=' + j.starts
      + ' events=' + JSON.stringify(sb.webEvents().slice(-5)) + anchorSuffix(j.anchored));
    check('J2 the give-up state is written for this combination too',
      !!j.state && j.state.code === 404,
      'raw=' + (j.stateExists ? JSON.stringify(sb.readDaemon('.daemon-pluginless')) : '<absent>'));
    const jVerdicts = verdictLines((await sb.runCli(['--status'], 60000)).out);
    check('J3 the verdict says `alive but /health is 404`',
      jVerdicts.length === 1 && jVerdicts[0].indexOf(VERDICT_ALIVE_404) >= 0,
      'verdicts=' + JSON.stringify(jVerdicts));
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
      : '\npluginless-health-404-not-pluginless tests passed (J: manifest 404 + / 401 is the accepted-wide'
        + ' case — exactly one start, give-up state written, verdict explains it)');
    console.log('sandbox: ' + sb.tmp + (fs.existsSync(sb.tmp) ? ' (kept)' : ' (removed)'));
    process.exit(t.failures ? 1 : 0);
  }
})();