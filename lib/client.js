/* dsh-daemon — browser half (issue #11).
 *
 * Hand-written closure factory: DSH's client-modules loader treats a client
 * entry as a classic script that calls window.__ModuleLoader__.load({id,
 * factory}) and resolves externals through the injected `require` (the loader
 * module table). No build chain is involved; only the baseline module `react`
 * is required, and the factory never throws — a failing client entry would take
 * the host plugin fiber (and therefore /health) down with it.
 *
 * The row lives in Settings → General → Updates and only talks to the two
 * authenticated plugin routes; it never signals a process itself.
 */
window.__ModuleLoader__.load({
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
      const POLL_TIMEOUT_MS = 120000;
      const ROW = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap', padding: '4px 0' };
      const TEXT = { minWidth: '0', flex: '1 1 240px' };
      const HINT = { opacity: 0.7, fontSize: '12px', marginTop: '2px', lineHeight: 1.5 };
      const BUTTON = { flex: '0 0 auto', padding: '6px 14px', borderRadius: '8px', border: '1px solid currentColor', background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer' };

      function pollHealth(startedAt, onRestored) {
        fetch(HEALTH_URL, { cache: 'no-store' }).then((res) => {
          if (res.ok) { onRestored(); return; }
          if (Date.now() - startedAt > POLL_TIMEOUT_MS) { onRestored('timeout'); return; }
          setTimeout(() => pollHealth(startedAt, onRestored), POLL_MS);
        }).catch(() => {
          if (Date.now() - startedAt > POLL_TIMEOUT_MS) { onRestored('timeout'); return; }
          setTimeout(() => pollHealth(startedAt, onRestored), POLL_MS);
        });
      }

      function RestartRow() {
        const [phase, setPhase] = React.useState('idle');
        const [detail, setDetail] = React.useState('');
        const restart = () => {
          if (phase === 'restarting') return;
          if (typeof window.confirm === 'function' && !window.confirm('重启 dsh web 会中断当前正在运行的回合，确定继续？')) return;
          setPhase('restarting');
          setDetail('正在重启 dsh web…（服务恢复后页面会自动刷新）');
          fetch(RESTART_URL, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: '{}' })
            .then((res) => res.json().catch(() => null).then((body) => {
              if (!res.ok) throw new Error((body && body.error) || ('HTTP ' + res.status));
            }))
            .then(() => pollHealth(Date.now(), (outcome) => {
              if (outcome === 'timeout') {
                setPhase('error');
                setDetail('重启超时：服务 2 分钟未恢复，请查看 dsh_daemon_status / dsh-daemon logs。');
                return;
              }
              setDetail('已恢复，正在刷新页面…');
              setTimeout(() => { window.location.reload(); }, 1200);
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
        } catch (err) { /* a UI convenience must never fail the client fiber */ }
      }

      exports.inject = ['slots'];
      exports.apply = apply;
    } catch (err) {
      // Degrade to an inert plugin: the host half and the generated watchdog
      // must keep working even if this browser bundle cannot load.
      exports.apply = function apply() {};
    }
    return module.exports;
  },
});
