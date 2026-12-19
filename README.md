## 版本对照（dsh-daemon ↔ dsh）

| dsh-daemon | 支撑的 dsh | 说明 |
|---|---|---|
| 0.1.44 | **0.1.x 与 0.2.x** | **修 0.1.43 在 Windows 上把 dsh web 带崩**：0.1.43 的启动器 spawn 完 dsh web、写完 PID 就 `exit(0)`，而**隐藏控制台属于启动器进程** ⇒ 启动器一退控制台消失，dsh web 几秒内被静默终止（`dsh-web.log` 为空、端口不监听，`dsh-daemon start` 报 `dsh web exited during startup`，而手动 `dsh web` 在终端里能正常跑并打印 token）。现在启动器**驻留**为控制台锚点：写完 PID 后继续 attached，dsh web 退出时才随之退出，并记录 `[launcher] pid … starting <node> <args>` 与 `[launcher] dsh web exited (code=… signal=…)` —— 这类静默死亡不再留下空日志。用例改成判别「dsh web 运行期间启动器必须还活着」（对 0.1.43 的实现是红的）。macOS / Linux 行为未变 |
| 0.1.43 | **0.1.x 与 0.2.x** | **Windows 上终于拿得到带 token 的登录链接**：win32 为了给 dsh web 一个隐藏控制台，一直用 `Start-Process … -RedirectStandardOutput <dsh-web.log>` 拉起它；而 PowerShell 的这个重定向是「匿名管道 + 自己转写」，wrapper 在 `Start-Process` 一返回就退出、读端随之消失 ⇒ 之后 dsh web 的所有输出都被丢弃。dsh web 的 token 行（`dsh web: http://…?token=…`）恰好只在插件 loader settle 之后才打印 ⇒ 永远进不了日志、`.web-auth-url` 永远为空、`status` 恒为 `not captured yet`（两台 Windows、0.1.42 必现，服务器本身健康；POSIX 一直用真实文件句柄，所以不受影响）。现在由生成的 `dsh-web-launch.js` 启动器自己打开日志、把**真实文件句柄**交给 dsh web（继承那个隐藏控制台）、写 PID 后退出；watchdog 与插件 `start` 两处 win32 启动点统一走它，日志轮转改在 node 里做（本代 anchor 恒为 0）。顺带修：`start` 启动前建 profile 目录并等启动器写出 PID，不再「Start-Process 返回 0 就报已启动」；被拒绝的启动（entry 不是 JS）不再先毁掉上一代日志；Start-Process wrapper 的 stderr 落 `watchdog.log`。macOS / Linux 行为未变 |
| 0.1.42 | **0.1.x 与 0.2.x** | **`status` 分开报告 installed 与 loaded，升级未重启不再谎报「已是新版」**：升级 profile 里的包之后、重启 dsh web 之前，磁盘已经是新版本，运行中的 web 仍在执行旧代码；过去只读磁盘 `package.json`，于是 `Version: 0.1.41` 让人以为新逻辑（例如 GUI 重启改走 launchd）已经生效。现在 web 进程加载插件时写 `$DSH_HOME/daemon/.dsh-plugin-runtime.json`（版本 / PID / 启动时间），两处 status（生成的 `watchdog.js --status` 与 `dsh_daemon_status`）共用同一个 `runtimeVersionLines()` 判定：一致时仍只打印一行 `Version: <v>`；不一致时 `Version: <新> (installed)` + `Loaded:  <旧> (web PID N, started <ISO>) — restart dsh web to apply <新>`；读不到记录（更早版本或 web 未加载插件）时 `Loaded: unknown`，不猜。判定函数按 `Function.prototype.toString()` 注入生成物，模板与插件不会各写一套；`uninstall` 一并清理该记录 |
| 0.1.41 | **0.1.x 与 0.2.x** | **macOS 上 GUI 重启改由 launchd 执行，新 web 不再继承旧 web 的 TCC 身份**：过去 `spawnWatchdogRestart()` 在 web 进程里 `CP.spawn` 出 `watchdog --restart`，重启后的 web 是旧 web 的子孙进程，而 macOS 把「文稿 / 下载 / 完全磁盘访问」这类授权记在**责任进程**上 ⇒ 从 GUI 点重启后权限时有时无，终端 `dsh-daemon restart` 却正常。现在 darwin 优先 `launchctl submit` 一个 one-shot job（label 按 nonce 唯一），由 launchd 拉起 watchdog 执行重启。submit 的退出码不可信（实测不存在的程序也 exit 0），提交后用 `launchctl list <label>` 校验 ProgramArguments 含本次 nonce 并轮询 `PID`：探针超时/报错只标 `unverified` 且**不回退**，两次确认未注册才回退 native。请求文件可能被 resident watchdog 的 10s tick 抢先消费，故提交前先查 status，命中则报 `resident-watchdog` 或 `launchd:superseded`（都不重复提交）。Linux/Windows、`DSH_DAEMON_NO_SYSTEM=1`、launchctl 缺失、submit 失败仍走原有 native → shell 阶梯，顺序未动。真机（macOS 14.5）：新 web 的父进程是 launchd 名下的一次性 watchdog（PPID 1），`restart-status.spawn.mode=launchd:submit`，`~/Documents` 可读而 `~/Library/Mail` 由可读变 EPERM —— 身份确实换了 |
| 0.1.40 | **0.1.x 与 0.2.x** | **Windows 上 `update --apply` 从这一版起才真正可用**：`where pnpm` 常返回 PowerShell 版 `pnpm.ps1`，旧实现把它原样烘焙成可执行文件、再用 `shell:true` 交给 `cmd`，而 `cmd` 不执行 `.ps1`（交给文件关联 ⇒ **记事本**），更新从未开始、锁却留在盘上。现在安装期优先取同目录 `pnpm.cmd`（无则记 `powershell:` 标记），运行期 `.cmd`/`.bat` 走 `cmd.exe /d /s /c` 且路径逐项加引号、`.ps1` 走 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File`，**所有分支 `shell:false`**。同时**更新锁自愈**：不再只看文件存在——owner pid 已死立即回收、内容不可解析且超 60 分钟回收、存活则不抢占，释放前比对 token 绝不删别人的锁；pnpm 子进程有 30 分钟总超时（超时杀进程树、记 `error`、释放锁）。另新增排查手册 `docs/troubleshooting.md` |
| 0.1.39 | **0.1.x 与 0.2.x** | **Web 重启入口对旧版 dsh 可见**：按 dsh 版本自动选择设置槽位——`>= 0.2.3-alpha.3` 落到「设置 → 通用 → 更新」分组（原行为），`<= 0.2.2`（含 `0.2.2-rc.5`）落到通用列表；版本读不到时同样回退通用列表，因此任意版本至少有一行可见。两个槽位**结构上不会同时挂载**（不会出现两行）。新增受保护路由 `GET /dsh-daemon/client-info`（只回布尔值，不暴露版本号）。另修一条**从 0.1.30 一直潜伏**的测试时序断言：`restart-request` 里 `req2` 在 `done: healthy` 之后同步要求 `settled`，并发下会让发版门禁抖红（0.1.38 只修了同类中的 `held1`）|
| 0.1.38 | **0.1.x 与 0.2.x** | **只改测试与发版流水线，无运行时行为变化**：① `pluginless-health` 按 5 个观察窗口拆成独立文件（G/H/I/J/M），失败时直接指出**是哪个窗口**；② 测试 runner 新增 `--jobs N`（每文件一个子进程，输出按文件整块打印，锚点等待随并发缩放），`publish.yml` 按门禁切到 `--jobs 3` ⇒ 发版测试从 **9m31s 降到 3m41s**，真实 2 vCPU CI 实测 **3m26s**；③ 顺带修掉两条被并发照出来的既有 flake（`restart-request` 的 `settled` 断言与设计赛跑、慢名单夹具 500/250ms 在负载下反序）|
| 0.1.37 | **0.1.x 与 0.2.x** | 两个 follow-up：① **重启状态永不倒退**——所有写入在跨进程短锁内重读再合并，阶段单调（`requested < consumed < healthy < settled`，终态吸收），`recordSpawnResult` 只发无 phase 的补丁 ⇒ 不会再有「重启其实成功、页面却等 8 分钟报超时」；无 `node:fs` 的部署把 spawn 诊断写侧车 `.daemon-restart.spawn`（不再碰状态文件）；锁释放前比对 `<ms>:<pid>:<rand>`，绝不删别人的锁；状态写不进去时回 `503` 而不是假 `202`，`409` 增加 `superseded`，让「结果未知」降级 reload 而不是卡在「已被接管」。② **套件按文件预算**：`pluginless-health` 25 分钟、其余 15 分钟，`TIMEOUT` 不再混进 `FAIL` 也不进 `failing files`，汇总给 `RESULT:` 判定与 `slowest N`；`--timeout`/`--budget` 在 CI 下直接拒绝，参数拼错 exit 2 不再静默失效 |
| 0.1.36 | **0.1.x 与 0.2.x** | 修 issue #13 的 mac 韧性五连：① `discover()` 回退链（请求 body / 进程 env 的 `DSH_DAEMON_DSH_BIN`、`~/.local/bin/dsh`、**运行中的 dsh**、`~/.local/lib`、`dirname(execPath)/../lib`、`npm root -g`），空 catch 改为写 watchdog 日志；② Homebrew 的 `Cellar/node/<ver>` 换成稳定的 `<prefix>/bin/node`，CLI 不再写进 Cellar，`ProgramArguments[0]` 失效算 drift 并自愈；③ 安装时解析 pnpm 绝对路径（含 `corepack pnpm` 回退）+ plist/unit 写 `PATH`，没有包管理器时只记一次 `no-package-manager`；④ 安装设置持久化到 `<dshHome>/daemon/config.json`（解析后的布尔/毫秒值），升级重生成按 `override > env > config.json > 默认` 合并，不再把 `download` 悄悄改回 `restart`；⑤ reinstall 不再清 `.daemon-stopped`，仅 `start` 与 `uninstall` 清除。**旧安装需 `dsh_daemon_reinstall` 才能拿到新 plist 的 PATH/node 与 config.json**；同时加 issue #11 的 **Web 重启入口**：设置里一行「重启 DSH web」、可收藏的 `/dsh-daemon/ui` 控制页、`POST /dsh-daemon/restart`（`auth: required` + 严格同源，先回 202 再由 watchdog 分离执行），以及 `dsh_daemon_restart` 工具；**这是最后一次需要打开终端重启** |
| 0.1.35 | **0.1.x 与 0.2.x** | `status` / `dsh_daemon_status` 的健康行加 **uptime**：`Web server: ✅ healthy on 127.0.0.1:3080 (PID 90078) · up 2h 15m`。取的是本代 `WEB_STARTED`（每次 launch 与收养都会重置，所以它的年龄就是进程年龄），文件缺失（早期安装）时不显示，不编数字。两处共用同一个 `formatUptime()` 并按 `d`/`h`/`m`/`s` 取两级 |
| 0.1.34 | **0.1.x 与 0.2.x** | 修 issue #9「插件升级自动生成新配置时没有复用安装时的端口，导致无限重启」：包升级后插件启动会按 `GEN_VERSION` 重生成 `watchdog.js`，那条路径把 `DEFAULT_PORT`（3080）当占位符传给了 `discover()`，而 `discover()` 里**显式 portArg 的优先级最高**（高过 `ctx.webServer.port`、`DSH_WEB_PORT`、默认值）⇒ 生成物被写成 `const PORT = 3080`、`.daemon-port` 也被覆写成 3080。装在非默认端口的用户于是被 watchdog 盯着一个没人在服务的端口 ⇒ 永远「不健康」⇒ 无限重启。现在重生成先读安装时写下的 `.daemon-port` 并原样复用；文件缺失/不可读（早期版本装的）才交给 `discover()` 从运行中的 web 推断，而不是猜 3080。**已中招的安装需显式 `dsh_daemon_reinstall port=<真实端口>`** |
| 0.1.33 | **0.1.x 与 0.2.x** | 修「home 解析只信 shell ⇒ 在 dsh 的受管 shell 环境下丢掉 `DSH_HOME`，watchdog 被写进 `$HOME/.dsh`」：`discover()` 与 `homeAndDshHome()` 都用 `echo ${DSH_HOME:-$HOME/.dsh}` 反查 home，而那条 shell 由 dsh 的 shell 工具托管、不保证继承插件进程的 env —— `docker build` 里实测：镜像 `ENV DSH_HOME=/data1/.dsh`（同进程 `DSH_DAEMON_NO_SYSTEM=1` 生效），却把 watchdog 写成 `/root/.dsh/daemon/watchdog.js`，构建期断言随之失败。现在 home 与 dshHome **优先取 `process.env`**（`HOME`/`USERPROFILE`、`DSH_HOME`），shell 只作兜底；`discover()` 不再另抄一份反查，统一走 `homeAndDshHome()`。新增 `test/home-env-preference.test.js`：让 mock shell 故意丢掉 `DSH_HOME`/`HOME`，断言 watchdog 仍落在进程 env 的 `$DSH_HOME` 下 |
| 0.1.32 | **0.1.x 与 0.2.x** | 修「新版 dsh（首个含 `WebAuthPolicy` 的构建，即 `dsh-v0.2.2-rc.3` 之后的 master）起 `/health` 变 401 ⇒ daemon 认为 web 永远不健康 ⇒ 重启风暴」：新版 web server 把**所有注册路由**的默认 `WebAuthPolicy` 改成 `required`（`authPolicy(): auth ?? "required"`），而本插件的三条路由（`/health`、`/dsh-daemon/activity`、`/dsh-daemon/command`）都是给**不带 cookie** 的 watchdog / CLI 用的，于是全部 401 —— 健康探测永远失败、CLI 的 `install/reinstall/uninstall` 解析不到响应。现在三条路由显式声明 `auth: 'anonymous'`（与核心 `authentication-token` / `hmr` / `modules` 同一机制）；命令路由额外加了 CSRF 守卫（带 `Origin` 头的请求一律 403，CLI 的 curl 不带该头）。watchdog 侧同步补齐：v0.1.31 的「核心静态资源」判据此前只在 `/health` **404** 时生效，401 仍走重启路径 ⇒ 现在 `404 / 401 / 403` 一律纳入「dsh 活着但我们的路由不可用 ⇒ 重启无用」，5xx/超时仍按原阈值重启 |
| 0.1.31 | **0.1.x 与 0.2.x** | 修「`/health` 404 ⇒ 无限重启 + 每次重启弹一个浏览器页签」：`/health` 是**本插件自己注册**的路由，目标 profile 里插件没激活（装错 profile／插件加载失败／该 profile 的 `cordis.yml` 没这条）时它恒 404，watchdog 于是每约 5 分钟重启一次、每次都是新的一代、按代节流又允许开一次浏览器 ⇒ 桌面隔一阵子冒一个页签。现在用**核心静态资源**做正向存活判据：`GET /manifest.webmanifest` 200（或 `/` 返回 200/301/302/401/403，即核心 auth fence 在应答）就说明 dsh 本体活着。`/health` 404 **且**核心活着 ⇒ 插件没在服务，重启装不回插件 ⇒ **停止重启**，写 `.daemon-pluginless`，日志与 `status`/`dsh_daemon_status` 都给出可操作原因（`dsh_daemon_reinstall`）；核心也死了（连不上/超时/全 404）⇒ 才按原策略重启 |
| 0.1.30 | **0.1.x 与 0.2.x** | 修「`status` 里的 Web auth URL 永不刷新」：`dsh web` 的 token 行在插件 loader settle **之后**才打印，而 `/health` 早得多 —— 一次性 CLI（`restart`/`start`/`restart-pending`）在健康检查一过就 `process.exit()`，把 `seedWebAuth()` 的轮询定时器连根丢掉（不写 `.web-auth-url`、不打日志、连 90s 超时日志都没有），长驻 watchdog 又不补课，URL 就永久钉在上一代死 token 上，还标着 `valid while this web process runs`。现在：seed 链可 await（CLI 独立上限 `DSH_DAEMON_AUTH_WAIT`，默认 20s，到点正常退出并提示 not captured，由下一个健康 tick 补齐）；落盘本代日志锚点 `.dsh-web.logoffset`（旧代 token 永不当作 current，反向分块扫描 ≤8MB）；长驻 watchdog 每个健康 tick 自愈（每代一次、single-flight）；浏览器按**进程代**节流 `.web-auth-opened`；`dsh-daemon status` 与 `dsh_daemon_status` 两处只在 token 属于当前进程时才标 valid，否则明说 `stale` / `not captured yet`（工具侧此前根本没有这一行） |
| 0.1.29 | **0.1.x 与 0.2.x** | 自动更新加 dsh 兼容门禁：每版在 `package.json` 声明 `dsh.requires.dsh`，更新前比对客户端已装 dsh 版本，**不满足/未声明/读不到就跳过自动升级**（`dsh-daemon update --apply` 可人工强制）；更新检查改为 2 次尝试 + 15s 预算，错误细分为 timeout / DNS / HTTP / 连接失败，status 显示上次成功检查时间 |
| 0.1.28 | **0.1.x 与 0.2.x** | 修「健康检查误杀 + 重启风暴」：`/health` 单次预算 5s → **20s**、失败阈值 3 → **5**（~50s 真超时才重启）；tick 串行（`tickBusy`）+ `launch()` 单飞，杜绝同一秒拉起两个 dsh web（`EADDRINUSE`）；**收养**未托管但正在服务的 dsh web（纠正 pid 文件）而不是再拉一个；停进程前校验「这个 PID 真的是 dsh web」（PID 复用不误杀）；`status` 报出 pid 文件与实际监听者不一致；非 JS 入口（`dsh.ps1`/`.cmd` shim）拒绝启动并明确报错 |
| 0.1.27 | **0.1.x 与 0.2.x** | 健康检查间隔默认 30s → **10s**（自愈更快）；新增 `dsh-daemon logs` 与 `dsh_daemon_logs`：dsh web 启动失败时像 systemctl 一样打印明细入口（web + watchdog 日志尾部、`/health`、PID、启动时长） |
| 0.1.26 | **0.1.x 与 0.2.x** | 启动宽限期：`dsh web` 启动慢（大插件集、冷缓存）时不再被 watchdog 按 90 秒判死反复重启，宽限期内不计健康失败（`DSH_DAEMON_STARTUP_GRACE`，默认 5 分钟）；停旧进程改为先 SIGTERM 再 SIGKILL 并等端口真正释放（修 `EADDRINUSE` 连锁失败）；`status` / `start` 如实报「仍在启动」 |
| 0.1.25 | **0.1.x 与 0.2.x** | 适配 0.2.x 的 shell 服务改名：`run(spec)` → `execute(spec)` + 句柄 `result()`（0.2.1 上 `reinstall` 曾报 `shell.run is not a function`），并兼容两种结果形状 |
| 0.1.24 | 0.1.x（0.2.x 部分路径不可用） | OIDC 发布流水线；未适配 0.2.x shell API |
| 0.1.23 | ≥ `0.1.2-alpha.1`（token 认证起） | 注册漂移自愈、status 如实上报注册状态、拒绝易失 DSH_HOME |
| 0.1.21–0.1.22 | 同上 | 单实例守卫校验 cmdline、dsh web 显式传 cwd |
| 0.1.20 | 同上 | `DSH_DAEMON_TRUSTED_HOST`：反代场景下给 dsh web 追 `--trusted-host` |
| 0.1.19 | 同上 | 自动开浏览器补齐 token 认证的入场 cookie |
| ≤ 0.1.18 | ≥ `0.1.0-rc.8`（`--no-open` 起） | 更早的 dsh 没有 `--no-open`，watchdog 启动时会跳过该参数 |

两个门限常量取自代码（`lib/index.js`）：`DSH_NO_OPEN_MIN = 0.1.0-rc.8`、`DSH_TOKEN_AUTH_MIN = 0.1.2-alpha.1`。
dsh 侧与 daemon 交互的接口只有三处：web 启动参数、`/health` 探活、以及注入的 `shell`/`fs` 服务 —— 后者是 0.2.x 唯一改过的地方。

---

# dsh-daemon

[中文](README.md) | [English](README.en.md)

将 **DeepSeek Harness** 网络服务（`dsh web`）注册为**自启动、自愈**的后台服务。

安装后，`dsh web` 将：

- 登录时自动启动（LaunchAgent `RunAtLoad` / systemd `WantedBy=default.target` / cron `@reboot`）
- 睡眠唤醒后自动重启
- 自愈：watchdog 每 **10 秒**（可配置）健康检查一次 `http://127.0.0.1:<port>/health`，连续 3 次失败后重启服务
- 慢启动安全：刚拉起的 `dsh web` 处在**启动宽限期**（`DSH_DAEMON_STARTUP_GRACE`，默认 5 分钟）内时，健康检查失败不计入重启阈值，进程也不会被杀
- 不依赖当前会话：watchdog 是独立生成的脚本，而非内存中的插件

