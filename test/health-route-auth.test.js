'use strict';
// dsh builds carrying WebAuthPolicy (master after the 0.2.2-rc.3 tag — the tag
// itself predates it) turned every registered web route into an auth-gated route.
//
// The web server's policy accessor is
//     authPolicy(auth, request) { return typeof auth === 'function' ? auth(request) : auth ?? 'required'; }
// with WebAuthPolicy = 'anonymous' | 'required' | 'deny'. So a route that omits
// `auth` is 'required': a cookie-less GET gets 401. Both routes this plugin owns
// are probed by the watchdog with no cookie at all:
//
//   GET /health              -> the daemon health probe (a 401 there made the
//                               watchdog treat the web as permanently down and
//                               restart-storm it — every restart a new auth
//                               generation and therefore another browser tab)
//   GET /dsh-daemon/activity  -> the update idle-window probe (a 401 makes the
//                               updater believe dsh web is unreachable and defer
//                               every restart by DEFER_MAX_MS)
//
// Both must therefore declare `auth: 'anonymous'` — the same opt-out core
// plugins use (authentication-token's CONNECT_PATH, hmr, modules). This test is
// deliberately source-level and instant: it is the publish gate for a bug whose
// only other symptom appears 5 minutes later on a user's desktop as a stream of
// browser tabs.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');

const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'lib', 'index.js'), 'utf8');

let failures = 0;
function check(name, cond, extra) {
  if (cond) { console.log('  [ok]   ' + name); return; }
  failures += 1;
  console.log('  [FAIL] ' + name + (extra === undefined ? '' : '  -> ' + extra));
}

// ---- every ws.register({...}) route object must declare `auth` explicitly ---
// Captures the object literal body from `ws.register({` up to the closing `}))`
// so a newly added cookie-less route cannot silently inherit 'required' again.
const routes = [];
const re = /ws\.register\(\{([\s\S]*?)\n\s*\}\)\)/g;
let m;
while ((m = re.exec(src)) !== null) {
  const body = m[1];
  const pathMatch = body.match(/path:\s*'([^']+)'/);
  routes.push({ path: pathMatch ? pathMatch[1] : '<unknown>', body });
}
// Anchor the count to the number of registration sites, not a >=2 floor: a route
// written as `ws.register(routeObj)` or closed with `});` would otherwise slip
// past the per-route `auth` requirement below without any test going red.
const registerSites = (src.match(/ws\.register\(/g) || []).length;
check('every ws.register(...) site was parsed as a route',
  routes.length === registerSites,
  'parsed=' + routes.length + ' sites=' + registerSites
  + ' routes=' + JSON.stringify(routes.map((r) => r.path)));

// Routes invoked WITHOUT a cookie (watchdog probes, the CLI's curl) must stay
// anonymous; everything else is a browser route and must be 'required'. The
// explicit whitelist below means a NEW route cannot silently inherit either
// answer: adding a cookie-less probe requires editing this set (a visible
// decision), while a browser route defaults to the safe 'required'.
const COOKIELESS = new Set(['/health', '/dsh-daemon/activity', '/dsh-daemon/command']);
for (const route of routes) {
  const expected = COOKIELESS.has(route.path) ? 'anonymous' : 'required';
  check('route ' + route.path + ' declares auth: ' + expected,
    new RegExp("auth:\\s*'" + expected + "'").test(route.body),
    COOKIELESS.has(route.path)
      ? 'cookie-less route must stay anonymous or its probe/CLI call gets 401'
      : 'browser route must be required; add a new cookie-less route to COOKIELESS explicitly');
}

// ---- health route: exact 200 JSON, anonymously readable -------------------
const healthRoute = routes.find((r) => r.path === '/health');
check('the /health route exists', !!healthRoute);
check('/health answers 200 JSON', !!healthRoute && /writeHead\(200/.test(healthRoute.body));
check('/health is anonymous (the watchdog probe sends no cookie)',
  !!healthRoute && /auth:\s*'anonymous'/.test(healthRoute.body));

// ---- activity route: same fence opt-out ----------------------------------
const activityRoute = routes.find((r) => r.path === '/dsh-daemon/activity');
check('the /dsh-daemon/activity route exists', !!activityRoute);
check('/dsh-daemon/activity is anonymous (the idle-window probe sends no cookie)',
  !!activityRoute && /auth:\s*'anonymous'/.test(activityRoute.body));

// ---- the command route keeps its CSRF guard ------------------------------
// `auth: 'anonymous'` is required for the CLI's cookie-less curl, so the guard is
// the only thing between a drive-by cross-origin POST and install/uninstall.
const commandRoute = routes.find((r) => r.path === '/dsh-daemon/command');
check('the /dsh-daemon/command route rejects Origin-bearing requests (CSRF guard)',
  !!commandRoute && /req\.headers\.origin/.test(commandRoute.body) && /writeHead\(403/.test(commandRoute.body));
// The generic rule above now accepts 'required' too (for the browser restart
// routes), so command's anonymity needs its own pin: it exists precisely
// because the CLI's curl carries no cookie. Making it 'required' would 401
// every `dsh-daemon install|uninstall|reinstall` while the suite stayed green.
check('/dsh-daemon/command stays anonymous (the CLI curl sends no cookie)',
  !!commandRoute && /auth:\s*'anonymous'/.test(commandRoute.body));

// ---- v0.1.36: the restart entry is session-gated, never anonymous ----------
// These routes are called from a browser with the GUI session cookie, so
// 'required' is correct here (unlike the cookie-less watchdog probes above).
// A regression to 'anonymous' would expose a restart to any local process or
// cross-site request that can reach the port.
const restartRoute = routes.find((r) => r.path === '/dsh-daemon/restart');
const uiRoute = routes.find((r) => r.path === '/dsh-daemon/ui');
check('the /dsh-daemon/restart route exists', !!restartRoute);
check('/dsh-daemon/restart declares auth: required',
  !!restartRoute && /auth:\s*'required'/.test(restartRoute.body) && !/auth:\s*'anonymous'/.test(restartRoute.body));
check('the /dsh-daemon/ui route exists', !!uiRoute);
check('/dsh-daemon/ui declares auth: required',
  !!uiRoute && /auth:\s*'required'/.test(uiRoute.body) && !/auth:\s*'anonymous'/.test(uiRoute.body));

// ---- the reason is documented, so a later cleanup does not undo it --------
check('source documents why auth is required (WebAuthPolicy / authPolicy)',
  /WebAuthPolicy/.test(src) && /authPolicy/.test(src),
  'the comment is the only thing stopping a future "cleanup" from dropping the option');

console.log('');
if (failures) { console.log('health-route-auth tests FAILED (' + failures + ')'); process.exit(1); }
console.log('health-route-auth tests passed (both cookie-less routes opt out of the auth fence)');
