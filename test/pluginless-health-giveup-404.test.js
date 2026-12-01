// pluginless-health: G — `/health` is 404 while the core is alive, so the
// watchdog must STOP restarting (the 2026-11-10 incident's regression gate).
//
//   G  /manifest.webmanifest 200 + /health 404  => dsh web alive, plugin absent.
//      Exactly ONE generation (a restart cannot load a missing plugin), the
//      give-up state is written, and BOTH status paths say what is wrong.
//      The unfixed build restarts 4x in the same window, one tab per
//      generation, so G is the regression gate.
//
// This file also owns the two follow-ups that START from G's end state (they are
// not observation windows of their own, which is why they live here rather than
// in a sixth file):
//
//   K  the give-up verdict must describe the RUNNING dsh web: after a restart it
//      has to name the live PID, and a recorded port that no longer matches must
//      not hide the verdict.
//   L  a fresh watchdog (boot / self-restart) must not relaunch dsh web while the
//      give-up state says the plugin is absent — no new generation, no new tab.
//
// It is also the one file that asserts the SHARED prologue (the plugin's install
// path, the generated watchdog and the W1/W2 source-shape checks). Those are
// facts about the fixture all five files boot, not facts about G; asserting them
// five times would multiply the suite's check set for no extra coverage, so they
// are pinned here, once — exactly where the old single file pinned them.
//
// The window and the fixture live in test/lib/pluginless-harness.js; see its
// header for the contract (per-file temp HOME and port, no shared state).
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  ANCHOR_WAIT_MS, GIVE_UP_LINE_MATCH, PLUGIN_NOT_ACTIVE, VERDICT_ALIVE_404, anchorSuffix, brief, captureEvidence,
  createChecker, createSandbox, establishPluginless, runWindow, verdictLines,
  verdictPidFrom, waitFor,
} = require('./lib/pluginless-harness');

const sb = createSandbox();
const t = createChecker();
const check = t.check;

