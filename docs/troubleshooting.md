# 排查手册：重启入口、更新与 watchdog

> 适用：`@chenkai114/dsh-daemon` **0.1.36 及以上**（重启入口）与 **0.1.40 及以上**（更新锁自愈 / Windows pnpm 修复）。
> 老版本看每条里的「老版本怎么办」。
>
> 写法约定：每条都按 **现象 → 怎么判断 → 根因 → 处置 → 验证** 排列，命令按平台标注。
> 目标：不看源码也能定位到「是哪一层坏了」。

## 0. 先分三层，避免在错误的层上耗时间

| 层 | 它负责什么 | 坏了的典型现象 | 一句话判断 |
|---|---|---|---|
| **host 插件（`lib/index.js`）** | 注册路由、状态文件、重启协议、更新检查 | `/dsh-daemon/ui` 打不开；`status` 版本/健康异常 | `curl` 一下控制页 |
| **客户端半边（`lib/client.js`）** | 设置页那一行 | 控制页能开，但设置里没有那一行 | 控制页能开 ⇒ host 正常 |
| **服务注册（LaunchAgent / systemd / 计划任务）** | 拉起并守护 watchdog | `Watchdog: ⏳ not yet started`、开机不自启 | `status` 的 Watchdog 行 |

**最快的分诊命令**（三平台通用）：

```bash
dsh-daemon status                                   # 版本 / watchdog / 健康
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3080/dsh-daemon/ui   # 401/200 都算路由在；404 = host 没注册
```

> `/dsh-daemon/ui` 是 `auth: required` 的受保护路由：**在浏览器里打开**（带 GUI 会话 cookie）；
> 命令行 `curl` 没 cookie，返回 **401** 属于正常，能区分「路由存在但未认证（401）」与「路由不存在（404）」就够了。

---

## 1. 设置页里看不到「重启 DSH web」

**现象**：设置 → 通用（或「更新」分组）里没有这一行；没有任何报错。

**怎么判断**：先按第 0 节分诊。

- 控制页 **404** ⇒ host 半边没起来，看 §5 与「插件是否安装」；
- 控制页 **401/200** ⇒ host 正常，**问题在客户端半边**（下面按顺序排）。

**根因（按出现频率）**：

1. **dsh 版本太老，没有分组槽位。** 这一行注册到 `settings.general.group.updates.item`，该槽位由 dsh **0.2.3-alpha.3** 引入；`0.2.2` 及更早只有扁平的 `settings.general.item`。而 `ctx.slots.inject` 对**不存在**的槽位**不报错**，只是永远不触发 ⇒ 静默无行。
   → **0.1.39 起自动适配**：`>= 0.2.3-alpha.3` 落在「更新」分组，`<= 0.2.2` 落在通用列表；版本读不到也回退通用列表（仍然有一行）。
2. **装的是 < 0.1.36 的 daemon**：那一版根本没有这个功能。
3. **升级后没有重启 dsh web**：客户端半边在 `dsh web` 启动时才加载。**升级插件 ≠ 生效**。
4. **升级了 dsh 但没重启、且插件热重载过**：可能读到磁盘上的新版本、却运行在旧进程里，于是选了旧进程没有的槽位 ⇒ 该页面无行。
   → 重新 `dsh-daemon restart` 一次即可恢复（这是唯一已知的「无行」组合）。

**处置**：

```bash
dsh-daemon status          # 确认 Version >= 0.1.39（旧 dsh 需要这一版才有兼容）
dsh-daemon restart         # 让客户端半边重新加载
```

**验证**：设置页出现该行；或直接打开 `http://127.0.0.1:3080/dsh-daemon/ui` 使用等价的控制页（任何版本都可用，不依赖设置槽位）。

---

## 2. `status` 里的 `Local / Latest / Status` 是旧值

**现象**：明明已经装了 0.1.39，`dsh-daemon status` 还写着 `Local: 0.1.37`、`Latest: 0.1.38`、甚至 `error`。

