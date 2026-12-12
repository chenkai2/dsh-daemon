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
 * The row lives in Settings → General → Updates and only talks to the plugin's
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
      // The restart row registers into exactly ONE settings slot, chosen by the
      // running dsh version (GET /dsh-daemon/client-info):
      //   - dsh >= 0.2.3-alpha.3 renders the grouped "Updates" slot;
      //   - 0.2.2 and older only render the flat General list.
      // The flat slot is NOT legacy-only (0.3.0 still renders
      // settings.general.item), so injecting BOTH would show two rows on new
      // dsh. Never do that: `chooseSettingsSlot()` returns exactly one name.
      const GROUP_SLOT = 'settings.general.group.updates.item';
      const FLAT_SLOT = 'settings.general.item';
      const CLIENT_INFO_URL = '/dsh-daemon/client-info';
      // The probe must never hold the row hostage: an install that predates the
      // route (or a wedged proxy) answers late or not at all, and the flat slot
      // still gives a working row there. 3s rather than 2s because the host's
      // cold fallback may spawn `node -e realpath` (the host prewarms the
      // resolution at boot, but a very slow machine can still miss this); the
      // slow path degrades to the un-grouped list, which is still a visible row.
      const CLIENT_INFO_TIMEOUT_MS = 3000;
      const RESTART_URL = '/dsh-daemon/restart';
      const STATUS_URL = '/dsh-daemon/restart-status';
      const ACTIVITY_URL = '/dsh-daemon/activity';
      const POLL_MS = 1000;
      const FIRST_POLL_MS = 500;
      // Fallback only: the 202 carries pollTimeoutMs derived from the watchdog's
      // CONFIGURED startup grace, so this never has to out-guess it.
      const DEFAULT_POLL_TIMEOUT_MS = 8 * 60 * 1000;
      // How long a `healthy`-only restart may keep waiting for `settled` before
      // the page reloads anyway. `healthy` means /health answered 200, NOT that
      // the GUI is usable: the plugin loader settles later (measured 3.0s to a
      // launched web, 20.3s to the auth token line). Never hang on it and never
      // call it a failure — degrade into the old "reload and hope" behaviour.
      const SETTLE_GRACE_MS = 60 * 1000;
      const ROW = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap', padding: '4px 0' };
      const TEXT = { minWidth: '0', flex: '1 1 240px' };
      const HINT = { opacity: 0.7, fontSize: '12px', marginTop: '2px', lineHeight: 1.5 };
      const BUTTON = { flex: '0 0 auto', padding: '6px 14px', borderRadius: '8px', border: '1px solid currentColor', background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer' };

      function busyCount(activity) {
        const a = activity || {};
        return (Number(a.agentsRunning) || 0) + (Number(a.jobsRunning) || 0);
      }

      // Ask the host which settings slot this dsh renders. ANY failure — a
      // missing route, non-2xx, bad JSON, a timeout — degrades to FLAT_SLOT:
      // the flat slot exists and is rendered on every dsh from 0.2.2 through
      // 0.3.0, so an unknown version still gets a working row (possibly in the
      // un-grouped list) instead of a row that silently never mounts.
      function chooseSettingsSlot() {
        return new Promise(function (resolve) {
          let settled = false;
          let timer = null;
          let controller = null;
          function finish(slot) {
            if (settled) return;
            settled = true;
            if (timer) { try { clearTimeout(timer); } catch (e) { /* ignore */ } }
            resolve(slot);
          }
          try {
            if (typeof fetch !== 'function') { finish(FLAT_SLOT); return; }
            if (typeof AbortController === 'function') {
              try { controller = new AbortController(); } catch (e) { controller = null; }
            }
            if (typeof setTimeout === 'function') {
              timer = setTimeout(function () {
                try { if (controller) controller.abort(); } catch (e) { /* ignore */ }
                finish(FLAT_SLOT);
              }, CLIENT_INFO_TIMEOUT_MS);
            }
            const init = { credentials: 'same-origin', cache: 'no-store' };
            if (controller) init.signal = controller.signal;
            Promise.resolve(fetch(CLIENT_INFO_URL, init))
              .then(function (res) {
                if (!res || res.ok === false) return null;
                return res.json().catch(function () { return null; });
              })
              .then(function (body) {
                finish(body && body.groupedSettingsSlot === true ? GROUP_SLOT : FLAT_SLOT);
              })
              .catch(function () { finish(FLAT_SLOT); });
          } catch (e) { finish(FLAT_SLOT); }
        });
      }

      // Always ask once; a busy machine gets a SECOND confirmation that names the
      // count, so a restart cannot silently kill an in-flight turn.
      function restartConfirmMessages(busy) {
        const msgs = ['重启 dsh web 会中断当前正在运行的回合，确定继续？'];
        if (busy > 0) msgs.push('有 ' + busy + ' 个回合/作业正在运行，重启会中断它们。仍然继续？');
        return msgs;
      }

      // The outcome comes from the watchdog's nonce-scoped status file, not from
      // guessing with /health (the OLD process answers 200 too).
      // `healthy` is deliberately NOT an outcome: it only says /health answered,
      // while `settled` says this generation's plugin loader has settled (the
      // watchdog advances the same record when the auth token line appears, or
      // after its bounded auth wait when no token is coming).
      //
      // The same three strings live in the control page's inline script; the
      // cross-copy assertion in test/restart-entry.test.js keeps them identical.
      function restartOutcomePlan(phase, settledBy) {
        // `settledBy` is the watchdog's record of WHICH observation settled the
        // record: 'token' means the loader really settled, 'timeout' means the
        // bounded auth wait expired first, so readiness is unknown. Never word
        // the second one as "done".
        if (phase === 'settled') {
          return settledBy === 'timeout'
            ? { reload: true, detail: '已重启；插件可能仍在加载（超出等待上限），正在刷新页面…' }
            : { reload: true, detail: '重启完成，正在刷新页面…' };
        }
        if (phase === 'degraded') return { reload: true, detail: '已等待 60 秒仍未收到插件就绪信号；先刷新页面，若界面仍在加载请稍候再刷新一次。' };
        if (phase === 'failed') return { reload: false, detail: '重启失败：dsh web 未恢复健康，请查看 dsh-daemon logs（dsh_daemon_logs）。' };
        if (phase === 'skipped') return { reload: false, detail: '当前进程刚启动不足 15 秒，本次未重启（已是最新）。' };
        if (phase === 'superseded') return { reload: false, detail: '已有更新的重启请求接管了本次重启，请等待它完成后再刷新。' };
        // The record holds no newer nonce than ours, i.e. our own `requested`
        // write never landed. That is an UNKNOWN outcome, not "someone took
        // over": it must still reload, because the restart may well have run.
        if (phase === 'unknown') return { reload: true, detail: '重启结果未知（状态记录里没有本次请求的 nonce），正在刷新页面…' };
        return null;
      }

      function watchRestart(state, handlers) {
        const h = handlers || {};
        const doFetch = h.fetch || function (url, options) { return fetch(url, options); };
        const now = h.now || function () { return Date.now(); };
        const later = h.setTimeout || function (fn, ms) { setTimeout(fn, ms); };
        const onUpdate = h.onUpdate || function () {};
        const onDone = h.onDone || function () {};
        function retry() {
          if (now() - state.started > (state.timeoutMs || DEFAULT_POLL_TIMEOUT_MS)) { onDone('timeout'); return; }
          later(tick, POLL_MS);
        }
        function tick() {
          doFetch(STATUS_URL + '?nonce=' + encodeURIComponent(state.nonce), { cache: 'no-store' })
            .then(function (res) {
              return res.json().catch(function () { return null; }).then(function (body) {
                return { status: res.status, body: body };
              });
            })
            .then(function (result) {
              const body = result.body;
              // A newer press owns the status file: terminal, not a retry loop.
              // `superseded: false` means the record holds no newer nonce than
              // ours — our own `requested` write never landed — so the outcome is
              // unknown and the row must degrade (reload), not dead-end here.
              if (result.status === 409 || (body && body.phase === 'mismatch')) {
                onDone(body && body.superseded === false ? 'unknown' : 'superseded');
                return;
              }
              if (!body || body.ok === false) { retry(); return; }
              if (body.settledBy === 'token' || body.settledBy === 'timeout') state.settledBy = body.settledBy;
              let plan = restartOutcomePlan(body.phase, state.settledBy);
              let outcome = body.phase;
              // `healthy` but no `settled` (old watchdog that only reports
              // /health, or a loader that outlived the watchdog's auth wait):
              // wait a bounded grace, then reload anyway and say so.
              if (!plan && body.phase === 'healthy') {
                if (!state.settlingSince) state.settlingSince = now();
                if (now() - state.settlingSince > SETTLE_GRACE_MS) { plan = restartOutcomePlan('degraded'); outcome = 'degraded'; }
              }
              if (plan) { onDone(outcome); return; }
              onUpdate(body);
              retry();
            })
            .catch(function () { retry(); });
        }
        later(tick, FIRST_POLL_MS);
      }

      function RestartRow() {
        const [phase, setPhase] = React.useState('idle');
        const [detail, setDetail] = React.useState('');
        const restart = () => {
          if (phase === 'restarting') return;
          setPhase('checking');
          setDetail('正在检查是否有回合在运行…');
          fetch(ACTIVITY_URL, { cache: 'no-store' })
            .then((res) => res.json().catch(() => null))
            .catch(() => null)
            .then((activity) => {
              const messages = restartConfirmMessages(busyCount(activity));
              for (let i = 0; i < messages.length; i++) {
                if (typeof window.confirm === 'function' && !window.confirm(messages[i])) {
                  setPhase('idle');
                  setDetail('');
                  return;
                }
              }
              setPhase('restarting');
              setDetail('已请求重启，等待 watchdog 处理…');
              return fetch(RESTART_URL, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: '{}' })
                .then((res) => res.json().catch(() => null).then((body) => {
                  if (!res.ok) throw new Error((body && body.error) || ('HTTP ' + res.status));
                  return body;
                }))
                .then((body) => {
                  const state = {
                  nonce: body.nonce,
                  fallback: body.fallback !== false,
                  timeoutMs: body.pollTimeoutMs || DEFAULT_POLL_TIMEOUT_MS,
                  started: Date.now(),
                  };
                  return watchRestart(state, {
                  onUpdate: function (status) {
                    setDetail(status && status.spawn && status.spawn.ok === false
                      ? '快路径启动失败，等待 watchdog 通过请求文件接手…'
                      : (status && status.phase === 'healthy'
                        ? '重启完成，正在等待插件就绪…'
                        : (status && status.phase === 'consumed' ? '服务正在重启…' : '已请求重启，等待 watchdog 处理…')));
                  },
                  onDone: function (outcome) {
                    const plan = restartOutcomePlan(outcome, state.settledBy) || {
                      reload: false,
                      detail: state.fallback
                        ? '重启超时：未收到完成结果，请查看 dsh-daemon logs（dsh_daemon_logs）。'
                        : '重启结果未知：旧 watchdog 不支持请求文件兜底与结果记录。请查看 dsh-daemon logs，并运行 dsh_daemon_reinstall 启用兜底。',
                    };
                    if (outcome === 'skipped') {
                      setPhase('idle');
                      setDetail(plan.detail);
                      return;
                    }
                    setDetail(plan.detail);
                    if (!plan.reload) { setPhase('error'); return; }
                    setTimeout(function () { window.location.reload(); }, 1200);
                  },
                  });
                });
            })
            .catch((err) => {
              setPhase('error');
              setDetail('重启请求失败：' + ((err && err.message) || String(err)));
            });
        };
        const label = phase === 'restarting' ? '重启中…' : phase === 'checking' ? '检查中…' : phase === 'error' ? '重试' : '重启 DSH web';
        return React.createElement('div', { style: ROW },
          React.createElement('div', { style: TEXT },
            React.createElement('div', { style: { fontWeight: 600 } }, '重启 DSH web'),
            React.createElement('div', { style: HINT }, detail || '更新插件或 dsh-daemon 后，重启 web 服务以加载新版本；结果以 watchdog 的 nonce 记录为准，完成后自动刷新。')),
          React.createElement('button', { type: 'button', onClick: restart, disabled: phase === 'restarting', style: BUTTON }, label));
      }

      // Which slot this module instance mounted into (null = not mounted yet,
      // 'pending' = the version probe is in flight). A second apply — a double
      // invocation or a client-bundle hot reload that did not dispose first —
      // must not mount a second row.
      let mountedSlot = null;

      function apply(ctx) {
        try {
          if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function') return;
          if (mountedSlot) return;
          // The slot registration's disposal authority stays with this
          // registrant, and a list slot rejects a second registration with the
          // same id at the same priority. ctx.effect is what lets a client-bundle
          // hot update tear the old row down before the new apply runs.
          //
          // The effect callback runs synchronously (its disposer is registered
          // immediately); only the inject() itself waits for the version probe.
          // If disposal arrives first, `live` stops the late inject.
          const mount = () => {
            let live = true;
            let release = null;
            mountedSlot = 'pending';
            chooseSettingsSlot().then(function (slot) {
              if (!live || mountedSlot !== 'pending') return;
              mountedSlot = slot;
              release = ctx.slots.inject(slot, function () {
                return ctx.slots.register({ name: slot, id: 'dsh-daemon-restart', order: 102 }, RestartRow);
              });
            }).catch(function () { /* a probe failure already resolved to FLAT_SLOT */ });
            return function () {
              live = false;
              mountedSlot = null;
              if (typeof release === 'function') { try { release(); } catch (e) { /* ignore */ } }
              release = null;
            };
          };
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
          busyCount: busyCount,
          restartConfirmMessages: restartConfirmMessages,
          restartOutcomePlan: restartOutcomePlan,
          watchRestart: watchRestart,
          DEFAULT_POLL_TIMEOUT_MS: DEFAULT_POLL_TIMEOUT_MS,
          SETTLE_GRACE_MS: SETTLE_GRACE_MS,
          chooseSettingsSlot: chooseSettingsSlot,
          GROUP_SLOT: GROUP_SLOT,
          FLAT_SLOT: FLAT_SLOT,
          CLIENT_INFO_TIMEOUT_MS: CLIENT_INFO_TIMEOUT_MS,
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