(async () => {
  try {
    // ---- prologue: install generates the REAL watchdog, starts generation 1
    const boot = await sb.boot();
    check('registered dsh_daemon_install / dsh_daemon_status', !!boot.install && !!boot.statusTool);
    check('install generated the real watchdog script', fs.existsSync(sb.watchdogJs), brief(boot.installOut, 4));
    check('baseline: the generated watchdog launched a fake dsh web',
      boot.baselineStarted,
      'marker=' + JSON.stringify(sb.webEvents().slice(-3)) + ' log=' + brief(sb.logText(), 4));

    // ---- negative-space wiring (NB7) --------------------------------------
    // parsePluginlessState() and pluginlessStatusLine() reach the generated
    // script through Function.prototype.toString(), so they MUST stay function
    // DECLARATIONS. Turning one into an arrow (or `const f = () => …`) emits
    // broken code into a 1000-line generated script, and that only surfaces at
    // runtime minutes later — assert the shape here instead.
    const genSrc = fs.readFileSync(sb.watchdogJs, 'utf8');
    check('W1 the generated watchdog injects `function parsePluginlessState` (toString() needs a declaration)',
      /function parsePluginlessState\s*\(/.test(genSrc), 'genSrc bytes=' + genSrc.length);
    check('W2 the generated watchdog injects `function pluginlessStatusLine` (same reason)',
      /function pluginlessStatusLine\s*\(/.test(genSrc), 'genSrc bytes=' + genSrc.length);

    // ===== G: dsh web alive (manifest 200), our /health is 404 =============
    // Anchored on the give-up line itself (GIVE_UP_LINE_MATCH), so "no new start
    // afterwards" means the decision fired and held.
    const g = await runWindow(sb, 'G', { FAKE_MANIFEST: '200', FAKE_ROOT: '401', FAKE_HEALTH: '404', FAKE_OTHER: '200' },
      (b) => GIVE_UP_LINE_MATCH(sb.logText().slice(b.log)));
    check('G precondition: /manifest.webmanifest=200, /=401, /health=404',
      g.up && g.probed['/manifest.webmanifest'] === 200 && g.probed['/'] === 401 && g.probed['/health'] === 404,
      'listening=' + g.up + ' probed=' + JSON.stringify(g.probed));

    check('G1 exactly ONE generation: start events === 1 (a 404 must never restart)',
      g.anchored && g.starts === 1,
      'anchored=' + g.anchored + ' starts=' + g.starts + ' startsAtAnchor=' + g.startsAtAnchor
      + ' events=' + JSON.stringify(sb.webEvents().slice(-5)) + anchorSuffix(g.anchored));

    const giveUpLine = g.delta.split('\n').find((l) => l.indexOf('/health is 404') >= 0) || '';
    check('G2 the give-up line says `/health is 404` + `dsh web is alive` + `not restarting` + `dsh_daemon_reinstall`',
      giveUpLine.indexOf('dsh web is alive') >= 0
      && giveUpLine.indexOf('not restarting') >= 0
      && giveUpLine.indexOf('dsh_daemon_reinstall') >= 0,
      giveUpLine ? brief(giveUpLine, 1) : 'no `/health is 404` line; tail=' + brief(g.delta, 6));

    check('G3 .daemon-pluginless exists and records code 404',
      !!g.state && g.state.code === 404,
      'raw=' + (g.stateExists ? JSON.stringify(sb.readDaemon('.daemon-pluginless')) : '<absent>')
      + ' dir=' + (fs.existsSync(sb.daemonDir) ? fs.readdirSync(sb.daemonDir).join(',') : '<no dir>'));

    // Positive anchor for the negative assertion: once the give-up line is on
    // record, no new web may be started for the rest of the window.
    check('G1b after the give-up line no further dsh web was started (the loop is broken)',
      g.anchored && sb.starts().length === g.startsAtAnchor,
      'startsAtAnchor=' + g.startsAtAnchor + ' now=' + sb.starts().length + ' tail=' + brief(g.delta, 6)
      + anchorSuffix(g.anchored));

    const gCliStatus = await sb.runCli(['--status'], 60000);
    const gPluginStatus = String(await boot.statusTool.execute({}, {}));
    const gCliVerdicts = verdictLines(gCliStatus.out);
    const gPluginVerdicts = verdictLines(gPluginStatus);
    check('G4a template `--status` verdict says `alive but /health is 404`',
      gCliVerdicts.length === 1 && gCliVerdicts[0].indexOf(VERDICT_ALIVE_404) >= 0,
      'verdicts=' + JSON.stringify(gCliVerdicts));
    check('G4a\' the template verdict does not say `still starting`',
      gCliVerdicts.length === 1 && !/still starting/.test(gCliVerdicts[0]),
      'verdicts=' + JSON.stringify(gCliVerdicts));
    check('G4b plugin dsh_daemon_status verdict says `alive but /health is 404`',
      gPluginVerdicts.length === 1 && gPluginVerdicts[0].indexOf(VERDICT_ALIVE_404) >= 0,
      'verdicts=' + JSON.stringify(gPluginVerdicts));
    check('G4b\' the plugin verdict does not say `still starting`',
      gPluginVerdicts.length === 1 && !/still starting/.test(gPluginVerdicts[0]),
      'verdicts=' + JSON.stringify(gPluginVerdicts));
    check('G4c both verdicts carry the cause + the fix (`...not active in the profile...` + `dsh_daemon_reinstall`)',
      gCliVerdicts.length === 1 && gPluginVerdicts.length === 1
      && gCliVerdicts[0].indexOf(PLUGIN_NOT_ACTIVE) >= 0 && gPluginVerdicts[0].indexOf(PLUGIN_NOT_ACTIVE) >= 0
      && gCliVerdicts[0].indexOf('dsh_daemon_reinstall') >= 0 && gPluginVerdicts[0].indexOf('dsh_daemon_reinstall') >= 0,
      'cli=' + JSON.stringify(gCliVerdicts) + ' || plugin=' + JSON.stringify(gPluginVerdicts));
    check('G4d `--status` exit code 0', !gCliStatus.timedOut && gCliStatus.code === 0,
      'code=' + gCliStatus.code + ' ms=' + gCliStatus.ms + ' err=' + brief(gCliStatus.err));

    // The incident's user-visible half: one tab per generation. One
    // generation => exactly one tab.
    check('G5 at most ONE browser tab for the whole window (no per-generation tab)',
      g.anchored && g.opens >= 1 && g.opens <= 1,
      'opens=' + g.opens + ' (expected exactly 1: the only generation)'
      + ' lines=' + JSON.stringify(sb.opens().slice(-4)) + anchorSuffix(g.anchored));

    // ===== K: the give-up verdict must describe the RUNNING dsh web =========
    // The give-up state is a fact about the PLUGIN being absent, not about one
    // process. Pinning the PID that happened to be there when the watchdog gave
    // up makes both status paths advertise a dead process after any restart.
    const setupK = await establishPluginless(sb);
    const oldPid = sb.pidFromFile('.dsh-web.pid');
    const cliBefore = await sb.runCli(['--status'], 60000);
    const verdictPidBefore = verdictPidFrom(cliBefore.out);
    check('K precondition: give-up state present and its verdict names the running web',
      setupK.anchored && !!setupK.state && verdictPidBefore > 0 && verdictPidBefore === oldPid,
      'anchored=' + setupK.anchored + ' state=' + JSON.stringify(setupK.state)
      + ' verdictPid=' + verdictPidBefore + ' webPid=' + oldPid
      + ' verdicts=' + JSON.stringify(verdictLines(cliBefore.out)) + anchorSuffix(setupK.anchored));

    // The one-shot CLI must be the only launcher, and the previous generation
    // has to be older than MIN_RESTART_GAP_MS (15s) or doLaunch() silently
    // skips the restart and K would fail for the wrong reason.
    await sb.reapResident();
    await sb.killWatchdogs();
    const due = (Number(sb.readDaemon('.dsh-web.started')) || 0) + 15500;
    await waitFor(() => Date.now() >= due, Math.max(0, due - Date.now()) + 5000);

    const r = await sb.runCli(['--restart'], 120000);
    const newPid = sb.pidFromFile('.dsh-web.pid');
    // Exit code is 1 here BY DESIGN: `--restart` reports "not healthy yet",
    // and /health is 404 in this sandbox. What K needs is the new generation.
    check('K1 --restart produced a NEW generation (a different live web process)',
      !r.timedOut && newPid > 0 && newPid !== oldPid,
      'code=' + r.code + ' ms=' + r.ms + ' oldPid=' + oldPid + ' newPid=' + newPid + ' out=' + brief(r.out, 4));

    const cliAfter = await sb.runCli(['--status'], 60000);
    const plugAfter = String(await boot.statusTool.execute({}, {}));
    const cliV = verdictLines(cliAfter.out);
    const plugV = verdictLines(plugAfter);
    check('K2 the give-up verdict is still the verdict after the restart (plugin still absent)',
      cliV.length === 1 && cliV[0].indexOf(VERDICT_ALIVE_404) >= 0
      && plugV.length === 1 && plugV[0].indexOf(VERDICT_ALIVE_404) >= 0,
      'cli=' + JSON.stringify(cliV) + ' || plugin=' + JSON.stringify(plugV));
    check('K3 template `--status` names the LIVE pid (' + newPid + '), not the stored one (' + verdictPidBefore + ')',
      cliV.length === 1 && cliV[0].indexOf('(PID ' + newPid + ')') >= 0
      && cliV[0].indexOf('(PID ' + verdictPidBefore + ')') < 0,
      'cli=' + JSON.stringify(cliV));
    check('K3b plugin dsh_daemon_status names the LIVE pid too',
      plugV.length === 1 && plugV[0].indexOf('(PID ' + newPid + ')') >= 0
      && plugV[0].indexOf('(PID ' + verdictPidBefore + ')') < 0,
      'plugin=' + JSON.stringify(plugV));

    // A recorded port that no longer matches the daemon must not hide the
    // verdict. What matters is the user-visible outcome — the verdict stays —
    // not whether the implementation rewrites the file or ignores the field.
    const corrupted = Object.assign({}, setupK.state || {}, { code: 404, port: sb.port + 1 });
    fs.writeFileSync(sb.pluginlessState, JSON.stringify(corrupted) + '\n');
    const cliStale = await sb.runCli(['--status'], 60000);
    const staleV = verdictLines(cliStale.out);
    check('K4 a foreign recorded port does not hide the verdict (rewritten, or the field ignored)',
      staleV.length === 1 && staleV[0].indexOf(VERDICT_ALIVE_404) >= 0,
      'state=' + JSON.stringify(sb.readDaemon('.daemon-pluginless')) + ' verdicts=' + JSON.stringify(staleV));
    console.log('     (K4 state after --status: ' + String(sb.readDaemon('.daemon-pluginless')).trim() + ')');

    // ===== L: a fresh watchdog must not pop a residual tab =================
    // Incident shape #2: a boot (or a watchdog self-restart) relaunched dsh web
    // while the plugin was still absent => new generation => one more tab. With
    // the give-up state on disk and dsh web alive, a NEW watchdog must leave the
    // running web alone instead of minting generation #2.
    const setupL = await establishPluginless(sb);
    check('L precondition: give-up state recorded while dsh web keeps answering core assets',
      setupL.anchored && !!setupL.state && fs.existsSync(sb.pluginlessState),
      'anchored=' + setupL.anchored + ' state=' + JSON.stringify(setupL.state)
      + anchorSuffix(setupL.anchored));
    // "Boot": stop the current supervisor, leave the web running, start a brand
    // new watchdog process against the same on-disk state.
    await sb.reapResident();
    await sb.killWatchdogs();
    // Wait out MIN_RESTART_GAP_MS (15s) FIRST. Without this the pre-fix build
    // also refuses to launch here — by throttle, not by the give-up state — and
    // L would pass for the wrong reason (verified against the pre-fix commit).
    const dueL = (Number(sb.readDaemon('.dsh-web.started')) || 0) + 15500;
    await waitFor(() => Date.now() >= dueL, Math.max(0, dueL - Date.now()) + 5000);
    const startsBefore = sb.starts().length;
    const opensBefore = sb.opens().length;
    const logAt = sb.logText().length;
    const webPid = sb.pidFromFile('.dsh-web.pid');
    sb.resident = sb.startResident();
    const tBoot = Date.now();
    // The anchor is the startup guard's OWN line: `previous run still applies`
    // appears only in pluginlessApplies()'s skip message. Two earlier
    // candidates were non-exclusive and both produced false greens:
    //   * `not launching`  — also in "port N is held by an unmanaged process —
    //     not launching a second dsh web", i.e. a DIFFERENT mechanism
    //     (unmanaged listener) could satisfy it while the guard was deleted;
    //   * `plugin is not active in the profile` — re-logged by the give-up
    //     tick, so it matched the tick's own output rather than a boot skip.
    const anchored = await waitFor(
      () => /previous run still applies/i.test(sb.logText().slice(logAt)), ANCHOR_WAIT_MS);
    // Keep watching a few ticks AFTER the decision line: a launch would come
    // from a later tick, not from the line itself.
    await waitFor(() => Date.now() - tBoot >= 15000, 20000);
    check('L1 the restarted watchdog says why it is not launching (positive anchor)',
      anchored, 'tail=' + brief(sb.logText().slice(logAt), 8) + anchorSuffix(anchored));
    check('L2 no new generation: no `start` event after the watchdog restart',
      anchored && sb.starts().length === startsBefore,
      'anchored=' + anchored + ' starts=' + startsBefore + '->' + sb.starts().length
      + ' events=' + JSON.stringify(sb.webEvents().slice(-4)) + anchorSuffix(anchored));
    check('L3 no residual browser tab: open count unchanged',
      anchored && sb.opens().length === opensBefore,
      'anchored=' + anchored + ' opens=' + opensBefore + '->' + sb.opens().length
      + ' lines=' + JSON.stringify(sb.opens().slice(-3)) + anchorSuffix(anchored));
    check('L4 the running dsh web was left alone (same PID)',
      anchored && sb.pidFromFile('.dsh-web.pid') === webPid,
      'webPid=' + webPid + ' now=' + sb.pidFromFile('.dsh-web.pid'));

    // ===== N: a failing file keeps its on-disk evidence ====================
    // PR #20 review: the five files used to read the watchdog tail AFTER
    // dispose(), and dispose() rm -rf's the sandbox — every red run printed
    // `<empty>` and lost the only log on disk. The fixture drives the real
    // teardown helper (captureEvidence) through a genuinely failed check in
    // BOTH orders, so this pins the ordering instead of the happy path: a
    // tail that survives only because dispose() forgot to delete would fail
    // the `legacy` half.
    const fixture = path.join(__dirname, 'lib', 'pluginless-diagnostics.fixture.js');
    const runFixture = (extra) => {
      const out = execFileSync(process.execPath, [fixture].concat(extra || []),
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      const line = out.split('\n').find((l) => l.indexOf('DIAG ') === 0) || '';
      return line ? JSON.parse(line.slice('DIAG '.length)) : null;
    };
    const diagFixed = runFixture();
    const diagLegacy = runFixture(['--legacy-after-dispose']);
    check('N1 evidence is read before dispose: a failing file prints its tail, reading after prints `<empty>`',
      !!diagFixed && !!diagLegacy
      && diagFixed.failures === 1 && diagLegacy.failures === 1
      && diagFixed.evidence.indexOf('not restarting') >= 0
      && diagLegacy.evidence === '<empty>'
      && diagFixed.sandboxGone && diagLegacy.sandboxGone,
      'read-before=' + JSON.stringify(diagFixed && diagFixed.evidence)
      + ' read-after=' + JSON.stringify(diagLegacy && diagLegacy.evidence));
  } catch (e) {
    t.unexpected(e);
  } finally {
    // Teardown order: watchdog -> web -> directory. A surviving watchdog is
    // what kept the incident going (it relaunches the web, i.e. opens another
    // tab), so it must never outlive this test.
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
      : '\npluginless-health-giveup-404 tests passed (G: a /health 404 with a live core stops restarting'
        + ' and explains itself; K: the verdict names the RUNNING web; L: a fresh watchdog does not relaunch it)');
    console.log('sandbox: ' + sb.tmp + (fs.existsSync(sb.tmp) ? ' (kept)' : ' (removed)'));
    process.exit(t.failures ? 1 : 0);
  }
})();