**根因**：`status` 的这三行**不是实时检查**，而是读缓存文件：

```
<DSH_HOME>/daemon/.daemon-update-check.json      # 默认 ~/.dsh/daemon/...
```

只有 **watchdog 运行检查**（启动 tick / 每 6 小时）或手动 `dsh-daemon update` 时才会刷新它。**watchdog 没运行 ⇒ 这三行永远是上次的旧值。**

**怎么判断**（不要猜，直接读两处）：

```bash
# ① 真实安装版本（权威）
node -e "console.log(require(process.env.HOME + '/.dsh/profiles/web/node_modules/@chenkai114/dsh-daemon/package.json').version)"
```
```powershell
# Windows
(Get-Content "$env:USERPROFILE\.dsh\profiles\<profile>\node_modules\@chenkai114\dsh-daemon\package.json" -Raw | ConvertFrom-Json).version
```
```bash
# ② 缓存记录（看 checkedAt 有多旧）
cat ~/.dsh/daemon/.daemon-update-check.json
```

**处置**：先修 watchdog（§5），然后跑一次**只检查、不安装**的更新：

```bash
dsh-daemon update          # 不带 --apply：只刷新检查记录，不会 spawn pnpm
```

**验证**：`status` 的 `Local` 与 ① 一致，`Update` 显示 `latest X — up-to-date`。

> 为什么强调「不带 `--apply`」：`--apply` 会真的执行包管理器安装。在 Windows 上，**0.1.40 之前**这一步可能触发 §4 的记事本 bug。

---

## 3. 一直报 `another update is in progress`，但确实没有任何更新在跑

**现象**：

```
Status: 🔒 another update is in progress
```
所有更新都被拒绝，重启也没用。

**根因**：更新锁 `<DSH_HOME>/daemon/.daemon-update.lock` 是**陈旧的**。

- **0.1.40 之前**：判断逻辑只有 `existsSync(lock)` —— 不看持有者是否还活着，也没有过期回收。正常异常能走到 `finally` 删除，但 **SIGKILL、机器休眠、更新途中关机**都覆盖不到 ⇒ 锁永久留下，此后每次都报「进行中」。
- **0.1.40 起**：自动回收——
  - 锁内容 `<pid>:<写锁时间>`；pid **已死** ⇒ 立即回收；
  - 内容不可解析且 mtime 超过 **60 分钟** ⇒ 回收；
  - 持有者**活着** ⇒ 视为真在进行中，`status` 会带 `locked (owner PID N, held Ns)`；**不按年龄抢占**；
  - 释放前比对 owner，**不会删别人的锁**；
  - pnpm 子进程有 **30 分钟总超时**（`DSH_DAEMON_PNPM_TIMEOUT_MS`），超时杀掉并记 `error`，不会留锁。

  **唯一的例外：pid 被系统复用。** 判定只看 pid 是否存活，若那个号被另一个无关进程占用，陈旧锁会被误判为
  「仍在更新」并一直 `locked`。此时 `status` 会显示 `owner PID N, held <很久>`——确认该进程与更新无关后，
  **手工删锁仍然是终极逃生口**（见下面的命令）。

**怎么判断**：

```bash
ls -l ~/.dsh/daemon/.daemon-update.lock
cat ~/.dsh/daemon/.daemon-update.lock        # "<pid>:<epoch-ms>"，老版本可能只有 "<pid>"
```
```powershell
Get-Content "$env:USERPROFILE\.dsh\daemon\.daemon-update.lock"
```

拿那个 pid 去查是否还存在（`ps -p <pid>` / `tasklist /FI "PID eq <pid>"`）。**不存在 ⇒ 陈旧锁**。

**处置**：

- **0.1.40 之前**（唯一可行）：确认没有更新进程在跑后手动删除：
  ```bash
  rm -f ~/.dsh/daemon/.daemon-update.lock
  ```
  ```powershell
  del "$env:USERPROFILE\.dsh\daemon\.daemon-update.lock"
  ```
  然后重新 `dsh-daemon update --apply`。
