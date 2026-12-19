## Compatibility (dsh-daemon vs dsh)

| dsh-daemon | Supported dsh | Notes |
|---|---|---|
| 0.1.44 | **0.1.x and 0.2.x** | **Fixes 0.1.43 killing dsh web on Windows**: the 0.1.43 launcher spawned dsh web, wrote the PID and called `exit(0)`, but the **hidden console belongs to the launcher process** — when it exited the console went with it and dsh web was terminated silently a few seconds later (`dsh-web.log` empty, nothing listening, `dsh-daemon start` reporting `dsh web exited during startup`, while a manual `dsh web` from a terminal ran fine and printed its token). The launcher now **stays alive** as the console anchor: it keeps running while dsh web runs, exits with it, and records `[launcher] pid … starting <node> <args>` plus `[launcher] dsh web exited (code=… signal=…)`, so a silent death can never leave an empty log behind again. The test now pins "the launcher must still be alive while dsh web runs" (red against the 0.1.43 implementation). macOS / Linux behaviour is unchanged |
| 0.1.43 | **0.1.x and 0.2.x** | **Windows can finally get the `?token=` login link**: to give dsh web a hidden console, win32 launched it with `Start-Process … -RedirectStandardOutput <dsh-web.log>`. PowerShell implements that redirect as an anonymous pipe it pumps itself, and the wrapper exits as soon as `Start-Process` returns (no `-Wait`), so the read end dies and every later byte dsh web writes is dropped. The token line (`dsh web: http://…?token=…`) is printed only AFTER the plugin loader settles, i.e. always too late: it never reached the log, `.web-auth-url` stayed empty and `status` said `not captured yet` forever (two Windows machines, 0.1.42, while the server itself was healthy; POSIX always appended through a real file handle, which is why only Windows lost it). A generated `dsh-web-launch.js` now opens the log itself, hands dsh web a **real file handle** (which inherits the hidden console), records the PID and exits; both win32 launch sites (watchdog and the plugin's `start`) use it, and log rotation moved into node (the generation anchor is 0 by construction). Also fixed: `start` creates the profile directory and waits for the launcher's PID file before claiming success (no more "`Start-Process` returned 0 => launched"), a refused launch (entry is not JavaScript) no longer destroys the previous generation's log first, and the Start-Process wrapper's stderr goes to `watchdog.log`. macOS / Linux behaviour is unchanged |
| 0.1.42 | **0.1.x and 0.2.x** | **`status` now reports installed and loaded separately, so an un-restarted upgrade can no longer pass for live**: after upgrading the profile package but before restarting dsh web, the disk already holds the new version while the running web keeps executing the old code; status used to read only the on-disk `package.json`, so `Version: 0.1.41` made it look as if new behaviour (e.g. GUI restarts going through launchd) was already active. The web now writes `$DSH_HOME/daemon/.dsh-plugin-runtime.json` (version / PID / start time) when it loads the plugin, and both status surfaces (the generated `watchdog.js --status` and `dsh_daemon_status`) share one `runtimeVersionLines()` rule: identical => the old single `Version: <v>` line; different => `Version: <new> (installed)` plus `Loaded:  <old> (web PID N, started <ISO>) — restart dsh web to apply <new>`; no record (older plugin, or the web has not loaded it) => `Loaded: unknown` instead of guessing. The rule is injected into the generated script via `Function.prototype.toString()`, so the two sides cannot drift, and `uninstall` removes the record with the rest of the state |
| 0.1.41 | **0.1.x and 0.2.x** | **On macOS a GUI restart now runs through launchd, so the new web no longer inherits the old web's TCC identity**: `spawnWatchdogRestart()` used to `CP.spawn` `watchdog --restart` from inside the web process, making the restarted web a descendant of the old one; macOS records Files-and-Folders/Full-Disk-Access grants against the **responsible process**, so permissions after a GUI restart were a lottery while a terminal `dsh-daemon restart` worked. On darwin we now prefer `launchctl submit` of a one-shot job (label keyed by nonce) so launchd owns the watchdog that performs the restart. submit's exit code is untrustworthy (a nonexistent program also exits 0), so after submitting we verify the label's ProgramArguments contain this nonce and poll `PID`; a probe timeout only marks `unverified` and does **not** fall back, while two confirmed misses report `launchd:unregistered` and fall back to native. A request file can be consumed first by the resident watchdog's 10s tick, so status is checked before submitting (`resident-watchdog` / `launchd:superseded`, neither resubmits). Linux/Windows, `DSH_DAEMON_NO_SYSTEM=1`, a missing launchctl and a failed submit all keep the original native → shell ladder, order unchanged. On real hardware (macOS 14.5) the restarted web's parent is the launchd-owned one-shot watchdog (PPID 1), `restart-status.spawn.mode=launchd:submit`, `~/Documents` stays readable while `~/Library/Mail` flips from readable to EPERM — the identity really did change |
| 0.1.40 | **0.1.x and 0.2.x** | **On Windows, `update --apply` only truly works from this version**: `where pnpm` usually returns the PowerShell script `pnpm.ps1`; the old code baked it as an executable and handed it to `cmd` via `shell:true`, and `cmd` does not execute `.ps1` (it opens the file association => **Notepad**), so the update never started while the lock stayed behind. Now install-time resolution prefers a sibling `pnpm.cmd` (or records a `powershell:` marker), and at run time `.cmd`/`.bat` go through `cmd.exe /d /s /c` with per-token quoting, `.ps1` goes through `powershell.exe -NoProfile -ExecutionPolicy Bypass -File`, and **every branch is `shell:false`**. The update lock is also self-healing: no longer `existsSync`-only — a dead owner pid is reclaimed at once, unreadable content older than 60 minutes is reclaimed, a live owner is never preempted, and release compares the token so it never deletes someone else's lock; pnpm gets a 30-minute total timeout (kill the tree, record `error`, release the lock). Adds the `docs/troubleshooting.md` manual as well |
| 0.1.39 | **0.1.x and 0.2.x** | **The web restart row now appears on older dsh**: the settings slot is chosen by dsh version — `>= 0.2.3-alpha.3` keeps the grouped **Settings -> General -> Updates** entry (unchanged), while `<= 0.2.2` (including `0.2.2-rc.5`) goes into the un-grouped General list; an unreadable version also falls back to the un-grouped list, so at least one row is always visible. The two slots can **never** both mount (no duplicate row). New authenticated route `GET /dsh-daemon/client-info` (boolean only, no version exposure). Also fixes a test assertion that had been latent since 0.1.30: `req2` in `restart-request` demanded `settled` synchronously right after `done: healthy`, which made the publish gate flaky under concurrency (0.1.38 fixed only its sibling `held1`) |
| 0.1.38 | **0.1.x and 0.2.x** | **Test infra and the publish pipeline only — no runtime change**: (1) `pluginless-health` is split into 5 independent files by observation window (G/H/I/J/M), so a failure names **which window** broke; (2) the test runner gains `--jobs N` (one child process per file, per-file buffered output, anchor waits scaled with concurrency) and `publish.yml` moves to `--jobs 3` per the acceptance gate => the release suite drops from **9m31s to 3m41s**, measured at **3m26s** on the real 2-vCPU CI runner; (3) two pre-existing flakes that concurrency exposed are fixed (`restart-request`'s `settled` assertion was racing the design; the slowest-N fixtures 500/250ms could reorder under load) |
| 0.1.37 | **0.1.x and 0.2.x** | Two follow-ups: ① **the restart status never regresses** — every write re-reads and merges under a short cross-process lock, the phase is monotonic (`requested < consumed < healthy < settled`, terminal states absorbing), and `recordSpawnResult` sends a phase-less patch ⇒ no more "the restart succeeded but the page waited 8 minutes and reported a timeout"; deployments without `node:fs` write the spawn diagnostic to the sidecar `.daemon-restart.spawn` (never touching the status file); a lock is only released after comparing `<ms>:<pid>:<rand>`, so a stalled holder never deletes someone else's lock; if the status cannot be written the route answers `503` instead of a fake `202`, and `409` now carries `superseded` so "outcome unknown" degrades to a reload instead of a dead end. ② **Per-file timeout budgets** for the suite: `pluginless-health` gets 25 minutes, everything else 15; `TIMEOUT` is no longer lumped with `FAIL` nor listed under `failing files`, and the summary prints a `RESULT:` verdict plus `slowest N`; `--timeout`/`--budget` are refused under CI and a typo now exits 2 instead of silently doing nothing |
| 0.1.36 | **0.1.x and 0.2.x** | Fixes all five macOS-hardening items of issue #13: ① `discover()` fallbacks (request body / process env `DSH_DAEMON_DSH_BIN`, `~/.local/bin/dsh`, **the running dsh**, `~/.local/lib`, `dirname(execPath)/../lib`, `npm root -g`) and the silent catches now log; ② Homebrew `Cellar/node/<ver>` is replaced by the stable `<prefix>/bin/node`, the CLI no longer lands in Cellar, and a dead `ProgramArguments[0]` counts as registration drift and self-heals; ③ pnpm is resolved to an absolute path at install time (with a `corepack pnpm` fallback) and `PATH` is written into the plist/unit; no package manager records `no-package-manager` once; ④ install settings persist to `<dshHome>/daemon/config.json` (resolved booleans/ms) and the upgrade regenerate merges `override > env > config.json > default`, so `download` no longer silently reverts to `restart`; ⑤ reinstall no longer clears `.daemon-stopped` — only `start` and `uninstall` do. **Existing installs need `dsh_daemon_reinstall` to get the new plist PATH/node and config.json**；it also adds issue #11's **restart entry in the web GUI**: a "Restart DSH web" row in settings, a bookmarkable `/dsh-daemon/ui` control page, `POST /dsh-daemon/restart` (`auth: required` + strict same-origin, answers 202 first and lets the watchdog restart detached) and a `dsh_daemon_restart` tool; **this is the last time you need a terminal to restart**. |
| 0.1.35 | **0.1.x and 0.2.x** | The healthy line in `status` / `dsh_daemon_status` now carries **uptime**: `Web server: ✅ healthy on 127.0.0.1:3080 (PID 90078) · up 2h 15m`. It comes from this generation's `WEB_STARTED` (reset by every launch and by adoption, so its age is the process age); when the file is missing (older installs) the suffix is omitted rather than invented. Both surfaces share one `formatUptime()` and pick two units (`d`/`h`/`m`/`s`) |
| 0.1.34 | **0.1.x and 0.2.x** | Fixes issue #9 "an upgrade regenerates the config without reusing the install port, causing endless restarts": after a package upgrade the plugin regenerates `watchdog.js` from `GEN_VERSION`, and that path forwarded the `DEFAULT_PORT` (3080) placeholder to `discover()` — where **an explicit portArg outranks every other source** (`ctx.webServer.port`, `DSH_WEB_PORT`, the default). The generated script was therefore written with `const PORT = 3080` and `.daemon-port` was overwritten too. Anyone installed on a non-default port got a watchdog watching a port nothing served: permanently "unhealthy", restarting forever. Regeneration now reuses the `.daemon-port` written at install time, and only when that file is missing/unreadable (older installs) does it let `discover()` infer the live port instead of guessing 3080. **Installs that already hit this need an explicit `dsh_daemon_reinstall port=<yours>`** |
| 0.1.33 | **0.1.x and 0.2.x** | Fixes "home resolution trusted the shell only ⇒ under dsh's managed shell `DSH_HOME` was lost and the watchdog was written into `$HOME/.dsh`": both `discover()` and `homeAndDshHome()` reverse-looked the home with `echo ${DSH_HOME:-$HOME/.dsh}`, but that shell is hosted by dsh's shell tool and does not guarantee the plugin process's env — reproduced inside `docker build`. Home resolution now prefers the process env (see the Chinese changelog for the full write-up) |
| 0.1.32 | **0.1.x and 0.2.x** | Fixes "since the newer dsh build (the first one carrying `WebAuthPolicy`, i.e. master after the `dsh-v0.2.2-rc.3` tag) `/health` answers 401 ⇒ the daemon thinks the web is never healthy ⇒ restart storm": the new web server defaults **every registered route** to `WebAuthPolicy 'required'` (`authPolicy(): auth ?? "required"`), and all three routes this plugin owns (`/health`, `/dsh-daemon/activity`, `/dsh-daemon/command`) are called by **cookie-less** clients — so all of them became 401: the health probe could never succeed, and the CLI's `install/reinstall/uninstall` got a non-JSON body. They now declare `auth: 'anonymous'` (the same opt-out core `authentication-token` / `hmr` / `modules` use); the command route additionally rejects any request carrying an `Origin` header as a CSRF guard (the CLI's curl sends none). The watchdog side is fixed too: v0.1.31's "core static asset" criterion only fired on `/health` **404**, so a 401 still took the restart path — `404 / 401 / 403` now all mean "dsh is alive but our route is unusable, so a restart cannot help", while 5xx / timeouts keep the original restart policy |
| 0.1.31 | **0.1.x and 0.2.x** | Fixes "`/health` 404 ⇒ endless restarts, and one browser tab per restart": `/health` is a route **this plugin registers itself**, so when the plugin is not active in the profile the daemon launches (wrong profile / failed activation / missing entry in that profile's `cordis.yml`) it is always 404 — and the watchdog then restarts roughly every 5 minutes, each restart being a new generation, which the per-generation throttle lets open one browser tab again. Liveness is now decided by a **core** static asset: `GET /manifest.webmanifest` returns 200 (or `/` returns 200/301/302/401/403, i.e. the core auth fence answers) ⇒ dsh itself is alive. `/health` 404 **and** core alive ⇒ the plugin is not serving and a restart cannot load it ⇒ **stop restarting**, record `.daemon-pluginless`, and make both `status` and the `dsh_daemon_status` tool state the actionable cause (`dsh_daemon_reinstall`); core dead too (refused/timeout/all-404) ⇒ the original restart policy applies |
| 0.1.30 | **0.1.x and 0.2.x** | Fixes "the Web auth URL in `status` never changes": `dsh web` prints its token line only **after the plugin loader settles**, while `/health` answers much earlier — so a one-shot CLI (`restart`/`start`/`restart-pending`) called `process.exit()` the moment the health probe returned and dropped `seedWebAuth()`'s polling timers (no `.web-auth-url` write, no log line, not even the 90 s timeout line), and the resident watchdog never re-seeded; the URL stayed pinned to a dead token yet was still labelled `valid while this web process runs`. Now: the seed chain is awaitable (bounded per CLI invocation via `DSH_DAEMON_AUTH_WAIT`, seconds, default 20, then it exits with a `not captured yet` note and the next healthy tick fills it in); a per-generation log anchor `.dsh-web.logoffset` keeps older tokens out of "current" (backwards chunked scan, ≤8 MB); the resident watchdog self-heals the URL on every healthy tick (once per generation, single-flight); the browser is throttled per **web generation** via `.web-auth-opened`; both `dsh-daemon status` and the `dsh_daemon_status` tool only claim `valid` for the running process and otherwise report `stale` / `not captured yet` (the tool had no such line at all) |
| 0.1.29 | **0.1.x and 0.2.x** | dsh compatibility gate for auto-update: every release declares `dsh.requires.dsh`, and the updater compares it with the installed dsh version — **unsatisfied / undeclared / unreadable dsh version skips the automatic update** (a human can force it with `dsh-daemon update --apply`); the registry probe now retries twice with a 15 s budget and classifies failures (timeout / DNS / HTTP / connection), and `status` shows the last successful check |
| 0.1.28 | **0.1.x and 0.2.x** | Fixes health-check false kills and the restart storm: per-probe `/health` budget 5 s → **20 s**, failure threshold 3 → **5** (~50 s of real misses before a restart); serialized ticks (`tickBusy`) plus a single-flight `launch()` so two dsh web processes can no longer be spawned in the same second (`EADDRINUSE`); **adopts** an unmanaged dsh web that already serves the port (corrects the pid file) instead of launching a second one; verifies that a PID really is a dsh web before signalling it (no more killing a recycled PID); `status` reports a pid-file/listener mismatch; refuses non-JS entries (`dsh.ps1`/`.cmd` shims) with a clear error |
| 0.1.27 | **0.1.x and 0.2.x** | Health-check interval default 30 s → **10 s** (faster self-heal); adds `dsh-daemon logs` and `dsh_daemon_logs`: a failed dsh web start now prints a systemctl-style details pointer (web + watchdog log tails, `/health`, PID, launch age) |
| 0.1.26 | **0.1.x and 0.2.x** | Startup grace: a slow-booting `dsh web` (large plugin set, cold caches) is no longer declared dead after ~90 s and restarted forever — health misses inside the grace never count (`DSH_DAEMON_STARTUP_GRACE`, default 5m); stopping the previous server now sends SIGTERM before SIGKILL and waits for the port to be free (fixes the `EADDRINUSE` restart storm); `status` / `start` report "still starting" honestly |
| 0.1.25 | **0.1.x and 0.2.x** | Adapts to the renamed shell service in 0.2.x: `run(spec)` → `execute(spec)` plus a handle's `result()` (0.2.1 failed `reinstall` with `shell.run is not a function`), with tolerant result shapes |
| 0.1.24 | 0.1.x (parts of 0.2.x broken) | Adds the OIDC publish pipeline; does not adapt to the 0.2.x shell API |
| 0.1.23 | ≥ `0.1.2-alpha.1` (token auth) | Registration-drift self-heal, honest registration status, refuses ephemeral DSH_HOME |
| 0.1.21–0.1.22 | same | Single-instance guard verifies cmdline; explicit cwd for dsh web |
| 0.1.20 | same | `DSH_DAEMON_TRUSTED_HOST`: appends `--trusted-host` behind a reverse proxy |
| 0.1.19 | same | Opens the browser once to seed the token-auth cookie |
| ≤ 0.1.18 | ≥ `0.1.0-rc.8` (`--no-open`) | Older dsh lacks `--no-open`; the watchdog omits the flag |

Thresholds are read from code (`lib/index.js`): `DSH_NO_OPEN_MIN = 0.1.0-rc.8`, `DSH_TOKEN_AUTH_MIN = 0.1.2-alpha.1`.
The daemon touches only three dsh interfaces: web launch flags, the `/health` probe, and the injected `shell`/`fs` services — the last being the one 0.2.x changed.

---

# dsh-daemon

[中文](README.md) | [English](README.en.md)

Register the **DeepSeek Harness** web server (`dsh web`) as an auto-start,
self-healing background service.

After install, `dsh web`:

- starts automatically on login (LaunchAgent `RunAtLoad` / systemd `WantedBy=default.target` / cron `@reboot`),
- restarts automatically after sleep/wake,
- self-heals: a watchdog health-checks `http://127.0.0.1:<port>/health` every 10 s (configurable) and restarts the server after 3 consecutive failures,
- tolerates slow boots: while a freshly launched `dsh web` is inside its **startup grace** (`DSH_DAEMON_STARTUP_GRACE`, default 5m) health misses never count towards a restart and the process is never killed,
- survives this session: the watchdog is a standalone generated script, not an in-memory plugin.

The currently running session is never touched by install/uninstall.

> For the account map (npm scope / GitHub account) see [GLOSSARY.md](GLOSSARY.md).

---

## Usage

### Option A — install with `dsh plugin`, mount as a composition row

1. Install the package **into the web profile** with the official plugin
   manager (runs pnpm in the profile directory, so the loader can resolve it;
   a plain global install is not enough — see below):

   ```bash
   dsh plugin --profile web add @chenkai114/dsh-daemon
   ```

   (needs `pnpm` on PATH — enable it once with `corepack enable`.)

   > Why not just `npm install -g`? The loader imports `name:` rows with
   > Node's ESM resolution anchored at the profile directory
   > (`~/.dsh/profiles/web/`); the global `node_modules` is not on that
   > resolution chain (and `NODE_PATH` does not apply to ESM). The profile's
   > own `node_modules` — managed here by pnpm — is what makes the package
   > reachable.

2. Restart `dsh web`. The package declares a `dsh.bundle` manifest, so
   `dsh plugin add` automatically appends it to `dsh.profile.bundles` and it
   mounts as a bundle layer at boot — you do **not** need (and **must not**)
   also insert the same row manually into
   `~/.dsh/profiles/web/cordis.patch.yml`, or boot fails with
   `duplicate loader entry id: dsh-daemon`.

   The nine `dsh_daemon_*` tools then become available to every agent — just
   ask the agent to run `dsh_daemon_install`.

To upgrade later: `dsh plugin --profile web update @chenkai114/dsh-daemon`
(plus a restart).

> ⚠️ Upgrading from v0.1.8 or earlier: if you previously followed the old docs
> and added a manual `- insert: dsh-daemon` row to
> `~/.dsh/profiles/web/cordis.patch.yml`, you must **delete that row** (keep
> anything else in the file) after upgrading — otherwise the bundle layer and
> the manual layer insert the same `id: dsh-daemon` twice and `dsh web` fails
> to boot with `duplicate loader entry id`. Restart after deleting it.

> Permissions: the daemon manages per-user system services (LaunchAgent
> plists, state files under `$DSH_HOME`), so the plugin requests
> `danger-full-access` for its file and command operations. On a deployment
> that denies escalation the tools fail with sandbox denials.

### Option B — dynamic Cordis plugin (no install)

Paste the content of `lib/index.js` into the `code.host` field of
`cordis_define` and run it. This is how the plugin is developed and verified
in a live session: the sandbox supplies the `harness` global, and the file
ends with `return plugin;`.

### Port

Default port is the currently listening `webServer` port (usually `3080`),
then `DSH_WEB_PORT`, then the explicit `port` tool argument. After changing
the port, run `dsh_daemon_reinstall`.

---

## Architecture

The daemon is a **watchdog supervisor** made of three parts.

### 1. Platform registration

A per-user service that starts the watchdog at login and keeps it alive:

| Platform | Mechanism |
| --- | --- |
| macOS | LaunchAgent `~/Library/LaunchAgents/com.deepseek-ai.dsh-watchdog.plist` — `ProgramArguments=[node, watchdog.js]`, `RunAtLoad`, `KeepAlive{SuccessfulExit:false}`, `ThrottleInterval=10`, environment carries `DSH_WEB_PORT` and `DSH_HOME`. Loaded with `launchctl load -w`. |
| Linux | systemd user unit `~/.config/systemd/user/dsh-watchdog.service` — `Type=simple`, `Restart=always`, `RestartSec=10`, `StartLimitIntervalSec=0`; enabled with `systemctl --user enable --now`. Falls back to a cron `@reboot` entry when systemd is unavailable. |
| Windows | VBS launcher + Task Scheduler — task `DshWatchdog` (XML in `$DSH_HOME/daemon/dsh-watchdog-task.xml`, UTF-16LE) runs `wscript.exe //B dsh-watchdog.vbs` at logon; the VBS sets `DSH_WEB_PORT`/`DSH_HOME` and starts `node watchdog.js` hidden. `RestartOnFailure` PT1M/999, `MultipleInstancesPolicy=IgnoreNew`. Registered with `schtasks /Create`. |

> Windows support is implemented mirroring the macOS/Linux behavior (the
> plugin's shell layer switches to PowerShell, which is the DSH shell
> executor on win32) but has not yet been verified on a real Windows machine.

### 2. The watchdog loop

The generated standalone script `$DSH_HOME/daemon/watchdog.js` (dependency-free,
runs on any Node ≥ 18, no session required):

- writes its PID to `.dsh-watchdog.pid`; SIGINT / SIGTERM / SIGHUP clean up and exit; a single-instance lock refuses duplicate watchers;
- at startup, launches the web server (`node <dsh> web --port <port>`, detached, output to `logs/dsh-web.log`) if `http://127.0.0.1:<port>/health` is not OK;
- then every 10 s (configurable via `DSH_DAEMON_HEALTH_INTERVAL`):
  - skips when `.daemon-stopped` exists (user paused monitoring) or `.daemon-restart.lock` is fresh (< 120 s, a restart is in progress);
  - restarts the server when a tick gap exceeds 90 s (sleep/wake);
  - logs "still starting" (never kills, never counts failures) while the process is alive inside its **startup grace** (`.dsh-web.started` younger than `DSH_DAEMON_STARTUP_GRACE`, default 5m) — a `dsh web` with a large plugin set or cold caches can take tens of seconds to minutes before it serves `/health`, and the old hard 90 s verdict made it impossible to start;
  - restarts immediately when the process is gone (crash, `EADDRINUSE` during plugin activation, OOM) instead of waiting out the failure threshold;
  - restarts the server after 3 consecutive failed health checks (process alive past the grace but never healthy);
  - stops the previous server with SIGTERM first, waits up to 8 s for `dsh web` to dispose cleanly and release its listener, escalates to SIGKILL, then waits for the port to be free (up to 5 s) before launching — a fresh `dsh web` that starts onto a held port dies with `EADDRINUSE` during activation;
  - exits when the `.daemon-installed` marker disappears (uninstalled);
- logs to `logs/watchdog.log` (5 MB × 3 rotation).

### 3. Daemon-aware start / stop

- `dsh_daemon_stop` writes `.daemon-stopped` (the watchdog will not restart the server) and stops the daemon-managed server if one is running.
- `dsh_daemon_start` clears the flag, makes sure the watchdog runs, and launches the server if it is unhealthy.

---

## Tools

The plugin ships a Host side plus one hand-written browser half (`lib/client.js`) and registers
nine model-callable tools:

| Tool | What it does |
| --- | --- |
| `dsh_daemon_install` | Generates `watchdog.js` + state files, writes the LaunchAgent plist (or systemd unit / cron entry, VBS + Task Scheduler on Windows), starts the watchdog now. Optional `port` argument. |
| `dsh_daemon_uninstall` | Stops the watchdog, unloads and deletes the platform registration, removes all state files. |
| `dsh_daemon_reinstall` | uninstall + install (use after upgrading dsh or changing the port; also regenerates the watchdog with the current auto-update configuration). |
| `dsh_daemon_status` | Installed since, port, local/latest versions, update state, watchdog PID/liveness, manual-stop flag, server health, last log lines. When the web server is unhealthy it adds a `Details:` line pointing at `dsh_daemon_logs`. |
| `dsh_daemon_logs` | The detail entry point for a failed dsh web start: the tail of the web server's stdout/stderr log and of the watchdog log, plus the current `/health` code, web PID and launch age. Optional `lines` (default 50) and `source` (`all`/`web`/`watchdog`). Terminal equivalent: `dsh-daemon logs`. |
| `dsh_daemon_start` | Clears the stopped flag, ensures the watchdog runs, launches the server if unhealthy. |
| `dsh_daemon_stop` | Writes the stopped flag (watchdog will not restart), stops the daemon-managed server if one is running. Never touches the current session. |
| `dsh_daemon_restart` | Restarts the daemon-managed `dsh web`. **This restarts the server hosting the current session**: the GUI disconnects and reconnects, the page reloads, and a turn in flight may be interrupted. Returns first; the watchdog `--restart` runs ~10 s later (on macOS via launchd first, detached spawn only as fallback; so the turn can deliver its warning). |
| `dsh_daemon_update` | Check for a newer version (`apply: false`, default) or download and apply it (`apply: true`). Also the manual entry point for major version changes. |

### Command line (`dsh-daemon`)

`dsh_daemon_install` also writes a thin **`dsh-daemon`** command into the node
`bin` directory (PATH), so the daemon is controllable from a terminal without
opening the GUI:

| Command | What it does |
| --- | --- |
| `dsh-daemon status` | Same status as the GUI tool. |
| `dsh-daemon restart` | **Immediately** restarts `dsh web` (kills the process on the port and launches a new one; no waiting for the health loop), verified healthy before returning. |
| `dsh-daemon start` | Clears the stopped flag, starts the watchdog if missing, launches the web server if unhealthy. |
| `dsh-daemon stop` | Writes the stopped flag and kills the web server (including a manually started one). |
| `dsh-daemon logs` | The details: tail of the web log and the watchdog log (`-n 100` for line count, `--web`/`--watchdog` for one of them). Use this when `dsh web` fails to start. |
| `dsh-daemon update` | Check the registry (`--apply` to download and apply). |
| `dsh-daemon install` / `uninstall` / `reinstall` | Registration operations, executed by the plugin through its `/dsh-daemon/command` route — these need `dsh web` to be up (the supervision commands above work standalone via the watchdog script). |
| `dsh-daemon help` | Usage. |

`restart`/`stop` interrupt all open sessions, exactly like a manual `pkill` —
the watchdog relaunches the web server on the next health cycle if the direct
launch fails.

#### Reading the details of a failed start

Just as `systemctl` prints a "use journalctl for details" pointer when a unit
fails, every daemon failure message points at one command:

```
$ dsh-daemon restart
dsh-daemon: restarting dsh web on port 3080...
  launched dsh web (PID 51234)
❌ dsh web exited during startup — last log lines:
     | Error: cannot find module @acme/plugin-x
     |     plugin activation failed for row "plugin-x"
   Details: dsh-daemon logs -n 100  (raw log: ~/.dsh/daemon/logs/dsh-web.log)

$ dsh-daemon logs -n 50
dsh-daemon logs — dsh web startup diagnostics
  port 3080  |  /health ❌ not serving  |  web pid 51234 (not running)  |  last launch 3s ago
  web log:      ~/.dsh/daemon/logs/dsh-web.log  (272 bytes, updated ...)
  watchdog log: ~/.dsh/daemon/logs/watchdog.log  (975 bytes, updated ...)

--- dsh-web.log (last 50 lines, ~/.dsh/daemon/logs/dsh-web.log) ---
  | Error: cannot find module @acme/plugin-x
  |     plugin activation failed for row "plugin-x"

--- watchdog.log (last 50 lines, ~/.dsh/daemon/logs/watchdog.log) ---
  | [2026-10-16T12:23:42.653Z] [watchdog] web server not healthy on port 3080 at startup, launching... (details: dsh-daemon logs -n 100)
```

- `dsh-daemon logs` prints 50 lines per log by default and ends with the
  `tail -f` commands for live following;
- the diagnosis header answers the three questions that matter first: is
  `/health` serving, is the tracked web PID alive, and how long ago was the
  current launch (a fresh launch still inside the startup grace is not a failure);
- in a sandbox or without a terminal, the `dsh_daemon_logs` tool (`lines`,
  `source`) returns the same content;
- the log files are always at `$DSH_HOME/daemon/logs/dsh-web.log` (the web
  server's stdout/stderr — a startup crash is explained here) and
  `$DSH_HOME/daemon/logs/watchdog.log` (the watchdog's decisions).

### Restart entry in the Web GUI (v0.1.36, issue #11)

After a plugin update DSH often says a restart is required, but the Web GUI had no restart
control, so the only way was a terminal and `dsh-daemon restart`. v0.1.36 ships three entries:

1. A **"Restart DSH web" row in Settings → General → Updates**, provided by a hand-written
   `lib/client.js` (closure factory + `window.__ModuleLoader__.load`, `require('react')` only,
   **no build chain added**). The button first asks `/dsh-daemon/activity`; when turns/jobs are
   running it asks a SECOND time and names the count. Then it `POST`s the restart route, gets a
   `nonce`, and polls `/dsh-daemon/restart-status?nonce=...`: only the watchdog writing phase
   `settled` for THIS nonce reloads the page — `healthy` only means "/health answered", so the
   page keeps waiting (see the phase ladder below); `failed`/timeout reports the failure and
   points at `dsh-daemon logs`. `/health` 200 is no longer used as a guess (the old process
   answers 200 too). The poll window is derived from the configured startup grace (default 8 minutes, always
   >= grace + 2 minutes); the browser cookie is scoped to the **host**, not the port, and the
   signing key persists, so the session survives the restart.
   > **This is the last release that needs a terminal to restart.** The host half (nearly
   > every release touches `lib/index.js`) still needs one restart to take effect, but the
   > entry lives in the Web UI; a new client row also needs one entry rebuild. Afterwards
   > client-bundle updates are picked up by client-hmr's stat polling (the old row is disposed
   > through `ctx.effect`), with no restart. On dsh builds without `dsh.client` support the
   > control page remains the fallback.
2. A bookmarkable **control page** at `/dsh-daemon/ui` on the GUI's own host:port: one
   self-contained HTML document (inline CSS, no external assets, no bare DOM injection) with
   install/port/PID/monitoring status and a big restart button that reloads after recovery.
   Both `dsh-daemon status` and `dsh_daemon_status` print:
   `   Restart:  /dsh-daemon/ui on the GUI host:port (port 3080); or Settings → General → Updates in the web GUI`
3. A **`dsh_daemon_restart` tool** — also "return first, run the restart ~10 s later (on macOS via launchd first)", and its
   description says plainly that it restarts the server hosting the current session.

#### installed vs loaded in `status`

After upgrading the package in the profile but **before restarting dsh web**, the disk already has
the new version while the running web keeps executing the old code. Both status surfaces (the
generated `watchdog.js --status` and the `dsh_daemon_status` tool) therefore say both:

```
   Version: 0.1.41 (installed)
   Loaded:  0.1.40 (web PID 7128, started 2026-12-14T15:45:12Z) — restart dsh web to apply 0.1.41
```

- identical => a single `   Version: <v>` line, keeping the old output compact;
- different => the first line is marked `(installed)` and the second names the version the running
  web actually loaded, its PID and start time, plus what activates the new one (a restart);
- no runtime record (older plugin, or the web has not loaded the plugin yet) => `Loaded` says
  `unknown` instead of guessing.

The record is `$DSH_HOME/daemon/.dsh-plugin-runtime.json` (`{version, pid, startedAt}`), written when
the web loads the plugin; both surfaces read the same file and `uninstall` removes it. One function,
`runtimeVersionLines()`, decides the wording and is injected into the generated watchdog via
`Function.prototype.toString()` so the two sides cannot drift.

#### Which settings slot the row uses

The row's settings slot is chosen from the running dsh version (threshold
**0.2.3-alpha.3**):

- dsh **>= 0.2.3-alpha.3**: the row appears under **Settings → General → Updates**
  (the grouped slot `settings.general.group.updates.item`, introduced by that dsh release);
- dsh **0.2.2 and older**: the row appears in the **un-grouped General list**
  (the flat slot `settings.general.item`).

The two slots are **never registered together**: the flat slot is still rendered in 0.3.0, so
registering both would show two rows. Before mounting, the client asks
`GET /dsh-daemon/client-info` once (2 s cap); a failed request, a non-2xx answer, invalid JSON
or an unknown version **falls back to the flat slot** — it works on both 0.2.2 and 0.3.0, so
the row may land in the un-grouped list rather than silently disappear when a slot is missing.

The `/dsh-daemon/ui` control page works on **every** version and needs no client row, so it is
unaffected by this choice.

#### Request-file backstop and judgeable outcome

- Before answering `202`, the route/tool writes `.daemon-restart.request` (`{nonce, port, at}`)
  and `.daemon-restart.status` (`phase: requested`). The watchdog checks the request on every
  tick and **atomically renames (claims) it BEFORE restarting** (consume-then-act), so a
  restart process killed mid-flight can never leave the file behind and loop; repeat ticks do
  not restart twice.
- The tick validates the payload's `port` (no cross-profile consumption) and a 150-second TTL
  (a file left by stop/uninstall must not restart anything after a reinstall).
- The fast path stays: on macOS the same watchdog command goes to launchd first (`launchctl
  submit -l com.deepseek-ai.dsh-restart-<nonce>`), so a one-shot watchdog started by launchd
  performs the restart; if launchctl is missing, the submit fails, or the job does not register,
  it falls back to the native `detached` spawn (that is `setsid` on POSIX). When `require` is
  unavailable the launcher follows dsr's ladder: python3 (`start_new_session=True`) → perl
  (`POSIX::setsid`) → `setsid -f` → nohup last, with an explicit warning that `kill(-pgid)` can
  still take it down and the request file is the backstop. The request-file order is unchanged;
  why macOS needs this and its known limits (minimal launchd environment, resident-watchdog
  identity) are in the [troubleshooting guide](https://github.com/chenkai2/dsh-daemon/blob/main/docs/troubleshooting.md) §6.
- The restart lock stores the owner PID: when the owner is killed (the collateral-kill case),
  the next tick reclaims it immediately instead of waiting out the 120 s TTL. The request TTL is
  150 s (>= the 120 s lock TTL) and a request is only dropped once the lock is reclaimable, so
  pid reuse cannot silently lose one key press.
- The watchdog writes one judgeable line:
  `[restart] done: healthy on 127.0.0.1:<port> (gen <pid>) trigger=request-file nonce=<nonce>`
  (`[restart] failed: unhealthy ...` on failure). Grep `[restart] done:` in `dsh-daemon logs`.
- `GET /dsh-daemon/restart-status?nonce=...` (`auth: 'required'`) returns non-sensitive fields
  only (nonce/phase/at/port/gen/settledBy/error/spawn summary) for the client or scripts. `gen` is the
  `.dsh-web.started` generation anchor; the nonce stays the primary identity. `spawn.mode` records
  which path this restart actually took: `launchd:submit` (macOS, handed to launchd; may carry
  `unverified`), `resident-watchdog` (the resident watchdog's tick already consumed the request, so
  nothing was submitted), `launchd:superseded` (a newer nonce owns the record; no fallback),
  `native` / `ladder:<python3|perl|setsid|nohup>` (fallback). On a fallback, `spawn.attempted` keeps
  the launchd diagnostic that was stepped over: `launchd:failed` / `launchd:unregistered` /
  `launchd:invalid-nonce` / `launchd:no-launchctl` / `launchd:no-child-process`.
  Unlisted `native:error` / `ladder:failed` are abnormal (even the fast-path spawn failed); `spawn.pid` is logged but not stored in status.
  `unverified: true` means launchctl accepted the submit but the registration could not be
  confirmed (the probe failed), or the job registered yet no PID appeared within ~1.2s (not
  started yet, or already gone); the request file still applies the restart, and it does **not**
  trigger a fallback (two watchdogs would fight over one restart).
- **Readiness ladder (when the page reloads)**: `requested -> consumed -> healthy -> settled`.
  `healthy` only proves `/health` answered 200 - it does **not** mean the GUI is usable: `dsh
  web`'s plugin loader finishes AFTER `/health`, and on the live machine the stop->launch hop took
  3.05s while the auth token line arrived at **+20.3s**; a page that comes back in between just
  spins. The watchdog advances the SAME record to `settled` and records WHICH observation did it
  in `settledBy`:
  - `settledBy: 'token'` - `seedWebAuth()` wrote `.web-auth-url` (that token line means this
    generation's loader has settled), i.e. the GUI really is ready;
  - `settledBy: 'timeout'` - no token could be waited for (dsh below `DSH_TOKEN_AUTH_MIN`, or a
    token line that never appears), so the existing bounded auth wait (`DSH_DAEMON_AUTH_WAIT`,
    default 20s) expiring IS the settle point. That expiry is **final and never corrected
    afterwards**: the wait is the only observation window the flow has, so a slower loader leaves
    a `'timeout'` record and the page says "the plugins may still be loading" instead of
    "restart done". The trade is bounded: at worst one reload into a still-starting GUI (= the
    behaviour before this feature), never a fake failure, never a hang.
  Advancing is guarded by **nonce + generation**: a newer key press (different nonce) or a
  self-heal relaunch (different `gen`) is never rewritten by a stale flow. The phase is
  **monotonic** within one nonce (`requested < consumed < healthy < settled`), and `settled` /
  `failed` / `skipped` are **absorbing**: an older observation is dropped instead of overwriting a
  terminal state (`failed`/`skipped` are never laundered into success by a late `spawn` result),
  and the fast path's `spawn` result is a **phase-less diagnostic merge** that may attach to any
  rung - including a terminal one - but never moves it.
- **Degrade rule**: seeing only `healthy`, the client and the control page show "restart done,
  waiting for the plugins to settle..." and keep polling; with no `settled` within 60s they reload
  anyway and say so ("no readiness signal after 60s") - never hang, never claim completion.
  `failed` / `skipped` / 409 (superseded) / poll timeout behave exactly as before, and an old
  watchdog that writes no status at all (`fallback:false`) keeps its "outcome unknown +
  `dsh_daemon_reinstall`" message instead of waiting for a `settled` that will never come.
- **`healthy` counts as in flight**: the readiness gate parks the record on `healthy` for up to
  the bounded auth wait (~20s), so the route's in-progress guard covers it too (`409` + remaining
  time). Otherwise a second external request in that window is accepted: at >=15s it really
  restarts again and kills a GUI that is seconds from being ready, and at <15s it writes `skipped`
  while the first caller only sees a nonce mismatch - so NEITHER page reloads. `settled` is
  finished and never blocks the next press.
- Status writes are tmp+rename atomic (a reader never sees half a JSON document) and the
  read-modify-write is serialized by a **short lock** `.daemon-restart.status.lock`
  (`<epoch-ms>:<pid>:<rand>`; the critical section is two file operations, a dead owner or a 5 s
  old lock is reclaimed at once, release is ownership-checked so a holder that lost its lease never
  deletes the new owner's lock, and a writer that cannot take it simply skips the update - status is
  diagnostic and never blocks a restart). The cost is known and bounded: the wait is synchronous, so
  a contended caller blocks its event loop for at most 200 ms. The plugin and the watchdog are two
  processes and both use that lock plus the same monotonic merge, so "read the old record, someone
  advances it, write the old phase back" can no longer happen.
- A deployment **without `node:fs`** (dynamic sandbox) cannot lock at all, so the fast path's `spawn`
  diagnostic goes to a sidecar `.daemon-restart.spawn` (`{nonce, at, spawn}`) and that branch
  **never touches** the status record - it is structurally incapable of regressing the phase. The
  status route joins the sidecar back in only when its nonce matches the current record.
- **No record, no restart**: if the `requested` write is dropped (lock timeout, unwritable state dir)
  the route answers `503 {action:'retry'}` and writes **no** request file and spawns **nothing**
  (`dsh_daemon_restart` returns an explicit failure line). Otherwise the caller would hold a nonce
  the server never knew and the page would sit on "another restart took over" forever.
  Nonces are restricted to `[A-Za-z0-9_-]{1,64}` and invalid ones are dropped with a log line.
- There is ONE nonce source: the route writes it into status(requested), the request file and the
  fast path's `--nonce=`, and consumed/healthy/settled/failed reuse it, so one click cannot restart twice.
- A nonce mismatch returns `409 {phase:'mismatch', superseded}`: with `superseded:true` (the record
  really holds a newer nonce) the client/page shows "another restart took over" as a terminal state
  instead of retrying until timeout. With `superseded:false` the record holds **no newer nonce than
  the caller's** (its `requested` write never landed), so the outcome is unknown and the page
  degrades with a reload instead of dead-ending on "superseded" without ever refreshing.
- **`skipped` is reported honestly**: when `MIN_RESTART_GAP_MS` (15 s) skips the launch,
  status says `skipped`, not `healthy`; the client/page shows "the running process started
  less than 15 seconds ago, so nothing was restarted (already current)".
- **Dead watchdog**: `restartTarget()` verifies the process behind `.dsh-watchdog.pid`; if it is
  not alive the route returns `409 + dsh_daemon_start` (or `dsh_daemon_reinstall`) instead of a
  202 that would make the caller wait out the whole poll window.
- **Old-watchdog degradation**: if the generated script predates the protocol, the 202 carries
  `fallback:false` and points at `dsh_daemon_reinstall`; the fast path still restarts, but there
  is no backstop and no outcome record (the client says "outcome unknown" instead of faking success).
- **Known limitation**: the state directory is `$DSH_HOME/daemon` (not per profile). Profiles
  sharing one `DSH_HOME` rely on the request payload's `port`; two profiles on the same port can
  still interfere.
- **Known limitation (the consume-then-act trade-off)**: killed after the claim but before
  `restartBody()`, the request is already consumed, the web stays healthy and status remains
  `consumed`; the client reports the timeout honestly. That is the deliberate "at most one lost
  key press, never a fake success" trade.
- **Known limitation (install-shape residue)**: the consumer itself may be a `nohup` child
  (after Linux `systemctl enable`, or the macOS launchctl fallback), where `kill(-pgid)` can
  still take it down mid-restart and no supervisor catches it — the web may stay stopped. This
  is a pre-existing install-shape risk, not fixed by this PR.

#### Routes and threat model

- `POST /dsh-daemon/restart`, `GET /dsh-daemon/ui` and `GET /dsh-daemon/restart-status` all declare **`auth: 'required'`**:
  only an authenticated GUI session carrying the DSH session cookie may call them (unlike the
  cookie-less `/health` probe).
- The restart route additionally performs a **strict same-origin comparison**: when `Origin`
  is present it must equal this request's own `Host` (http/https, host/port compared
  verbatim), otherwise `403`. It deliberately does **not** copy
  `/dsh-daemon/command`'s "reject any Origin" guard — **browsers send `Origin` on same-origin
  POSTs too**, so that guard would 403 the button itself.
- A request with no `Origin` is allowed for one reason only: `auth: 'required'` still demands
  the session cookie, and a browser cannot omit `Origin` from a cross-site POST.
- The trigger is exactly the CLI's: `node <watchdog.js> --restart` (on macOS submitted to launchd
  first, with a detached spawn only as fallback; the watchdog owns the restart lock, pid/port
  bookkeeping and the health wait). Nothing here
  signals dsh web directly — that would kill the process before the response flushes.
- Missing `watchdog.js` → `409` + `dsh_daemon_install`; paused monitoring (`.daemon-stopped`)
  → `409` + `dsh_daemon_start`; neither path spawns anything.
- The control page escapes every interpolated value and sends CSP/nosniff headers; its script
  only calls the same-origin `/dsh-daemon/activity`, `/dsh-daemon/restart` and
  `/dsh-daemon/restart-status`.

> Requires dsh's `webServer.register` (0.1.x / 0.2.x). On builds older than
> `dsh-v0.2.2-rc.3` (no `WebAuthPolicy`) the `auth` declaration is ignored, leaving the strict
> same-origin comparison as the only guard — the same trust model `/dsh-daemon/command` already
> has (a process that can reach the loopback port can run `dsh-daemon restart` anyway). The
> client row only appears on dsh builds that support `dsh.client`.

### State files (`$DSH_HOME/daemon/`, `$DSH_HOME` defaults to `~/.dsh`)

```
daemon/
├── watchdog.js            # generated watchdog script (standalone, no deps)
├── .daemon-installed      # install timestamp marker
├── .daemon-port           # supervised port
├── .daemon-stopped        # pause flag: watchdog will not restart the server
├── .daemon-restart.lock   # restart-in-progress marker `<epoch-ms>:<pid>` (TTL 120 s; dead owner reclaimed at once)
├── .daemon-restart.request   # restart request from the Web UI/tool {nonce, port, at} (150 s TTL; atomically consumed by the next tick)
├── .daemon-restart.status.lock   # short-lived read-modify-write lock `<epoch-ms>:<pid>:<rand>` (TTL 5 s; dead owner reclaimed at once; a holder that lost its lease never deletes the new owner's lock)
├── .daemon-restart.spawn     # spawn diagnostic sidecar used ONLY where node:fs is unavailable {nonce, at, spawn}
├── .daemon-restart.status    # nonce-scoped restart outcome {nonce, phase, at, port, gen, error?, spawn?}; phase is monotonic, settled/failed/skipped are absorbing
├── .daemon-restart.request.consuming.<nonce>.<ts>  # claimed request (deleted after consumption; stale leftovers cleaned after 120 s)
├── .dsh-watchdog.pid      # watchdog PID
├── .dsh-web.pid           # daemon-managed web server PID
├── .daemon-update.lock    # update-in-progress lock (concurrency guard)
├── .daemon-update-pending # downloaded update awaiting a restart to activate
├── .daemon-update-check.json  # last update check result (status display)
├── dsh-watchdog.vbs       # Windows: hidden wscript launcher
├── dsh-watchdog-task.xml  # Windows: Task Scheduler XML (UTF-16LE)
└── logs/
    ├── watchdog.log       # watchdog log (5 MB × 3 rotation)
    └── dsh-web.log        # web server stdout/stderr when launched by the watchdog
```

---

## Auto-update

The watchdog checks the npm registry **at startup and every 6 h** and updates
`@chenkai114/dsh-daemon` in the profile directory with pnpm:

- **Version policy**: same-major versions (0.1.3 → 0.1.4, 0.2.x → 0.2.y) update
  automatically; a major change (0.x → 1.x, 1.x → 2.x, …) is only reported and
  requires the manual `dsh_daemon_update` tool.
- **dsh compatibility gate**: beyond the daemon's own version, the new release
  must declare a `dsh.requires.dsh` range that the installed dsh satisfies.
  Unsatisfied, undeclared, or unreadable local dsh version ⇒ report only, never
  auto-install (`dsh-daemon update --apply` forces it).
- **Update modes** (`DSH_DAEMON_UPDATE_MODE`):
  - `restart` (default): after downloading, the watchdog polls the plugin's
    `/dsh-daemon/activity` endpoint (agent turns + background jobs) every 30 s
    and restarts `dsh web` only after it has been idle for the quiet window —
    an in-progress conversation or job defers the restart until it finishes.
    If the endpoint is unreachable (plugin not mounted), the restart still
    happens after `DSH_DAEMON_DEFER_MAX`. Fully unattended.
  - `download`: the new package is installed in the profile and a
    pending marker is written; the update activates on the next natural
    `dsh web` restart. No session is ever interrupted — the user decides when
    the update takes effect.
- **Failure safety**: registry unreachable, pnpm failure, or a version
  mismatch after update only writes a log line and the check state; the old
  package stays installed (pnpm's store keeps it, so
  `dsh plugin --profile web add @chenkai114/dsh-daemon@<old>` rolls back).

Configuration is captured at `dsh_daemon_install`/`reinstall` time and embedded
into the generated watchdog script:

| Env var | Default | Meaning |
| --- | --- | --- |
| `DSH_DAEMON_AUTO_UPDATE` | `1` | `0` disables the checks |
| `DSH_DAEMON_UPDATE_INTERVAL` | `6h` | check interval (`ms`/`s`/`m`/`h`/`d`) |
| `DSH_DAEMON_UPDATE_MODE` | `restart` | `restart` or `download`; written to `config.json` at install/reinstall, and the upgrade regenerate no longer reverts it (v0.1.36) |
| `DSH_DAEMON_QUIET_WINDOW` | `5m` | idle time required before a restart-mode restart |
| `DSH_DAEMON_DEFER_MAX` | `15m` | max wait for the activity endpoint before restarting anyway |
| `DSH_DAEMON_NPM_REGISTRY` | `https://registry.npmjs.org` | registry used for checks and pnpm update |
| `DSH_DAEMON_PROFILE` | `web` | profile directory holding the plugin |
| `DSH_DAEMON_HEALTH_INTERVAL` | `10s` | health-check interval of the watchdog loop (`ms`/`s`/`m`; 3 failures outside the startup grace trigger a restart — about 30 s on the default tick) |
| `DSH_DAEMON_STARTUP_GRACE` | `5m` | startup grace for `dsh web` (`ms`/`s`/`m`): health misses inside it never count towards a restart and never kill the process. Keep the default for a large plugin set or a slow cold boot; lower it (e.g. `90s`) if you know your `dsh web` is up in seconds and you want a genuinely hung boot detected sooner |
| `DSH_DAEMON_OPEN_BROWSER` | `1` | when `0`, never auto-open the browser even when a new-dsh launch token is detected (the URL is still written to `~/.dsh/daemon/.web-auth-url` and the watchdog log for manual access) |
| `DSH_DAEMON_CLI_DIR` | node bin dir | directory for the generated `dsh-daemon` CLI (tests/sandboxed installs point it at a temp dir to avoid polluting the real PATH) |
| `DSH_DAEMON_NO_SYSTEM` | unset | when `1`, skips system-level registration (launchd/schtasks/systemd) — test/sandboxed installs never touch the host's services; the watchdog is still started directly |
| `DSH_DAEMON_TRUSTED_HOST` | unset | Reverse-proxy deployments: the host (comma-separated list) is captured at install/reinstall time and embedded into the generated watchdog so `dsh web` is launched with `--trusted-host`; without it dsh's `/api` trust fence answers 403 for the public Host. It is embedded because the plugin's own nohup-started watchdog never sees the plist/unit environment |
| `DSH_DAEMON_ALLOW_EPHEMERAL_HOME` | unset | `1` allows registering against a temporary `DSH_HOME` (`/tmp`, `/var/folders`); by default the canonical `~/.dsh` is used instead, so cleaning a temp dir can no longer leave the LaunchAgent/systemd registration permanently broken (test runs with `DSH_DAEMON_NO_SYSTEM=1` are never redirected) |
| `DSH_DAEMON_TRUSTED_HOST` | unset | comma-separated `--trusted-host` list (e.g. `dsh.example.com,192.168.5.5:8080`). When dsh web is reached through a reverse proxy (nginx) the Host header is the public hostname and the /api browser-trust fence would reject it with 403 — set this to make dsh web trust those Hosts |
| `DSH_DAEMON_DSH_BIN` | auto-detected | dsh CLI entry (`.../@deepseek-ai/dsh/lib/bin.js` or the `dsh` on PATH). Since v0.1.36 an override in the install command **body** also applies (a GUI-launched web process cannot change its own env), and auto-detection gained the running dsh, `~/.local/bin`, `~/.local/lib`, `dirname(execPath)/../lib` and more fallbacks |

> The auto-update logic lives in the generated `watchdog.js`; after upgrading
> to a version with new update logic, run `dsh_daemon_reinstall` once to
> regenerate it.
>
> **Settings persistence and pnpm (v0.1.36)**: the resolved install settings are
> written to `~/.dsh/daemon/config.json` and merged as "explicit request override (key present, even empty) >
> process env > `config.json` > default". `DSH_DAEMON_NO_SYSTEM`,
> `ALLOW_EPHEMERAL_HOME`, `CLI_DIR`, `AUTOREGEN`, `TEST_HOOK` and `AUTH_WAIT`
> are operational switches and are **never** persisted. To reset a persisted
> setting, pass it explicitly empty (e.g. `DSH_DAEMON_TRUSTED_HOST= dsh-daemon reinstall`); omitting it keeps
> inheriting.
> `config.json` may contain registry credentials; on POSIX it is always written `0600` (the atomic replace keeps
> that mode).
> pnpm is resolved to an
> absolute path at install time (`corepack pnpm` as the last fallback) and the
> service PATH is written into the plist/unit; when nothing exists, one
> `no-package-manager` record is written instead of a `pnpm ENOENT` + version
> mismatch every 6h. **No `npm install` fallback**: it would change
> profile/lockfile semantics.

---

## Troubleshooting

Start by locating **which layer broke** (host plugin / client half / service registration), then follow the
symptom-first guide. Full instructions live in **[docs/troubleshooting.md](https://github.com/chenkai2/dsh-daemon/blob/main/docs/troubleshooting.md)** (Chinese).

```bash
dsh-daemon status                                                 # version / watchdog / health
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3080/dsh-daemon/ui   # 401/200 = route exists, 404 = not registered
```

Quick index:

| Symptom | Section |
|---|---|
| No "Restart DSH web" row in Settings | §1 (older dsh has a different settings slot; upgrade without restart; the one known "no row" case) |
| `status` shows stale `Local / Latest` | §2 (those lines come from a cached check record) |
| `another update is in progress` with nothing running | §3 (stale update lock; self-healing since 0.1.40) |
| Windows `update --apply` opens `pnpm.ps1` in Notepad | §4 (`.ps1` + `shell:true`; fixed in 0.1.40) |
| `Watchdog: not yet started` | §5 (`dsh-daemon reinstall`) |
| Windows: `Web auth URL` stays `not captured yet` (no `?token=` link) | §9 (`Start-Process -RedirectStandardOutput` pumps a pipe that dies with the wrapper; on ≤0.1.42 run `dsh web` once by hand to get the token) |

## Verification

All of the following were verified end-to-end against the real plugin code:

- install → `plutil -lint` OK, `launchctl list` shows the agent, watchdog logs `watchdog started (PID …, port 3080)` / `web server already healthy on port 3080`;
- on an empty port the watchdog launches a real `dsh web --port <port>` at startup (health OK on the new port);
- self-heal: after `SIGKILL` of the managed server → `health check failed (1/3 → 2/3 → 3/3)` → `failure threshold reached, restarting web server` → new process serves 200;
- startup grace (`node test/startup-grace.test.js`, real generated watchdog + fake `dsh`): a boot that only serves /health after 8 s is only logged as "still starting" inside a 20 s grace (no restart, no kill); once a 2 s grace expires the previous process is stopped with SIGTERM before a relaunch, and every relaunch follows such a stop (port released first);
- diagnosable failed starts (`node test/logs-command.test.js`, real generated watchdog + a fake `dsh` that dies instantly): the default tick is baked as `INTERVAL_MS = 10000`; a failed `--start` prints `Details: dsh-daemon logs -n 100`; `dsh-daemon logs` / `--logs` / `dsh_daemon_logs` all show the dsh web crash output and the watchdog decisions;
- launchd `KeepAlive`: `SIGKILL` of the watchdog → launchd restarts it within ~11 s;
- single-instance guard: running `watchdog.js` a second time exits immediately;
- `stop` writes the pause flag and kills only the daemon-managed server; `start` clears it; `uninstall` removes launchd registration, plist, state files and frees the port; `status` reflects every state.

### Local test

```bash
node test/harness.js dsh_daemon_status          # static package mode
DYNAMIC=1 node test/harness.js dsh_daemon_status # dynamic sandbox mode
node test/startup-grace.test.js                 # startup grace: slow boot survives, grace expiry restarts, graceful stop
node test/restart-loop.test.js                  # adoption of an unmanaged listener + slow /health is tolerated
node test/update-gate.test.js                   # dsh compatibility range gate + classified check failures
node test/logs-command.test.js                  # 10s tick default + dsh-daemon logs / failure-path details pointer
node test/dsh-discovery-fallback.test.js        # user-prefix dsh fallbacks + request-body override
node test/node-path-stability.test.js           # Homebrew Cellar node → stable symlink / CLI target
node test/pnpm-resolution.test.js               # pnpm/corepack resolution + PATH + no-package-manager
node test/config-persistence.test.js            # config.json precedence / upgrade regenerate / switches excluded
node test/stop-marker.test.js                   # stop marker survives reinstall; start/uninstall clear it
node test/registration-drift-linux.test.js      # Linux ExecStart node-gone drift + spaced paths + PATH advisory
node test/restart-entry.test.js                 # #11: restart route (202/403/409, no spawn) + control page + client closure factory
# pluginless-health: five observation windows, one file per window (label -> scenario;
# the shared fixture lives in test/lib/pluginless-harness.js)
node test/pluginless-health-giveup-404.test.js         # G+K+L: /health 404 with a live core stops restarting (state file, both verdicts, live PID, a fresh watchdog leaves it alone)
node test/pluginless-health-503-restarts.test.js       # H: /health 503 is a real fault => restarts as before (>=2 in one window), never pluginless
node test/pluginless-health-dead-core.test.js          # I: the port is held by a non-dsh process (manifest 404 + / 404) => must still restart, never pluginless
node test/pluginless-health-404-not-pluginless.test.js # J: manifest 404 but / answers 401 => the deliberately accepted-wide rule: exactly one start and the state file is written
node test/pluginless-health-401-not-pluginless.test.js # M: /health 401 (auth fence) => gives up, records code=401, both verdicts agree
```

The harness runs the real plugin code with real bash/fs and invokes the tool
for real.

### Running the tests (`test/run-suite.js`)

```bash
npm test                                      # full: harness first, then every test/*.test.js
npm run test:ci                               # CI / publish gate: skips startup-grace, restart-loop, update-gate, harness
node test/run-suite.js --list                 # print the plan, run nothing (both modes)
node test/run-suite.js --ci --only web-auth   # only files whose path contains that string
node test/run-suite.js --timeout 600000       # one timeout for every file (overrides the budgets below)
node test/run-suite.js --budget web-auth=90000   # one-off budget for a single file (repeatable)
node test/run-suite.js --slowest 5            # summary lists N slowest files (default 3, 0 = off)
```

**Why not an `&&` chain.** `test` / `test:ci` used to be two long
`node a.test.js && node b.test.js && …` commands. `&&` stops at the **first**
failing (or flaky) file, so every later file silently never ran — the log looked
like a full run while a PR's own new tests had not executed at all (that happened
in this repo's review rounds: one `web-auth-refresh` flake meant `restart-entry`,
`health-route-auth` and `pluginless-health` never ran). `.github/workflows/publish.yml`
runs exactly that command, so one flake became one red release.

`test/run-suite.js` gives each file **its own child process**, prints a per-file
`PASS` / `FAIL (exit N)` / `TIMEOUT` banner, **keeps going after a failure**, and
ends with a (file, duration, result) summary that exits non-zero if anything
failed. A timeout kills the whole process **group**, so a watchdog / `dsh web`
the test spawned is not left behind.

### Running tests in parallel: `--jobs N`

`npm run test:ci` is serial by default (`--jobs 1`). With `--jobs N` up to N files run at once,
**one child process per file**:

```bash
npm run test:ci -- --jobs 3
node test/run-suite.js --jobs 3 --only pluginless-health-   # one family only
```

- **Child processes only**: the sandbox (`HOME` / `DSH_HOME` / `PATH` / `FAKE_WEB_MARKER`) is wired
  through `process.env`, and `createSandbox()` in `test/lib/pluginless-harness.js` guards against a
  second sandbox per process. Do **not** switch to `worker_threads` or in-process multi-file loading:
  the environment would be overwritten and the `starts()` / `opens()` counters would cross-contaminate.
- No interleaving: each child's stdout/stderr is buffered and printed as one block when the file
  finishes, so `=== PASS/FAIL/TIMEOUT` banners and `[FAIL]` lines stay contiguous. The summary,
  `RESULT:` and `slowest N` are identical to a serial run.
- **Anchor waits scale with concurrency**: `ANCHOR_WAIT_MS` (45s) is multiplied by `min(jobs, 3)`
  (cap 135s) when `--jobs > 1`, and the failure text says it was scaled — otherwise a missed anchor
  on a loaded box would masquerade as a normal assertion failure.
- `--timeout` / `--budget` are still refused under `CI`/`GITHUB_ACTIONS` (they would weaken the
  publish gate); `--jobs` is allowed — CI is exactly where it is used.

**Acceptance gate (measured 2026-12-02)**

Pass criteria (the **definition** agreed with the user): (1) every run green, no TIMEOUT;
(2) **critical-path files** (single file >= 10s, i.e. the ones that determine wall time) <= **1.20x**
their serial duration; (3) pick the largest passing N.
Inflation on short files (1-2s baseline) is **not** part of the verdict: it is process-start jitter,
costs <= 2s in absolute terms and is never on the critical path. **The all-files worst case is
published too**, so the numbers are not cherry-picked.

Local (8 vCPU macOS, load ~9, serial baseline 9m31s):

| Level | Runs | All green | Median wall | Critical-path max | All-files worst |
|---|---|---|---|---|---|
| `--jobs 2` | 5 | 5 | 5m16s | 1.01x | 1.18x (`home-env-preference` **1s->1s**) |
| **`--jobs 3`** | **10** | **10** | **3m41s** | **1.05x** | **2.00x** (`restart-entry` **2s->4s**) |
| `--jobs 5` | 3 | 2 | 2m32s | 1.10x | -- (fixture ordering; fixed, not re-measured) |

Real CI (`ubuntu-latest`, 2 vCPU, `workflow_dispatch -f dry_run=true`):

```
26 passed, 0 failed, 0 timed out  (total 3m26s)
slowest 3: pluginless-health-giveup-404 1m56s, restart-request 1m23s, pluginless-health-401-not-pluginless 1m01s
```

So the 2-vCPU runner shows no inflation either (it is even faster than the local box); `publish.yml`
uses `--jobs 3`. If CI later shows a critical-path file > 1.20x or approaching the timeout, drop to
`--jobs 2` (5m16s, still 1.8x), then back to serial.

**Timeouts are per-file budgets, not one global 15-minute cap.** The slowest
files are the five `pluginless-health` observation windows (measured 2026-12-01,
one file at a time; they used to be ONE 5m57s file, so splitting them by window
leaves the total unchanged while a TIMEOUT now names **which window** hung):

```

test/pluginless-health-giveup-404.test.js          1m58s   <- G + K + L (K and L each wait out the 15s restart gap)
test/pluginless-health-503-restarts.test.js        1m02s
test/pluginless-health-dead-core.test.js           1m02s
test/pluginless-health-404-not-pluginless.test.js  1m02s
test/pluginless-health-401-not-pluginless.test.js  1m02s
test/web-auth-refresh.test.js                      1m07s
test/restart-request.test.js                         47s    (up to 1m24s when the box is loaded)
the other 19 files                                  < 3s
```

A single cap is wrong in both directions: tight enough for a loaded machine means
these windows cross it and a TIMEOUT reads like a broken test; loose enough for
them (25 min) means a genuinely hung 3-second file takes 25 minutes to be
reported. So the runner carries a `PER_FILE_TIMEOUT_MS` table that gives **only**
the genuinely slow files their own budget (each entry with a one-line reason);
everything else keeps the 15-minute `DEFAULT_TIMEOUT_MS`. Every window also holds
one fixed minute of observation (`OBSERVE_MS`), so ~1m is their floor; a budget
is ~4x the measured time, the same ratio the old single `pluginless-health` entry
used (5m57s -> 25m).

Precedence, highest first:

1. `--timeout` on the command line — overrides **everything** (the "this box is
   slow today" switch);
2. `--budget <file-stem>=<ms>` — a one-off budget for one file, repeatable;
3. the `PER_FILE_TIMEOUT_MS` table (today the five `pluginless-health-*`
   windows: `giveup-404` 8 min, the other four 5 min each, all ~4x their
   measured time);
4. the 15-minute default.

Those two escape hatches are **local only**: when `CI` / `GITHUB_ACTIONS` is set,
`--timeout` and `--budget` both exit 2 and the message points at
`PER_FILE_TIMEOUT_MS` (the publish gate must run declared budgets, not a flag a
commit can quietly widen — same precedent as `prepublishOnly` gating on
`GITHUB_ACTIONS`). Given both, `--timeout` wins and the runner says so instead of
silently dropping `--budget`; a `--budget` naming a file this run will not
execute (a typo, or one dropped by `--only` / the mode) is exit 2 — including
under `--list`, because a budget printed but not in force is the hard bug to
find.

**A `TIMEOUT` is not a `FAIL`.** The per-file banner prints
`=== TIMEOUT  test/pluginless-health-giveup-404.test.js  [08m03s]   # killed at its 8m00s budget (per-file)`,
`TIMEOUT` is a value of the existing `result` column (side by side with, but
distinct from, `FAIL`), and a separate block below the table says how long the
file ran before SIGTERM and which budget it hit — it is **not** listed under
`failing files` (that line only lists real failures). The exit code is still
non-zero, and the counts line is followed by a whole-run verdict
(`RESULT: OK — 21 passed` / `RESULT: NOT GREEN — 1 timed out (see below)`),
because `0 failed, 1 timed out` is easy to scan as green. The summary also prints
the N slowest files (`--slowest`, default 3, `0` disables it): a new name at the
top of that list is the signal that a budget is stale. Any file that used **more
than 60%** of its budget reports itself in the summary
(`used 85% of its 25m00s budget (per-file)`) — the last warning for someone who
reads only the log. The table itself is self-checked: a non-positive value
(e.g. `0`) is exit 2, and a key with no matching file (renamed/deleted) prints a
stderr warning and falls back to the default rather than silently not applying.

**Adding a test file needs no script edit**: drop `test/<name>.test.js` into
`test/` and it is discovered (`*.test.js`, sorted; `test/harness.js` is the
special first step in full mode). The only per-mode difference is one skip table
at the top of the runner, every entry with its reason — `--list` prints them.

**Ports are no longer hard-coded.** `pickPort(preferred)` in `test/lib/port.js`
uses the old number when it is free and otherwise asks the kernel for an
ephemeral port before handing it to the test's child process. Two suites can
therefore run on one machine **without colliding** — which makes the external
global lock an optional "do not fight over CPU" courtesy instead of a
correctness requirement.

The runner is covered too (`test/runner-self.test.js`, part of both modes): it
builds throw-away pass/fail/crash/hang fixtures and asserts that later files
still run, that the counts and exit code are right, that a hang is reported as
`TIMEOUT` (never `FAIL`) and the run continues, and that `--list` runs nothing.
It also drives millisecond budgets to pin "a file over its own budget times out
while the others are untouched", "`--timeout` beats the per-file budget" and
"the slow tail is ordered by measured time and leaves the fast files out", plus
the three things that must never be silently ignored (a mistyped `--budget` under
`--list`, a `--budget` for a file this run does not execute, and both escape
hatches refused under CI), the >60% budget self-report, and the two table guards
(run a temporary copy with a `0` budget or a fake key and assert the exit code /
warning really fire).
### v0.1.44 — the launcher anchors the hidden console (fixes the 0.1.43 Windows regression)

**Field report** (Windows, 0.1.43): `status` showed `Web server: ❌ unhealthy … (nothing listening)`, the watchdog relaunched every 20s and every time
logged `dsh web is gone before printing its auth token line`; `dsh-daemon start` reported `❌ dsh web exited during startup — last log lines:`
(followed by nothing); a manual `dsh web` from a terminal ran fine and printed its token.

**Root cause**: the 0.1.43 launcher spawned dsh web, wrote the PID, then called `child.unref(); process.exit(0)`. On Windows the hidden console belongs to
the **launcher process**; when it exited the console disappeared and the attached dsh web was terminated silently — which is why the log was completely
empty and the watchdog could only see "the process is gone". Before 0.1.43 `Start-Process` launched dsh web directly, so the console belonged to the
PowerShell layer whose lifetime happened to cover dsh web, and that coupling never showed.

1. **The launcher stays alive**: after writing the PID it remains attached until dsh web exits and then exits with it.
2. **Self-evident logging**: `[launcher] pid … starting <node> <args>` on start and `[launcher] dsh web exited (code=… signal=…)` on the way out — a silent death can no longer hide.
3. **Discriminating test**: `test/web-launcher.test.js` now asserts "the launcher must still be alive while dsh web runs", then waits for the child to exit and
   checks that the launcher follows, that the exit code is logged and that the token line reached the log. It is red against the 0.1.43 implementation
   (the old launcher exited immediately with `exit=0` while the child kept running).
4. **Upgrade note**: a new web generation is still required (`dsh-daemon restart`); the evidence is `[launcher] pid …` plus `dsh web: …?token=…` in
   `dsh-web.log`, and dsh web no longer vanishing.

### v0.1.43 — the `?token=` login link reaches Windows

**Field report** (Windows, two machines, dsh-daemon 0.1.42): the watchdog was fine and `Web server: ✅ healthy … · up 1d`, but
`Web auth URL` stayed `⏳ not captured yet`, `.web-auth-url` did not exist, and the browser could not get the `?token=` link (`/` 401).

**Root cause**: win32 launched dsh web through `Start-Process … -WindowStyle Hidden -RedirectStandardOutput <dsh-web.log>` to give it a
hidden console. PowerShell's `-RedirectStandardOutput` is an anonymous pipe it pumps itself, and the wrapper exits as soon as
`Start-Process` returns (no `-Wait`) — the read end dies with it, so every byte written afterwards is dropped. The token line is printed
only after the plugin loader settles, always after the wrapper is gone. POSIX has always appended to a real file handle, which is why
only Windows lost it; the READMEs had said from the start that Windows was never verified on a real machine.

1. **The launcher owns stdout**: `webLauncherSource()` generates `$DSH_HOME/daemon/dsh-web-launch.js` at every launch. It opens the log
   (`'a'`), passes that fd as dsh web's stdout+stderr, uses `windowsHide: false` (so the child **inherits** the launcher's hidden console
   instead of getting CREATE_NO_WINDOW), writes the PID and exits. From then on the child writes to the file directly, independent of the launcher.
2. **Both win32 launch sites** (the watchdog's `doLaunch()` and the plugin's `start`) use it; log rotation moved into node
   (`web.log → web.log.1`) and the generation anchor is 0 by construction, so nothing depends on guessing truncation via `size < base`.
3. **Three review findings fixed**: `start` now creates the profile directory, clears the previous PID and waits for the launcher's PID
   file (8s) before claiming success; `currentDshBin()` and the "entry must be JavaScript" check moved *before* rotation, so a refused
   launch no longer destroys the previous generation's log; the Start-Process wrapper's stderr is captured through a pipe into
   `watchdog.log` instead of being ignored.
4. **Observability**: `dsh-web.log` shows `dsh web: …`, plugin warnings and crash output again, and `status` can report the URL as
   `(valid while this web process runs)`.
5. **Upgrade note**: a new web generation is required (`dsh-daemon restart`, or one restart from the GUI) — the running process will
   never print its token line again.
6. **Tests**: `test/web-launcher.test.js` pins "output printed after the launcher exited still reaches the log" with a real child process
   (a pipe pump necessarily loses it), `test/version-gate.test.js` forbids `-RedirectStandardOutput` on any launch path, and
   `npm run test:ci` passes all 31 files.
7. **Known limit**: the hidden console rests on "dsh web inherits the launcher's console, which survives by refcount" — Windows semantics
   that CI and macOS cannot execute; a real machine should also confirm tool child processes do not flash console windows.

### v0.1.42 — `status` distinguishes installed from loaded

**Field report**: after `pnpm update` moved the profile package to 0.1.41 without a restart, `dsh-daemon status` printed `Version: 0.1.41` while the same output said `Web server: … (PID 7128) · up 11h 54m` — that process started before the upgrade and was still running 0.1.40. So "GUI restarts go through launchd" looked active while the GUI still took the old path. `dsh-daemon update`'s `up to date` says the same thing: the disk is current, not the running code.

1. **Runtime record**: when the web loads the plugin it writes `$DSH_HOME/daemon/.dsh-plugin-runtime.json` = `{version, pid, startedAt}`. The version is captured at module `require` time (`LOADED_VERSION`); an upgrade only rewrites the file on disk, which is exactly the side that must be shown.
2. **One rule, both surfaces**: `runtimeVersionLines(installed, runtime)` is a self-contained module-level function injected into the generated watchdog via `Function.prototype.toString()`, so the template (`dsh-daemon status`) and the plugin tool (`dsh_daemon_status`) cannot drift.
3. **Three states**: identical => the single `   Version: <v>` line (old output unchanged); different => `   Version: <new> (installed)` + `   Loaded:  <old> (web PID N, started <ISO>) — restart dsh web to apply <new>`; no record => `Loaded:  unknown …`, never a guess.
4. **Compatibility and cleanup**: plugins up to 0.1.41 write no record => `unknown` rather than a false claim; a dead pid in the record (web crashed, no restart yet) => `unknown`; in the dynamic sandbox without `require`, `LOADED_VERSION` is null => `unknown` as well; `uninstall` removes the file with the rest of the state.
5. **Docs**: a new "installed vs loaded in `status`" section in both READMEs.

### v0.1.41 — macOS GUI restarts run through launchd (no TCC identity inheritance)

**Field report** (macOS 14.5, web port 3080): after granting node access to Documents, a restart from the GUI still left the new web unable to read `~/Documents` (permission denied), while `dsh-daemon restart` from a terminal worked. Cause: `spawnWatchdogRestart()` spawned `watchdog --restart` **inside the web process**, so the watchdog (and the web it starts) are descendants of the old web; macOS attributes TCC grants to the responsible process, and `detached: true` only changes the process group.

1. **launchd first**: on darwin, `launchctl submit -l com.deepseek-ai.dsh-restart-<nonce> ... -- node watchdog.js --restart --from-request --nonce=<nonce>` with an argv array (no shell), nonce validated against `/^[A-Za-z0-9_-]{1,64}$/`, `/bin/launchctl` as fallback.
2. **Verify after submit**: submit's exit code proves nothing, so we check `launchctl list <label>` for this nonce and poll `PID` (~1.2s). Numeric status 0/113 is authoritative; a timeout/error/empty listing yields `launchd:submit` + `unverified` and does **not** fall back; two confirmed misses yield `launchd:unregistered` and fall back to native.
3. **Honest preemption states**: the request file may be consumed by the resident watchdog's 10s tick first, so status is checked before submitting — `resident-watchdog` when this request was already consumed/settled, `launchd:superseded` when a newer nonce owns the record.
4. **Fallbacks unchanged**: non-darwin, `DSH_DAEMON_NO_SYSTEM=1`, missing launchctl and failed submit keep the original native spawn → shell ladder, request file still written before spawning.
5. **Observability**: `restart-status.spawn.mode` gains `launchd:submit`, `resident-watchdog` and `launchd:superseded`; fallbacks add `spawn.attempted`, unverified adds `spawn.unverified`.
6. **Real-hardware evidence**: with the resident watchdog `SIGSTOP`ped to rule out the race, the restarted web's parent was `watchdog.js --restart --from-request --nonce=…` with PPID 1 and `spawn.mode=launchd:submit`; same binary and port, `~/Documents` OK while `~/Library/Mail` went OK → EPERM.
7. **Known limits** (documented in README and `docs/troubleshooting.md` §6): the launchd job only inherits `HOME/PATH/SHELL/TMPDIR/USER`; finished jobs leave their label behind (cleaned best-effort before the next submit); the nohup resident watchdog from `install`/`doStart` still runs with the old identity (follow-up).

### v0.1.40 — Windows update path fixed, self-healing update lock, troubleshooting manual

**Context** (Windows, dsh 0.2.2-rc.5): running `dsh-daemon update --apply` **opened `pnpm.ps1` in Notepad** and the update never
started; every later check then reported `another update is in progress` with nothing running (the only escape was deleting the lock by
hand). `status` also showed a stale `Local/Latest`, because those lines come from a cached check record that only the watchdog refreshes.

1. **Windows pnpm resolution**: `resolvePnpmBin()` used to accept whatever `where pnpm` printed — often `...\npm\pnpm.ps1`.
   Now a `.ps1` is rewritten to a sibling `pnpm.cmd` when present, otherwise recorded as a `powershell:<path>` marker; **a bare
   `.ps1` is never returned**. Baked values from <= 0.1.39 are rewritten at run time with a log line
   `[update] baked pnpm is a PowerShell script; using <...>`.
2. **Windows execution**: no more `shell:true`. `.cmd`/`.bat` go through `cmd.exe /d /s /c` with **every token quoted** (including
   paths like `C:\Program Files\...`), `.ps1` goes through `powershell.exe -NoProfile -ExecutionPolicy Bypass -File`, and native
   `.exe` runs directly. **No branch can hand a `.ps1` to the file association any more.**
3. **Self-healing update lock**: `.daemon-update.lock` holds `<pid>:<epoch-ms>`. Ladder: dead pid => reclaim immediately; unreadable
   content older than 60 minutes => reclaim; a live owner is never preempted (`status` prints `owner PID N, held Ns`); release compares
   `<pid>:<start time>` so it **never deletes someone else's lock**. Reclaim is single-winner via `rename()` (measured: 6 concurrent
   `--apply` against one stale lock => 0 overlap, exactly 1 winner). **Exception**: a reused PID keeps the lock `locked`; deleting it by
   hand remains the last resort (documented, not over-claimed).