安装/卸载**永远不会触碰**当前正在运行的会话。

> 账号对应关系（npm scope / GitHub 账号）见 [GLOSSARY.md](GLOSSARY.md)。

---

## 使用方式

### 方式 A —— 用 `dsh plugin` 安装（v0.1.9+，推荐）

1. 用官方插件管理器将包安装到 **web profile**（在 profile 目录内运行 pnpm，使 loader 能解析到它；仅全局安装不够——见下）：

   ```bash
   dsh plugin --profile web add @chenkai114/dsh-daemon
   ```

   （需要 PATH 上有 `pnpm`——用 `corepack enable` 一次性启用。）

   > 为什么不能只 `npm install -g`？loader 以 Node ESM 解析导入 `name:` 行，解析锚点是 profile 目录（`~/.dsh/profiles/web/`）；全局 `node_modules` 不在该解析链上（`NODE_PATH` 对 ESM 无效）。profile 自己的 `node_modules`——由 pnpm 管理——才是包可达的原因。

2. 重启 `dsh web`。包声明了 `dsh.bundle` manifest，`dsh plugin add` 会把它自动加入 `dsh.profile.bundles`，启动时作为 bundle 层挂载——**不需要**（也**不应该**）再手动往 `~/.dsh/profiles/web/cordis.patch.yml` 里 insert 同一行，否则会触发 `duplicate loader entry id: dsh-daemon` 启动失败。

   九个 `dsh_daemon_*` 工具即可供每个 agent 使用——直接让 agent 运行 `dsh_daemon_install`。

以后升级：`dsh plugin --profile web update @chenkai114/dsh-daemon`（并重启）。

> ⚠️ 从 v0.1.8 及更早版本升级：如果你之前按旧文档在 `~/.dsh/profiles/web/cordis.patch.yml` 里手动加过 `- insert: dsh-daemon` 行，升级后必须**删掉那一行**（保留文件里其他内容），否则 bundle 层 + 手动层会插入同一个 `id: dsh-daemon` 两次，`dsh web` 启动时报 `duplicate loader entry id`。删除后重启即可。

> 权限说明：daemon 管理用户级系统服务（LaunchAgent plist、`$DSH_HOME` 下的状态文件），因此插件对其文件与命令操作请求 `danger-full-access`。若部署拒绝提权，工具会以沙箱拒绝失败。

### 方式 B —— 动态 Cordis 插件（无需安装）

将 `lib/index.js` 的内容粘贴到 `cordis_define` 的 `code.host` 字段并运行。这正是插件在真实会话中开发与验证的方式：沙箱提供 `harness` 全局，文件以 `return plugin;` 结尾。

### 端口

默认端口为当前监听的 `webServer` 端口（通常 `3080`），其次 `DSH_WEB_PORT`，再其次工具显式 `port` 参数。更换端口后运行 `dsh_daemon_reinstall`。

---

## 架构

守护进程是一个**watchdog 监督者**，由三部分组成。

### 1. 平台注册

一个按用户注册的服务，负责在登录时启动 watchdog 并保持其存活：

| 平台 | 机制 |
| --- | --- |
| macOS | LaunchAgent `~/Library/LaunchAgents/com.deepseek-ai.dsh-watchdog.plist` —— `ProgramArguments=[node, watchdog.js]`、`RunAtLoad`、`KeepAlive{SuccessfulExit:false}`、`ThrottleInterval=10`，环境变量携带 `DSH_WEB_PORT` 与 `DSH_HOME`。通过 `launchctl load -w` 加载。 |
| Linux | systemd 用户单元 `~/.config/systemd/user/dsh-watchdog.service` —— `Type=simple`、`Restart=always`、`RestartSec=10`、`StartLimitIntervalSec=0`；通过 `systemctl --user enable --now` 启用。systemd 不可用时回退为 cron `@reboot` 条目。 |
| Windows | VBS 启动器 + 计划任务 —— 任务 `DshWatchdog`（XML 在 `$DSH_HOME/daemon/dsh-watchdog-task.xml`，UTF-16LE）在登录时运行 `wscript.exe //B dsh-watchdog.vbs`；VBS 设置 `DSH_WEB_PORT`/`DSH_HOME` 并以隐藏窗口启动 `node watchdog.js`。`RestartOnFailure` PT1M/999，`MultipleInstancesPolicy=IgnoreNew`。通过 `schtasks /Create` 注册。 |

> Windows 支持按 macOS/Linux 的同等行为实现（插件的 shell 层在 win32 下切换到 PowerShell，即 DSH 的 shell 执行器），但尚未在真实 Windows 机器上验证。

### 2. watchdog 循环

生成的独立脚本 `$DSH_HOME/daemon/watchdog.js`（零依赖，任意 Node ≥ 18 可运行，无需会话）：

- 将自身 PID 写入 `.dsh-watchdog.pid`；SIGINT / SIGTERM / SIGHUP 清理后退出；单实例锁拒绝重复的 watchdog
- 启动时若 `http://127.0.0.1:<port>/health` 不健康，则拉起 web 服务（`node <dsh> web --port <port>`，分离运行，输出到 `logs/dsh-web.log`）
- 之后每 10 秒（可通过 `DSH_DAEMON_HEALTH_INTERVAL` 配置）：
  - 存在 `.daemon-stopped`（用户暂停监控）或 `.daemon-restart.lock` 较新（< 120 秒，重启进行中）时跳过；
  - tick 间隔超过 90 秒（睡眠唤醒）时重启服务；
  - 服务仍在**启动宽限期**内（`.dsh-web.started` 距今 < `DSH_DAEMON_STARTUP_GRACE`，默认 5 分钟）且进程存活时，只记录「仍在启动」，不计失败、不重启——大插件集/冷缓存的 `dsh web` 可能几十秒到几分钟才对外提供 `/health`，旧的「90 秒判死」会让它永远起不来；
  - 进程已消失（崩溃、激活期 `EADDRINUSE`、OOM）时立刻重启，不等满 3 次失败；
  - 连续 3 次健康检查失败后重启服务（进程存活但超过宽限期仍未健康）；
  - 停旧进程先发 SIGTERM，等待最多 8 秒（`dsh web` 会优雅退出并释放监听端口），仍不退再 SIGKILL；随后等端口真正空闲（最多 5 秒）才拉起新进程，避免新进程在插件激活期报 `EADDRINUSE` 而秒退；
  - `.daemon-installed` 标记消失（已卸载）时退出；
- 日志写入 `logs/watchdog.log`（5 MB × 3 轮转）。

### 3. daemon 感知的 start / stop

- `dsh_daemon_stop` 写入 `.daemon-stopped`（watchdog 不再重启服务），并停止正在运行的托管服务。
- `dsh_daemon_start` 清除该标记、确保 watchdog 运行，并在服务不健康时拉起它。

---

## 工具

插件包含 Host 侧 + 一个手写的浏览器半边（`lib/client.js`），注册 9 个可供模型调用的工具：

| 工具 | 功能 |
| --- | --- |
| `dsh_daemon_install` | 生成 `watchdog.js` 与状态文件，写入 LaunchAgent plist（或 systemd 单元 / cron 条目、Windows 的 VBS + 计划任务），立即启动 watchdog。可选 `port` 参数。 |
| `dsh_daemon_uninstall` | 停止 watchdog，卸载并删除平台注册，清除全部状态文件。 |
| `dsh_daemon_reinstall` | 先卸载再安装（升级 dsh 或更换端口后使用；同时按当前自动更新配置重新生成 watchdog）。 |
| `dsh_daemon_status` | 安装时间、端口、本地/最新版本、更新状态、watchdog PID/存活、手动停止标记、服务健康、最近日志。服务不健康时额外打印 `Details:` 行指向 `dsh_daemon_logs`。 |
| `dsh_daemon_logs` | dsh web 启动失败的明细入口：web 服务 stdout/stderr 日志尾部 + watchdog 日志尾部，附当前 `/health`、web PID 与本次启动时长。可选 `lines`（默认 50）与 `source`（`all`/`web`/`watchdog`）。终端等价命令 `dsh-daemon logs`。 |
| `dsh_daemon_start` | 清除停止标记，确保 watchdog 运行，服务不健康时拉起。 |
| `dsh_daemon_stop` | 写入停止标记（watchdog 不再重启），停止托管服务（若有）。绝不触碰当前会话。 |
| `dsh_daemon_restart` | 重启 daemon 托管的 `dsh web`。**会重启当前会话所在的服务**：GUI 断开并重连、页面自动刷新，进行中的回合可能被中断。先返回，约 10s 后由 watchdog `--restart` 执行（macOS 优先经 launchd，失败才分离 spawn；让回合有机会把警告说完）。 |
| `dsh_daemon_update` | 检查新版本（默认 `apply: false`）或下载并应用（`apply: true`）。也是大版本变更的人工入口。 |

### 命令行（`dsh-daemon`）

`dsh_daemon_install` 还会在 node 的 `bin` 目录（PATH 内）生成一个轻量 **`dsh-daemon`** 命令，无需打开 GUI 即可在终端控制 daemon：

| 命令 | 功能 |
| --- | --- |
| `dsh-daemon status` | 与 GUI 工具相同的状态。 |
| `dsh-daemon restart` | **立即**重启 `dsh web`（杀掉端口上的进程并拉起新进程，无需等待健康循环），返回前已验证健康。 |
| `dsh-daemon start` | 清除停止标记；watchdog 缺失时启动；web 不健康时拉起。 |
| `dsh-daemon stop` | 写入停止标记并杀掉 web 服务（包括手动启动的）。 |
| `dsh-daemon logs` | 查看明细：web 日志与 watchdog 日志尾部（`-n 100` 指定行数，`--web` / `--watchdog` 只看一个）。dsh web 启动失败时用这个命令。 |
| `dsh-daemon update` | 检查 registry（加 `--apply` 下载并应用）。 |
| `dsh-daemon install` / `uninstall` / `reinstall` | 注册类操作，由插件通过其 `/dsh-daemon/command` 路由执行——需要 `dsh web` 处于运行状态（上面的监督类命令通过 watchdog 脚本独立工作）。 |
| `dsh-daemon help` | 用法说明。 |

`restart`/`stop` 会中断所有打开的会话，与手动 `pkill` 效果相同——若直接拉起失败，watchdog 会在下一个健康周期重新拉起 web 服务。

#### 启动失败的明细入口

像 `systemctl` 在服务启动失败时打印「用 journalctl 看明细」一样，daemon 的每条失败信息都指向同一个命令：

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

- `dsh-daemon logs` 默认打印两个日志各 50 行，末尾给出 `tail -f` 实时跟踪命令；
- 第一次诊断头先回答三个关键问题：`/health` 是否在服务、托管的 web PID 是否存活、本次启动多久（还在启动宽限期内就不算失败）；
- 沙箱/无终端场景可用工具 `dsh_daemon_logs`（参数 `lines`、`source`）拿到同样的内容；
- 日志文件位置固定：`$DSH_HOME/daemon/logs/dsh-web.log`（web 的 stdout/stderr，启动崩溃的原因就在这里）与 `$DSH_HOME/daemon/logs/watchdog.log`（watchdog 的决策过程）。

### Web 里的重启入口（v0.1.36，issue #11）

更新插件后 DSH 经常提示「需要重启」，但 Web GUI 没有重启按钮，只能开终端敲
`dsh-daemon restart`。v0.1.36 把入口放到了三个地方：

1. **设置 → 通用（General）→ 更新（Updates）** 分组里的一行「重启 DSH web」。
   它由手写的 `lib/client.js` 提供（闭包工厂 + `window.__ModuleLoader__.load`，只
   `require('react')`，**没有新增构建链**）。按钮先查 `/dsh-daemon/activity`：有回合/作业在跑时
   会**二次确认**并说明数量。确认后 `POST` 重启路由拿到 `nonce`，再轮询
   `/dsh-daemon/restart-status?nonce=...`：只有 watchdog 把**本次 nonce**写成 `settled`（新进程的
   插件加载完成）才刷新，`healthy` 只是「/health 已应答」，会继续等（见下面的阶段表）；
   `failed`/超时会明确报失败并指向 `dsh-daemon logs`。**不再用 `/health` 200 猜结果**（旧进程
   也会 200）。轮询上限由服务端按 `DSH_DAEMON_STARTUP_GRACE` 推导（默认 8 分钟，永远 ≥
   启动宽限 + 2 分钟）；cookie 按 **host** 作用域、签名 key 持久，重启后登录态保持。
   > **这是最后一次需要打开终端重启。** host 半边（几乎每个版本都会改 `lib/index.js`）升级后
   > 仍需重启一次才生效，但入口就在 Web 上；新 client row 也需要一次 entry 重建才会出现。
   > 之后 client bundle 的更新由 client-hmr 的 stat 轮询自动生效、旧行由 `ctx.effect` 释放，
   > 不需要再重启。
   > 在没有 `dsh.client` 支持的旧 dsh 上，控制页仍是可用的兜底入口。
2. **控制页**（与 GUI 同 host:port 的 `/dsh-daemon/ui`）：自包含 HTML（内联 CSS、无外部资源、
   不做裸 DOM 注入），显示安装/端口/PID/监控状态，一个「重启 dsh web」按钮，恢复后自动刷新。
   可收藏。`dsh-daemon status` 与 `dsh_daemon_status` 都会打印：
   `   Restart:  /dsh-daemon/ui on the GUI host:port (port 3080); or Settings → General → Updates in the web GUI`
3. **`dsh_daemon_restart` 工具**：同样是「先返回、约 10s 后再执行重启（macOS 优先经 launchd）」，描述里明确写了要先告知用户
   会重启当前会话所在的服务。

#### `status` 里的 installed 与 loaded

升级 profile 里的包之后、**重启 dsh web 之前**，磁盘上已经是新版本，运行中的 web 仍在执行旧代码。
因此两处 status（生成的 `watchdog.js --status` 与 `dsh_daemon_status` 工具）都分开表述：

```
   Version: 0.1.41 (installed)
   Loaded:  0.1.40 (web PID 7128, started 2026-12-14T15:45:12Z) — restart dsh web to apply 0.1.41
```

- 两者一致时只打印一行 `   Version: <v>`，保持原输出简洁；
- 不一致时上一行标 `(installed)`，下一行说明运行中的 web 加载的是哪一版、PID 与启动时间，并明确「重启才生效」；
- 读不到运行时记录时（更早版本的插件、或 web 还没加载到插件）`Loaded` 报 `unknown`，不猜。

运行时记录是 web 进程加载插件时写下的 `$DSH_HOME/daemon/.dsh-plugin-runtime.json`
（`{version, pid, startedAt}`），两处 status 读同一份，`uninstall` 一并清理。判定逻辑是同一个
`runtimeVersionLines()`，生成 watchdog 时按 `Function.prototype.toString()` 注入，模板与插件不会各写一套。

#### 设置槽位随 dsh 版本自动选择

这一行注册到哪个设置槽位，由运行中的 dsh 版本决定（阈值 **0.2.3-alpha.3**）：

- dsh **≥ 0.2.3-alpha.3**：显示在 **设置 → 通用 → 更新（Updates）** 分组里
  （分组槽位 `settings.general.group.updates.item` 由该版本引入）；
- dsh **0.2.2 及更早**：显示在**未分组的通用列表**里（平铺槽位 `settings.general.item`）。

两个槽位**不会同时注册**：平铺槽在 0.3.0 里仍然被渲染，同时注册会看到两行。客户端挂载前向
`GET /dsh-daemon/client-info` 询问一次（2 秒上限）；请求失败、非 2xx、JSON 不合法或版本未知时
**保守回落到平铺槽位**——它对 0.2.2 和 0.3.0 都有效，宁可这一行出现在未分组列表，也不让它
因为槽位不存在而静默消失。

`/dsh-daemon/ui` 控制页在**所有版本**都可用，不依赖 client row，也不受这个槽位选择影响。

#### 请求文件兜底与可判定结果

- 路由/工具在返回 `202` 前写入两份状态：`.daemon-restart.request`（`{nonce, port, at}`）与
  `.daemon-restart.status`（`phase: requested`）。watchdog 每个 tick 检查请求文件，
  **先原子 rename 抢占/消费再执行重启**（consume-then-act），所以重启进程中途被杀也不会留下
  文件导致无限重启；重复 tick 不会二次重启。
- tick 会校验 payload 的 `port`（防止多 profile/错误实例消费）与 TTL（150 秒），
  stop/uninstall 遗留的文件不会在 reinstall 后触发莫名重启。