- **0.1.40 起**：直接重跑，锁会被自动回收；日志里会出现
  `[update] reclaimed stale lock (pid N is gone)`。

**验证**：`status` 不再出现 `🔒`；`ls` 看不到锁文件（更新结束后）。

---

## 4. Windows：`update --apply` 弹出记事本打开了 `pnpm.ps1`

**现象**：执行更新后，Windows 用**记事本**打开了 `pnpm.ps1`（或 `pnpm` 的 PowerShell 脚本），更新**从未开始**；随后往往跟一个 §3 的 `another update is in progress`。

**根因**（0.1.40 修复）：

1. 安装期解析包管理器时，`which pnpm` 的结果被**原样接受**。Windows 上常返回 `...\AppData\Roaming\npm\pnpm.ps1`（PowerShell 版本），于是它被当作可执行文件烘焙进生成物。
2. 运行时用 `spawn(bin, args, { shell: true })` 执行它，Windows 上变成 `cmd /c ...\pnpm.ps1 ...`。`.PS1` 虽然常出现在 `PATHEXT` 中，但 **cmd 不执行它**，而是交给文件关联 ⇒ 默认程序（记事本）打开 ⇒ **安装从未发生**，`spawn` 也不报错。

**怎么判断**：

```powershell
# 日志里会有这一行，路径以 .ps1 结尾
Select-String -Path "$env:USERPROFILE\.dsh\daemon\watchdog.log" -Pattern "running .*pnpm"
# 同时存在 .cmd 与 .ps1 是正常的；问题在于选了 .ps1
dir "$env:APPDATA\npm\pnpm.*"
```

**处置**：

- **0.1.40 之前**（这版还没装时）：**不要用 `update --apply` 升级**，改用手动方式——
  ```powershell
  dsh plugin --profile <你的 profile> add @chenkai114/dsh-daemon@<版本>
  # 或直接用 .cmd，别用 .ps1
  cd "$env:USERPROFILE\.dsh\profiles\<profile>"; & pnpm.cmd add @chenkai114/dsh-daemon@<版本>
  ```
  装完别忘了 §3 的清锁，以及重启 dsh web。
- **0.1.40 起**：自动处理——`.ps1` 会优先改写成同目录 `pnpm.cmd`；没有 `.cmd` 时用
  `powershell.exe -NoProfile -ExecutionPolicy Bypass -File <script>` 显式执行；全程 `shell:false`，
  且路径/参数都会加引号。日志会写明：
  `[update] baked pnpm is a PowerShell script; using <...>`。

**验证**：`watchdog.log` 里 `running` 那一行的路径**以 `.cmd` / `.exe` 结尾**，或明确是 `powershell.exe ... -File`；`status` 的 `Local` 变成新版本。

---

## 5. `Watchdog: ⏳ not yet started`

**现象**：`status` 显示 watchdog 没起来；开机不自启；更新检查永远不刷新（连带 §2 的旧值）。

**怎么判断（分平台）**：

```bash
# macOS
launchctl print gui/$(id -u)/com.deepseek-ai.dsh-watchdog | head -20
ls -l ~/Library/LaunchAgents/com.deepseek-ai.dsh-watchdog.plist
```
```bash
# Linux
systemctl --user status dsh-watchdog --no-pager
```
```powershell
# Windows
schtasks /query /tn DshWatchdog /v /fo LIST
Get-Content "$env:USERPROFILE\.dsh\daemon\.daemon-watchdog.pid" -ErrorAction SilentlyContinue
Get-Content "$env:USERPROFILE\.dsh\daemon\watchdog.log" -Tail 20
```

**根因**：注册项缺失/过期（换过 node 版本、改过端口、重装过 dsh），或进程被杀后没有重启；也可能是平台注册失败（日志里有原因）。

**处置**：

```bash
dsh-daemon reinstall       # 重新生成 watchdog + 注册项，并启动 watchdog
dsh-daemon status
```

**验证**：`Watchdog: ✅ running`，且 `~/.dsh/daemon/.daemon-watchdog.pid` 里的 pid 存活。