4. **pnpm total timeout**: 30 minutes by default (`DSH_DAEMON_PNPM_TIMEOUT_MS`). On timeout it kills the process tree (POSIX group /
   Windows `taskkill /T /F`), records `error` with a reason, and releases the lock — failures are no longer expressed by leaving a lock.
5. **Troubleshooting manual**: new [`docs/troubleshooting.md`](docs/troubleshooting.md), organised by symptom and by layer
   (host / client / registration), with the diagnostic bundle to attach to an issue.

**Upgrade action**: `dsh_daemon_reinstall` is not required (no plist/unit/CLI path change). Still recommended after upgrading: run
`dsh-daemon reinstall` (rewrites registration and starts the watchdog) then `dsh-daemon update` (check only, never runs pnpm). From this
version on, `update --apply` works on Windows; before it, upgrade with `dsh plugin --profile <p> add @chenkai114/dsh-daemon@<version>`.
### v0.1.39 — the restart row reaches older dsh (0.2.2 and earlier)

**Context**: the settings row only showed up on dsh `>= 0.2.3-alpha.3`, because it registers into the grouped slot
`settings.general.group.updates.item`, which that release introduced; `0.2.2` and earlier only have the flat
`settings.general.item`. `ctx.slots.inject` does **not** throw for a slot that does not exist (it simply never
fires), so older dsh showed **no row and no error at all**.

