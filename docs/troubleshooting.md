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

## 6. 提交问题前，请附上这些诊断信息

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

## 7. 已知限制（不是 bug，别再排查）

| 限制 | 说明 |
|---|---|
| `settled` 是**代理信号** | 它表示插件 loader 已 settle，不证明 SPA 完全可交互；超时场景会以 `settledBy: 'timeout'` 如实标注「插件可能仍在加载」 |
| 升级 dsh 未重启 + 插件热重载 | 可能读到磁盘新版本而跑在旧进程 ⇒ 该页面无行；重启恢复（见 §1.4） |
| 多 profile 共用一个状态目录 | `$DSH_HOME/daemon` 是共享的；不同 profile 的 daemon 不要同时启停 |
| 旧 watchdog 没有请求文件协议 | 升级后首次运行前，`/dsh-daemon/restart` 回 `202` 但带 `fallback:false`，UI 提示「结果未知 + reinstall」 |

## 8. 相关文档

- 仓库 [README](../README.md)：安装、架构、状态文件表、版本变更。
- 重启协议与就绪判据：README「Web 里的重启入口」小节。
- 自动更新与兼容性判定：README「自动更新」小节。