> `reinstall` 会**保留** `config.json`（安装设置）；但**不会**自动把「手动 stop 过」的机器恢复监控——那种情况用 `dsh-daemon start`。

---

## 6. macOS：GUI 里重启后读不了 `~/Documents`（TCC）

**现象**：在 Web GUI 里点「重启 DSH web」或用 `dsh_daemon_restart` 之后，会话里读 `~/Documents`、`~/Desktop` 报 `EPERM` / `Operation not permitted`；改用终端 `dsh-daemon restart` 就正常。

**怎么判断**：

1. 先看 watchdog 日志里的 spawn 行（主判据，不需要 cookie）：
   ```bash
   grep '\[restart\] spawn' ~/.dsh/daemon/logs/watchdog.log | tail -1   # 该行含 mode=
   ```
   `mode=launchd:submit` = 这次重启由 **launchd 拉起的一次性 watchdog** 执行；`mode=native` / `mode=ladder:*` = 回退到了老的分离 spawn（同一个 nonce 附近还有 `[restart] launchd ...` 一行写明回退原因）。
   HTTP 的 `/dsh-daemon/restart-status` 也能看同一字段，但它是 `auth: 'required'`：命令行 `curl` 不带 GUI 会话 cookie 会 **401**。需要时把浏览器里该页面的会话 cookie 带进请求（`<cookie>` 从开发者工具 Application → Cookies 复制）：
   ```bash
   curl -s -H 'Cookie: <cookie>' 'http://127.0.0.1:3080/dsh-daemon/restart-status?nonce=<nonce>'
   ```
2. 重启后在同一条会话里读 `~/Documents`（主证据）：被拒即复现。`~/Library/Mail` **只作旁证**——它属于**完全磁盘访问权限**（FDA）保护范围，**能读**通常说明责任进程是 Terminal 这类有 FDA 的身份，`EPERM` 多半说明身份已切到 node / launchd job；但**单凭 Mail 不能证明**责任进程是谁。**修复目标是 `~/Documents` 可读**；修复后 Mail 若从可读变成 `EPERM`，只是与「身份从旧 web / Terminal 链路切走」一致，不能单独当证据。
3. TCC 日志（主证据）看是谁被记了账：
   ```bash
   log show --last 2m --predicate 'subsystem == "com.apple.TCC"' | grep -i -m5 documents
   ```
   拒绝记录通常带 `responsible`（责任进程）字段，它才是「责任进程是谁」的直接依据。

**根因**：macOS TCC 按**责任进程**（responsible process）记账。老做法是 web 进程里 `CP.spawn(watchdog --restart, { detached: true })` —— `detached` 只脱离进程组，**不改 TCC 归属**：新 web 的责任进程仍是那个即将退出的旧 web，而旧 web 从没按需申请过 Documents 访问，于是被拒。终端链路（Terminal → CLI → 新 web）的责任进程是 Terminal，所以正常。

**这个版本怎么绕开**：macOS 上先把同一份 watchdog 命令交给 launchd（`launchctl submit -l com.deepseek-ai.dsh-restart-<nonce> -o <watchdog.log> -e <watchdog.log> -- <node> <watchdog.js> --restart --from-request --nonce=<nonce>`），重启由 **launchd 启动的一次性 watchdog（node）** 执行，TCC 记在那个 launchd job 上，不再是旧 web。**不是**「launchd 本体拥有身份」——launchd 只是启动者，被记账的是它拉起的 node。launchctl 缺失、submit 失败或 job 未注册时，仍回退老的分离 spawn（诊断见上）。