1. **Slot chosen by version**: `lib/index.js` gains `DSH_GROUPED_SETTINGS_MIN = '0.2.3-alpha.3'` and
   `dshGroupedSettingsSlotSupported()` (reusing `versionGte`, prerelease-aware). The version is read from
   `process.argv[1]` walking up to `@deepseek-ai/dsh/package.json` (shim fallback only when that fails),
   resolved **once per plugin instance** and pre-warmed in `apply()` — never spawned per request.
2. **Three-state client**: probes `GET /dsh-daemon/client-info` (3 s cap, same-origin, `no-store`); only
   `groupedSettingsSlot === true` uses the grouped slot; **non-2xx / timeout / bad JSON / no fetch all fall back
   to the flat list**. Exactly **one** slot is injected: the `mountedSlot` latch is set synchronously,
   `ctx.effect` cancels a pending inject on disposal, and dsh's own duplicate-id throw is the last line of defence
   => **never two rows**.
3. **Unknown version => flat list**: the flat slot exists and renders in both `0.2.2` and `0.3.0`, so "cannot tell"
   still yields a visible row (possibly in the un-grouped list) instead of none.
4. **The version is not echoed back**: `client-info` returns only `{ ok, groupedSettingsSlot }` — the client needs a
   boolean, and the version would just be extra fingerprinting surface.
