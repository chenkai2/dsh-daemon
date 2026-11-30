/* dsh-daemon — browser half (issue #11).
 *
 * Hand-written closure factory: DSH's client-modules loader treats a client
 * entry as a classic script that calls window.__ModuleLoader__.load({id,
 * factory}) and resolves externals through the injected `require` (the loader
 * module table). No build chain is involved; only the baseline module `react`
 * is required.
 *
 * Failure radius — do not overstate it. A browser-side failure (bad require, a
 * throwing apply) only breaks this settings row; it CANNOT fail the host plugin
 * or /health. What can fail the host fiber is the host-side scan: an invalid
 * `dsh.client` manifest or a missing `exports["./client"]` makes client-modules'
 * resolveMeta throw, and that path has no try/catch around it. The guards for
 * that are manifest correctness and the exports-resolution contract test — a
 * runtime catch in this file cannot cover it.
 *
 * The row lives in Settings → General → Updates and only talks to the two
 * authenticated plugin routes; it never signals a process itself.
 */
// Guarded entry: a classic script with no loader facade must be a silent no-op,
// not a top-level TypeError/ReferenceError (classic scripts cannot `return`).
if (
  typeof window !== 'undefined'
  && window.__ModuleLoader__
  && typeof window.__ModuleLoader__.load === 'function'
) window.__ModuleLoader__.load({
  id: '@chenkai114/dsh-daemon',
  factory: (require) => {
    'use strict';
    const module = { exports: {} };
    const exports = module.exports;
    try {
      const React = require('react');
      const SLOT = 'settings.general.group.updates.item';
      const RESTART_URL = '/dsh-daemon/restart';
      const HEALTH_URL = '/health';
      const POLL_MS = 1000;
      const FIRST_PROBE_MS = 1000;
      // Accept a 200 as "recovered" only after a probe has FAILED, or after this
      // much time of uninterrupted 200s (reported as "not observed", not success).
      const MIN_OBSERVE_MS = 5000;
      // The watchdog's startup grace is 5 minutes (DSH_DAEMON_STARTUP_GRACE), so a
      // 2-minute poll window used to call a slow-but-healthy boot a timeout.
      const POLL_TIMEOUT_MS = 8 * 60 * 1000;
      const ROW = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap', padding: '4px 0' };
      const TEXT = { minWidth: '0', flex: '1 1 240px' };
      const HINT = { opacity: 0.7, fontSize: '12px', marginTop: '2px', lineHeight: 1.5 };
      const BUTTON = { flex: '0 0 auto', padding: '6px 14px', borderRadius: '8px', border: '1px solid currentColor', background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer' };

      // "/health answers 200" is NOT proof of a restart: the OLD process answers
      // 200 too, and a silently failed spawn leaves it answering forever. A
      // restart is believed only after one probe FAILED (the listener went away).
      // If every probe succeeds, the page says no interruption was observed
      // instead of reloading and claiming success.
      function restartProbeOutcome(sawDown, ok, elapsed) {
        if (!ok) return 'down';
        if (sawDown) return 'restored';
        if (elapsed >= MIN_OBSERVE_MS) return 'unobserved';
        return 'wait';
      }

      function watchRestart(startedAt, handlers) {
        const h = handlers || {};
        const doFetch = h.fetch || function (url, options) { return fetch(url, options); };
        const now = h.now || function () { return Date.now(); };
        const later = h.setTimeout || function (fn, ms) { setTimeout(fn, ms); };
        const onUpdate = h.onUpdate || function () {};
        const onDone = h.onDone || function () {};
        let sawDown = false;
        function retry() {
          if (now() - startedAt > POLL_TIMEOUT_MS) { onDone('timeout'); return; }
          later(tick, POLL_MS);
        }
        function tick() {
          const elapsed = now() - startedAt;
          doFetch(HEALTH_URL, { cache: 'no-store' }).then(function (res) {
            const outcome = restartProbeOutcome(sawDown, !!res.ok, elapsed);
            if (outcome === 'down') { sawDown = true; onUpdate('down'); retry(); return; }
            if (outcome === 'wait') { retry(); return; }
            onDone(outcome);
          }).catch(function () {
            sawDown = true;
            onUpdate('down');
            retry();
          });
        }
        later(tick, FIRST_PROBE_MS);
      }

      // A successful restart must never be reported as a failure. If the stop
      // window fell between two probes we cannot prove an interruption, but the
      // service is healthy, so reload with a neutral message. Only a real
      // timeout is a failure (and it points at the logs).
      function restartOutcomePlan(outcome) {
        if (outcome === 'timeout') {
          return { reload: false, detail: '重启超时（8 分钟）：服务未恢复，请查看 dsh-daemon logs（dsh_daemon_logs）。' };
        }
        if (outcome === 'unobserved') {
          return { reload: true, detail: '重启请求已发出；未观察到明显中断（可能恢复得很快），正在刷新页面…' };
        }
        return { reload: true, detail: '已恢复，正在刷新页面…' };
      }

      function RestartRow() {
        const [phase, setPhase] = React.useState('idle');
        const [detail, setDetail] = React.useState('');
        const restart = () => {
          if (phase === 'restarting') return;
          if (typeof window.confirm === 'function' && !window.confirm('重启 dsh web 会中断当前正在运行的回合，确定继续？')) return;
          setPhase('restarting');
          setDetail('正在重启 dsh web…（确认服务中断后，恢复时自动刷新）');
          fetch(RESTART_URL, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: '{}' })
            .then((res) => res.json().catch(() => null).then((body) => {
              if (!res.ok) throw new Error((body && body.error) || ('HTTP ' + res.status));
            }))
            .then(() => watchRestart(Date.now(), {
              onUpdate: function () { setDetail('服务已停止，等待恢复…'); },
              onDone: function (outcome) {
                const plan = restartOutcomePlan(outcome);
                if (!plan.reload) {
                  setPhase('error');
                  setDetail(plan.detail);
                  return;
                }
                setDetail(plan.detail);
                setTimeout(function () { window.location.reload(); }, 1200);
              },
            }))
            .catch((err) => {
              setPhase('error');
              setDetail('重启请求失败：' + ((err && err.message) || String(err)));
            });
        };
        const label = phase === 'restarting' ? '重启中…' : phase === 'error' ? '重试' : '重启 DSH web';
        return React.createElement('div', { style: ROW },
          React.createElement('div', { style: TEXT },
            React.createElement('div', { style: { fontWeight: 600 } }, '重启 DSH web'),
            React.createElement('div', { style: HINT }, detail || '更新插件或 dsh-daemon 后，重启 web 服务以加载新版本；当前对话会短暂断开并自动恢复。')),
          React.createElement('button', { type: 'button', onClick: restart, disabled: phase === 'restarting', style: BUTTON }, label));
      }

      function apply(ctx) {
        try {
          if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function') return;
          // The slot registration's disposal authority stays with this
          // registrant, and a list slot rejects a second registration with the
          // same id at the same priority. ctx.effect is what lets a client-bundle
          // hot update tear the old row down before the new apply runs.
          const mount = () => ctx.slots.inject(SLOT, () => ctx.slots.register(
            { name: SLOT, id: 'dsh-daemon-restart', order: 102 }, RestartRow));
          if (typeof ctx.effect === 'function') ctx.effect(mount);
          else mount();
        } catch (err) { /* a UI convenience must never fail this client entry */ }
      }

      exports.inject = ['slots'];
      exports.apply = apply;
      // Test-only surface: attached only when the page sets the test global, so
      // the published bundle exports nothing but apply/inject.
      if (typeof window !== 'undefined' && window.__DSH_DAEMON_TEST__ === true) {
        exports.__test = {
          restartProbeOutcome: restartProbeOutcome,
          watchRestart: watchRestart,
          restartOutcomePlan: restartOutcomePlan,
          MIN_OBSERVE_MS: MIN_OBSERVE_MS,
          POLL_TIMEOUT_MS: POLL_TIMEOUT_MS,
        };
      }
    } catch (err) {
      // Degrade to an inert plugin: a browser-side failure must not break the
      // settings page (it cannot affect the host half or /health).
      exports.apply = function apply() {};
    }
    return module.exports;
  },
});