**常驻 watchdog 也必须一直是 launchd 的进程**（第二个坑，2026-12-30 补）：只在 GUI 重启那一下走 launchd 还不够。插件升级触发 `regenerateWatchdogIfStale` 时，旧实现会杀掉常驻 watchdog，再从**当前 web 进程里**用 `nohup` 拉起新 watchdog；`doStart` / 安装兜底也会 `nohup`。这样拉起的常驻 watchdog 不在 launchd 名下：它的 TCC 身份跟随旧 web / Terminal 链，而且 launchd 的 `com.deepseek-ai.dsh-watchdog` job 变成 `not running`。等它自动重启 web 时，新 web 继承的是这个孤儿的身份，于是 `~/Documents` 再次 `EPERM`——12-27 的「从终端重启就好了」只是暂时回到 Terminal 链，12-29 凌晨 watchdog 自动拉起 web 后又坏了。

  现在的约定：
  - macOS 上常驻 watchdog 的**所有启动/重启路径**（`install`、`start`、注册漂移修复、升级重生成）都走 `launchctl`（已注册用 `kickstart -k gui/<uid>/com.deepseek-ai.dsh-watchdog`，plist 变化或未注册用 `unload` + `load -w`），不再从 web 进程 `nohup`；
  - 启动前先停掉**不在 launchd 名下**的存活 watchdog（否则 launchd 新实例会被单实例保护直接 `exit 0`），再验证 `launchctl list` 的 PID 与 `.dsh-watchdog.pid` 一致；
  - 插件每次启动的漂移检查也会比对「pid 文件里的存活 PID」与「launchd job 的 PID」，发现孤儿就迁回 launchd，并记一行 `[plugin] reconciled watchdog supervisor (...)`；
  - 只有 launchd 确实起不来（`launchctl load` 失败、`launchd` 不可用）才回落 `nohup`，并且日志会明确写 `fell back to nohup — macOS TCC identity will follow this web process`，不再静默丢身份。

**前提与已知限制**：

- 只对**正常 launchd 注册**的 watchdog 成立：`launchctl list com.deepseek-ai.dsh-watchdog` 能查到且带 `PID`（`state = running`）。如果只有旧版遗留的孤儿 watchdog（`launchctl list` 无 PID、`ps` 里 watchdog 的父进程是 1 或旧 web），先升级到含本修复的版本并跑一次 `dsh-daemon reinstall`（或在升级后重启一次 web 让插件启动自愈）；日志里应看到 `launchd pid ...` / `reconciled watchdog supervisor`，此时 `~/.dsh/daemon/.dsh-watchdog.pid` 与 launchd job 的 PID 相同。正常注册时 resident watchdog 本身就是 launchd 拉起的，请求可能已被它先消费（或本 nonce 已进入终态，`spawn.mode=resident-watchdog`）身份也没问题。
- launchd job 只继承 launchd 的环境（`HOME`/`PATH`/`SHELL`/`TMPDIR`/`USER`），**没有** `LANG`、代理变量和 `DSH_*`；watchdog 用自己的 env 拼 web env ⇒ 经这条路径重启后 web 看不到它们。已装 LaunchAgent、watchdog 由 launchd 拉起的机器本来如此；要保留就把变量写进 plist 的 `EnvironmentVariables`（`reinstall` 会重生成 plist，手工改动会丢）。
- submit 的 job 退出后 label 仍留在 `launchctl list`；下一次提交前会 best-effort 清扫（`pid` 为空且 nonce 时间戳超过 10 分钟），清扫失败不影响本次重启。
- TCC 授权是给**责任进程**的：本机给 `node` 补的「文稿/下载」权限只对 launchd 拉起的 node 链生效；若用 nvm/fnm 切了 node 版本（可执行文件路径变了），需要在「系统设置 → 隐私与安全性 → 完全磁盘访问 / 文件与文件夹」里给新的 node 路径重新授权。判断是否仍是 launchd 身份：`launchctl list com.deepseek-ai.dsh-watchdog` 有 `PID` 且等于 `.dsh-watchdog.pid`。

**处置 / 验证**：