5. **Latent timing assertion fixed**: `req2` in `test/restart-request.test.js` demanded `phase === 'settled'`
   **synchronously** after `done: healthy`, but `settled` is written later, after the auth wait. It passed serially
   only because the fake web answers the token instantly, and went red under `--jobs 3` (0.1.38 fixed its sibling
   `held1`; this one came from an earlier commit). Same split as `held1`: the core invariant stays synchronous,
   only the phase gets a bounded wait; the correct call sites now share one `awaitSettled` helper.

**Upgrade action**: `dsh_daemon_reinstall` is **not** needed (no plist/unit/CLI change). To see the row, **restart
dsh web once** so the client half loads. `http://127.0.0.1:3080/dsh-daemon/ui` works on every version regardless.

**Known residual risk**: upgrading dsh **without restarting**, combined with a plugin hot reload, can read the new
on-disk version while running in the old process and pick a slot that process does not have => **no row on that
page**; a restart restores it. `/dsh-daemon/ui` is unaffected.
### v0.1.38 — faster release suite (test infra and pipeline only, no runtime change)

**Context**: after 0.1.36 the suite grew from 12 files to 26 steps, with `pluginless-health` alone taking **5m57s**
(69%), so the publish job ran ~9.5 minutes. That one file also bundled **5 independent observation windows**, so a
failure only said "the big file is red". Two **pre-existing** timing-fragile assertions were found along the way:
`restart-request` demanded `phase === 'settled'` **immediately** after `done: healthy` (but `settled` is written later,
after the auth wait), and the slowest-N fixtures (500ms vs 250ms) could reorder under load.

