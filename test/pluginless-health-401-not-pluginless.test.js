// pluginless-health: M — `/health` answers 401 (the core auth fence).
//
//   M  /manifest.webmanifest 200 + /health 401 (webauth fence) => not pluginless
//      in the 404 sense, but the SAME "stop and explain" verdict: restarting
//      cannot fix an auth fence either.
//
// The exact shape of the 2026-11-17 incident: dsh 0.2.2-rc.3 defaults a
// registered route's WebAuthPolicy to 'required', so the cookie-less probe gets
// 401 instead of 200. Restarting cannot fix a fence — and each restart mints a
// new generation, hence another browser tab — so it must stop and explain,
// exactly like the 404 case. The window and the fixture live in
// test/lib/pluginless-harness.js; see its header for the contract (per-file temp
// HOME and port, no shared state).
'use strict';
const fs = require('node:fs');
const {
  GIVE_UP_LINE_MATCH_401, anchorSuffix, brief, captureEvidence, createChecker, createSandbox, runWindow, verdictLines,
} = require('./lib/pluginless-harness');

const sb = createSandbox();
const t = createChecker();
const check = t.check;

(async () => {
  try {
    const boot = await sb.boot();

    // ===== M: dsh alive but /health is 401 (auth-fenced route) =============
    const m = await runWindow(sb, 'M', { FAKE_MANIFEST: '200', FAKE_ROOT: '401', FAKE_HEALTH: '401', FAKE_OTHER: '200' },
      (b) => GIVE_UP_LINE_MATCH_401(sb.logText().slice(b.log)));
    // Assert on the codes runWindow actually observed (same shape as G/J), not
    // on a second probe: `waitFor` takes a SYNC predicate, so an async probe
    // inside it compares a Promise and is always false.
    check('M precondition: /manifest.webmanifest=200, /=401, /health=401',
      m.up && m.probed['/manifest.webmanifest'] === 200 && m.probed['/'] === 401 && m.probed['/health'] === 401,
      'up=' + m.up + ' probed=' + JSON.stringify(m.probed));

    check('M1 the 401 verdict fired (give-up line anchored)',
      m.anchored,
      'anchored=' + m.anchored + ' starts=' + m.starts
      + ' events=' + JSON.stringify(sb.webEvents().slice(-5)) + anchorSuffix(m.anchored));

    const giveUpLine = m.delta.split('\n').find((l) => l.indexOf('/health is 401') >= 0) || '';
    check('M2 the line says `/health is 401` + `dsh web is alive` + the fence hint + `not restarting`',
      giveUpLine.indexOf('dsh web is alive') >= 0
      && giveUpLine.indexOf('auth fence') >= 0
      && giveUpLine.indexOf('not restarting') >= 0
      && giveUpLine.indexOf('dsh_daemon_reinstall') >= 0,
      giveUpLine ? brief(giveUpLine, 1) : 'no `/health is 401` line; tail=' + brief(m.delta, 6));

    check('M3 the record keeps the actual code (401), not a hardcoded 404',
      !!m.state && m.state.code === 401,
      'raw=' + (m.stateExists ? JSON.stringify(sb.readDaemon('.daemon-pluginless')) : '<absent>'));

    check('M4 after the give-up line no further dsh web was started',
      m.anchored && sb.starts().length === m.startsAtAnchor,
      'startsAtAnchor=' + m.startsAtAnchor + ' now=' + sb.starts().length);

    const mCli = verdictLines((await sb.runCli(['--status'], 60000)).out);
    const mPlug = verdictLines(String(await boot.statusTool.execute({}, {})));
    check('M5 both status verdicts say `alive but /health is 401`',
      mCli.length === 1 && mPlug.length === 1
      && mCli[0].indexOf('alive but /health is 401') >= 0
      && mPlug[0].indexOf('alive but /health is 401') >= 0,
      'cli=' + JSON.stringify(mCli) + ' plugin=' + JSON.stringify(mPlug));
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
      : '\npluginless-health-401-not-pluginless tests passed (M: an auth-fenced /health is 401'
        + ' stops the restart loop, records code 401 and both verdicts say so)');
    console.log('sandbox: ' + sb.tmp + (fs.existsSync(sb.tmp) ? ' (kept)' : ' (removed)'));
    process.exit(t.failures ? 1 : 0);
  }
})();