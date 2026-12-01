// pluginless-health: H — `/health` answers 503 while the core is alive.
//
//   H  /manifest.webmanifest 200 + /health 503  => a REAL fault (the plugin
//      serves the route but is broken). The restart policy must survive the
//      pluginless fix: >=2 starts in the same window and no give-up state.
//
// The dangerous direction of the fix is "stop restarting"; H is the guard that a
// broken (but mounted) plugin keeps being restarted as before. The window and
// the fixture live in test/lib/pluginless-harness.js; see its header for the
// contract (per-file temp HOME and port, no shared state).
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

    // ===== H: dsh web alive (manifest 200), /health 503 ====================
    // A REAL fault: the plugin is serving but broken, so the existing restart
    // policy must survive the fix.
    const h = await runWindow(sb, 'H', { FAKE_MANIFEST: '200', FAKE_ROOT: '401', FAKE_HEALTH: '503', FAKE_OTHER: '200' },
      (b) => sb.starts().length - b.starts >= 2);
    check('H precondition: /manifest.webmanifest=200, /=401, /health=503',
      h.up && h.probed['/manifest.webmanifest'] === 200 && h.probed['/'] === 401 && h.probed['/health'] === 503,
      'listening=' + h.up + ' probed=' + JSON.stringify(h.probed));
    check('H1 a real failure keeps the restart policy: start events >= 2 in the same window',
      h.anchored && h.starts >= 2,
      'anchored=' + h.anchored + ' starts=' + h.starts
      + ' events=' + JSON.stringify(sb.webEvents().slice(-5)) + anchorSuffix(h.anchored));
    check('H2 the 503 path really walked through the failure threshold',
      h.delta.indexOf('failure threshold reached, restarting web server') >= 0, brief(h.delta, 6));
    check('H3 a 503 is NOT classified as pluginless: no .daemon-pluginless',
      h.anchored && !h.stateExists,
      'anchored=' + h.anchored + anchorSuffix(h.anchored)
      + ' raw=' + (h.stateExists ? JSON.stringify(sb.readDaemon('.daemon-pluginless')) : '<absent>'));
    const hCliStatus = await sb.runCli(['--status'], 60000);
    const hVerdicts = verdictLines(hCliStatus.out);
    check('H4 status does not claim the 404 verdict for a 503',
      hVerdicts.length === 1 && hVerdicts[0].indexOf(VERDICT_ALIVE_404) < 0,
      'verdicts=' + JSON.stringify(hVerdicts));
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
      : '\npluginless-health-503-restarts tests passed (H: a broken plugin that still serves /health 503'
        + ' keeps the original restart policy and is never classified pluginless)');
    console.log('sandbox: ' + sb.tmp + (fs.existsSync(sb.tmp) ? ' (kept)' : ' (removed)'));
    process.exit(t.failures ? 1 : 0);
  }
})();