- 重启后确认日志行 / `restart-status` 里的 `spawn.mode` 是 `launchd:submit`；可带 `unverified: true`：launchctl 已接受提交，但注册状态无法确认（探针失败），或 job 已注册却 ~1.2s 内没看到 PID（尚未起进程 / 已消失）。此时重启仍由请求文件兜底，仍算已交给 launchd，**不**回退。
- 在同一条会话里再读一次 `~/Documents`：可读即目标达成。`~/Library/Mail` 通常变 `EPERM`（FDA 授权一般给 Terminal 那类身份），属预期旁证，不是回归；责任进程仍以 `~/Documents` 探针与 TCC 日志为准。
- 仍被拒 ⇒ 先按「前提」核对 watchdog 的注册来源，再 `dsh-daemon reinstall` 后重试。
- 判断是否走过回退：`grep '\[restart\] launchd' ~/.dsh/daemon/logs/watchdog.log`（`submit failed` / `unavailable` / `resident watchdog already consumed` 各一行）。
- 判断常驻 watchdog 是否被迁回 launchd：`grep -E 'reconciled watchdog supervisor|launchd watchdog restart failed|launchd start failed' ~/.dsh/daemon/logs/watchdog.log | tail`；再比对 `launchctl list com.deepseek-ai.dsh-watchdog` 的 `PID` 与 `cat ~/.dsh/daemon/.dsh-watchdog.pid`。

---

## 7. 提交问题前，请附上这些诊断信息

```bash
dsh-daemon status
dsh-daemon logs            # dsh web 日志尾部
tail -50 ~/.dsh/daemon/logs/watchdog.log
cat ~/.dsh/daemon/.daemon-update-check.json
dsh --version
node -v
pnpm -v            # 或 pnpm.cmd -v
```
```powershell
# Windows 另外附上
schtasks /query /tn DshWatchdog /v /fo LIST
Get-ChildItem "$env:APPDATA\npm\pnpm.*" | Select-Object Name
```

**请顺手说明**：操作系统、dsh 版本、daemon 版本、是「设置页没有那一行」还是「点不动 / 报错」，以及**是从哪个版本升上来的**（升级路径经常是关键）。

---

## 8. 已知限制（不是 bug，别再排查）

| 限制 | 说明 |
|---|---|
| `settled` 是**代理信号** | 它表示插件 loader 已 settle，不证明 SPA 完全可交互；超时场景会以 `settledBy: 'timeout'` 如实标注「插件可能仍在加载」 |
| 升级 dsh 未重启 + 插件热重载 | 可能读到磁盘新版本而跑在旧进程 ⇒ 该页面无行；重启恢复（见 §1.4） |
| 多 profile 共用一个状态目录 | `$DSH_HOME/daemon` 是共享的；不同 profile 的 daemon 不要同时启停 |
| 旧 watchdog 没有请求文件协议 | 升级后首次运行前，`/dsh-daemon/restart` 回 `202` 但带 `fallback:false`，UI 提示「结果未知 + reinstall」 |

---

## 9. Windows：`status` 一直是 `Web auth URL: ⏳ not captured yet`

**现象**：Windows 上 watchdog 正常、`Web server: ✅ healthy … up 1d`，但 `Web auth URL` 永远是
`⏳ not captured yet`；`~/.dsh/daemon/.web-auth-url` 不存在，浏览器因此也拿不到带 `?token=` 的
登录链接（`/` 会 401）。macOS / Linux 没这个问题。

**怎么判断**（两条都成立就是本 bug）：

```powershell
# 1) web 日志里没有 token 行
Select-String -Path "$env:USERPROFILE\.dsh\logs\dsh-web.log" -Pattern "dsh web: http"
#    （多半还会发现这个日志几乎/完全为空）

# 2) 状态文件缺失
dir "$env:USERPROFILE\.dsh\daemon\.web-auth-url"
```

**根因**（≤ 0.1.42）：Win32 上 `dsh web` 是用
`Start-Process … -WindowStyle Hidden -RedirectStandardOutput <dsh-web.log>` 拉起的（需要**隐藏控制台**，
否则它自己的子进程会弹出黑框）。但 PowerShell 的 `-RedirectStandardOutput` 是**匿名管道 + 自己转写**：
wrapper 在 `Start-Process` 一返回就退出，读端随之消失，**此后 dsh web 的所有输出都被丢弃**。
而 dsh web 的 token 行是在**插件 loader settle 之后**才打印的 —— 必然晚于 wrapper 退出 ⇒
token 永远进不了日志 ⇒ `.web-auth-url` 永远为空。
（POSIX 是用真实文件句柄 append，所以只有 Windows 丢。）