1. **Split by observation window**: `pluginless-health` -> 5 files (`giveup-404` holds G+K+L, `503-restarts`,
   `dead-core`, `404-not-pluginless`, `401-not-pluginless`), with the assertion set **unchanged** (49 checks plus one
   anti-vacuity assertion added while reworking).
2. **`--jobs N`**: one child process per file (the sandbox is wired via `process.env`; `worker_threads` or in-process
   multi-file loading is forbidden), output buffered per file so blocks never interleave; `--timeout`/`--budget` stay
   refused under CI, `--jobs` is allowed.
3. **Anchor waits scale with concurrency**: `ANCHOR_WAIT_MS` 45s becomes `45s x min(jobs,3)` (cap 135s) when
   `--jobs > 1`, and the failure text says it was scaled.
4. **Gate** (all green + critical-path files <= 1.20x + no TIMEOUT, largest passing N): N=3 gives **10/10 green,
   3m41s** locally with **1.05x** critical-path inflation (all-files worst 2.00x: a 2s file becoming 4s, i.e. 2s
   absolute), and **3m26s** on the real 2-vCPU CI runner.
5. **`publish.yml`**: `npm run test:ci -- --jobs 3`, `timeout-minutes` 30 -> **20**.

**Upgrade action**: **none**. This release does not touch `lib/`, the plist/unit or the CLI behaviour, so
`dsh_daemon_reinstall` is not needed. If you only use the daemon, you can skip this version.
### v0.1.37 — the restart status never regresses + per-file suite budgets