- 快路径仍优先：macOS 上先把同一份 watchdog 命令交给 launchd（`launchctl submit -l
  com.deepseek-ai.dsh-restart-<nonce>`），由 launchd 拉起的一次性 watchdog 执行重启；
  launchctl 缺失、submit 失败或 job 未注册时回退 `detached` 原生 spawn（POSIX 即 `setsid`）。
  `require` 不可用时按 dsr 的阶梯 python3（`start_new_session=True`）→ perl（`POSIX::setsid`）
  → `setsid -f` → 最后才 nohup，并明确警告「可能被 `kill(-pgid)` 连坐，靠请求文件兜底」。
  请求文件的消费顺序不变；macOS 为什么这样、最小环境等已知限制见[排查手册](https://github.com/chenkai2/dsh-daemon/blob/main/docs/troubleshooting.md) §6。
- 重启锁带 owner PID：owner 被杀（正是连坐场景）时下个 tick 立即回收，而不是干等 120s TTL；
  请求 TTL 150s ≥ 锁 TTL 120s，且只有锁真的可回收时才判过期，避免 pid 复用时丢掉一次按键。
- watchdog 完成后写一条可判定日志：
  `[restart] done: healthy on 127.0.0.1:<port> (gen <pid>) trigger=request-file nonce=<nonce>`
  （失败是 `[restart] failed: unhealthy ...`）。`dsh-daemon logs` 里 grep `[restart] done:` 即可判定。
- `GET /dsh-daemon/restart-status?nonce=...`（`auth: 'required'`）只返回非敏感字段
  （nonce/phase/at/port/gen/settledBy/error/spawn 摘要），供客户端或脚本核对本次重启。`gen` 是
  `.dsh-web.started` 代次锚点，nonce 仍是主标识。`spawn.mode` 记这次实际走了哪条路：
  `launchd:submit`（macOS，已交给 launchd；可带 `unverified`）、`resident-watchdog`
  （resident watchdog 的 tick 已先消费请求，未重复提交）、`launchd:superseded`（更新的 nonce
  拥有记录，不回退）、`native` / `ladder:<python3|perl|setsid|nohup>`（回退路径）；回退时
  `spawn.attempted` 保留被回退掉的 launchd 诊断：`launchd:failed` / `launchd:unregistered` /
  `launchd:invalid-nonce` / `launchd:no-launchctl` / `launchd:no-child-process`。
  未列出的 `native:error` / `ladder:failed` 属异常态（快路径连 spawn 都没成功）；`spawn.pid` 只进日志、不进 status。
  `unverified: true` 表示 launchctl 已接受提交，但注册状态无法确认（探针失败），或 job 已注册
  却 ~1.2s 内没看到 PID（尚未起进程 / 已消失）；本次重启仍由请求文件兜底，且**不**触发回退，
  否则两个 watchdog 会抢同一次重启。
- **就绪阶段（页面什么时候刷新）**：`requested → consumed → healthy → settled`。
  `healthy` 只证明 `/health` 已应答 200，**不等于 GUI 可用**：`dsh web` 的插件 loader 在
  `/health` 之后才跑完，本机实测「停止 → 拉起」3.0s，而 token 行要到 **+20.3s** 才出现，
  中间十几秒页面回来只会转圈。`settled` 才是刷新点，由 watchdog 在**同一条记录**上推进，
  并写明 `settledBy` 记的是**哪种观察**：
  - `settledBy: 'token'` —— `seedWebAuth()` 写入 `.web-auth-url`（token 行 = 本代 loader 已
    settle），是「新一代真的就绪」；
  - `settledBy: 'timeout'` —— 没有 token 可等（dsh < `DSH_TOKEN_AUTH_MIN`、或 token 行始终不
    出现），以现有的有界 auth 等待（`DSH_DAEMON_AUTH_WAIT`，默认 20s）到期为 settle 点。
    **这个到期判定是终局、不做事后纠正**：等待窗口就是这个流程唯一的观察窗口，更慢的 loader
    会留下一条 `'timeout'` 记录 —— 页面据此说「插件可能仍在加载」而**不**说「重启完成」。
    取舍是有界的：最多像本功能之前那样刷新进一个还在启动的 GUI，**永不**假报失败、永不挂死。
  推进受 **nonce + 代次** 双重保护：更新的按键（不同 nonce）或自愈重启（不同 `gen`）的记录
  绝不会被旧流程改写。**阶段单调**：同一 nonce 内只会沿
  `requested < consumed < healthy < settled` 前进，`settled` / `failed` / `skipped` 是**吸收态**
  （终态不会被更旧的观察覆盖，`failed`/`skipped` 尤其不会因为一条迟到的 `spawn` 结果被"洗成"
  成功）；快路径的 `spawn` 结果只做**无 phase 的诊断合并**，因此可以附在任意阶段（含终态）上，
  但永远不移动阶段。
- **降级规则**：客户端与控制页在只看到 `healthy` 时显示「重启完成，正在等待插件就绪…」并
  继续轮询；60 秒内没有 `settled` 就**照旧刷新**并说明「已等待 60 秒仍未收到插件就绪信号」——
  不挂死，也不谎报完成。`failed` / `skipped` / 409（被接管）/ 轮询超时的处理不变；旧 watchdog
  根本不写状态（`fallback:false`）时仍是「结果未知 + `dsh_daemon_reinstall`」，不会去等一个
  永远不会来的 `settled`。
- **`healthy` 也算「进行中」**：就绪闸门会让记录在 `healthy` 上停留最多一个有界 auth 等待
  （~20s），所以路由的进行中守卫把它一并算进去（`409` + 剩余时间）。否则第二个外部请求在这
  个窗口里会被接受：≥15s 会真的再重启一次、把快就绪的 GUI 杀掉；<15s 会写一条 `skipped`，
  而第一个调用方只会拿到 nonce 不匹配 —— 两边都不刷新。`settled` 是终态，不阻挡下一次按键。
- 状态写入用 tmp+rename（读不到半截 JSON）；读-改-写另外持有**短锁** `.daemon-restart.status.lock`
  （内容 `<epoch-ms>:<pid>:<rand>`，临界区只有两次文件操作；owner 已死或超过 5 秒可立即回收；
  释放前**比对 owner**，丢过锁的持有者不会删掉新持有者的锁；**拿不到锁就跳过这次更新** ——
  状态是诊断，永不阻断重启。代价是已知的：锁的等待是同步的，最坏阻塞调用方事件循环 200ms）。
  plugin 与 watchdog 是**两个进程**，两边都走同一把锁 + 同一套单调合并，所以「读到旧记录 →
  别人推进 → 写回旧阶段」不可能再发生。
- 没有 `node:fs` 的部署（动态沙箱）**根本无法加锁**，所以那条分支里快路径的 `spawn` 诊断写到
  侧车文件 `.daemon-restart.spawn`（`{nonce, at, spawn}`），**完全不碰**状态记录 —— 该分支结构上
  不可能倒退阶段；`GET /dsh-daemon/restart-status` 只在该侧车的 nonce 与当前记录一致时把它合并回响应。
- **`requested` 写不进去就干脆不重启**：状态写入被锁超时丢弃（或状态目录不可写）时，路由回
  `503 {action:'retry'}`，并且**不写请求文件、不 spawn**；`dsh_daemon_restart` 工具返回明确的
  失败文本。否则调用方只会拿到一个服务端永远不认识的 nonce，页面误显示「已被更新的请求接管」。
  nonce 只接受 `[A-Za-z0-9_-]{1,64}`，不合法直接丢弃并记日志。
- nonce 只有一个来源：路由生成后同时写进 status(requested)、请求文件、`--nonce=` 快路径参数，
  后续 consumed/healthy/settled/failed 全部沿用同一个值；不会出现一次点击重启两次。
- 状态接口对 nonce 不匹配返回 `409 {phase:'mismatch', superseded}`：`superseded:true`（记录里的
  nonce 确实更新）时客户端/页面按终态显示「已有更新的重启请求接管」，不会一路重试到超时；
  `superseded:false` 表示**记录里没有比本次更新的 nonce**（本次的 `requested` 根本没落盘），
  按「结果未知 → 降级 reload」处理 —— 否则页面会停在「被接管」而**永不刷新**，把一次可能
  已执行的重启变成死路。
- **`skipped` 诚实上报**：`MIN_RESTART_GAP_MS`（15 秒）跳过本次 launch 时，status 写 `skipped`
  而不是 `healthy`；客户端/页面显示「当前进程刚启动不足 15 秒，本次未重启（已是最新）」。
- **watchdog 不活**：`restartTarget()` 校验 `.dsh-watchdog.pid` 对应的进程；不活直接 `409 +
  dsh_daemon_start`（或 `dsh_daemon_reinstall`），不会发 202 让用户空等 8 分钟。
- **旧 watchdog 降级**：升级后若生成物尚未重生成（不认识请求文件/状态），202 会带
  `fallback:false` 并在 message/日志里提示 `dsh_daemon_reinstall`；此时快路径仍会重启，但
  没有兜底与结果记录（客户端会明确显示「结果未知」而不是假装成功）。
- **已知限制**：状态目录是 `$DSH_HOME/daemon`（不按 profile 分），多个 profile 共享同一
  `DSH_HOME` 时靠请求 payload 的 `port` 校验避免错消费；两个 profile 恰好同端口仍可能互相影响。
- **已知限制（consume-then-act 的取舍）**：claim 之后、`restartBody()` 之前被杀时，请求已被
  消费、web 仍健康、status 停在 `consumed`；客户端会在轮询超时后如实报错。这是刻意换来的
  「最多丢一次按键，但绝不假报成功」。
- **已知限制（安装形态残余）**：consumer 自身可能是 `nohup` 子进程（Linux `systemctl enable`
  之后，或 macOS launchctl 的回退路径），`kill(-pgid)` 仍可能在中途把它一起带走，且此时没有
  supervisor 兜住 ⇒ web 可能停着。这属于既有安装形态的风险，本 PR 不修。

#### 路由与安全模型

- `POST /dsh-daemon/restart`、`GET /dsh-daemon/ui` 与 `GET /dsh-daemon/restart-status` 都声明
  **`auth: 'required'`**：只有带 DSH 会话 cookie 的已认证 GUI 会话能调用（不是像 `/health`
  那样的匿名路由）。
- 重启路由额外做**严格同源比较**：请求带 `Origin` 时，只允许它与本请求的 `Host` 完全一致
  （scheme 为 http/https，host/port 逐字比较），否则 `403`。**不能照抄**
  `/dsh-daemon/command` 的「带 Origin 就 403」守卫 —— 浏览器对**同源 POST 也会带 `Origin`**。
- 不带 `Origin` 的请求会被放行，原因只有一条：`auth: 'required'` 已经要求会话 cookie，
  而浏览器无法在跨站 POST 中省略 `Origin`。
- 触发方式与 CLI 完全相同：执行 `node <watchdog.js> --restart`（macOS 优先经 `launchctl submit`
  交给 launchd，失败再分离 spawn；watchdog 自己持有重启锁、pid/端口簿记与健康等待），**不会**在
  handler 里直接杀进程 —— 否则响应还没写完进程就没了。
- 未安装（没有 `watchdog.js`）→ `409` + `dsh_daemon_install`；监控已暂停（`.daemon-stopped`）
  → `409` + `dsh_daemon_start`；两种情况都不会 spawn。
- 控制页对所有插值做 HTML 转义，并带 CSP 与 `nosniff`；脚本只请求同源的
  `/dsh-daemon/activity`、`/dsh-daemon/restart` 与 `/dsh-daemon/restart-status`。

> 需要 dsh 暴露 `webServer.register`（0.1.x / 0.2.x 均可用）。在 dsh < `0.2.2-rc.3` 这类没有
> `WebAuthPolicy` 的构建上，`auth` 声明会被忽略，此时唯一守卫是严格同源比较；这与
> `/dsh-daemon/command` 的现有信任模型一致（能访问本机端口的进程本来就能执行
> `dsh-daemon restart`）。client row 只在支持 `dsh.client` 的 dsh 上出现。

### 状态文件（`$DSH_HOME/daemon/`，`$DSH_HOME` 默认为 `~/.dsh`）

```
daemon/
├── watchdog.js            # 生成的 watchdog 脚本（独立、零依赖）
├── .daemon-installed      # 安装时间戳标记
├── .daemon-port           # 被监督的端口
├── .daemon-stopped        # 暂停标记：watchdog 不再重启服务
├── .daemon-restart.lock   # 重启进行中标记 `<epoch-ms>:<pid>`（TTL 120 秒；owner 已死可立即回收）
├── .daemon-restart.request   # Web/工具写入的重启请求 {nonce, port, at}（150 秒 TTL；下一 tick 原子消费）
├── .daemon-restart.status    # nonce 作用域的重启结果 {nonce, phase, at, port, gen, error?, spawn?}；phase 单调，settled/failed/skipped 为吸收态
├── .daemon-restart.status.lock   # 状态读-改-写短锁 `<epoch-ms>:<pid>:<rand>`（TTL 5 秒；owner 已死可立即回收；丢锁者不删别人的锁）
├── .daemon-restart.spawn     # 仅在无 node:fs 的部署里用的 spawn 诊断侧车 {nonce, at, spawn}
├── .daemon-restart.request.consuming.<nonce>.<ts>  # 已被抢占的请求（消费后即删；异常残留 120 秒后清理）
├── .dsh-watchdog.pid      # watchdog PID
├── .dsh-web.pid           # 托管 web 服务 PID
├── .daemon-update.lock    # 更新进行中锁 `<pid>:<epoch-ms>`（并发保护；owner 已死或内容不可解析且超过 60 分钟 → 下次检查自动回收）
├── .daemon-update-pending # 已下载待重启生效的更新
├── .daemon-update-check.json  # 最近一次更新检查结果（状态显示用）
├── dsh-watchdog.vbs       # Windows：隐藏的 wscript 启动器
├── dsh-watchdog-task.xml  # Windows：计划任务 XML（UTF-16LE）
└── logs/
    ├── watchdog.log       # watchdog 日志（5 MB × 3 轮转）
    └── dsh-web.log        # watchdog 拉起的 web 服务输出
```

---

## 自动更新

watchdog **启动时及每 6 小时**检查 npm registry，并用 pnpm 更新 profile 目录中的 `@chenkai114/dsh-daemon`：

- **版本策略**：同 major 版本（0.1.3 → 0.1.4、0.2.x → 0.2.y）自动更新；major 变更（0.x → 1.x、1.x → 2.x、…）仅提示，需人工执行 `dsh_daemon_update` 工具。
- **dsh 兼容门禁**：除 daemon 自身版本外，还要求新版本声明的 `dsh.requires.dsh` 与本机已装 dsh 版本相符；不满足、未声明或读不到本机 dsh 版本时**只提示、不自动安装**（`dsh-daemon update --apply` 可强制）。
- **更新模式**（`DSH_DAEMON_UPDATE_MODE`）：
  - `restart`（默认）：下载完成后，watchdog 每 30 秒轮询插件的 `/dsh-daemon/activity` 端点（进行中的回合 + 后台任务），仅在安静窗口后重启 `dsh web`——进行中的对话或任务会推迟重启直到结束。端点不可达（插件未挂载）时，仍会在 `DSH_DAEMON_DEFER_MAX` 之后重启。完全无人值守。
  - `download`：新包安装到 profile 并写入待生效标记；下次自然重启 `dsh web` 时生效。绝不中断任何会话，把"何时生效"的控制权留给用户。
- **更新锁（v0.1.40 起）**：`.daemon-update.lock` 内容为 `<pid>:<epoch-ms>`。检查进行更新时先按顺序判定，不再只看文件是否存在：
  1. payload 可解析且 owner pid **已不在** → 立即回收（日志 `[update] reclaimed stale lock (pid N is gone)`），继续更新；
  2. payload 不可解析且 mtime 超过 **60 分钟**（TTL 故意放宽：慢网络下的 `pnpm install` 可能跑很久）→ 回收后继续；
  3. owner 仍活着且锁未过期 → 保持 `locked`，并在 `status` / 更新输出里显示 `owner PID N, held Ns`；
  4. owner 仍存活时**不按年龄抢占**（无法证明它不是一次真正缓慢的更新，安全侧优先）；TTL 只用于「内容不可解析、无从判断 owner」的情形。`status` 会显示 `owner PID N, held Ns` 便于人工判断。

  `finally` 释放前会比对文件里的 token（`<pid>:<启动时间>`），**绝不删除别人的锁**。因此 SIGKILL、休眠/关机、CLI 被 180 秒预算杀掉等场景留下的锁，会在下一次检查自动回收——**绝大多数情况下不必再手工删锁**。
  **例外（逃生口仍然保留）**：判定只依赖 pid 存活，**pid 被系统复用**给另一个进程时，陈旧锁会被误判为「仍在更新」而一直 `locked`；此时 `status` 会显示 `owner PID N, held <很久>`，确认该进程与更新无关后仍可手工删除：
  `rm -f ~/.dsh/daemon/.daemon-update.lock`（Windows：`del "%USERPROFILE%\.dsh\daemon\.daemon-update.lock"`）。
- **Windows 下的 pnpm（v0.1.40 起）**：`where pnpm` 常返回 PowerShell 版 `pnpm.ps1`，而 `cmd.exe` 不会执行 `.ps1`（交给文件关联 ⇒ 记事本），更新从未开始。现在安装期优先取同目录 `pnpm.cmd`，取不到则记录 `powershell:` 标记；运行期用 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File <pnpm.ps1>` 显式执行，`.cmd`/`.bat` 走 `cmd.exe /d /s /c` 并对路径加引号（`C:\Program Files\...`）。**任何分支都不再使用 `shell: true`**。pnpm 子进程有总超时（默认 30 分钟），超时 kill 进程树、记 `error` 并释放锁。
- **失败安全**：registry 不可达、pnpm 失败或更新后版本不一致只会写日志行与检查状态；旧包保持安装（pnpm store 保留旧版本，`dsh plugin --profile web add @chenkai114/dsh-daemon@<旧版>` 可回滚）。

配置在 `dsh_daemon_install`/`reinstall` 时捕获并嵌入生成的 watchdog 脚本：

| 环境变量 | 默认值 | 含义 |
| --- | --- | --- |
| `DSH_DAEMON_AUTO_UPDATE` | `1` | `0` 关闭检查 |
| `DSH_DAEMON_UPDATE_INTERVAL` | `6h` | 检查间隔（`ms`/`s`/`m`/`h`/`d`） |
| `DSH_DAEMON_UPDATE_MODE` | `restart` | `restart` 或 `download`；安装/重装时写入 `config.json`，插件升级触发的重生成不会回退（v0.1.36） |
| `DSH_DAEMON_QUIET_WINDOW` | `5m` | restart 模式重启前所需的安静时间 |
| `DSH_DAEMON_DEFER_MAX` | `15m` | 活动端点不可达时最多等待多久再重启 |
| `DSH_DAEMON_NPM_REGISTRY` | `https://registry.npmjs.org` | 检查与 pnpm 更新所用的 registry |
| `DSH_DAEMON_PNPM_TIMEOUT_MS` | `30m` | 单次 pnpm 更新的总超时（毫秒）；超时 kill 整个进程树、状态记 `error` 并释放更新锁。主要给测试/极端慢网络调参 |
| `DSH_DAEMON_PROFILE` | `web` | 存放插件的 profile 目录 |
| `DSH_DAEMON_HEALTH_INTERVAL` | `10s` | watchdog 循环的健康检查间隔（`ms`/`s`/`m`；宽限期外连续 3 次失败触发重启，默认 tick 下约 30 秒） |
| `DSH_DAEMON_STARTUP_GRACE` | `5m` | `dsh web` 启动宽限期（`ms`/`s`/`m`）：这段时间内的健康检查失败不计入重启阈值，也不会杀进程。插件多、机器冷启动慢时保持默认；确定自己的 `dsh web` 十几秒就能起来时可以调小（如 `90s`）以更快发现真正的卡死 |
| `DSH_DAEMON_OPEN_BROWSER` | `1` | `0` 时即使检测到新版 dsh 的启动 token 也不自动弹浏览器（URL 仍写入 `~/.dsh/daemon/.web-auth-url` 与 watchdog 日志，可人工访问） |
| `DSH_DAEMON_CLI_DIR` | node bin 目录 | 生成的 `dsh-daemon` CLI 写入目录（测试/沙箱安装时指向临时目录，避免污染真实 PATH） |
| `DSH_DAEMON_NO_SYSTEM` | 未设置 | `1` 时跳过系统级注册（launchd/schtasks/systemd）——测试/沙箱安装不触碰宿主系统服务，watchdog 仍直接启动 |
| `DSH_DAEMON_TRUSTED_HOST` | 未设置 | 反代场景：安装/重装时把 Host（可逗号分隔）固化进生成的 watchdog，`dsh web` 启动时自动追加 `--trusted-host`；不设置而由反代进来时 dsh 的 `/api` 会 403。固化进脚本是因为插件自启的 watchdog 拿不到 plist/unit 的环境变量 |
| `DSH_DAEMON_ALLOW_EPHEMERAL_HOME` | 未设置 | `1` 时允许把注册装到临时 `DSH_HOME`（`/tmp`、`/var/folders`）上；默认拒绝并改用 `~/.dsh`，避免临时目录被清理后 LaunchAgent/systemd 注册永久失效（`DSH_DAEMON_NO_SYSTEM=1` 的测试不受影响） |
| `DSH_DAEMON_TRUSTED_HOST` | 未设置 | 逗号分隔的 `--trusted-host` 列表（如 `dsh.example.com,10.0.0.5:8080`）。经反向代理（nginx）访问时 Host 头是公网域名，/api 信任围栏会 403——设此项让 dsh web 信任这些 Host |
| `DSH_DAEMON_DSH_BIN` | 自动探测 | dsh CLI 入口（`.../@deepseek-ai/dsh/lib/bin.js` 或 PATH 上的 dsh）。v0.1.36 起安装命令 body 里的覆盖也生效（GUI 启动的 web 进程无法改进程 env），并且自动探测新增运行中 dsh、`~/.local/bin`、`~/.local/lib`、`dirname(execPath)/../lib` 等回退 |

> 自动更新逻辑位于生成的 `watchdog.js` 中；升级到含新更新逻辑的版本后，运行一次 `dsh_daemon_reinstall` 重新生成。
>
> **设置持久化与 pnpm（v0.1.36）**：安装/重装时解析后的设置写入 `~/.dsh/daemon/config.json`，之后按
> 「显式请求覆盖（key 存在，含空串）> 进程 env > `config.json` > 默认值」合并；要重置一条已持久化的设置，
> 显式传空值即可（如 `DSH_DAEMON_TRUSTED_HOST= dsh-daemon reinstall`），不传则继续继承；
> `config.json` 可能含 registry 凭据，POSIX 上始终以 `0600` 落盘（原子替换也保留该权限）。
> `DSH_DAEMON_NO_SYSTEM`、`ALLOW_EPHEMERAL_HOME`、
> `CLI_DIR`、`AUTOREGEN`、`TEST_HOOK`、`AUTH_WAIT` 属于操作开关，**不会**写入该文件。pnpm 在安装时解析成
> 绝对路径（`corepack pnpm` 作为最后回退）并写进 plist/unit 的 `PATH`；完全找不到时只记一次
> `no-package-manager`，不再每 6 小时报 `pnpm ENOENT` + 版本不匹配。**不提供 `npm install` 回退**：那会改变
> profile/lockfile 语义，属于另一类变更。

---

## 排查（Troubleshooting）

出问题时**先按症状定位到哪一层**（host 插件 / 客户端半边 / 服务注册），再照处置做：

```bash
dsh-daemon status                                                 # 版本 / watchdog / 健康
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3080/dsh-daemon/ui   # 401/200=路由在，404=没注册
```

常见症状与完整处置见 **[docs/troubleshooting.md](https://github.com/chenkai2/dsh-daemon/blob/main/docs/troubleshooting.md)**：

| 症状 | 去哪一节 |
|---|---|
| 设置页里看不到「重启 DSH web」 | §1（旧 dsh 的槽位差异 / 升级后未重启 / 已知「无行」组合） |
| `status` 的 `Local / Latest` 是旧值 | §2（那三行读的是缓存，watchdog 不跑就不刷新） |
| 一直报 `another update is in progress` | §3（陈旧更新锁；0.1.40 起自动回收） |
| Windows 上 `update --apply` 弹出记事本打开 `pnpm.ps1` | §4（`.ps1` + `shell:true`；0.1.40 起改用 `.cmd` / `powershell -File`） |
| `Watchdog: ⏳ not yet started` | §5（重新注册：`dsh-daemon reinstall`） |
| Windows 上 `Web auth URL` 永远是 `not captured yet`（拿不到带 token 的链接） | §9（`Start-Process -RedirectStandardOutput` 的管道随 wrapper 退出而丢输出；≤0.1.42 手动起一次 `dsh web` 取 token） |

提 issue 前请附上 [§7](https://github.com/chenkai2/dsh-daemon/blob/main/docs/troubleshooting.md#7-提交问题前请附上这些诊断信息) 列出的诊断输出。

## 验证记录

以下全部针对真实插件代码端到端验证过：

- 安装 → `plutil -lint` 通过，`launchctl list` 显示该 agent，watchdog 日志 `watchdog started (PID …, port 3080)` / `web server already healthy on port 3080`
- 在空端口上，watchdog 启动时拉起真实 `dsh web --port <port>`（新端口健康 OK）
- 自愈：`SIGKILL` 托管服务后 → `health check failed (1/3 → 2/3 → 3/3)` → `failure threshold reached, restarting web server` → 新进程返回 200
- 启动宽限期（`node test/startup-grace.test.js`，真实生成的 watchdog + 假 `dsh`）：8 秒才健康的慢启动在 20 秒宽限内只记录「仍在启动」，不重启也不杀进程；宽限期结束（2 秒）后先 SIGTERM 再拉起新进程，每次重启都有对应的优雅停止（端口先释放）
- 启动失败可诊断（`node test/logs-command.test.js`，真实生成的 watchdog + 秒退的假 `dsh`）：默认 tick 固化为 `INTERVAL_MS = 10000`；`--start` 失败时打印 `Details: dsh-daemon logs -n 100`；`dsh-daemon logs` / `--logs` / `dsh_daemon_logs` 三条入口都能看到 dsh web 的崩溃原因与 watchdog 决策日志
- launchd `KeepAlive`：`SIGKILL` watchdog 后约 11 秒内被 launchd 重启
- 单实例保护：重复运行 `watchdog.js` 立即退出
- `stop` 写入暂停标记并只杀托管服务；`start` 清除；`uninstall` 移除 launchd 注册、plist、状态文件并释放端口；`status` 反映全部状态

### 本地测试

```bash
node test/harness.js dsh_daemon_status          # 静态包模式
DYNAMIC=1 node test/harness.js dsh_daemon_status # 动态沙箱模式
node test/startup-grace.test.js                 # 启动宽限期：慢启动不被杀、超时才重启、优雅停止
node test/logs-command.test.js                  # 10s tick 默认值 + dsh-daemon logs / 失败明细入口
node test/restart-loop.test.js                  # 收养未托管实例 + 慢 /health 不再误杀
node test/home-env-preference.test.js           # 受管 shell 丢 DSH_HOME 时 home 仍取进程 env
node test/update-gate.test.js                   # dsh 兼容区间门禁 + 更新失败分类
node test/update-lock.test.js                   # 陈旧更新锁回收（死 pid / 坏内容+老 mtime / 活 owner 诊断）+ owner 校验释放 + pnpm 子进程超时
node test/dsh-discovery-fallback.test.js        # 用户前缀安装的 dsh 回退 + 请求 body 覆盖
node test/node-path-stability.test.js           # Homebrew Cellar node → 稳定符号链接 / CLI 目标
node test/pnpm-resolution.test.js               # pnpm/corepack 解析 + Windows .ps1/.cmd 执行向量 + PATH + no-package-manager
node test/config-persistence.test.js            # config.json 优先级 / 升级重生成不回退 / 开关不落盘
node test/stop-marker.test.js                   # stop 标记跨 reinstall 保留，start/uninstall 才清
node test/registration-drift-linux.test.js      # Linux ExecStart node-gone drift + 空格路径 + PATH 提示
node test/restart-entry.test.js                 # #11：重启路由（202/403/409、无 spawn）+ 控制页 + client 闭包工厂
# pluginless-health：5 个观察窗口，一个窗口一个文件（标签 → 场景；共享夹具在 test/lib/pluginless-harness.js）
node test/pluginless-health-giveup-404.test.js         # G+K+L：/health 404 且核心活着 ⇒ 放弃重启（写状态文件、两处判词一致、判词给实时 PID、新 watchdog 不再拉起）
node test/pluginless-health-503-restarts.test.js       # H：/health 503 是真故障 ⇒ 照旧重启（同一窗口 ≥2 次），不算 pluginless
node test/pluginless-health-dead-core.test.js          # I：端口被非 dsh 进程占着（manifest 404 + / 404）⇒ 必须仍然重启，绝不能判成 pluginless
node test/pluginless-health-404-not-pluginless.test.js # J：manifest 404 但 / 答 401 ⇒ 刻意接受的宽判据，只启动 1 次并写状态文件
node test/pluginless-health-401-not-pluginless.test.js # M：/health 401（auth fence）⇒ 放弃重启，状态记 code=401，两处判词一致
```

测试驱动运行真实插件代码（真实 bash/fs），并真实调用工具。

### 运行测试（`test/run-suite.js`）

```bash
npm test                                      # 全量：harness 先行 + 全部 test/*.test.js
npm run test:ci                               # CI / 发布门禁：跳过 startup-grace、restart-loop、update-gate、harness
node test/run-suite.js --list                 # 只打印计划，一个都不跑（两种模式都支持）
node test/run-suite.js --ci --only web-auth   # 只跑路径含该子串的文件，本地迭代用
node test/run-suite.js --timeout 600000       # 所有文件统一 10 分钟（覆盖按文件预算）
node test/run-suite.js --budget web-auth=90000   # 临时给单个文件改预算（可重复）
node test/run-suite.js --slowest 5            # 汇总多列几个最慢文件（默认 3，0 = 关掉）
```

**为什么不再用 `&&` 串。** 以前的 `test` / `test:ci` 是两条很长的
`node a.test.js && node b.test.js && …`。`&&` 在**第一个**失败（或 flaky）的文件处就中断，
后面的文件一个都不跑——日志看着像"跑完了全套"，实际上某个 PR 自己的新用例根本没执行过
（这个仓库的评审轮里就发生过：`web-auth-refresh` 一次抖动让 `restart-entry` /
`health-route-auth` / `pluginless-health` 全部没跑）。`.github/workflows/publish.yml`
跑的正是这条命令，所以一次抖动就等于一次红色发布。

`test/run-suite.js` 把每个文件放进**自己的子进程**，逐条打印 `PASS` / `FAIL (exit N)` /
`TIMEOUT`，**失败也继续**，最后给一张（文件、耗时、结果）汇总表，任意一条不过就以非 0 退出。
超时按**进程组** kill，测试自己拉起的 watchdog / `dsh web` 不会被留在机器上。

### 并发跑测试：`--jobs N`

`npm run test:ci` 默认串行（`--jobs 1`）。加 `--jobs N` 后最多 N 个文件同时在飞，**每个文件一个子进程**：

```bash
npm run test:ci -- --jobs 3
node test/run-suite.js --jobs 3 --only pluginless-health-   # 只跑某一族
```

- **只能是子进程**：测试沙箱（`HOME` / `DSH_HOME` / `PATH` / `FAKE_WEB_MARKER`）是通过
  `process.env` 传给子进程的，`test/lib/pluginless-harness.js` 的 `createSandbox()` 还带
  「一个进程只能一个 sandbox」的守卫。所以**不要**改成 `worker_threads` 或同进程多文件加载，
  否则环境变量会互相覆盖，`starts()` / `opens()` 的计数会跨文件串味。
- 输出不交错：每个子进程的 stdout/stderr **攒到该文件结束时整块打印**，`=== PASS/FAIL/TIMEOUT`
  banner 与 `[FAIL]` 行仍然连续可读；汇总、`RESULT:`、`slowest N` 与串行完全一致。
- **锚点等待随并发缩放**：`ANCHOR_WAIT_MS`（45s）在 `--jobs > 1` 时按 `min(jobs, 3)` 放大
  （上限 135s），失败文案会写明「已缩放」。否则忙时「锚点没等到」会伪装成普通断言失败。
- `--timeout` / `--budget` 在 `CI`/`GITHUB_ACTIONS` 下仍然拒绝（这是发布门禁的防拆措施），
  `--jobs` 则允许——CI 就是它的使用场景。

**验收门禁（2026-12-02 实测）**

通过标准（**口径**，与用户确认）：① 连跑全部绿、无 TIMEOUT；② **关键路径文件**（单文件 ≥10s，
即真正决定墙钟的那些）耗时 ≤ 串行 **1.20×**；③ 取通过的最大 N。
短文件（基准 1–2 秒）的膨胀**不计入判定**：那是进程启动抖动，绝对代价 ≤2 秒，且不在关键路径上。
**同时公开全部文件的最差值**，不做选择性汇报。

本机（8 vCPU macOS，load ≈ 9，串行基线 9m31s）：

| 档位 | 连跑 | 全绿 | 中位墙钟 | 关键路径最大膨胀 | 全部文件最差 |
|---|---|---|---|---|---|
| `--jobs 2` | 5 | 5 | 5m16s | 1.01x | 1.18x（`home-env-preference` **1s→1s**） |
| **`--jobs 3`** | **10** | **10** | **3m41s** | **1.05x** | **2.00x**（`restart-entry` **2s→4s**） |
| `--jobs 5` | 3 | 2 | 2m32s | 1.10x | — (夹具反序，已修但未复测) |

真实 CI（GitHub `ubuntu-latest`，2 vCPU，`workflow_dispatch -f dry_run=true`）：

```
26 passed, 0 failed, 0 timed out  (total 3m26s)
slowest 3: pluginless-health-giveup-404 1m56s, restart-request 1m23s, pluginless-health-401-not-pluginless 1m01s
```

⇒ 2 vCPU 上同样无膨胀、甚至比本机快；`publish.yml` 用 `--jobs 3`。若后续 CI 出现
关键路径文件 >1.20× 或逼近超时，先降到 `--jobs 2`（5m16s，仍 1.8×），再不行回串行。

**超时预算按文件给，不是一个全局 15 分钟。** 套件里最慢的是 `pluginless-health` 的五个
观察窗口（2026-12-01 实测，一次一个文件；它们原先是一个 5m57s 的单文件，按窗口拆开后总时长
不变，但超时能点名是**哪个窗口**卡住了）：

```

test/pluginless-health-giveup-404.test.js          1m58s   ← G + K + L（K/L 各有一次 15s 重启间隔等待）
test/pluginless-health-503-restarts.test.js        1m02s
test/pluginless-health-dead-core.test.js           1m02s
test/pluginless-health-404-not-pluginless.test.js  1m02s
test/pluginless-health-401-not-pluginless.test.js  1m02s
test/web-auth-refresh.test.js                      1m07s
test/restart-request.test.js                         47s    （机器忙时到 1m24s）
其余 19 个文件                                      < 3s
```

一个全局上限两个方向都不对：定得紧，机器上同时跑几套测试时这些窗口会撞线，
而 TIMEOUT 看上去和"测试挂了"一样；定得松（给它们 25 分钟），真卡住的 3 秒小文件也要 25 分钟
才有人管。所以 runner 顶部有一张 `PER_FILE_TIMEOUT_MS` 表，**只**给确实慢的文件单独预算
（每条必须带一行原因），其余文件继续吃 15 分钟默认值（`DEFAULT_TIMEOUT_MS`）。每个窗口都有
一分钟的固定观察期（`OBSERVE_MS`），所以它们的下限就是 1 分钟左右；预算取实测的 ~4 倍，
与旧的单条 `pluginless-health` 预算（5m57s → 25 分钟）是同一个比例。

优先级（从高到低）：

1. 命令行 `--timeout`：覆盖**一切**，是"这台机器今天就是慢"的本地总闸；
2. `--budget <文件名去扩展名>=<ms>`：一次性给某个文件改预算，可以写多次；
3. `PER_FILE_TIMEOUT_MS` 表（当前是 `pluginless-health-*` 五个窗口：`giveup-404` 8 分钟，其余四个各 5 分钟，都约实测 4 倍）;
4. 默认 15 分钟。

这两个逃生门**只在本地有效**：`CI` / `GITHUB_ACTIONS` 被设置时 `--timeout` 与 `--budget`
一律 **exit 2**，错误信息指向 `PER_FILE_TIMEOUT_MS`（发布门禁必须用声明过的预算，不能让
某次提交用 flag 悄悄放大；仓库里已有先例：`prepublishOnly` 也靠 `GITHUB_ACTIONS` 判断）。
两者同时给时，`--timeout` 生效并**明确提示** `--budget` 被忽略；`--budget` 写错文件名
（拼错，或被 `--only` / 模式跳过、本轮根本不会执行）同样是 exit 2——包括 `--list`，
因为"打印了预算但没生效"比直接报错更难查。

**`TIMEOUT` 不是 `FAIL`。** 单文件 banner 会写成
`=== TIMEOUT  test/pluginless-health-giveup-404.test.js  [08m03s]   # killed at its 8m00s budget (per-file)`；
汇总表 `result` 列的取值就是 `TIMEOUT`（与 `FAIL` 并列但不同），表下再单独一段写「这个文件
跑了多久、踩的是哪条预算」，**不会**混进 `failing files`（那一段只列真正的 FAIL），退出码
仍然非 0。计数行下面还有一行整轮 verdict（`RESULT: OK — 21 passed` /
`RESULT: NOT GREEN — 1 timed out (see below)`），因为 `0 failed, 1 timed out` 扫一眼很容易
当成绿。汇总会打印最慢的 N 个文件（`--slowest`，默认 3，`0` 关掉）——某个文件挤进慢名单
前列，就是该复核预算的时候；用掉预算 **60% 以上**的文件也会在汇总里自报一行
（`used 85% of its 25m00s budget (per-file)`），这是给"只看日志、不看慢名单"的人的最后提醒。
预算表本身也有两道自检：值不是正数（比如 `0`）→ exit 2；表里的文件名对不上真实文件
（改名/删除）→ stderr 警告「falls back to the default」，不会静默失效。

**新增用例不需要改任何脚本**：把 `test/<名字>.test.js` 丢进 `test/` 就会被发现（`*.test.js`
排序执行，`test/harness.js` 作为全量模式的特殊第一步）。模式差异只写在 runner 顶部的一张
跳过表里，每条都带一行原因；`--list` 会把原因一起打出来。

**端口不再写死。** `test/lib/port.js` 的 `pickPort(preferred)` 优先用原来的号，被占用就向
内核要一个临时端口再交给被测进程。所以同一台机器**同时跑两套测试不会互撞**——外部全局锁
因此退化成"避免抢 CPU"的可选项，而不是正确性前提。

runner 自身也有用例（`test/runner-self.test.js`，两种模式都跑）：临时造一批
通过/失败/崩溃/挂死的假测试文件，断言"失败之后仍然继续执行、汇总计数正确、超时报
`TIMEOUT` 而不是 `FAIL` 且继续跑下一个、`--list` 只打印计划"；另外用毫秒级预算验证
"超出自己预算的文件 TIMEOUT、其余文件不受影响"、"`--timeout` 压过按文件预算"、
"慢名单按耗时排序且不混入快文件"，以及三条"不能被静默忽略"的规矩（`--list` 也校验
`--budget` 拼错、`--budget` 指向本轮不执行的文件、CI 下两个逃生门直接 exit 2）、
预算 60% 自报，和两道表自检（跑一份临时拷贝、把预算改成 `0` 或塞一个假 key，断言
exit 2 / 警告真的会触发）。
### v0.1.44 — 启动器驻留为隐藏控制台的锚点（修 0.1.43 的 Windows 回归）

**现场**（Windows，0.1.43）：`status` 显示 `Web server: ❌ unhealthy … (nothing listening)`，watchdog 每 20s 重拉一次、
每次都 `dsh web is gone before printing its auth token line`；`dsh-daemon start` 报
`❌ dsh web exited during startup — last log lines:`（后面是空的）；而**手动 `dsh web` 在终端里能正常跑并打印 token**。

**根因**：0.1.43 的启动器 spawn 完 dsh web、写完 PID 就 `child.unref(); process.exit(0)`。Windows 上那个隐藏控制台属于
**启动器进程**，启动器一退控制台随之消失，附在上面的 dsh web 被静默终止 —— 所以日志一片空白，watchdog 只能看到
「进程没了」。0.1.43 之前由 `Start-Process` 直接拉起，控制台归 PowerShell 那一层，生命周期恰好覆盖到 dsh web，
这个耦合没有暴露。

1. **启动器驻留**：写完 PID 后不再退出，继续 attached 到 dsh web，直到子进程退出才跟着退（并保留子进程的退出码语义）。
2. **自证日志**：启动器先写 `[launcher] pid … starting <node> <args>`，子进程退出时写
   `[launcher] dsh web exited (code=… signal=…)` —— 静默死亡再也藏不住。
3. **判别性用例**：`test/web-launcher.test.js` 现在断言「dsh web 运行期间启动器必须还活着」，并等到子进程退出后
   校验启动器随之退出、日志含退出码记录与 token 行。对 0.1.43 的实现是红的（旧启动器 spawn 后立即 `exit=0`，子进程仍在跑）。
4. **升级须知**：升级后仍要让 web 换代（`dsh-daemon restart`）；判据是 `dsh-web.log` 里出现
   `[launcher] pid …` 与 `dsh web: …?token=…` 两行，且 dsh web 不再消失。

### v0.1.43 — Windows 拿得到带 token 的登录链接

**现场**（Windows，两台，dsh-daemon 0.1.42）：watchdog 正常、`Web server: ✅ healthy … · up 1d`，但 `Web auth URL` 永远是
`⏳ not captured yet`，`.web-auth-url` 不存在，浏览器拿不到带 `?token=` 的链接（`/` 401）。

**根因**：win32 为了给 dsh web 一个隐藏控制台，用 `Start-Process … -WindowStyle Hidden -RedirectStandardOutput <dsh-web.log>` 拉起它。
PowerShell 的 `-RedirectStandardOutput` 是**匿名管道 + 自己转写**，而 wrapper 在 `Start-Process` 返回后立刻退出（没有 `-Wait`）——
读端随之消失，此后 dsh web 写的每一个字节都被丢弃。而 token 行是在**插件 loader settle 之后**才打印的，必然晚于 wrapper 退出。
POSIX 一直把真实文件句柄 append 给子进程，所以只有 Windows 丢；README 里也一直写着 Windows「尚未在真实机器上验证」。

1. **启动器接管 stdout**：新增 `webLauncherSource()`，每次启动生成 `$DSH_HOME/daemon/dsh-web-launch.js`：它自己 `open(log,'a')`、
   以该 fd 作为 dsh web 的 stdout+stderr、`windowsHide:false`（**继承**启动器那个隐藏控制台，不是 CREATE_NO_WINDOW）、
   写 PID 后 `process.exit(0)`。子进程此后直接往文件写，与启动器生死无关。
2. **两处 win32 启动点统一**：watchdog 的 `doLaunch()` 与插件 `start` 都走启动器；日志轮转改在 node 里做（`web.log → web.log.1`），
   本代 anchor 恒为 0，不再依赖「size < base 猜截断」。
3. **CR 收口的三个实现问题**：`start` 现在先建 profile 目录、清掉上一代 pid，并**等启动器写出 PID（8s）**才算成功，
   不再「`Start-Process` 返回 0 就报已启动」；`currentDshBin()` 与「entry 必须是 JS」的校验提到轮转**之前**，被拒绝的启动不再毁掉上一代日志；
   Start-Process wrapper 的 stderr 由 `stdio:'ignore'` 改为 pipe 捕获、写进 `watchdog.log`（daemon 自己的错误不该塞 web 日志）。
4. **可观测**：`dsh-web.log` 里重新能看到 `dsh web: …`、插件告警与崩溃输出；`status` 的 `Web auth URL` 能标成
   `(valid while this web process runs)`。
5. **升级须知**：升级后必须让 web 进程**换代**（`dsh-daemon restart`，或 GUI 里重启一次）才会捕获 —— 正在跑的旧进程不会再打印 token 行。
6. **用例**：`test/web-launcher.test.js` 用真实子进程钉住「启动器退出之后打印的输出仍落盘」（旧管道方案必丢），
   `test/version-gate.test.js` 断言任何启动路径都不得再出现 `-RedirectStandardOutput`；`npm run test:ci` 31 个文件全过。
7. **已知限制**：隐藏控制台靠「dsh web 继承启动器的控制台、控制台按引用计数不被销毁」，这是 Windows 语义，CI 与 macOS 无法执行验证；
   真机上要顺带确认工具类子进程没有弹出黑框。

### v0.1.42 — `status` 区分 installed 与 loaded

**现场**：`pnpm update` 把 profile 里的包升到 0.1.41 后没有重启，`dsh-daemon status` 打印 `Version: 0.1.41`，而同一段输出里的 `Web server: … (PID 7128) · up 11h 54m` 说明这个进程是升级前起的、跑的还是 0.1.40。于是「GUI 重启改走 launchd」这条新逻辑看起来已经生效，实际从 GUI 点重启仍走旧路径。`dsh-daemon update` 的 `up to date` 同理：只说明磁盘已最新。

1. **运行时记录**：web 进程加载插件时写 `$DSH_HOME/daemon/.dsh-plugin-runtime.json` = `{version, pid, startedAt}`。版本在模块 `require` 时捕获（`LOADED_VERSION`），升级只改磁盘文件，带不动内存里的值 —— 这正是要显示的那一侧。
2. **两处 status 共用一套判定**：`runtimeVersionLines(installed, runtime)` 是模块级自包含函数，生成 watchdog 时按 `Function.prototype.toString()` 注入，模板（`dsh-daemon status`）与插件（`dsh_daemon_status`）不会各写一套。
3. **三态输出**：一致 → 仍是一行 `   Version: <v>`（旧输出不变）；不一致 → `   Version: <新> (installed)` + `   Loaded:  <旧> (web PID N, started <ISO>) — restart dsh web to apply <新>`；无记录 → `Loaded:  unknown …`，不猜。
4. **兼容与清理**：≤0.1.41 的插件不写记录 ⇒ 一律 `unknown`，不会谎报；记录里的 pid 已死（web 崩过、还没重启）⇒ 退回 `unknown`；动态沙箱里没有 `require` ⇒ `LOADED_VERSION` 为 null，同样走 `unknown`；`uninstall` 把该文件列进状态清单一起删除。
5. **文档**：README 中英各加一节「`status` 里的 installed 与 loaded」。

### v0.1.41 — macOS GUI 重启交由 launchd 执行（TCC 身份不再继承）

**现场**（macOS 14.5，web 端口 3080）：给 node 补了「文稿」权限后，从 GUI 点重启，新 web 仍然读不到 `~/Documents`（permission denied）；
而终端执行 `dsh-daemon restart` 立刻正常。原因：`spawnWatchdogRestart()` 在 **web 进程内部** `CP.spawn` 出 `watchdog --restart`，
执行重启的 watchdog 是旧 web 的子进程，新 web 于是继承旧 web 的 TCC「责任进程」身份；`detached: true` 只脱进程组，不改归属。

1. **launchd 优先**：darwin 下 `launchctl submit -l com.deepseek-ai.dsh-restart-<nonce> -o/-e <watchdog.log> -- node watchdog.js --restart --from-request --nonce=<nonce>`，
   argv 数组直传（无 shell 拼接），nonce 先过 `/^[A-Za-z0-9_-]{1,64}$/`；`/bin/launchctl` 兜底。
2. **提交后验证**：submit 的退出码不可信（不存在的程序、无参数都 exit 0）。提交后用 `launchctl list <label>` 校验本次 nonce，并轮询 `PID`（约 1.2s）：
   数字 status 0/113 才权威；超时/报错/空 listing → `launchd:submit` + `unverified`，**不回退**（避免两个 watchdog 抢同一次重启）；
   两次明确未注册 → `launchd:unregistered` → 回退 native。
3. **preemption 诚实状态**：请求文件可能被 resident watchdog 的 10s tick 先消费。提交前查 status：已被本次消费/已 settled → `resident-watchdog`（不提交、不回退）；
   记录属于更新的 nonce → `launchd:superseded`（不回退）。
4. **回退不变**：非 darwin、`DSH_DAEMON_NO_SYSTEM=1`、launchctl 不可用、submit 失败 → 原 native spawn → `pickShellLauncher`/`shellRestartCommand` 阶梯；
   请求文件仍先落盘再 spawn，顺序未动；Linux（systemd）与 Windows（Task Scheduler）行为不变。
5. **可观测**：`restart-status.spawn.mode` 新增 `launchd:submit` / `resident-watchdog` / `launchd:superseded`，回退附 `spawn.attempted`，未验证附 `spawn.unverified`。
6. **真机证据**：受控重启（先 `SIGSTOP` resident watchdog 排除抢跑）后，新 web `7128` 的父进程 `7013` 是 `watchdog.js --restart --from-request --nonce=…` 且 PPID 1，
   `spawn.mode=launchd:submit`；同二进制、同端口下 `~/Documents` OK、`~/Library/Mail` OK → **EPERM**。
7. **已知限制**（README / `docs/troubleshooting.md` §6 已写）：launchd job 只继承 `HOME/PATH/SHELL/TMPDIR/USER`，经该路径重启的 web 会丢 `LANG`/代理/`DSH_*`；
   job 退出后 label 残留在 `launchctl list`，下次提交前 best-effort 清扫；`install`/`doStart` 的 nohup resident watchdog 仍是旧身份（follow-up，遇到先 `dsh_daemon_reinstall`）。

### v0.1.40 — Windows 更新链路修复 + 更新锁自愈 + 排查手册

**现场**（Windows，dsh 0.2.2-rc.5）：执行 `dsh-daemon update --apply` 时，系统**用记事本打开了 `pnpm.ps1`**，更新从未开始；
随后每次检查都报 `another update is in progress`，但没有任何更新在跑（只能手工删锁）。而 `status` 里 `Local/Latest` 还是旧值，
因为那三行读的是缓存，watchdog 没起来就不会刷新。

1. **Windows pnpm 解析**：`resolvePnpmBin()` 过去把 `where pnpm` 的结果原样接受——Windows 上常是 `...\npm\pnpm.ps1`。
   现在 `.ps1` 一律优先改写为同目录 `pnpm.cmd`；没有 `.cmd` 时返回 `powershell:<path>` 标记，**绝不返回裸 `.ps1`**。
   老的烘焙值（≤0.1.39 写进去的 `.ps1`）也会在运行期被改写并记一行
   `[update] baked pnpm is a PowerShell script; using <...>`。
2. **Windows 执行**：不再 `shell:true`。`.cmd`/`.bat` 走 `cmd.exe /d /s /c` 并给**每个 token 加引号**
   （含 `C:\Program Files\...` 这种带空格的路径），`.ps1` 走 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File`，
   `.exe`/原生直接执行。**任何分支都不会再把 `.ps1` 交给文件关联。**
3. **更新锁自愈**：`.daemon-update.lock` 内容 `<pid>:<epoch-ms>`。判定阶梯：pid 已死 → 立即回收；内容不可解析且超 60 分钟 → 回收；
   owner 存活 → 不抢占（`status` 显示 `owner PID N, held Ns`）；释放前比对 `<pid>:<启动时间>`，**绝不删别人的锁**。
   并发安全用 `rename()` 单赢家（实测 6 路同时 `--apply` 抢同一把陈旧锁：0 重叠、恰好 1 个赢家）。
   **例外**：pid 被系统复用时仍会一直 `locked`，手工删锁是终极逃生口（README 已写明，不做过承诺）。
4. **pnpm 总超时**：默认 30 分钟（`DSH_DAEMON_PNPM_TIMEOUT_MS`）。超时 → 杀进程树（POSIX 进程组 / Windows `taskkill /T /F`）
   → 状态记 `error` 并带原因 → 释放锁。失败不再靠“留一个锁”来表达。
5. **排查手册**：新增 [`docs/troubleshooting.md`](docs/troubleshooting.md)，按症状分层（host / 客户端 / 注册），
   覆盖本文提到的全部五个坑，并给出提 issue 的必备诊断清单。

**升级动作**：`dsh_daemon_reinstall` 不需要（本版不改 plist/unit/CLI 路径）。但**建议升级后跑一次** `dsh-daemon reinstall`
再 `dsh-daemon update`：前者重写注册并启动 watchdog，后者只刷新检查缓存（不执行 pnpm，安全）。Windows 上此后
`update --apply` 才可用；在此之前请用 `dsh plugin --profile <p> add @chenkai114/dsh-daemon@<版本>` 手动升级。
### v0.1.39 — 重启入口对旧版 dsh 可见（0.2.2 及更早）

**现场**：Web 设置页的重启行只在 dsh `>= 0.2.3-alpha.3` 上出现。原因是它注册到分组槽位
`settings.general.group.updates.item`，而那个槽位是 dsh `0.2.3-alpha.3` 才引入的；`0.2.2` 及更早只有扁平的
`settings.general.item`。`ctx.slots.inject` 对**不存在**的槽位**不报错**（只是永远不触发），所以旧版上是
**静默无行、也无任何报错**。

1. **按版本选槽位**：`lib/index.js` 新增 `DSH_GROUPED_SETTINGS_MIN = '0.2.3-alpha.3'` 与
   `dshGroupedSettingsSlotSupported()`（沿用已有的 `versionGte`，支持 prerelease 排序）；版本从
   `process.argv[1]` 起逐级向上找 `@deepseek-ai/dsh/package.json`（命中不了才回退到 shim 解析），
   **每个插件实例只解析一次**并在 `apply()` 时预热，不在请求里 spawn。
2. **客户端三态**：探测 `GET /dsh-daemon/client-info`（3s 上限、same-origin、`no-store`）→ 只有
   `groupedSettingsSlot === true` 才用分组槽；**非 2xx / 超时 / JSON 坏 / 无 fetch 一律回退通用列表**。
   只 `inject` **一个**槽位：`mountedSlot` latch 同步置位、`ctx.effect` 释放时取消未完成的 inject，
   再加 dsh 自身"重复 id 抛错"兜底 ⇒ **不会出现两行**。
3. **未知版本 ⇒ 通用列表**：扁平槽在 `0.2.2` 与 `0.3.0` 里都存在且都会被渲染，所以"读不到版本"仍然给一行
   （可能落在未分组列表），而不是没有行。
4. **不再回传版本号**：`client-info` 只返回 `{ ok, groupedSettingsSlot }`——客户端只需要布尔值，版本号是多余的指纹面。
5. **顺带修一条潜伏的时序断言**：`test/restart-request.test.js` 的 `req2` 在 `done: healthy` 之后**同步**要求
   `phase === 'settled'`，而 `settled` 是随后 auth 等待才写的。串行时靠假 web 秒回 token 侥幸绿，`--jobs 3`
   下会红（0.1.38 修的是同类里的 `held1`，这处来自更早的提交）。改法与 `held1` 一致：核心不变量保持同步，
   只有 phase 变成有界等待；并把既有正确点收敛到一个 `awaitSettled` helper。

**升级动作**：`dsh_daemon_reinstall` **不需要**（本版不改 plist/unit/CLI）。要让设置页出现那一行，**重启一次 dsh web**
（客户端半边在重启后加载）。任何版本也可直接用 `http://127.0.0.1:3080/dsh-daemon/ui`。

**已知残余风险**：升级 dsh 但**没有重启**、且插件发生热重载时，可能读到磁盘上的新版本而运行在旧进程里，
从而选到旧进程没有的槽位 ⇒ **该页面没有行**；重启 dsh 后恢复。`/dsh-daemon/ui` 始终可用，不受影响。
### v0.1.38 — 发版测试提速（只改测试与流水线，无运行时变化）

**现场**：0.1.36 之后套件从 12 个文件涨到 26 步，`pluginless-health` 一个文件就占 **5m57s**（69%）；发版流水线
因此要跑 ~9.5 分钟，且它内部是 5 个彼此独立的观察窗口却挤在一个文件里——红的时候只知道「这个大文件红了」。
同时发现两条**既有**的时序脆弱断言：`restart-request` 在 `done: healthy` 之后**立刻**要求 `phase==='settled'`
（而 `settled` 是随后 auth 等待才写的），以及慢名单夹具 500ms/250ms 的 2 倍差距在负载下会反序。

1. **按观察窗口拆分**：`pluginless-health` → 5 个文件（`giveup-404` 含 G+K+L、`503-restarts`、`dead-core`、
   `404-not-pluginless`、`401-not-pluginless`），断言集合**逐条不变**（49 条，外加重做时新增的 1 条防假绿断言）。
2. **`--jobs N`**：每文件一个子进程（沙箱经 `process.env` 注入，禁止 `worker_threads`/同进程多文件），
   输出按文件攒块打印、不交错；`--timeout`/`--budget` 在 CI 下仍拒绝，`--jobs` 允许。
3. **锚点随并发缩放**：`ANCHOR_WAIT_MS` 45s 在 `--jobs>1` 时按 `min(jobs,3)` 放大（上限 135s），
   失败文案写明已缩放——否则忙时「锚点没等到」会伪装成普通断言失败。
4. **门禁**（口径：全绿 + 关键路径文件 ≤1.20x + 无 TIMEOUT，取通过的最大 N）：N=3 本机 **10/10 全绿、3m41s**、
   关键路径最大膨胀 **1.05x**（全部文件最差 2.00x，是 2s 文件变 4s，绝对代价 2 秒）；真实 2 vCPU CI **3m26s**。
5. **`publish.yml`**：`npm run test:ci -- --jobs 3`，`timeout-minutes: 30` → **20**（绿跑约 4 分钟，20 分钟还没结束
   就是卡在某个文件的预算上）。

**升级动作**：**无需任何动作**。本版不改 `lib/`、不改 plist/unit、不改 CLI 行为；`dsh_daemon_reinstall` 不需要。
若你只是使用者，可以跳过这一版。
### v0.1.37 — 重启状态不再倒退 + 套件按文件预算

**现场**：Web 重启入口在 0.1.36 上线后暴露出一个方向相反的谎报——状态文件的「读-改-写」没有锁，
watchdog（另一个进程）把记录推进到 `consumed`/`healthy` 之后，spawn 结果又用**旧快照**写回，把阶段
**倒退回 `requested`** ⇒ 页面永远等不到 `settled`，8 分钟后对一次**成功的重启**报超时。同时期还发现：
无 `node:fs` 的部署里那个分支其实也没锁（注释假设「没有第二个进程写这个文件」在真实文件系统下不成立）；
锁在 `finally` 里无条件 unlink，卡顿超时的持有者会删掉**新持有者**的锁；状态写不进去时路由照样回
`202`，客户端随后把「我自己的记录没写进去」误读成「别人接管了」，永不 reload。套件侧则是另一个极端：
所有测试文件共用一个 15 分钟上限，忙时把「慢」报成「失败」，而卡死的小文件又要耗满 15 分钟才被发现。

1. **阶段单调**：所有状态写入走 `updateRestartStatus()`，在锁内重读、合并后再写；前向规则
   `requested < consumed < healthy < settled`，`settled`/`failed`/`skipped` 吸收（不许把失败洗成成功）；
   不同 nonce 整体替换。`recordSpawnResult` 只发 `{spawn}` 这种无 phase 补丁，**物理上无法移动阶段**。
2. **跨进程短锁** `.daemon-restart.status.lock`（`<ms>:<pid>:<rand>`、`wx`、死主/TTL 回收、有界自旋）：
   生成物 watchdog 与插件共用同一把；释放前比对 token，**绝不删别人的锁**；丢了租约连临界区都不进。
3. **无 FS 部署改侧车**：`spawn` 诊断写 `.daemon-restart.spawn`，状态文件**逐字节不变**（该分支因此天生不会倒退）。
4. **不再假 `202`**：状态写不进去回 `503 {action:'retry'}` 且不写请求文件、不 spawn；`409` 增加
   `superseded`（按 nonce 内嵌时间戳判断），客户端把 `superseded:false` 归入「结果未知 → 降级 reload」。
5. **套件按文件预算**：`PER_FILE_TIMEOUT_MS` 只给 `pluginless-health` 25 分钟（实测 5m57s，4× 余量），其余仍 15 分钟；
   `TIMEOUT` 与 `FAIL` 在 banner/汇总/计数上分开，且**不进** `failing files`（退出码仍非 0）；
   汇总加 `RESULT:` 判定、`slowest N` 慢名单、以及「用量 > 预算 60%」的自报；`--timeout`/`--budget`
   在 `CI`/`GITHUB_ACTIONS` 下直接 exit 2，拼错/不生效的预算现在一律 exit 2 而不是静默忽略。

**升级动作**：本版**不改** plist / systemd unit / node 路径，因此**不需要** `dsh_daemon_reinstall`。
若你尚未跑过 0.1.36 的 reinstall（拿新的 plist `PATH`、稳定 node 路径与 `config.json`），仍然建议跑一次。

### v0.1.36 — macOS/Homebrew 韧性 + 安装设置持久化 + stop 标记（issue #13）

**现场**（issue #13，macOS + Homebrew node 26 + dsh 0.2.x）：`brew upgrade node` 后 LaunchAgent 指向被删掉的
`/opt/homebrew/Cellar/node/<ver>/bin/node`；launchd 下每 6 小时一条 `pnpm spawn failed: spawn pnpm ENOENT`
加 `update FAILED: … version mismatch`；用户前缀安装（`npm i -g --prefix ~/.local`）的 dsh 找不到；
`download` 模式在插件升级后被改回 `restart`；`dsh_daemon_stop` 后一次 reinstall 又悄悄恢复监控。

1. **dsh CLI 发现回退**：`discover(portArg, envOverrides)` 的顺序变为「请求 body 的 `DSH_DAEMON_DSH_BIN` →
   进程 env → `command -v dsh` → `~/.local/bin/dsh` → **运行中的 dsh**（realpath `process.argv[1]` 后向上
   最多 3 层找 `name === '@deepseek-ai/dsh'` 的 `package.json`，再用其 `lib/bin.js`；不能用 `require.main`，
   动态插件跑在 `new Function` 沙箱里）→ `~/.local/lib/node_modules/...` → `dirname(process.execPath)/../lib/...`
   → `npm root -g`」。每个候选都 `existsFile` 校验，命中后再走原有的 realpath/shim 跟随；`dshShim` 保持
   命中前的路径。`regenerateWatchdogIfStale()` 与 `repairRegistrationIfDrifted()` 里吞异常的空 catch 改为
   写一行 `[plugin] discovery failed: … — drift repair skipped` / `registration repair failed: …`。
2. **Homebrew node**：新增纯函数 `stableNodePath(real, exists)` —— realpath 落在 `<prefix>/Cellar/` 时优先
   `<prefix>/bin/node`、其次 `<prefix>/opt/node/bin/node`，都不存在才保留原路径。`cliWrapperPath` 对 Cellar
   node 直接返回 `~/.local/bin/dsh-daemon`。注册自愈现在解析**已注册的 node 路径**（mac plist 的
   `ProgramArguments[0]`、linux 的 `ExecStart`），路径不存在即判 drift，重写并记
   `repaired stale LaunchAgent (node path gone: …)`。对于**没有 PATH 的存量注册**（pre-0.1.36）不改写，
   但每个注册状态提示一次 `registration lacks PATH (pre-0.1.36); run dsh_daemon_reinstall`，避免静默遗漏。
3. **pnpm**：安装时按「node 目录 → Cellar 前缀 → `~/.local/bin` → `~/Library/pnpm` → `/opt/homebrew/bin`
   → `/usr/local/bin` → `command -v pnpm` → `command -v corepack`」解析并烘焙 `const PNPM_BIN`；watchdog
   运行时再用同一候选 + `PATH` 扫描 + `corepack pnpm` 回退。plist 的 `EnvironmentVariables` 与 systemd
   unit 的 `Environment=` 都写入去重后的 `PATH`（node 目录、`/opt/homebrew/bin`、`~/.local/bin`、`~/Library/pnpm`、
   `/usr/local/bin`、`/usr/bin`、**`/usr/sbin`、`/sbin`**、`/bin`）——launchd 是**替换**默认 PATH，
   而 macOS 的 `lsof` 只在 `/usr/sbin`，缺了会让 stop/restart/adoption 静默失效。完全没有包管理器时写一次 `no-package-manager` 检查记录与
   `.daemon-no-pm` 标记，之后静默，而不是每 6 小时伪造一次「版本不匹配」。
4. **设置持久化**：解析后的设置写入 `<dshHome>/daemon/config.json`（`version: 1` + `updatedAt` + `settings`，
   布尔与毫秒数，不存原始字符串；tmp 名带 pid + 随机后缀，POSIX 上先 `chmod 600` 再 rename 原子替换，
   避免 registry 凭据被其他用户读到，也避免并发写踩同一个 tmp）。合并优先级为「显式请求覆盖 > 进程 env > `config.json` > 默认值」：
   请求 body 里**存在这个 key**（哪怕空串）就是显式值，空串表示清空/回默认；只有 key 不存在才继续回落。
   因此 `DSH_DAEMON_TRUSTED_HOST= dsh-daemon reinstall` 能清掉已持久化的可信 Host。升级后第一次
   重生成若 `config.json` **缺失或损坏**，先从旧 `watchdog.js` 的常量（`UPDATE_MODE` / `UPDATE_INTERVAL_MS` / …）抢救，
   并记一行 `settings salvaged from existing watchdog (config.json missing|corrupt)`，再落盘（损坏不再静默打回默认）。
   值发生变化时逐条记
   `[plugin] setting updateMode: download -> restart`（URL 里的 userinfo 会脱敏成 `//***@`）。只有旧
   `watchdog.js` 也抢救不到时才使用内置默认值；任何情况下都不从 boot hook 抛出。
5. **stop 标记**：`doInstall()` 不再 `rm .daemon-stopped`；`doUninstall(purge)` 默认 `purge=true`（忘了传参
   也不会“卸载却留着设置”），真正的 `uninstall` 删除它和 `config.json`，`reinstall` 显式传 false。reinstall 后若标记仍在，输出
   `⏸ monitoring stays paused (.daemon-stopped kept) — run dsh_daemon_start to resume`。

**回归测试**（全部进 `test:ci`，红→绿已验证）：`dsh-discovery-fallback`（无 dsh 的 PATH + `~/.local/lib`
假包；命令路由 body 覆盖）、`node-path-stability`（Cellar → stable、plist arg0、CLI 目标；`registration-drift`
新增 F6：plist 的 node 路径被删后启动自愈）、`pnpm-resolution`（解析优先级、PATH、corepack、
no-package-manager 只记一次）、`config-persistence`（`download`/`1m` 在无 env 的重生成后仍保留、变更日志、
硬排除变量不落盘、空 override 清空、脱敏、原子写、缺失后抢救日志）、`stop-marker`（stop → reinstall 保留 →
start 清除 → uninstall 清除 → 无参 uninstall 默认 purge）、`registration-drift-linux`（Linux `ExecStart`
失效 node 判 drift、带引号/转义空格的 node 路径不误判、缺 PATH 只提示一次）。

**CR 第一轮补丁**

- **B1**：`servicePath` 补 `/usr/sbin`、`/sbin`（launchd 替换默认 PATH；`lsof` 仅在 `/usr/sbin`，
  `listenerPid()`/`killByPort()` 与受监管 web 的 shell 工具都依赖它）。
- **S1**：缺失 `config.json` 时从旧 watchdog 抢救会记一行日志，不再是“删文件 = 静默假重置”。
- **S2**：覆盖语义区分「key 存在（含空串）」与「不存在」，空串可清空已持久化的 trustedHost/registry；
  不传时仍按 env → config 继承。重置示例：`DSH_DAEMON_TRUSTED_HOST= dsh-daemon reinstall`。
- **S3**：存量注册缺 `PATH` 不改写，但提示一次 `registration lacks PATH (pre-0.1.36); run dsh_daemon_reinstall`。
- **S4**：新增 Linux drift 用例（`registration-drift-linux`），覆盖 `ExecStart` 解析 + 失效 node 判 drift + 重写。
- **S5**：`doUninstall()` 默认 `purge=true`，只有 `reinstall` 显式传 false。
- **S6**：`config.json` 改为 temp + rename 原子替换。
- **S7**：设置变更日志对 URL userinfo 脱敏。
- 另修：`ExecStart` 解析支持引号/反斜杠转义的空格（不再每次 boot 误判 drift）；systemd `Environment=` /
  `ExecStart=` 对含空格路径加引号并把 `%` 转义成 `%%`（systemd specifier）；暂停安装不再宣称会自动启动；
  `findOnPath` 检查可执行位（`X_OK`）；`stableNodePath` 在 Windows 形态路径上不生效（不丢 `.exe`）；
  `PATH` 恢复后清除 advisory 标记，之后再缺 PATH 会重新提示。

> **升级动作**：旧安装的 plist/unit 里仍是旧的 node 路径且没有 `PATH`，同时 `config.json` 只在安装/重装
> （或升级后首次启动时从旧脚本抢救）才写入。要完整拿到「稳定 node 路径 + plist PATH + 新 pnpm 逻辑」，
> 请运行一次 `dsh_daemon_reinstall`（或 `dsh-daemon reinstall`）。手动 stop 过的机器在 reinstall 后会**保持
> 暂停**，需要 `dsh_daemon_start` 才恢复监控。

---

### 同一版本：Web 重启入口（issue #11）

**现场**：更新插件后 DSH 提示需要重启，但 Web GUI 没有重启按钮，用户只能打开终端执行
`dsh-daemon restart`。

**交付**：

- `POST /dsh-daemon/restart`（`auth: 'required'`）：严格同源比较（`Origin` 与 `Host` 一致），
  先写入 nonce 作用域的请求/状态文件，再回 `202 {ok, requested, nonce, busy, pollTimeoutMs}`，
  约 3s 后由生成的 watchdog `--restart` 执行（macOS 优先经 `launchctl submit` 交给 launchd，
  失败才回退分离 spawn）；未安装 / 已暂停 / 已有重启在飞都回 `409` +
  可操作原因。**没有**新增第二套重启机制。
- 请求文件保底：watchdog 每个 tick 原子消费 `.daemon-restart.request` 并按自己的重启路径执行，
  因此快路径被 `kill(-pgid)` 连坐时按钮最多晚一个 tick 生效（不再有 126s 空窗）；consume-then-act
  保证中途被杀也不会无限重启，payload 的 `port` + 150 秒 TTL 防止跨 profile/遗留文件误触发。
- 回退阶梯照 `dsh-restart-bg.sh`（launchd 不可用时才走到这里）：`detached` spawn → python3
  `start_new_session` → perl `POSIX::setsid` → `setsid -f` → 最后 nohup 并告警；锁带 owner PID，
  owner 被杀时立即回收。
- `GET /dsh-daemon/restart-status?nonce=...`：只返回 nonce/phase/at/port/error/spawn 摘要；
  客户端与页面据此判定成功/失败，不再用 `/health` 200 猜测。
- 就绪阶段 `requested → consumed → healthy → settled`：`healthy` 只代表 `/health` 已应答 200，
  而插件 loader 在它之后才跑完（本机实测 3.0s 拉起、20.3s 才等到 token 行）⇒ 页面按
  `settled` 刷新，并据 `settledBy` 区分来源：`'token'`（token 行出现，loader 真的 settle 了）
  与 `'timeout'`（没有 token 可等，以有界的 `DSH_DAEMON_AUTH_WAIT` 到期为准；**终局、不做事后
  纠正**，页面因此说「插件可能仍在加载」而不是「重启完成」）。推进受 nonce + 代次保护，
  `healthy` 也算「进行中」（路由 409）；只看到 `healthy` 时显示「正在等待插件就绪…」，60 秒内
  没有 `settled` 就照旧刷新并说明（不挂死、不谎报完成）。
- watchdog 写可判定结果行：`[restart] done: healthy on 127.0.0.1:<port> (gen <pid>) trigger=…`。
- `GET /dsh-daemon/ui`：自包含控制页（内联 CSS、HTML 转义、CSP），按钮 + 状态行，
  有回合/作业在跑时二次确认；按 nonce 状态自动刷新。
- `lib/client.js` + `package.json` 的 `dsh.client` / `exports`：设置 → 通用 → 更新 里的
  「重启 DSH web」一行。手写闭包工厂，只 `require('react')`，无构建链；顶层先检查
  `window.__ModuleLoader__.load`（facade 缺失时静默 no-op），工厂体与 `apply` 再包
  `try/catch`，**浏览器侧**失败只会退化成「这一行不注册」（不可能影响 host 或 `/health`）。
  **host 侧**风险来自清单解析：`dsh.client` 非法或缺少 `exports["./client"]` 时 client-modules
  的 `resolveMeta` 直接 throw，且 core 没有 try/catch —— 那条链路靠「清单正确 + 解析契约测试」
  保证，运行期 catch 对它无效。
- `dsh_daemon_restart` 工具（先返回、约 10s 后分离重启；描述明确要求先告知用户会断开当前会话）。
- `exports` 保留 `./lib/*` 通配：本版之前包没有 `exports`，`require('@chenkai114/dsh-daemon/lib/…')`
  这类旧用法可用；直接收窄是破坏性变更，所以保留该子路径（`"."`、`"./client"`、`"./package.json"`、
  `"./cordis.patch.yml"` 各自仍在）。
- `status` / `dsh_daemon_status` 打印控制页地址。

**测试**：`test/restart-entry.test.js`（mock ctx）覆盖 202/403/409、请求+状态文件、锁新鲜度、
busy 二次确认、启动梯子、控制页内联脚本的真实行为（vm 驱动假 DOM/fetch）以及 client 闭包工厂；
`test/restart-request.test.js` 用真实生成的 watchdog + 假 dsh web 验证「一个请求只重启一次、
消费后删除、重复 tick 不再重启、owner 被杀后由下个 tick 接管、`start` 清理暂停期请求、
TTL/端口守卫」，以及就绪阶梯（token 出现 ⇒ `healthy → settled` 且 `settledBy:'token'`；无
token ⇒ 有界等待到期后 `settledBy:'timeout'`；更新的 nonce、以及流程中途换了代次，都不会被
旧流程推进；`healthy` 期间的第二次请求被 409 拒），两者都已进
`test:ci`。

**已知边界**：升级后的第一个窗口内，若生成物还是旧协议（`fallback:false`），请求文件兜底与
nonce 状态不可用，需 `dsh_daemon_reinstall` 一次；新 client row 需要一次 entry 重建才会出现 —— 所以 0.1.36 安装后仍需重启**一次**
（点控制页/GUI 按钮，或 `dsh-daemon restart`）；**这是最后一次需要打开终端**。host 半边
（`lib/index.js`）之后的版本升级仍需要重启一次才生效，但入口就在 Web 上；client bundle 的更新
由 client-hmr 自动生效。在 dsh < `dsh-v0.2.2-rc.3`（没有 `WebAuthPolicy`）的构建上，路由与
控制页仍可用，只是 `auth` 声明被忽略。状态目录不按 profile 分，多 profile 共享 `DSH_HOME` 时
依赖请求 payload 的 `port` 校验（同端口仍可能互相影响）。

### v0.1.35 — 健康行显示 uptime

```
   Web server: ✅ healthy on 127.0.0.1:3080 (PID 90078) · up 2h 15m
```

- 取本代 `.dsh-web.started`：每次 launch 与**收养**（`startAdoptedGeneration()`）都会重置它，所以它的年龄
  就是当前 dsh web 进程的年龄；文件缺失（早期安装/被清掉）时**不显示**，不猜一个数字。
- 格式按量级取两级：`3d 4h` / `2h 15m` / `12m 30s` / `45s`。
- 模板 `printStatus()` 与插件 `doStatus()` 共用同一个 `formatUptime()`（同样靠 `toString()` 注入生成脚本），
  避免两处漂移。
- 测试：`test/web-auth-refresh.test.js` 在 `--restart` 之后断言健康行匹配
  `✅ healthy on 127.0.0.1:<port> (PID <pid>) · up <n>s`（新一代必须是秒级，不能借用上一代的时间），
  并断言两处健康行都调用同一个 `formatUptime`、且它确实被注入生成物。

### v0.1.34 — 升级后重生成脚本不再把端口改回 3080（issue #9）

**现场**（issue #9，装非默认端口的用户）：插件升级后「无限重启」。

**根因**：包升级后插件启动会调 `regenerateWatchdogIfStale()` 重写 `watchdog.js`，那段代码先用
`cfg = { …, port: DEFAULT_PORT }` 算 `paths()`，然后把 **`cfg.port` 当 portArg 传给了 `discover()`**。
而 `discover()` 的端口解析顺序是「默认值 → `ctx.webServer.port` → `DSH_WEB_PORT` → **显式 portArg 最高**」，
于是占位符 3080 把真实端口全部压掉：

```js
let port = DEFAULT_PORT;
if (ctx.webServer.port valid) port = ctx.webServer.port;   // 真实端口
if (DSH_WEB_PORT valid) port = envPort;                    // 真实端口
if (portArg valid) port = portArg;                         // ← 3080 占位符赢
```

生成物里写成 `const PORT = 3080;`，`.daemon-port` 也被覆写成 3080，watchdog 从此盯着一个没人在服务的端口 ⇒
永远「不健康」⇒ 按阈值无限重启（每代还会弹一次浏览器页签）。

**修法**：重生成先读安装/重装时写下的 `.daemon-port` 并**原样复用**；文件缺失或不可读（早期版本装的）时传
`undefined`，让 `discover()` 从运行中的 `ctx.webServer.port` 推断，而不是猜 3080。顺带把 `doStart()` 也统一到
同一来源（它原本「用 `.daemon-port` 探测、用 `discover().port` 启动」），端口校验收紧为整数。

**回归测试** `test/registration-drift.test.js` 新增 **F5/F5b**（已进 `test:ci`）：把生成物的 `GEN_VERSION` 改成旧值
以强制重生成，再走一次插件启动，断言（a）脚本里仍是 `const PORT = <安装端口>`、不是 3080，（b）`.daemon-port` 没被改。

> **已经中招的安装不会自动恢复**：旧版本在同一条重生成路径里已经把 `.daemon-port` 改写成了 3080，而本版会「忠实复用」
> 这个值。这类机器请显式重装一次并带上真实端口：`dsh_daemon_reinstall port=<你的端口>`
> （或 `DSH_WEB_PORT=<端口> dsh-daemon reinstall`），之后 `.daemon-port` 才会被改回正确值。

### v0.1.33 补充 — `DSH_DAEMON_DSH_BIN`（显式指定 dsh 入口）

`discover()` 找 dsh 的顺序是 `command -v dsh` → `npm root -g/@deepseek-ai/dsh/lib/bin.js`。
容器或 CI 里 dsh 可能根本不在 PATH 上（dsh 由另一个工具安装、或装在非常规前缀），install 会报
`dsh CLI not found on PATH`。现在可以显式指定：

```bash
DSH_DAEMON_DSH_BIN=/path/to/@deepseek-ai/dsh/lib/bin.js dsh-daemon install
```

指向不存在的位置会**退回**自动探测（不会静默用错路径）。测试 `test/home-env-preference.test.js`
就是用它注入一个假 dsh 包的 —— 否则这条用例在 CI 上因「没有真 dsh」而失败（第一版正是这么挂的）。

### v0.1.33 — home 解析只信 shell：dsh 的受管 shell 里 `DSH_HOME` 会丢，watchdog 写进 `$HOME/.dsh`

**现场**（docker 镜像构建）：镜像里 `ENV DSH_HOME=/data1/.dsh`，构建期起 headless `dsh web` 再调
`{"cmd":"install"}`，应答是 `ok:true` 但内容写着 `Wrote watchdog script: /root/.dsh/daemon/watchdog.js`。
同一进程里 `DSH_DAEMON_NO_SYSTEM=1` 是生效的，所以不是 ENV 没设。

**根因**：`discover()` 与 `homeAndDshHome()` 都靠 **执行 shell** 反查 home（`echo ${DSH_HOME:-$HOME/.dsh}`）。
那条 shell 走 dsh 的 `shell-env`（受管环境），不保证继承插件进程的 env ⇒ `DSH_HOME` 丢、`$HOME` 也丢，
于是回落到一个错误目录（容器里是 `/root`，脱离环境时甚至会变成根 `/`，报 `mkdir '/.dsh/daemon'`）。

**修法**：进程 env 优先 —— `home` 取 `HOME`/`USERPROFILE`，`dshHome` 取 `DSH_HOME`，都为空时才执行原来的 shell 兜底；
`discover()` 里那份重复实现删掉，统一调用 `homeAndDshHome()`（这也是 install 真正走的那条路径）。

**测试**：`test/home-env-preference.test.js` 用「故意丢掉 `DSH_HOME`/`HOME` 的 mock shell」复现受管环境，
断言 watchdog 仍写在进程 env 的 `$DSH_HOME/daemon/`、且脚本里 baked 的 `DSH_HOME` 正确、不出现 `$HOME/.dsh`。
把 env 优先去掉可稳定复现失败（`install 未抛异常` + `watchdog 写在 $DSH_HOME/daemon` 两条挂）。

### v0.1.32 — 新版 dsh 的 auth 围栏把 `/health` 变成 401（daemon 认为 web 永远不健康）

**现场**：升级 dsh 之后，`curl http://127.0.0.1:3080/health` 返回 **401** 而不是 200。
后果是链式的：watchdog 的健康探测拿不到 200 ⇒ 认为 web 永久不健康 ⇒ 累计 5 次失败就重启 ⇒ 新一代 ⇒
新 token ⇒ 再弹一个浏览器页签（正是 v0.1.31 刚堵掉的那个循环，只是触发码从 404 变成了 401）。
同一时间 `dsh-daemon install/reinstall/uninstall` 也失效 —— CLI 用 `curl` POST `/dsh-daemon/command`，
401 的响应体不是 JSON，`JSON.parse` 直接失败。

**根因**：新版 web server 把路由的默认鉴权策略改成了 `required`：

```js
// packages/host/webserver/lib/index.js
authPolicy(auth, request) { return typeof auth === 'function' ? auth(request) : auth ?? "required"; }
// export type WebAuthPolicy = 'anonymous' | 'required' | 'deny';
```

本插件注册的三条路由**全部**是给不带 cookie 的调用方用的：

| 路由 | 谁在调用 | 不带 cookie 的原因 |
|---|---|---|
| `GET /health` | watchdog 健康探测 | `fetch()` 不带浏览器 cookie |
| `GET /dsh-daemon/activity` | watchdog 的 idle-window 探测 | 同上 |
| `POST /dsh-daemon/command` | `dsh-daemon install/reinstall/uninstall` | CLI 用 `curl` |

所以三条都必须退出围栏。修法是显式声明 `auth: 'anonymous'` —— 与核心 `authentication-token` 的
`CONNECT_PATH`、`client/hmr`、`client/modules` 用的是同一个机制。

命令路由额外加了一道 **CSRF 守卫**：浏览器跨站 POST 到 `127.0.0.1` 一定带 `Origin` 头，而 CLI 的
`curl` 不带 —— 带 `Origin` 的请求一律 403。这样即使用户在别的网页上被诱导发 POST，也触发不了
`install/uninstall`。（在 rc.3 之前这条路由本来就是匿名的，本次等于**恢复原状并把洞堵上**。）

**回归测试** `test/health-route-auth.test.js`（秒级、纯源码断言，已进 `test` 与 `test:ci`）：
扫描 `lib/index.js` 里每一处 `ws.register({...})`，要求**每条路由都显式声明 `auth`**，
并单独钉住 `/health`（200 JSON + anonymous）、`/dsh-daemon/activity`（anonymous）、
以及「源码里必须留着 `WebAuthPolicy` / `authPolicy` 的说明」——防止后来的人把这条 option 当冗余清掉。

> 顺带记一个运维坑：`dsh-daemon` 的 CLI 包装脚本写在**当前 node 的 bin 目录**下（nvm 下是
> `~/.nvm/versions/node/<ver>/bin/dsh-daemon`），所以**升级/切换 node 版本后该命令会消失**
> （watchdog 本身还在，plist 也会在下次 install/reinstall 时指向新 node）。
> 换 node 之后跑一次 `dsh_daemon_reinstall` 即可重建 CLI 与注册。

### v0.1.31 — `/health` 404 不再触发无限重启（也就不会每次重启弹一个页签）

**现场**：在一个**全新空 `DSH_HOME`** 的沙箱里跑 `dsh_daemon_install`，桌面每隔约 5 分钟冒出一个
`http://127.0.0.1:3099/?token=…` 页签，直到人工杀进程才停。

**根因**：`/health` **不是 dsh 自带的**，是本插件在 `apply()` 里 `ctx.webServer.register('/health')` 注册的。
目标 profile 里插件没激活时，这个路由根本不存在 ⇒ `/health` 恒 **404** ⇒ `healthy()` 恒 false ⇒
watchdog 按「web 挂了」的剧本走：5 分钟启动宽限到期 → 累计 5 次失败 → 优雅停止并重启 → **新的一代** →
新 token → 按代节流允许再开一次浏览器。周期 ≈ 5min 宽限 + 5×10s ≈ 5m50s，正好是「隔一阵子」。
在真实世界里，任何 profile 里插件没激活（装错 profile、插件加载失败、`cordis.yml` 缺这一条）的机器都会中招，
而用户在 `status` 里只看到 `still starting` / `unhealthy`，完全看不出真因 —— 重启只会让它更糟。

**判据换成核心的正向证据**（关键：`/health` 是我们自己的，不能用它证明 dsh 还活着）。本机无 cookie 实测：

| 路径 | 状态码 | 说明 |
|---|---|---|
| `/health` | 200 `application/json` | 本插件注册，插件不在就 404 |
| `/manifest.webmanifest` | 200 `application/manifest+json` | **核心** `frontend-static` 的 fallback 提供，免 cookie |
| `/` | 401 `text/plain` | 核心 auth fence 应答 ⇒ 也证明 dsh 活着 |
| `/favicon.ico`、`/nope` | 404 | 缺文件即 404，不能当判据 |

于是 tick 的分类变成：

- `/health` 404 **且** `coreProbe()` 活着（manifest 200，或 `/` ∈ {200,301,302,401,403}）⇒
  **插件没在服务，重启装不回插件** ⇒ 不重启、写 `~/.dsh/daemon/.daemon-pluginless`、打一条日志、`return`；
- `coreProbe()` 也死了（连接被拒/超时/5xx/全 404）⇒ dsh 真的没在服务 ⇒ **原策略照旧**（阈值/FailThreshold 一律不变）；
- `/health` 5xx 或超时但核心活着 ⇒ 原策略照旧。

不重启也就不会有新的一代，**顺带就消掉了弹页签**——这条路径上「不许重启」和「不许弹窗」是同一件事。
原方案里那个「允许一次重启以排除瞬时激活失败」的计数器被**删掉**了：有正向证据一次即可判定，
而且纯 404 流下它其实永远不会真的触发（两个 tick 就进放弃分支，阈值到不了），留着只会让日志撒谎。

**`status` 说真话**（模板 `printStatus()` 与插件 `doStatus()` 共用同一个 `pluginlessStatusLine()`，
文案物理上只有一份，经 `toString()` 注入生成的脚本）：

```
   Web server: ⚠️  alive but /health is 404 on 127.0.0.1:3080 (PID 12345) — the dsh-daemon
   plugin is not active in the profile this daemon launches, so restarting cannot fix it;
   fix: dsh_daemon_reinstall (details: dsh-daemon logs)
```

**这是刻意的 fail-safe**：dsh web 本身还在正常服务（只是缺了我们的探活路由），所以停掉自动重启并不会让用户
失去服务；修好 profile（重新 `dsh_daemon_reinstall` 到正确的 profile）后再 `dsh-daemon restart` 即恢复。
`/health` 重新变 200 时状态文件会被自动清掉，判定不会永久锁死。卸载时该文件一并删除。

两个容易误解的点：

- **真故障仍然照旧重启**：进程退出、连接被拒、`/health` 返回 5xx 或超时（即使核心活着），一律走原阈值/重启策略 ——
  停止重启**只**发生在「`/health` 是 **404 / 401 / 403** 且核心静态资源在答」这一个组合上
  （404 = 插件没挂载，401/403 = 路由被 auth fence 拦住，三种都不是重启能修的）；
- `.daemon-pluginless` 只记录**现象**：`port` / `code` / `since`（**首次放弃的时刻**，快照语义）。**PID 不入库**，
  两处判词一律显示实时 PID，避免给你一个已经死掉、甚至可能被内核复用的 PID。换端口、或现象码变化
  （例如 404 变成 401）时该文件会被重写，`since` 仍保留首次放弃的时刻。

**回归测试** `test/pluginless-health-*.test.js`（原先是一个 5m57s 的单文件，现按 5 个观察窗口拆成
5 个文件；标签 → 文件 → 场景的映射见上面「### 本地测试」的注释块，共享夹具在
`test/lib/pluginless-harness.js`，每个文件自带临时 HOME 与端口）：假 web 分别提供
`manifest 200 + /health 404`（插件缺席 ⇒ 只启动 1 次、写状态文件、两处判词行一致、弹窗 ≤1）、
`manifest 200 + /health 401`（路由被 auth fence 拦住 ⇒ 同样只启动 1 次、状态记 `code=401`、两处判词一致）、
`manifest 200 + /health 503`（真故障 ⇒ 照旧重启 ≥2 次）、
`manifest 404 + / 404 + /health 404`（**端口被非 dsh 进程占着 ⇒ 必须仍然重启 ≥2 次**，防「判据太宽卡死不重启」）。
另有 `test/health-route-auth.test.js` 扫描 `lib/index.js` 里每一处 `ws.register`，要求**每条路由都显式声明 `auth`**。

### v0.1.30 — `status` 的 Web auth URL 不再永久钉在死 token 上

`dsh web` 打印 `dsh web: http://…?token=…` 的时机，是**插件 loader 全部 settle 之后**（上游
`web-app` 明确 `await loader.await()` 再 `console.log`），而 `/health` 在 listener 一起来就应答。
于是 `dsh-daemon restart` / `start` 这类**一次性 CLI 进程**在 `waitForHealth()` 一返回就
`process.exit()`，把 `seedWebAuth()` 的 `setTimeout` 轮询链连根丢掉：**不写 `.web-auth-url`、不打
`web auth token:` 日志、连「90s 没等到 token 行」的超时日志都没有**，完全是静默失败。

长驻 watchdog 又不是这条链的发起者，也没有任何补课逻辑 ⇒ `~/.dsh/daemon/.web-auth-url` 永久停在
它自己上一次 seed 的 token 上；而 `status` 无条件打印 `(valid while this web process runs)`，
把死 token 当活的展示。

现场（2026-11-10）：文件里是 `2026-11-09T09:54Z` 那次由**主循环** seed 的 `kf__jb…`，而当前进程
（PID 57102，`08:40Z` 启动）实际打印的是 `hBYC0TQM…`。`watchdog.log` 里 4 次一次性重启
（11-09 10:57Z、11-10 08:12Z/08:13Z/08:40Z）既无成功日志也无超时日志 —— 正因为退出前被
`process.exit` 打断。手动 `restart` 越多，这个 URL 越必然是一根死 token。

**修复（四层，缺一层都不算修好）**

- **seed 链变成可 await**：`seedWebAuth()` 返回 `{ url }` promise，`launch()` 记下 `lastWebSeed`；
  `restart` / `start` / `restart-pending` 三类一次性模式在 `process.exit()` 之前
  `await awaitWebSeed(capMs)`。上限**独立于**轮询链：`DSH_DAEMON_AUTH_WAIT`（**秒**，默认 20，
  运行时读取，不是 install 时烘焙），到点打印
  `Web auth URL: not captured yet — the watchdog fills it in on its next health tick` 并正常退出 ——
  既不会丢 URL，也不会像裸等那样挂到 5 分钟启动宽限；
- **本代日志锚点** `.dsh-web.logoffset`（`{base,started}`，spawn **前**写）：`currentRunAuthUrl()`
  只认 `dsh-web.log[base..]` 段里**最后一条** token 行，上一代进程的 token 永不当作 current；
  win32 `Start-Process` 覆盖式写日志仍按 `size < base` 回退读整文件；扫描从 EOF **反向分块**
  （256KB 一块，上限 8MB），不把几十 MB 日志读进内存；锚点缺失时一律回答「不知道」，绝不猜；
- **长驻 watchdog 每个健康 tick 自愈** `ensureWebAuth()`：URL 缺失、与当前代不符、或 mtime 早于
  `.dsh-web.started` → 重新 seed。每代最多一次 + single-flight + fire-and-forget，不阻塞 tick，
  也不会「超时 unlink → 立刻重 seed → 再超时」抖圈；
- **浏览器按「进程代」节流**：`.web-auth-opened` 存 `WEB_STARTED` 值，同一代最多弹一次。
  原来的「URL 与上次记录相同就不弹」跨重启恒不成立（每次启动必换 token），等于没有节流；
- **status 说真话**：`dsh-daemon status`（模板）与 `dsh_daemon_status`（工具）用**同一套判定** ——
  只有 token 行确实落在当前代的日志段里才标 `valid while this web process runs`，否则
  `⚠️  stale — <url> (from a previous dsh web process; run dsh-daemon restart)` 或
  `⏳ not captured yet`。工具侧此前**完全没有**这一行，这次一并补上。
  另外插件自己的 `dsh_daemon_start` 直启路径也会写同一份 `.dsh-web.logoffset` 锚点。

**升级/交接时的两个过渡态（都属正常，看到别以为又坏了）**

- 升级到 0.1.30 时老 watchdog 脚本不带锚点，`.dsh-web.logoffset` 要等**下一次 launch** 才写出来。
  这期间 `status` 会如实说 `stale` / `not captured yet`，`ensureWebAuth()` 也刻意**不动手**
  （锚点缺失时一律回答「不知道」，绝不拿旧代 token 充数）。跑一次 `dsh-daemon restart` 即可补齐；
- **收养别人的进程时锚点归零**：watchdog 会收养不是自己拉起的 `dsh web`（守护进程崩了之后手动起的、
  或 `launch()` 竞态下的 winner）。此时它把这个实例当作**新的一代**，把 `.dsh-web.logoffset` 重置成
  空窗口并更新 `.dsh-web.started`，于是 `status` 报 `not captured yet`。这是刻意的：手动 `dsh web`
  的 token 打在**终端**里、根本不进 `dsh-web.log`，daemon 拿不到 —— 宁可说「不知道」，也不能把
  上一代的死 token 标成 `valid while this web process runs`。这一条正是上面那个 bug 的**最后一条
  可达路径**（v0.1.30 首次实现漏掉了它，CR 阶段被 reviewer 用沙箱复现后补上）。

**回归测试** `test/web-auth-refresh.test.js`（已进 `npm test` 与 `test:ci`）：假 `dsh web` 精确复刻
上游时序（`/health` 立刻 200、token 行延迟 3s）后用**真实生成的 watchdog** 跑 A–E 五组用例 ——
`--restart` 必须等到并落盘新 token、`.web-auth-opened` 必须由 CLI 的 seed 路径写出、
日志锚点必须锚在本代起点（含 `base > 文件大小` 的截断边界）、常驻 watchdog 必须自愈且不重复弹窗、
无 token 行时必须在 `AUTH_WAIT` 内退出并打印 `not captured yet`。修复前该文件在 main 上 17 条红。

### v0.1.29 — 自动更新加 dsh 兼容门禁，更新失败可诊断

**背景**：更新逻辑一直只比较 **daemon 自己**的版本（`isNewer` + `sameMajor`）。
一个装着旧 dsh 的客户端，会把「要求更新 dsh 才能跑的 daemon」自动装进来，
然后 crash-loop 并连带把 `dsh web` 拖下水——之前 0.2.x 那次是靠「同时兼容
两种 shell 形状」侥幸扛过去的，不是门禁保证的。

**兼容门禁**（默认保守，宁可不动）：

- 每个发布版本在 `package.json` 声明自己支持的 dsh 区间：
  `"dsh": { "requires": { "dsh": ">=0.1.2-alpha.1 <0.3.0" } }`；
- 更新检查直接读 registry `/latest` 返回的 manifest 里的这个字段，与**本机已装
  dsh 版本**比对（区间语法只支持 `>= > <= < =` 用空格 AND 组合；不支持 `^ ~ ||`，
  遇到看不懂的区间一律按「无法判定」处理，不猜）；
- 三种情况都**跳过自动更新**并把原因写进 status：
  `incompatible`（区间不满足，显示要求版本与当前版本）、
  `unknown-dsh`（读不到本机 dsh 版本）、
  `unverified-compat`（新版本没声明区间）；
- 人工覆盖：`dsh-daemon update --apply` / `dsh_daemon_update` 的 `apply:true`
  视为强制，会照装并在日志里写明「兼容性不满足但被强制」。

**错误细分 + 重试**：单次 `fetch` 从 10s 一次改为 **15s × 2 次**（间隔 2s），
失败按 `timeout after 15s` / `DNS lookup failed (ENOTFOUND)` /
`connection failed (ECONNREFUSED)` / `registry HTTP 5xx` 分别记录，
`status` 里额外显示 `Last successful registry check`。这修的是之前「离线、
DNS 抖动、5xx 全都显示 registry unreachable」的问题。

新增 `test/update-gate.test.js`：区间解析器 18 个边界用例（含 prerelease 排序、
非法区间返回「无法判定」）+ 模板接线 + 真实生成一次 watchdog 并 `node --check`。

### v0.1.28 — 健康检查不再误杀，重启风暴收口

一次真实故障（8 核机器 load average 100+、swap 用满）：`/health` 偶尔要
4.6 秒才回，watchdog 的单次预算是 5 秒、失败阈值 3 次 —— 于是健康的 dsh web
在半小时内被杀了三次；第三次之后 pid 文件落在一个已经死掉的进程上，真正在
服务的是另一个未托管实例，watchdog 既认不出它、也管不到它，只能每隔几分钟
再拉起一个注定 `EADDRINUSE` 的新实例，把本已紧张的 CPU 再踩一脚。

- **单次 `/health` 预算 5s → 20s，失败阈值 3 → 5**：约 50 秒真实超时才重启，
  瞬时抖动与 GC/换页停顿不再被判死（`DSH_DAEMON_HEALTH_INTERVAL` 不受影响）。
- **tick 串行**：`setInterval` 的异步体可以重叠，探测变慢后两轮同时看到
  「进程没了」就各自拉起一次 —— 这正是同一秒出现两个 dsh web 的来源。现在
  用 `tickBusy` 互斥，探测再慢也不会叠加。
- **`launch()` 单飞**：tick、CLI、更新器同时要求启动时共享同一个 in-flight
  promise，不会再出现「赢家服务、输家被记进 pid 文件」。
- **收养未托管实例**：pid 文件指向死进程、而端口上已有健康的 dsh web 时，
  把 pid 文件纠正为真实监听者并记日志（`adopted the running dsh web`），
  不再拉起第二个；端口被非 dsh 进程占用时明确记录并拒绝盲拉。
- **停进程前校验身份**：只对「确实是 `dsh web`」或「真的占着本端口的」PID
  发信号，PID 复用不再误杀无关进程（issue #3 问题 1）。
- **`status` 诚实**：pid 文件与实际监听者不一致时直接点出来，并给出
  `dsh-daemon restart` 的修法。
- **拒绝非 JS 入口**：`dsh.ps1`/`dsh.cmd`/pnpm sh 之类的 shim 若没解析成
  `lib/bin.js`，直接报错而不是让 `node` 去解析 PowerShell（issue #3 N1 的
  兜底），不再产出「日志显示启动成功、实际永远起不来」的循环。
- 合并 PR #2（@QiE2035）：pnpm sh / `.cmd` shim 解析到真实 `lib/bin.js`，
  并在 pnpm store GC / 重装后通过 shim 自愈 `DSH_BIN`。

新增 `test/restart-loop.test.js`：用真实生成的 watchdog + 假 `dsh web` 复刻
两个现场 —— ①pid 文件指向死进程时收养真实监听者且不重启；②单次 `/health`
慢到 6 秒仍不触发重启。

### v0.1.27 — 健康检查 10s，启动失败可查明细（`dsh-daemon logs`）

**更快的自愈**：watchdog 的健康检查默认间隔从 30 秒改为 **10 秒**
（`DSH_DAEMON_HEALTH_INTERVAL`，仍可用 `ms`/`s`/`m` 覆盖）。失败阈值仍是
连续 3 次，所以「进程活着但超过宽限期仍未健康」的重启判定从约 90 秒缩短到
约 30 秒；睡眠唤醒判定（90 秒 tick gap）与最小重启间隔（15 秒）保持大于
tick，不会误判也不会热重启。

**启动失败有明细入口**：`dsh web` 没起来时，此前只能从
`~/.dsh/daemon/logs/` 里自己找文件。现在：

- 新增 `dsh-daemon logs [-n N] [--web | --watchdog]`（watchdog 的 `--logs`
  模式，bash/cmd 包装脚本同步生成）：默认打印 web 与 watchdog 两个日志各
  50 行，先给一段诊断头（`/health` 状态、托管 PID 是否存活、本次启动多久、
  是否处于暂停），末尾给出 `tail -f` 实时跟踪命令；
- 所有失败路径都像 systemctl 一样打印入口：`dsh-daemon start` / `restart`
  失败时输出 `Details: dsh-daemon logs -n 100  (raw log: …/dsh-web.log)`，
  `status` 不健康时同样打印，生成的 watchdog 写日志时也带上
  `(details: dsh-daemon logs -n 100)`，因此只看 `watchdog.log` 也能找到出口；
- 新增工具 `dsh_daemon_logs`（参数 `lines`、`source`），沙箱/无终端场景拿到
  同样的内容；
- 回归测试 `test/logs-command.test.js` 用真实生成的 watchdog + 秒退的假
  `dsh` 覆盖：10s 默认 tick、失败提示、`--logs` 两种筛选、未知参数、CLI
  转发与工具输出。

> 生成物变更需要重新生成：升级后 watchdog 会按 `GEN_VERSION` 自动重写；
> 若版本未变，运行一次 `dsh_daemon_reinstall`。

### v0.1.19 — dsh web token 授权适配（`?token=` 启动令牌种子）

`dsh` ≥ 0.1.2-alpha.1（harness commit 3e24087bfa）起 `dsh web` 启动时生成进程
内随机 token 并打印 `dsh web: http://127.0.0.1:<port>/?token=...`：浏览器访问该
URL 一次后种下 30 天有效的 host-only Cookie（签名密钥持久化，跨重启有效），
直接访问 3080 无 Cookie → 401。此前 watchdog 用 `--no-open` 拉起，用户浏览器
从未种过 Cookie，daemon 托管的 web 直接 401。

**适配**：watchdog 拉起 web 后从 `dsh-web.log`（web stdout 的重定向目标）提取
**本次运行**的 token URL，然后：

- 检测到 `?token=`（新版 dsh）→ 打开默认浏览器访问一次种 Cookie（与手动
  `dsh web` 行为一致）；无 GUI 环境打开失败时 URL 已落盘可人工访问；
- 未检测到（旧版 dsh）→ 保持现状（`--no-open`、绝不弹浏览器）；
- token URL 始终写入 `~/.dsh/daemon/.web-auth-url`（0600，每次 launch 覆盖），
  `dsh-daemon status` 会显示当前有效 URL；
- `DSH_DAEMON_OPEN_BROWSER=0` 关闭自动弹窗（仅落盘 + 日志）；
- 提取锚定 launch 前的文件偏移：POSIX 追加日志不会误取旧 run 的失效 token
  （永远取本次运行新增段里**最后一条** `dsh web:` 行；win32 `Start-Process`
  覆盖语义下自动回退读整文件，`dsh-web.log.1` 是上一进程的过期 URL、从不读取）；
- 探测跨版本稳定：`dsh web: http://...` 这行自最老版本就打印，新旧唯一差异是
  URL 是否带 `?token=`，故以 `?token=` 有无为判据，对未来版本成立；
- 反向保险：新版 dsh 的 token 行迟迟不出现时**继续等待重试**（快轮询 15s@250ms
  后接慢轮询 75s@5s），绝不按「无 token」当旧版跳过；超时仅告警、下次 launch 重试；
- 弹窗节流：token 每次启动必变，但 30 天 Cookie 跨重启有效（签名密钥持久），
  因此**本次 URL 与上次记录相同时不再弹**（`.web-auth-url` 仍刷新供人工访问）；
  `SSH_CONNECTION`/`SSH_TTY` 非空时抑制弹窗（远程会话不弹别人桌面），只落盘+日志；
- 版本门控照搬 `--no-open` 模式（`DSH_TOKEN_AUTH_MIN = 0.1.2-alpha.1`，
  模块级函数经 `toString()` 内联进 watchdog，每次 launch 运行时重判），仅在
  **确定**旧版时跳过轮询；URL 行探测是主判据，与版本无关地可靠。

### v0.1.18 — Windows 黑框修复：隐藏控制台而非无控制台；`start` 等待健康

Windows 上 watchdog 用 `CP.spawn(..., { detached: true })` 拉起 `dsh web`、
pnpm、netstat 等子进程时，Node 默认给 detached 子进程分配**独立控制台窗口**
（watchdog 本身由 VBS/计划任务隐藏启动、无控制台），于是每次拉起/重启都会
闪出黑框。v0.1.17 的 `--no-open` 修复让重启循环消失后，黑框成了最显眼的问题。

**机制选择（deepseek-harness discussion #1564 / #810）**：不能给 `dsh web`
用 `windowsHide`（CREATE_NO_WINDOW）——无控制台的宿主会让它每次 spawn 的
子进程都新建一个可见控制台，而且 CREATE_NO_WINDOW 会让 Windows ACL 沙箱的
受限令牌子进程直接 0xC0000142（DLL 初始化失败）。正确做法是**给 `dsh web`
一个隐藏的控制台**（STARTF_USESHOWWINDOW + SW_HIDE，保持 dwCreationFlags=0，
Windows 上经 `Start-Process -WindowStyle Hidden` 实现，与 `dsh-daemon start`
直启路径一致）：dsh web 自身无可见窗口，它的控制台子进程又继承这个隐藏控制台，
层层都不再闪框。

- win32 上 watchdog 改经 `powershell.exe -Command "Start-Process -FilePath
  <node> -ArgumentList ... -WindowStyle Hidden -RedirectStandardOutput
  <web.log> -PassThru"` 拉起 dsh web（wrapper 本身 windowsHide，短命且普通
  令牌，安全），PID 由 wrapper 写入 pidfile、watchdog 轮询确认；
  ⚠️ wrapper **不能带 `detached: true`**——Node 在 Windows 上把它映射成
  `DETACHED_PROCESS`，会让 Start-Process 整条命令卡死（PID 不写、子进程不
  起，实测复现）；Start-Process 的子进程本就独立存活，wrapper 无需脱离；
  Start-Process 的重定向是**覆盖**语义，因此每次拉起前先把旧
  `dsh-web.log` 轮转为 `dsh-web.log.1`（保留上一代崩溃现场），新日志有界
  （当前 + 上一代，不无限增长）；
- watchdog 其余短命子进程（自spawn、pnpm、空闲重启 waiter、netstat/lsof）
  保留 `windowsHide: true`——普通令牌下安全，且与讨论中 subprocess-local
  的处理一致；
- `dsh-daemon start` 现在像 `restart` 一样在 launch 后**轮询等待健康**（最多
  约 13s）再返回——此前 dsh web 要十几秒才起来，`start` 立即返回导致紧随的
  `status` 显示 unhealthy，用户常误以为失败又重复 start（重复 start 会按 PID
  文件杀掉上一个还在启动的实例）；
- 模板断言：spawn 点必须带 `windowsHide`，且 win32 拉起必须走
  `Start-Process -WindowStyle Hidden`（防回归）。

> 注：dsh 内部组件（`dsh-sandbox-windows-acl` 两处 spawn
> `dwFlags:256→257` + `wShowWindow:0`；`dsh-subprocess-local` 加
> `windowsHide:true`）是 #1564 讨论里的另一层补丁，针对 dsh 本体、不属于本
> 仓库；升级 dsh 后需重新应用（社区补丁脚本
> `Culeot/dsh-no-console-flash` 幂等可重跑）。

### v0.1.17 — 按 dsh 版本决定是否传 `--no-open`

v0.1.16 起 watchdog 用 `dsh web --port <port> --no-open` 拉起服务，但
`--no-open` 是 `@deepseek-ai/dsh` **0.1.0-rc.8**（dsh-web-app 0.1.0-rc.8，
同期加入默认弹浏览器行为）才支持的参数：旧版 CLI 直接报
`unknown option '--no-open'` 退出，导致 watchdog 陷入「拉起即死 → 健康
检查失败 → 再拉起」的死循环，web 永远起不来。

- watchdog 每次 launch 时读取 dsh 包 `package.json` 的版本做 semver 比较，
  **≥ 0.1.0-rc.8 才追加 `--no-open`**；版本未知/读不到时保守跳过——服务照常
  启动，且 rc.8 之前的 dsh 本来就不弹浏览器，零损失；
- `dsh-daemon start` 的直启命令（Windows `Start-Process` / Unix `nohup`）
  同步按版本决定是否带 `--no-open`；
- 门控函数是模块级单一实现，watchdog 通过 `Function.prototype.toString()`
  内联同一份代码——升级/降级 dsh 无需重装 daemon，每次拉起都会重新判定；
- 新增 `test/version-gate.test.js` 单元测试（`npm test` 一并运行）。

### v0.1.16 — 健康检查、浏览器弹窗与环境变量转发

- **`/health` 路由**：watchdog 每 30s 检查 `http://127.0.0.1:<port>/health`，
  但 deepseek-harness 的 web server 没有该路由（未知路径 404），导致
  web 明明在跑却永远报 unhealthy。插件现在自己注册 `/health`，返回
  `200 {"ok":true}`——插件在线即 web 在线，检测可靠。
- **`--no-open`**：daemon 托管的 web 重启（自动更新、自愈）不再自动
  弹浏览器 tab；手动 `dsh web` 仍保持默认打开。
- **环境变量转发**：`dsh-daemon install/uninstall/reinstall` 通过
  `/dsh-daemon/command` 路由在 web 进程里执行，之前 shell 里的
  `DSH_DAEMON_*` 变量到不了插件。现在 CLI wrapper 收集当前 shell 的
  全部 `DSH_DAEMON_*` 并随请求转发，因此
  `DSH_DAEMON_UPDATE_INTERVAL=1m dsh-daemon reinstall` 能正确配置
  watchdog。

### v0.1.15 — 测试/沙箱安装不再污染宿主系统

测试 harness 用临时 HOME 跑 install 时会污染真实环境，两个开关封堵：

- `DSH_DAEMON_CLI_DIR`：覆盖生成的 `dsh-daemon` CLI 的写入目录（默认
  node bin），测试指向临时目录，不再覆盖真实 PATH 里的 wrapper；
- `DSH_DAEMON_NO_SYSTEM`：`1` 时跳过系统级注册（launchd/schtasks/
  systemd），防止测试 install 按 label 抢注系统服务、让真实 daemon
  失效。harness 默认同时设置两者。

### v0.1.14 — restart 成为默认自动更新模式

`DSH_DAEMON_UPDATE_MODE` 的默认值从 `download` 改为 `restart`：未显式
设置时，更新下载后 watchdog 会在 web 空闲时自动重启生效（完全无人
值守，绝不打断进行中的会话）。需要手动控制生效时机时显式设为
`download`。

### v0.1.13 — 自动更新后自动重新生成 watchdog

此前自动更新只刷新 npm 包，已生成的 `watchdog.js`（安装时的一次性产物）
不会自动用上新版的生成逻辑——需要手动 `dsh_daemon_reinstall`。v0.1.13
起：

- 生成 watchdog 时把**插件版本**嵌入脚本（`GEN_VERSION` 常量）；
- 插件每次启动时比对 `GEN_VERSION` 与当前安装版本，不一致（自动更新
  后、或手动升级包后）即自动**重新生成 watchdog.js 与 CLI wrapper 并
  重启 watchdog 进程**；
- 因此自动更新（download 模式用户重启 web / restart 模式自动重启 web）
  或手动升级后重启 `dsh web`，watchdog 都会自动跟上新版，无需手动
  `dsh_daemon_reinstall`；
- 测试/开发加载可通过 `DSH_DAEMON_AUTOREGEN=0` 跳过该同步。

### v0.1.12 — Windows 弹窗回归修复

v0.1.11 给 watchdog 的 `launch()` 等 spawn 加了 `windowsHide: true`（对应
Windows `CREATE_NO_WINDOW`）。副作用是 `dsh web` 进程**失去控制台句柄**，
此后 web 内部任何子进程（git、工具执行等）在 Windows 上都会新建**可见**
控制台窗口 → 运行期频繁弹窗（[issue #1](https://github.com/chenkai2/dsh-daemon/issues/1)）。

v0.1.12 移除全部 4 处 `windowsHide`，恢复 v0.1.10 的模型：watchdog 由
VBS `shell.Run ..., 0`（SW_HIDE）启动时自带**隐藏控制台**，web 继承它，
web 的子进程再继承 → 整条链不弹窗（此行为已在 v0.1.10 实测）。

> 注意：安装/执行插件命令时若仍有弹窗（DSH 沙箱/子进程路径，非本插件
> watchdog），那是 deepseek-harness 自身的 Windows 控制台处理问题，与本
> 插件无关——见 [discussion #1564](https://github.com/deepseek-ai/deepseek-harness/discussions/1564)
> 及 Culeot/dsh-no-console-flash 补丁。

---

## 许可证

MIT