**处置**：

- **≤ 0.1.42**：临时绕过 —— 停掉托管的 web，手动前台起一次，把终端里打印的 `dsh web: …?token=…` 打开（种 30 天 cookie），再交回 watchdog：
  ```powershell
  dsh-daemon stop
  dsh web --port 3080          # 终端里会打印 dsh web: http://127.0.0.1:3080/?token=…
  # 浏览器打开那一行 → Ctrl+C → 重新交给 watchdog
  dsh-daemon start
  ```
- **0.1.44 起**：不再让 `Start-Process` 转写 stdout —— 改由一个生成的启动器
  （`~/.dsh/daemon/dsh-web-launch.js`）自己打开日志、把**真实文件句柄**交给 `dsh web`、写 PID，
  然后**驻留到 dsh web 退出**（它才是隐藏控制台的属主）。token 行与崩溃输出都能落盘，`status` 随之恢复。
  > **0.1.43 的真机回归**：那一版启动器写完 PID 就 `exit(0)`，Windows 上隐藏控制台随之消失，
  > dsh web 在几秒内**静默退出**——`dsh-web.log` 为空、端口不监听，而手动 `dsh web` 却能跑。
  > 0.1.44 起启动器会自己记 `[launcher] pid … starting …` 与 `[launcher] dsh web exited (code=… signal=…)`，
  > 这类静默死亡不会再留下一片空白。
  > 升级后**必须让 web 进程换代**才会捕获（`dsh-daemon restart`，或 GUI 里重启一次）：
  > 正在跑的旧进程不会再打印 token 行，不换代 `status` 仍会如实显示 `not captured yet`。

**验证**：`Web auth URL: http://127.0.0.1:<port>/?token=… (valid while this web process runs)`，
且 `~/.dsh/daemon/.web-auth-url` 存在；`dsh-web.log` 里有 `dsh web: …` 一行。

### 引导洞：web 起不来时，旧生成物会把修复挡在门外（0.1.45 修）

`watchdog.js` **只在插件启动时**重写，而生成的 `dsh-daemon` 包装器把 `install|uninstall|reinstall`
送到 `POST /dsh-daemon/command`（要求 web 活着）。两者一叠加，就出现最坏的一类现场：

- web 起不来 ⇒ 插件不启动 ⇒ `watchdog.js` 永远停在旧版；
- `dsh-daemon reinstall`（文档里的修复动作）只会报 `TypeError: fetch failed`；
- `update --apply` 能把**包**升上去，却换不掉**脚本**，于是每次重拉都还是旧启动器在跑。

0.1.43 → 0.1.44 就卡在这里，最后靠**手动 `dsh web` 一次**（插件挂载时重写 watchdog.js）才解开。

0.1.45 起：

- 包装器在 HTTP 不通时回落到 `node <pkg>/lib/host-cli.js <cmd>`：脱离 web 直接加载已安装的插件工具，
  `reinstall` 能在**没有任何 web 进程**的情况下就地重写 `watchdog.js`；
- `status` 多一行自检：生成物版本与磁盘包版本不一致时直接打印
  `   Script:  ⚠️  generated by vX, package is vY — run dsh-daemon reinstall`。

手动逃生（0.1.44 及更早）：`dsh-daemon stop` → 前台 `dsh web`（等日志出现
`[plugin] regenerated watchdog`）→ `Ctrl+C` → `dsh-daemon start`。

---

## 10. 相关文档

- 仓库 [README](../README.md)：安装、架构、状态文件表、版本变更。
- 重启协议与就绪判据：README「Web 里的重启入口」小节。
- 自动更新与兼容性判定：README「自动更新」小节。