**Context**: the web restart entry shipped in 0.1.36 exposed a lie in the opposite direction. The status
file's read-modify-write had no lock: after the watchdog (a different process) advanced the record to
`consumed`/`healthy`, the spawn result merged its **stale snapshot** back and pushed the phase
**back to `requested`** ⇒ the page never saw `settled` and reported a timeout for a restart that had
**succeeded**. Review also found: in deployments without `node:fs` that branch was actually unlocked (the
comment's "no second process writes this file" does not hold on a real filesystem); the lock was unlinked
unconditionally in `finally`, so a holder that timed out deleted the **new** holder's lock; and when the
status could not be written the route still answered `202`, after which the client misread "my record was
never written" as "someone else took over" and never reloaded. On the suite side the opposite extreme: one
global 15-minute cap for every file — on a loaded box it reports "slow" as "failed", and a hung 3-second
file still burns 15 minutes before surfacing.

1. **Monotonic phases**: every write goes through `updateRestartStatus()`, which re-reads inside the lock
   and merges; forward-only `requested < consumed < healthy < settled`, with `settled`/`failed`/`skipped`
   absorbing (a failure is never laundered into success); a different nonce replaces wholesale.
   `recordSpawnResult` only sends a phase-less `{spawn}` patch, so it **cannot** move the phase.
2. **Short cross-process lock** `.daemon-restart.status.lock` (`<ms>:<pid>:<rand>`, `wx`, dead-owner/TTL
   reclaim, bounded spin) shared by the generated watchdog and the plugin; a lock is only removed after
   comparing the token, so **a stalled holder never deletes someone else's lock**.
3. **Sidecar for no-FS deployments**: the spawn diagnostic goes to `.daemon-restart.spawn` and the status
   file stays **byte-for-byte unchanged** (that branch therefore cannot regress by construction).
4. **No more fake `202`**: when the status cannot be written the route answers `503 {action:'retry'}` and
   arms nothing; `409` now carries `superseded` (derived from the nonce timestamp) and the client treats
   `superseded:false` as "outcome unknown → degraded reload".
5. **Per-file suite budgets**: `PER_FILE_TIMEOUT_MS` gives `pluginless-health` 25 minutes (measured
   5m57s, 4x headroom) and keeps 15 for the rest; `TIMEOUT` is separated from `FAIL` in banners, counts and
   the summary and is **not** listed under `failing files` (exit code stays non-zero); the summary gains a
   `RESULT:` verdict, a `slowest N` list and a ">60% of budget" self-report; `--timeout`/`--budget` exit 2
   under `CI`/`GITHUB_ACTIONS`, and a typo'd/inert budget now exits 2 instead of silently doing nothing.

**Upgrade action**: this release does **not** change the plist / systemd unit / node path, so
`dsh_daemon_reinstall` is **not** required. If you never ran the 0.1.36 reinstall (new plist `PATH`, stable
node path, `config.json`), running it once is still recommended.

### v0.1.36 — macOS/Homebrew resilience, persisted install settings, stop marker (issue #13)

**Symptom** (issue #13, macOS + Homebrew node 26 + dsh 0.2.x): after `brew upgrade node` the LaunchAgent pointed at
the deleted `/opt/homebrew/Cellar/node/<ver>/bin/node`; under launchd every 6 h logged
`pnpm spawn failed: spawn pnpm ENOENT` plus `update FAILED: … version mismatch`; a user-prefix install
(`npm i -g --prefix ~/.local`) was not found; `download` mode reverted to `restart` after a plugin upgrade; and a
reinstall after `dsh_daemon_stop` silently resumed monitoring.

1. **dsh CLI discovery** — `discover(portArg, envOverrides)` now tries: request-body `DSH_DAEMON_DSH_BIN` → process
   env → `command -v dsh` → `~/.local/bin/dsh` → **the running dsh** (realpath `process.argv[1]`, walk up at most
   three parents for a `package.json` with `name === '@deepseek-ai/dsh'`, then its `lib/bin.js`; `require.main` is
   unusable because the dynamic plugin runs inside a `new Function` sandbox) → `~/.local/lib/node_modules/...` →
   `dirname(process.execPath)/../lib/...` → `npm root -g`. Every candidate is `existsFile`-checked; the winner still
   goes through the realpath/shim resolution, and `dshShim` stays the pre-realpath value. The empty catches in the
   boot hook became `[plugin] discovery failed: … — drift repair skipped` / `registration repair failed: …` lines.
2. **Homebrew node** — new pure `stableNodePath(real, exists)`: a realpath under `<prefix>/Cellar/` prefers
   `<prefix>/bin/node`, then `<prefix>/opt/node/bin/node`, and keeps the Cellar path only when neither exists.
   `cliWrapperPath` returns `~/.local/bin/dsh-daemon` for a Cellar node. Registration repair now parses the
   **registered node path** (mac plist `ProgramArguments[0]`, linux `ExecStart`) and treats a missing path as drift,
   rewriting it and logging `repaired stale LaunchAgent (node path gone: …)`. A pre-0.1.36 registration without
   `PATH` is deliberately NOT rewritten (that could clobber a hand-edited unit), but it gets one
   `registration lacks PATH (pre-0.1.36); run dsh_daemon_reinstall` advisory per registration state.
3. **pnpm** — resolved at install time (node dir → Cellar prefix → `~/.local/bin` → `~/Library/pnpm` →
   `/opt/homebrew/bin` → `/usr/local/bin` → `command -v pnpm` → `command -v corepack`) and baked as
   `const PNPM_BIN`. At runtime the watchdog retries the same candidates plus a `PATH` scan and `corepack pnpm`;
   the plist `EnvironmentVariables` and the systemd `Environment=` carry a deduped `PATH` (node dir,
   `/opt/homebrew/bin`, `~/.local/bin`, `~/Library/pnpm`, `/usr/local/bin`, `/usr/bin`, **`/usr/sbin`, `/sbin`**,
   `/bin`) — launchd REPLACES its default PATH and macOS `lsof` lives only in `/usr/sbin`, so omitting them makes
   stop/restart/adoption fail silently. With no package manager
   it records `no-package-manager` once (`.daemon-no-pm`) and stays quiet instead of faking a version mismatch
   every 6 h.
4. **Persisted settings** — the resolved values go to `<dshHome>/daemon/config.json` (`version: 1` + `updatedAt` +
   `settings`, booleans/ms, never raw strings; written atomically via temp + rename, with a pid+random tmp name and
   POSIX `chmod 600` before the rename so a registry credential cannot be read by other users or two writers
   collide on one staging file). Precedence is "explicit
   request override > process env > `config.json` > default": a KEY present in the request body (even empty)
   is an explicit value, and an empty one clears/reverts it — so `DSH_DAEMON_TRUSTED_HOST= dsh-daemon reinstall`
   actually clears a persisted trusted host. When the file is absent **or corrupt** the first regenerate salvages
   the old constants from `watchdog.js` and logs
   `settings salvaged from existing watchdog (config.json missing|corrupt)` (a corrupt record no longer silently
   falls back to defaults). A
   changed value logs `[plugin] setting updateMode: download -> restart` with URL userinfo redacted (`//***@`).
   Built-in defaults are used only when the old watchdog yields nothing to salvage, and it never throws out of the
   boot hook.
5. **Stop marker** — `doInstall()` no longer removes `.daemon-stopped`; `doUninstall(purge)` deletes it (and
   `config.json`) for a real `uninstall` and now DEFAULTS to purge=true (a forgotten argument must not mean
   "uninstalled but kept everything"), while `reinstall` passes purge=false. After a reinstall the output
   says `⏸ monitoring stays paused (.daemon-stopped kept) — run dsh_daemon_start to resume`.

**Regression tests** (all in `test:ci`, verified red→green): `dsh-discovery-fallback` (no dsh on PATH + a
`~/.local/lib` fake package; request-body override), `node-path-stability` (Cellar → stable, plist arg0, CLI target;
`registration-drift` gained F6: a deleted plist node path is repaired on boot), `pnpm-resolution` (precedence, PATH,
corepack, single no-package-manager record), `config-persistence` (`download`/`1m` survive an env-less regenerate,
change log, excluded switches not persisted), `stop-marker` (stop → reinstall keeps → start clears → uninstall
purges; a bare `doUninstall()` purges), `registration-drift-linux` (Linux `ExecStart` node-gone drift, quoted
and backslash-escaped node paths with spaces, one PATH advisory).

**Review round-1 fixes**

- **B1**: `servicePath` now includes `/usr/sbin` and `/sbin` (launchd replaces its default PATH; macOS `lsof`
  lives only in `/usr/sbin`, and `listenerPid()`/`killByPort()` plus the supervised web's shell tool need it).
- **S1**: salvaging settings because `config.json` is missing now logs a line instead of looking like a silent reset.
- **S2**: override semantics distinguish "key present (even empty)" from "key absent"; an empty value clears a
  persisted trustedHost/registry, absence still inherits env → config. Reset example:
  `DSH_DAEMON_TRUSTED_HOST= dsh-daemon reinstall`.
- **S3**: a registration without `PATH` is not rewritten but gets one advisory.
- **S4**: new Linux drift test covering `ExecStart` parsing, a deleted node, and the advisory.
- **S5**: `doUninstall()` defaults to `purge=true`; only reinstall passes false.
- **S6**: `config.json` is replaced atomically (temp + rename).
- **S7**: setting-change logs redact URL userinfo.
- Also: `ExecStart` parsing handles quoted/backslash-escaped spaces (no more per-boot rewrite), systemd
  `Environment=`/`ExecStart=` quote paths with spaces and escape `%` as `%%` (systemd specifier), a paused install
  no longer claims it will auto-start, `findOnPath` checks the executable bit (`X_OK`), `stableNodePath` is a no-op
  for Windows-shaped paths (never drops `.exe`), and restoring PATH clears the advisory marker so a later removal
  warns again.

> **Upgrade action**: an existing install still has the old node path and no `PATH` in its plist/unit, and
> `config.json` is only written by install/reinstall (or by the first boot after the upgrade, salvaged from the old
> script). Run `dsh_daemon_reinstall` (or `dsh-daemon reinstall`) once to get the stable node path, the service
> PATH and the new pnpm logic. A machine that was manually stopped **stays paused** after the reinstall until
> `dsh_daemon_start` is run.

---

### Same version: the restart entry in the web GUI (issue #11)

**Reported**: after a plugin update DSH says a restart is required, but the Web GUI has no
restart button, so users must open a terminal and run `dsh-daemon restart`.

**Shipped**:

- `POST /dsh-daemon/restart` (`auth: 'required'`): strict same-origin comparison (`Origin`
  must equal `Host`); writes the nonce-scoped request/status files, answers
  `202 {ok, requested, nonce, busy, pollTimeoutMs}` first, then runs the generated watchdog's
  `--restart` ~3 s later (on macOS via `launchctl submit` first, with a detached spawn only as
  fallback); not installed / paused / already restarting returns `409`
  with an actionable reason. **No second restart mechanism was added.**
- Request-file backstop: every watchdog tick atomically consumes `.daemon-restart.request`
  and restarts through its own path, so a fast path collateral-killed by `kill(-pgid)` still
  takes effect within one tick (no more 126 s gap). Consume-then-act means a crash cannot
  loop; the payload's `port` plus a 150-second TTL guard cross-profile/leftover files.
- Fallback ladder per `dsh-restart-bg.sh` (reached only when launchd is unavailable): `detached`
  spawn → python3 `start_new_session` →
  perl `POSIX::setsid` → `setsid -f` → nohup last with a warning. The lock stores the owner
  PID, so a killed owner is reclaimed immediately instead of after the 120 s TTL.
- `GET /dsh-daemon/restart-status?nonce=...` returns non-sensitive nonce/phase/at/port/error/
  spawn fields; the client and the page decide from it instead of guessing with `/health`.
- Readiness ladder `requested -> consumed -> healthy -> settled`: `healthy` only means `/health`
  answered 200 while the plugin loader runs after it (live measurement: 3.0s to a launched web,
  20.3s to the auth token line), so the page reloads on `settled` — the moment this generation's
  token line appears (`settledBy:'token'`), or the bounded `DSH_DAEMON_AUTH_WAIT` expiring when no
  token is coming (`settledBy:'timeout'`, final and never corrected: the wait is the flow's only
  observation window, and the page then says the plugins may still be loading instead of "done").
  Advancing is guarded by nonce + generation, and `healthy` counts as in flight in the route's
  409 guard. A `healthy`-only record keeps the page waiting ("waiting for the plugins to
  settle...") and reloads after a 60s grace with an honest note (never hangs, never claims
  completion).
- The watchdog writes `[restart] done: healthy on 127.0.0.1:<port> (gen <pid>) trigger=…`.
- `GET /dsh-daemon/ui`: a self-contained control page (inline CSS, HTML escaping, CSP) with
  a status line, a second confirmation while turns run, and a button that reloads on the
  nonce `settled` phase (never on `healthy` alone).
- `lib/client.js` + `package.json`'s `dsh.client` / `exports`: the Settings → General →
  Updates row. A hand-written closure factory requiring only `react`, no build chain; the
  entry checks `window.__ModuleLoader__.load` first (a missing facade is a silent no-op), and
  the factory body and `apply` are wrapped in `try/catch`, so a **browser-side** failure
  degrades to "this row is not registered" (it cannot affect the host or `/health`). The
  **host-side** risk is manifest parsing: an invalid `dsh.client`, or a missing
  `exports["./client"]`, makes client-modules' `resolveMeta` throw and core has no
  try/catch — that path is guarded by manifest correctness plus the exports-resolution
  contract test, not by a runtime catch.
- A `dsh_daemon_restart` tool (returns first, restarts detached ~10 s later, and warns that it
  restarts the server hosting the current session).
- `exports` keeps the `./lib/*` wildcard: before this release the package had no `exports`
  map, so `require('@chenkai114/dsh-daemon/lib/…')` worked; narrowing it would be a breaking
  change, so the subpath stays (alongside `"."`, `"./client"`, `"./package.json"` and
  `"./cordis.patch.yml"`).
- `status` / `dsh_daemon_status` print the control-page URL.

**Test**: `test/restart-entry.test.js` (mocked ctx) covers 202/403/409, the request+status
files, lock freshness, the busy second confirmation, the launcher ladder, the control page's
inline script driven for real (vm + fake DOM/fetch) and the client factory; `test/restart-request.test.js`
runs the real generated watchdog against a fake dsh web to pin "one request = one restart,
consumed and deleted, repeat ticks do not restart, a killed owner is taken over by the next
tick, TTL/port guards" plus the readiness ladder (a token appearing advances healthy -> settled
with settledBy:'token'; no token settles as settledBy:'timeout' after the bounded auth wait; a
newer nonce, and a generation change under the flow, are never advanced by the old flow; a second
press during `healthy` is refused with 409). Both are in `test:ci`. In a mocked ctx it also covers
202/403/409, "no spawn" (`DSH_DAEMON_TEST_SPAWN_LOG` seam — it never restarts anything), the
control page's escaping, the client factory's `id` / `require` allow-list /
`__ModuleLoader__.load`, and the `exports` resolution contract through a real `node_modules`
tree (a missing `./package.json` makes client-modules throw
`ERR_PACKAGE_PATH_NOT_EXPORTED` and fail the host fiber).

**Known boundary**: in the first window after an upgrade, a pre-protocol generated watchdog
(`fallback:false`) has no request-file backstop and no nonce status until `dsh_daemon_reinstall`
runs once. A new client row needs one entry rebuild to appear — so installing
0.1.36 still needs **one** restart (the control page / GUI button, or `dsh-daemon restart`);
it is the last one that needs a terminal. Host-half (`lib/index.js`) upgrades in later
releases still need one restart to take effect, but the entry is in the Web UI; client-bundle
updates are picked up by client-hmr automatically. On dsh builds older than
`dsh-v0.2.2-rc.3` (no `WebAuthPolicy`) the routes and control page still work, the `auth`
declaration is simply ignored.

### v0.1.35 — uptime on the healthy line

```
   Web server: ✅ healthy on 127.0.0.1:3080 (PID 90078) · up 2h 15m
```

- Source is this generation's `.dsh-web.started` — reset by every launch and by **adoption**
  (`startAdoptedGeneration()`), so its age is the age of the running dsh web process. If the file is missing
  (older install or cleaned state) the suffix is omitted instead of guessing.
- Two units by magnitude: `3d 4h` / `2h 15m` / `12m 30s` / `45s`.
- The template's `printStatus()` and the plugin's `doStatus()` share one `formatUptime()` (injected into the
  generated script via `toString()`), so the two surfaces cannot drift.
- Test: `test/web-auth-refresh.test.js` asserts, right after a `--restart`, that the healthy line matches
  `✅ healthy on 127.0.0.1:<port> (PID <pid>) · up <n>s` (a fresh generation must read in seconds, never
  inherit the previous generation's time) and that both call sites use the shared formatter.

### v0.1.34 — regeneration no longer rewrites the port back to 3080 (issue #9)

**Symptom** (issue #9, users installed on a non-default port): endless restarts after a plugin upgrade.

**Root cause**: on boot the plugin calls `regenerateWatchdogIfStale()` to rewrite `watchdog.js`. That code computed `paths()`
from `cfg = { …, port: DEFAULT_PORT }` and then passed **`cfg.port` as `discover()`'s portArg**. But `discover()` resolves
the port as "default → `ctx.webServer.port` → `DSH_WEB_PORT` → **explicit portArg wins**", so the 3080 placeholder
overrode the real port:

```js
let port = DEFAULT_PORT;
if (ctx.webServer.port valid) port = ctx.webServer.port;   // real port
if (DSH_WEB_PORT valid) port = envPort;                    // real port
if (portArg valid) port = portArg;                         // ← the 3080 placeholder wins
```

The generated script was written with `const PORT = 3080;`, `.daemon-port` was overwritten with 3080, and the watchdog spent
every tick health-checking a port nothing served — permanently "unhealthy", restarting forever (one browser tab per
generation).

**Fix**: regeneration reads the `.daemon-port` written by install/reinstall and reuses it verbatim; only when that file is
missing or unreadable (installs made before it existed) does it pass `undefined` so `discover()` infers the live port from
`ctx.webServer.port` rather than guessing 3080. `doStart()` was aligned to the same source (it used to probe `.daemon-port`
but launch on `discover().port`), and the port check is now integer-only.

**Regression test** `test/registration-drift.test.js` gained **F5/F5b** (now part of `test:ci`): force a regeneration by
rewriting the script's `GEN_VERSION` to an old value, boot the plugin again, then assert (a) the script still carries
`const PORT = <install port>` rather than 3080, and (b) `.daemon-port` was not mutated. Both were red before the fix
(`portLine=const PORT = 3080;`, `portFile=3080`).

> **An install that already hit this does not heal by itself**: older versions had already rewritten `.daemon-port` to 3080
> through the same regeneration path, and this release reuses that value faithfully. Such a machine needs one explicit
> reinstall with the real port: `dsh_daemon_reinstall port=<yours>` (or `DSH_WEB_PORT=<port> dsh-daemon reinstall`);
> only then is `.daemon-port` corrected.

### v0.1.32 — the newer dsh auth fence turned `/health` into a 401 (the daemon thought the web was never healthy)

**What happened**: after upgrading dsh, `curl http://127.0.0.1:3080/health` answered **401**
instead of 200. The consequences chain: the watchdog's health probe never sees 200 ⇒ treats the web as
permanently unhealthy ⇒ restarts after 5 misses ⇒ a new generation ⇒ a new token ⇒ another browser tab
(the very loop v0.1.31 had just closed, with the trigger code changed from 404 to 401). At the same time
`dsh-daemon install/reinstall/uninstall` broke: the CLI `curl`-POSTs `/dsh-daemon/command`, and a 401 body
is not JSON, so `JSON.parse` failed outright.

**Root cause**: the new web server changed the default auth policy of registered routes to `required`:

```js
// packages/host/webserver/lib/index.js
authPolicy(auth, request) { return typeof auth === 'function' ? auth(request) : auth ?? "required"; }
// export type WebAuthPolicy = 'anonymous' | 'required' | 'deny';
```

All three routes this plugin registers are consumed by **cookie-less** callers:

| Route | Caller | Why no cookie |
|---|---|---|
| `GET /health` | the watchdog health probe | `fetch()` carries no browser cookie |
| `GET /dsh-daemon/activity` | the watchdog's idle-window probe | same |
| `POST /dsh-daemon/command` | `dsh-daemon install/reinstall/uninstall` | the CLI uses `curl` |

All three therefore have to step out of the fence, via an explicit `auth: 'anonymous'` — the same
mechanism core `authentication-token` (`CONNECT_PATH`), `client/hmr` and `client/modules` use.

The command route also gains a **CSRF guard**: a browser cross-origin POST to `127.0.0.1` always carries
an `Origin` header while the CLI's `curl` does not — any request with `Origin` is rejected with 403. So a
drive-by POST from some other web page can no longer trigger `install/uninstall`. (Before rc.3 this route
was anonymous anyway, so this restores the old behaviour *and* closes the hole.)

**Regression test** `test/health-route-auth.test.js` (instant, source-level, wired into `test` and `test:ci`):
it scans every `ws.register({...})` in `lib/index.js` and requires **each route to declare `auth`
explicitly**, pins `/health` (200 JSON + anonymous) and `/dsh-daemon/activity` (anonymous), and asserts the
source keeps the `WebAuthPolicy` / `authPolicy` explanation — so a later "cleanup" cannot silently drop the option.

> One operational trap worth recording: the `dsh-daemon` CLI shim is written into **the current node's bin
> directory** (`~/.nvm/versions/node/<ver>/bin/dsh-daemon` under nvm), so **upgrading or switching node makes
> the command disappear** (the watchdog itself and, after the next install/reinstall, the plist still point at
> the new node). Run `dsh_daemon_reinstall` once after switching node to recreate the CLI and the registration.

### v0.1.31 — `/health` 404 no longer means endless restarts (and one browser tab per restart)

**What happened**: with a brand-new empty `DSH_HOME`, `dsh_daemon_install` left a
`http://127.0.0.1:3099/?token=…` tab popping up on the desktop about every five minutes until the
processes were killed by hand.

**Why**: `/health` is **not** a dsh route — this plugin registers it itself
(`ctx.webServer.register('/health')`). When the plugin is not active in the profile the daemon
launches, the route simply does not exist ⇒ `/health` is always **404** ⇒ `healthy()` is always
false ⇒ the watchdog follows the "web is down" script: startup grace expires → 5 failures → graceful
stop and relaunch → a **new generation** → a new token → the per-generation throttle opens one more
browser tab. Cycle ≈ 5 min grace + 5×10 s ≈ 5m50s, exactly the "every so often" the user saw. In the
wild, any machine whose profile does not have the plugin active (wrong profile, failed activation,
missing `cordis.yml` entry) hits this — and `status` only said `still starting` / `unhealthy`, which
hides the real cause while restarting makes it worse.

**The verdict now comes from positive evidence in dsh core** (`/health` is ours, so it cannot prove
dsh is alive). Measured on this machine without a cookie:

| Path | Status | Why it matters |
|---|---|---|
| `/health` | 200 `application/json` | ours — 404 whenever the plugin is absent |
| `/manifest.webmanifest` | 200 `application/manifest+json` | served by core `frontend-static`, no cookie |
| `/` | 401 `text/plain` | the core auth fence answering ⇒ dsh is alive |
| `/favicon.ico`, `/nope` | 404 | missing file ⇒ 404, unusable as a signal |

So each tick now classifies:

- `/health` 404 **and** `coreProbe()` alive (manifest 200, or `/` ∈ {200,301,302,401,403}) ⇒
  **the plugin is not serving and a restart cannot load it** ⇒ do not restart, record
  `~/.dsh/daemon/.daemon-pluginless`, log once, `return`;
- `coreProbe()` dead too (refused / timeout / 5xx / all-404) ⇒ dsh really is not serving ⇒ the
  **original policy applies unchanged** (thresholds untouched);
- `/health` 5xx or timeout while core is alive ⇒ original policy.

Not restarting also means no new generation, which is what removes the tab popping — on this path
"stop restarting" and "stop popping tabs" are the same thing. The earlier "allow one restart to rule
out a transient activation failure" counter was **deleted**: positive evidence needs one
confirmation, and in a pure-404 flow it could never actually fire (two ticks reached the give-up
branch before the threshold), so it only made the log lie.

**`status` tells the truth** (the template `printStatus()` and the plugin's `doStatus()` share one
`pluginlessStatusLine()`, injected via `toString()`, so the wording exists in exactly one place):

```
   Web server: ⚠️  alive but /health is 404 on 127.0.0.1:3080 (PID 12345) — the dsh-daemon
   plugin is not active in the profile this daemon launches, so restarting cannot fix it;
   fix: dsh_daemon_reinstall (details: dsh-daemon logs)
```

**This is a deliberate fail-safe**: dsh web itself is still serving (only our liveness route is
missing), so giving up automatic restarts does not take the service away. Fix the profile (reinstall
the daemon into the right one) and run `dsh-daemon restart`. When `/health` turns 200 again the state
file is cleared automatically, so the verdict is never a one-way latch; it is also removed on uninstall.

Two things that are easy to misread:

- **Real faults still restart as before**: the process exiting, connection refused, or `/health`
  returning 5xx / timing out (even while core is alive) all go through the original
  threshold-and-restart policy — giving up happens **only** in the single combination "/health is
  **404 / 401 / 403** *and* a core static asset answers" (404 = the plugin is not mounted,
  401/403 = the route sits behind the auth fence; none of the three is fixed by a restart);
- `.daemon-pluginless` records the **observation** only: `port` / `code` / `since` (the moment the
  daemon first gave up, snapshot semantics). **No PID is stored** — both verdicts always print the
  live PID, so you are never shown a dead (and possibly recycled) one. The file is rewritten when the
  port changes *or the observed code changes* (e.g. 404 → 401), keeping `since` at the first give-up.

**Regression test** `test/pluginless-health-*.test.js` (this was one 5m57s file; it is now five
files, one per observation window — the label -> file -> scenario mapping is in the
"### Local test" comment block above, and the shared fixture is
`test/lib/pluginless-harness.js`, with a per-file temp HOME and port): a fake web serves
`manifest 200 + /health 404` (pluginless ⇒ exactly one start, state file written, both status lines
identical, ≤1 tab), `manifest 200 + /health 401` (route fenced by auth ⇒ also exactly one start,
state records `code=401`, both verdicts identical), `manifest 200 + /health 503` (real fault ⇒
restarts as before, ≥2), and `manifest 404 + / 404 + /health 404` (**the port is held by a non-dsh
process ⇒ must still restart ≥2 times**, guarding against a verdict so loose that the daemon
dead-locks). A separate `test/health-route-auth.test.js` scans every `ws.register` in
`lib/index.js` and requires **each route to declare `auth` explicitly**.

### v0.1.30 — the `status` Web auth URL no longer stays pinned to a dead token

`dsh web` prints `dsh web: http://…?token=…` only **after the plugin loader settles** (upstream
`web-app` awaits `loader.await()` before `console.log`), while `/health` answers as soon as the
listener is up. A one-shot CLI process (`dsh-daemon restart` / `start`) therefore called
`process.exit()` as soon as `waitForHealth()` returned and dropped `seedWebAuth()`'s `setTimeout`
poll chain: **no `.web-auth-url` write, no `web auth token:` log line, not even the "no token line
within 90 s" timeout** — a completely silent failure.

The resident watchdog is not the process that started that chain either, and had no catch-up path, so
`~/.dsh/daemon/.web-auth-url` stayed frozen at the last token it had seeded itself — while `status`
unconditionally printed `(valid while this web process runs)`, advertising a dead token as live.

Field evidence (2026-11-10): the file held `kf__jb…` seeded by the **main loop** at `09:54Z`, while the
running process (PID 57102, started `08:40Z`) had printed `hBYC0TQM…`. The four one-shot restarts in
`watchdog.log` (`10:57Z`, `08:12Z`, `08:13Z`, `08:40Z`) show neither a success line nor a timeout line —
exactly what `process.exit()` cutting the chain looks like. The more you ran manual `restart`, the more
certainly that URL was dead.

**Fix (four layers; any one missing leaves the bug in place)**

- **The seed chain is awaitable**: `seedWebAuth()` resolves `{ url }`, `launch()` records
  `lastWebSeed`, and the three one-shot modes await `awaitWebSeed(capMs)` before `process.exit()`.
  The cap is **independent of the poll chain**: `DSH_DAEMON_AUTH_WAIT` (seconds, default 20, read at
  runtime — not baked in at install), after which it prints
  `Web auth URL: not captured yet — the watchdog fills it in on its next health tick` and exits
  normally. That keeps the URL without hanging `restart` for the 5-minute startup grace;
- **Per-generation log anchor** `.dsh-web.logoffset` (`{base,started}`, written **before** the spawn):
  `currentRunAuthUrl()` only accepts the **last** token line inside `dsh-web.log[base..]`, so a
  previous process's token can never be reported as current. win32 `Start-Process` truncates the log,
  so `size < base` still falls back to the whole file. The scan walks **backwards** from EOF in 256 KB
  chunks (≤8 MB), never pulling a multi-megabyte log into memory, and answers "unknown" (never a
  guess) when the anchor is missing;
- **The resident watchdog self-heals on every healthy tick** (`ensureWebAuth()`): URL missing, not
  the current generation's, or mtime older than `.dsh-web.started` → re-seed. At most once per
  generation, single-flight, fire-and-forget, so the tick never blocks and the chain cannot thrash
  ("timeout unlink → immediate re-seed → timeout again");
- **Browser open is throttled per web generation**: `.web-auth-opened` stores the `WEB_STARTED` value,
  so a generation pops at most one tab. The old "skip if the URL equals the recorded one" check could
  never fire across restarts (every launch mints a new token), i.e. it throttled nothing;
- **`status` tells the truth**: `dsh-daemon status` (template) and the `dsh_daemon_status` tool share
  one verdict — only a token line actually inside the current generation's log slice is labelled
  `valid while this web process runs`; otherwise
  `⚠️  stale — <url> (from a previous dsh web process; run dsh-daemon restart)` or
  `⏳ not captured yet`. The tool previously had no auth line at all. The plugin's own
  `dsh_daemon_start` direct-launch path now writes the same `.dsh-web.logoffset` anchor.

**Two transition states you will see right after upgrading (both are expected)**

- An older watchdog script carries no anchor, so `.dsh-web.logoffset` only appears on the **next
  launch**. Until then `status` honestly reports `stale` / `not captured yet` and `ensureWebAuth()`
  deliberately does nothing (a missing anchor always means "cannot tell" — it never falls back to an
  older generation's token). One `dsh-daemon restart` fills it in;
- **Adopting someone else's process resets the anchor to an empty window**: the watchdog adopts a
  `dsh web` it did not start itself (one started manually after the daemon's server died, or the
  winner of a `launch()` race). It treats that instance as a **new generation** — resetting
  `.dsh-web.logoffset` to an empty window and bumping `.dsh-web.started` — so `status` reports
  `not captured yet`. That is deliberate: a manual `dsh web` prints its token to the **terminal**, not
  into `dsh-web.log`, so the daemon cannot know it — saying "unknown" is correct, advertising the
  previous generation's dead token as `valid while this web process runs` is not. This was the last
  reachable path of the bug above: the first v0.1.30 implementation missed it, and code review
  reproduced it in a sandbox before the release.

**Regression test** `test/web-auth-refresh.test.js` (wired into both `npm test` and `test:ci`): a fake
`dsh web` reproduces the upstream ordering exactly (`/health` immediately, token line 3 s later) and the
**real generated watchdog** is exercised across A–E — `--restart` must wait for and persist the new
token, `.web-auth-opened` must be written by the CLI seed path, the log anchor must sit at the current
generation's start (including the `base > file size` truncation edge), the resident watchdog must
self-heal without a second pop-up, and a missing token line must exit within `AUTH_WAIT` printing
`not captured yet`. Before the fix, 17 assertions in that file were red on `main`.

### v0.1.29 — dsh compatibility gate for auto-update, diagnosable check failures

**Background**: the updater only ever compared **daemon** versions (`isNewer` +
`sameMajor`). A client on an older dsh would automatically receive a daemon that
requires a newer one, then crash-loop and take `dsh web` down with it — the 0.2.x
shell-API change was survived by supporting both shapes, not by a gate.

**Compatibility gate** (conservative by default — refuse rather than guess):

- every release declares the dsh range it supports in `package.json`:
  `"dsh": { "requires": { "dsh": ">=0.1.2-alpha.1 <0.3.0" } }`;
- the check reads that field from the registry `/latest` manifest and compares it
  with the **installed dsh version** (range syntax: `>= > <= < =` joined by
  spaces; no `^ ~ ||` — an unparseable range is treated as "cannot verify",
  never guessed);
- three outcomes **skip the automatic update** and say why in `status`:
  `incompatible` (range unsatisfied, shows required vs installed),
  `unknown-dsh` (cannot read the local dsh version), and `unverified-compat`
  (the new version declares no range);
- human override: `dsh-daemon update --apply` / `dsh_daemon_update` with
  `apply:true` is treated as forced — it installs and logs that compatibility
  was not satisfied.

**Classified failures + retry**: the probe went from one 10 s attempt to
**15 s × 2** (2 s apart) and reports `timeout after 15s` /
`DNS lookup failed (ENOTFOUND)` / `connection failed (ECONNREFUSED)` /
`registry HTTP 5xx` instead of one blanket "registry unreachable"; `status` also
shows `Last successful registry check`.

Adds `test/update-gate.test.js`: 18 range-parser boundary cases (including
prerelease ordering and "cannot verify" for garbage ranges), template wiring, and
a real watchdog generation checked with `node --check`.

### v0.1.28 — no more false kills, and the restart storm is closed

From a real incident (8-core host under load average 100+, swap exhausted):
`/health` occasionally took 4.6 s while the watchdog's per-probe budget was 5 s
and the failure threshold 3, so a healthy dsh web was killed three times within
half an hour. After the third restart the pid file pointed at a process that was
already gone while an untracked instance kept serving the port; the daemon could
neither recognise nor manage it, and launched a fresh instance every few minutes
— each dying with `EADDRINUSE` and adding load to an already saturated host.

- **Per-probe budget 5 s → 20 s, failure threshold 3 → 5**: a restart now needs
  ~50 s of real misses, so GC/swap stalls and transient spikes no longer kill a
  healthy server.
- **Serialized ticks**: `setInterval` async bodies can overlap; once a probe got
  slow, two rounds both saw "the process is gone" and each launched — exactly
  how two dsh web processes appeared inside one second. `tickBusy` now makes a
  slow probe harmless.
- **Single-flight `launch()`**: tick, CLI and updater share one in-flight
  promise, so the loser can no longer be recorded as the tracked PID while the
  winner serves the port.
- **Adoption**: when the pid file points at a dead process but a healthy dsh web
  serves the port, the pid file is corrected to the real listener (logged as
  `adopted the running dsh web`) instead of launching a duplicate; a port held
  by a non-dsh process is logged and never blindly relaunched onto.
- **Identity before signalling**: only a PID that really is a `dsh web` (or that
  really owns the port) gets signalled, so PID reuse can no longer make the
  daemon kill an unrelated process (issue #3, problem 1).
- **Honest `status`**: a pid-file/listener mismatch is reported explicitly, with
  the `dsh-daemon restart` remedy.
- **Non-JS entries are refused**: an unresolved `dsh.ps1` / `.cmd` / pnpm sh shim
  is reported instead of being handed to `node` (backstop for issue #3 N1), so
  the "log says launched, nothing ever listens" loop is gone.
- Merged PR #2 (@QiE2035): resolve pnpm sh / `.cmd` shims to the real
  `lib/bin.js`, and self-heal `DSH_BIN` through the shim after a pnpm store GC
  or reinstall.

Adds `test/restart-loop.test.js`: the real generated watchdog plus a fake
`dsh web` replay both scenes — (1) adoption of the real listener when the pid
file points at a dead process, with no restart; (2) a 6 s `/health` answer no
longer triggers a restart.

### v0.1.27 — 10 s health checks, diagnosable failed starts (`dsh-daemon logs`)

**Faster self-heal**: the watchdog health-check interval default moves from 30 s
to **10 s** (`DSH_DAEMON_HEALTH_INTERVAL`, still overridable with `ms`/`s`/`m`).
The failure threshold is still 3 consecutive misses, so "process alive but past
the grace and never healthy" now triggers a restart in ~30 s instead of ~90 s;
the sleep/wake gap (90 s) and the minimum restart gap (15 s) stay above the tick,
so nothing false-positives or hot-loops.

**Failed starts have a details entry point**: when `dsh web` does not come up,
you previously had to find the files under `~/.dsh/daemon/logs/` yourself. Now:

- new `dsh-daemon logs [-n N] [--web | --watchdog]` (the watchdog's `--logs`
  mode; the bash/cmd wrappers forward to it): 50 lines of the web and watchdog
  logs by default, preceded by a diagnosis header (`/health` state, whether the
  tracked PID is alive, how old the current launch is, whether monitoring is
  paused) and followed by the `tail -f` commands for live following;
- every failure path prints the pointer, systemctl-style: `dsh-daemon start` /
  `restart` failures print `Details: dsh-daemon logs -n 100  (raw log: …/dsh-web.log)`,
  `status` prints the same line when unhealthy, and the generated watchdog writes
  `(details: dsh-daemon logs -n 100)` into its own log — so tailing
  `watchdog.log` alone still leads to the detail command;
- new `dsh_daemon_logs` tool (`lines`, `source`) returns the same content in a
  sandbox or without a terminal;
- regression test `test/logs-command.test.js` drives the real generated watchdog
  against a fake `dsh` that dies instantly and covers the 10 s default tick, the
  failure hint, both `--logs` filters, unknown options, the CLI forwarding and
  the tool output.

> Generated artifacts must be regenerated: after an upgrade the watchdog
> rewrites itself based on `GEN_VERSION`; if the version did not change, run
> `dsh_daemon_reinstall` once.

### v0.1.19 — dsh web token-auth adaptation (seeding the `?token=` launch token)

Since `dsh` ≥ 0.1.2-alpha.1 (harness commit 3e24087bfa) `dsh web` generates an
in-process random token at startup and prints
`dsh web: http://127.0.0.1:<port>/?token=...`: the browser must visit that URL
once to seed a 30-day host-only Cookie (the signing key persists across
restarts; a bare 3080 visit with no Cookie → 401). The watchdog used to launch
with `--no-open`, so the user's browser never got a Cookie and the daemon-managed
web was 401.

**Adaptation**: after launching, the watchdog extracts the **current run's**
token URL from `dsh-web.log` (the web process stdout), then:

- `?token=` detected (new dsh) → open the default browser once to seed the
  Cookie (same as manual `dsh web`); if opening fails (headless), the URL is
  already on disk for manual access;
- not detected (old dsh) → status quo (`--no-open`, never touch the browser);
- the URL is always written to `~/.dsh/daemon/.web-auth-url` (0600, overwritten
  each launch) and shown by `dsh-daemon status`;
- `DSH_DAEMON_OPEN_BROWSER=0` disables the auto-popup (disk + log only);
- the scan is anchored to the pre-launch file offset: the append-only POSIX log
  never reuses an old run's dead token (the LAST `dsh web:` line of the current
  run's segment wins; win32 `Start-Process` overwrite semantics fall back to
  reading the whole file, and `dsh-web.log.1` — the previous process — is never
  read);
- the probe is cross-version stable: `dsh web: http://...` has been printed by
  every dsh version, old and new differ only in whether the URL carries
  `?token=` — so `?token=` presence is the judge, robust to future versions;
- reverse insurance: if a new dsh's token line is slow to appear the watchdog
  KEEPS WAITING (fast poll 15s@250ms then a slow retry phase 75s@5s) instead of
  dismissing it as "no token" (treating a probe failure as old dsh would miss
  the auth); on total timeout it only logs and the next launch retries;
- popup throttle: the token changes on every start but the 30-day cookie
  outlives any single token (persistent signing key), so the browser is not
  re-opened when the URL equals the last recorded one (`.web-auth-url` is still
  refreshed for manual access); `SSH_CONNECTION`/`SSH_TTY` non-empty suppresses
  the popup entirely (never open a browser on a remote host's desktop);
- the version gate mirrors the `--no-open` pattern
  (`DSH_TOKEN_AUTH_MIN = 0.1.2-alpha.1`, module-scope functions inlined into the
  watchdog via `toString()`, re-decided at every launch) and only skips the poll
  when the installed dsh is **known** to predate token auth; the URL-line probe
  is the authoritative detector.

### v0.1.18 — Windows black-box fix: hidden console, not no console; `start` waits for health

On Windows the watchdog spawns `dsh web`, pnpm, netstat, etc. with
`CP.spawn(..., { detached: true })`, and Node gives detached children their
**own console window** by default (the watchdog itself runs hidden — VBS /
Task Scheduler — and has no console), so every launch/restart flashed black
boxes. Once v0.1.17 fixed the `--no-open` restart loop, the black boxes became
the visible problem.

**Mechanism choice (deepseek-harness discussion #1564 / #810)**: `dsh web`
must NOT be launched with `windowsHide` (CREATE_NO_WINDOW) — a console-less
host forces every child it spawns to allocate a new visible console, and
CREATE_NO_WINDOW kills the Windows ACL sandbox's restricted-token children
with 0xC0000142 (DLL initialization failed). The correct approach is to give
`dsh web` a **hidden console** (STARTF_USESHOWWINDOW + SW_HIDE, keeping
dwCreationFlags=0 — on Windows implemented via `Start-Process -WindowStyle
Hidden`, matching the `dsh-daemon start` direct-launch path): dsh web has no
visible window itself, and its console children inherit that hidden console,
so nothing flashes at any level.

- on win32 the watchdog now launches dsh web through
  `powershell.exe -Command "Start-Process -FilePath <node> -ArgumentList ...
  -WindowStyle Hidden -RedirectStandardOutput <web.log> -PassThru"` (the
  powershell wrapper itself uses windowsHide — short-lived, normal token,
  safe); the wrapper writes the PID file and the watchdog polls for it;
  ⚠️ the wrapper must NOT use `detached: true` — Node maps it to
  `DETACHED_PROCESS` on Windows, which hangs the Start-Process command (no PID
  file, child never starts; reproduced empirically). Start-Process children
  are independent processes anyway, so the short-lived wrapper needs no
  detachment; Start-Process redirects with OVERWRITE semantics, so before
  each launch the old `dsh-web.log` is rotated to `dsh-web.log.1` (the
  previous run's crash output survives; the log stays bounded — current +
  one previous run, never unbounded);
- the watchdog's other short-lived children (self-spawn, pnpm, idle-restart
  waiter, netstat/lsof probes) keep `windowsHide: true` — safe under a normal
  token, consistent with the discussion's subprocess-local treatment;
- `dsh-daemon start` now polls for health after launching (like `restart`
  does, up to ~13 s) before returning — previously `start` returned while
  `dsh web` was still booting, the next `status` looked unhealthy, and users
  ran `start` again, which killed the still-booting first instance via the
  PID file;
- template assertions: every spawn site carries `windowsHide`, and the win32
  web launch must go through `Start-Process -WindowStyle Hidden` (regression
  guard).

> Note: the DSH-internal layer from #1564 (two spawns in
> `dsh-sandbox-windows-acl` `dwFlags:256→257` + `wShowWindow:0`;
> `windowsHide:true` in `dsh-subprocess-local`) is a patch to dsh itself, not
> this repo; re-apply it after upgrading dsh (the community script
> `Culeot/dsh-no-console-flash` is idempotent).

### v0.1.17 — pass `--no-open` only when the dsh version supports it

Since v0.1.16 the watchdog launched `dsh web --port <port> --no-open`, but
`--no-open` only exists in `@deepseek-ai/dsh` **0.1.0-rc.8** (dsh-web-app
0.1.0-rc.8, which also introduced default browser opening). Older CLIs reject
the flag with `unknown option '--no-open'` and exit immediately, so the
watchdog fell into a restart loop: launch → instant death → failed health
check → relaunch, and web never came up.

- The watchdog reads the dsh package `package.json` version at every launch
  and appends `--no-open` only when it is **≥ 0.1.0-rc.8** (semver, including
  prerelease ordering); an unknown/unreadable version conservatively skips the
  flag — the server still starts, and pre-rc.8 dsh never opened a browser
  anyway, so nothing is lost;
- the `dsh-daemon start` direct-launch commands (Windows `Start-Process` /
  Unix `nohup`) make the same version-based decision;
- the gate is a single module-scope implementation; the watchdog inlines the
  exact same code via `Function.prototype.toString()`, so dsh upgrades or
  downgrades take effect at the next launch without reinstalling the daemon;
- new `test/version-gate.test.js` unit tests (run by `npm test`).

### v0.1.16 — health check, browser pop-ups, and env forwarding

- **`/health` route**: the watchdog health-checks
  `http://127.0.0.1:<port>/health` every 30 s, but deepseek-harness's web
  server has no such route (unknown paths 404), so a running web was
  reported unhealthy forever. The plugin now registers `/health` itself,
  returning `200 {"ok":true}` — plugin up means web up, and the check is
  reliable.
- **`--no-open`**: daemon-managed web restarts (auto-update, self-heal) no
  longer pop a browser tab; manual `dsh web` still opens by default.
- **Env forwarding**: `dsh-daemon install/uninstall/reinstall` execute in
  the web process via the `/dsh-daemon/command` route, so `DSH_DAEMON_*`
  variables from the invoking shell never reached the plugin. The CLI
  wrapper now collects all `DSH_DAEMON_*` from the current shell and
  forwards them with the request, so
  `DSH_DAEMON_UPDATE_INTERVAL=1m dsh-daemon reinstall` configures the
  watchdog correctly.

### v0.1.15 — test/sandboxed installs no longer touch the host

Test harness installs with a temp HOME used to pollute the real environment;
two switches close that gap:

- `DSH_DAEMON_CLI_DIR`: overrides where the generated `dsh-daemon` CLI is
  written (default: node bin) — tests point it at a temp dir so the real
  wrapper on PATH is never overwritten;
- `DSH_DAEMON_NO_SYSTEM`: when `1`, skips system-level registration
  (launchd/schtasks/systemd) so a test install cannot steal the system
  service label and leave the real daemon dead. The harness sets both by
  default.

### v0.1.14 — restart is now the default auto-update mode

The default of `DSH_DAEMON_UPDATE_MODE` changed from `download` to
`restart`: when unset, after an update is downloaded the watchdog restarts
`dsh web` on its own once it is idle (fully unattended, never interrupting
an in-progress session). Set it explicitly to `download` when you want to
control when the update takes effect.

### v0.1.13 — watchdog regenerated automatically after auto-update

Previously auto-update only refreshed the npm package; the already-generated
`watchdog.js` (a one-time artifact from install time) never picked up the new
generator logic — a manual `dsh_daemon_reinstall` was required. Since v0.1.13:

- the plugin version is embedded into the generated watchdog (`GEN_VERSION`);
- on every plugin boot the script's `GEN_VERSION` is compared with the
  installed package version; when they differ (after an auto-update, or a
  manual package upgrade) the plugin regenerates `watchdog.js` and the CLI
  wrapper and restarts the watchdog process;
- so after an auto-update (user restarts web in download mode, or the
  idle-aware restart does it in restart mode) or a manual upgrade + web
  restart, the watchdog catches up with the new version on its own — no
  manual `dsh_daemon_reinstall`;
- test/development loads can skip the sync with `DSH_DAEMON_AUTOREGEN=0`.

### v0.1.12 — Windows console-flash regression fix

v0.1.11 added `windowsHide: true` (Windows `CREATE_NO_WINDOW`) to the
watchdog's `launch()` and other spawns. The side effect: the `dsh web`
process **lost its console handle**, so any child it spawns afterwards (git,
tool executions, …) gets a **visible** console window on Windows — frequent
console flashes while the server runs ([issue #1](https://github.com/chenkai2/dsh-daemon/issues/1)).

v0.1.12 removes all four `windowsHide` flags and restores the v0.1.10 model:
the watchdog is started by VBS `shell.Run ..., 0` (SW_HIDE) with its own
**hidden console**, the web process inherits it, and web's children inherit in
turn — the whole chain stays windowless (verified on v0.1.10).

> Note: if console windows still flash during plugin install/command execution
> (the DSH sandbox/subprocess path, not this plugin's watchdog), that is a
> deepseek-harness Windows console-handling issue, not this plugin — see
> [discussion #1564](https://github.com/deepseek-ai/deepseek-harness/discussions/1564)
> and the Culeot/dsh-no-console-flash patch.

---

## License

MIT
