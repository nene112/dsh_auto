# DSH Fleet

把多台机器上的 DSH 组成一个集群：任何一台都能看到其他实例，**向对方已有的会话发消息**，对方 agent 在它
自己的工作目录、工具和上下文里继续干活，结果还能取回来。

```
家里 DSH ─┐
公司 DSH ─┼── HTTPS/SSE ──> 固定中转（已部署，公网 443）
云主机 DSH┘
```

- 客户端只向外连，NAT 后面也能用，**不需要装 Tailscale**；
- 中转只转发、不落盘；会话和上下文始终留在目标机器；
- 目标端走 DSH 自己的 `sessionController.prompt`，等同用户在那个会话里发了一句话；
- 插件零依赖（只用 Node 内置模块），从任意目录复制过去都能加载。

## 快速开始（每台新机器）

1. 把整个 `dsh-fleet` 目录复制过去（目录里必须有 `install.ps1`）。
2. 运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

Linux/macOS 用 `bash ./install.sh`。

3. 重启那台机器的 DSH。

安装脚本自动完成：复制到 `%USERPROFILE%\.dsh\plugins\dsh-fleet`、写 `fleet.json`（固定中转 + 令牌，
`name` 留空 = 主机名-端口）、建立 profile 目录联接、选中 bundle、清掉旧版写进去的 UTF-8 BOM，
最后做一次中转健康检查。

装好后在任意 DSH 里说“列出集群里的 DSH”。

## 工具

| 工具 | 作用 |
|---|---|
| `fleet_hosts` | 在线实例（名字、平台、主机名、是否本机） |
| `fleet_sessions` | 某实例的会话列表（标题、cwd、是否在跑） |
| `fleet_ask` | 向已有会话发消息；`wait_seconds` 等它跑完并带回回复 |
| `fleet_read` | 读某会话最近的用户/助手消息 |
| `fleet_status` | 某会话是否在跑 |
| `fleet_new_session` | 在远程实例开新会话（可选 cwd） |
| `fleet_relay` | 查看中转连接状态、使用的地址、最后的错误、日志路径 |
| `fleet_reconnect` | 重读 `fleet.json` 并重连，**不用重启 DSH** |

## Fleet 页面（Web UI）

装好并**重启一次 DSH**、刷新浏览器后，左侧图标栏最下面会多一个 **Fleet** 图标。点开就是集群页：

- 左列：所有在线实例，点一下选中（本机带「本机」标记）；
- 中列：选中实例的**工作区**（按 cwd 分组，可折叠），组内是会话（标题、运行状态、最近活动时间），
  顶部有搜索；每个工作区标题右侧的 `＋` 直接在该目录新建会话；
- 右列：会话最近的消息 + 输入框（`Ctrl/Cmd+Enter` 发送），标题右侧是会话管理：
  **重命名 / 置顶 / 停止 / 归档**；
- **实例列、工作区列都能横向折叠**：列头的 `‹` 收起成一条竖排标签，点竖条展开；折叠状态记在浏览器里，
  刷新后保持（和原生侧边栏一样的用法）；
- 顶部显示中转连接状态和地址，右侧「刷新」即时拉取；列表每 8 秒自动刷新。

页面数据走本机同源的 `/fleet/ui/*` 桥，**中转 token 不会下发到浏览器**：页面用注入到 `index.html` 的
一次性页面密钥访问本机桥，由本机插件带 token 去连中转。

> 改页面代码后**刷新浏览器**即可（客户端 bundle 会重建）；只有新增/删除客户端模块本身才需要重启 DSH。

## 给服务器安装 SSH 公钥（🔑）

实例列右上角的 `🔑` 打开密钥面板，把公钥免密登录一步做完：

- **生成新密钥**：填一个密钥名（默认 `fleet_ed25519`），点「生成新密钥」——在 `~/.ssh/<名字>` 生成
  ed25519 密钥对，Windows 上用 `icacls` 只保留当前用户权限（Linux 下等价 600），公钥自动填入；
- **安装公钥到服务器**：填服务器 IP/端口/用户名，认证方式二选一：
  - **密码登录**：填一次密码（只在 SSH 子进程环境里，不落盘、不写日志）；
  - **现有私钥**：填私钥路径（如 `C:\Users\you\.ssh\id_rsa`）；
  点「安装」，会自动追加到 `~/.ssh/authorized_keys`、设置 700/600 权限，并回显指纹；
- **幂等**：公钥已存在时返回 `已存在`，不会重复追加；
- **只支持 Linux 服务器**（Windows 目标的 `authorized_keys` 路径不同，暂未支持）。

> 这正是配自动化（如中转机、fleet-health 定时任务）时最常做的一步，现在不用再手动 ssh 改文件。

## 原生工作区（Fleet 会话）

远端会话可以变成 DSH 工作区里能直接打开的本地会话：

- 点 Fleet 页实例列的 **⇄**：把每个在线实例的会话同步到 **「Fleet 会话」** 工作区
  （`$DSH_HOME/fleet-sessions`），标题形如 `↗ 主机 · 原标题`；
- 或在某个会话上点 **原生打开**：只为它建一个；
- 点开这些会话就是**原生对话页**，输入框、工作区归属、侧边栏都是 DSH 自带的；
- 消息由本机注册的 `fleet` 模型代理转发到远端会话，远端回复流式回到本地；
- 要求**对端 fleet 插件 ≥ 1.6**（用 `prompt-wait` 把整回合带回），旧版会返回 unknown request。
- 从 **1.7.0** 起，远端回复里的图片（`![alt](远端路径)`）会被改写成带签名的本机地址，
  由原生对话页直接显示；两端都需要 1.7.0。图片只能读取远端会话 `cwd` 内的
  png/jpg/jpeg/gif/webp/bmp/svg，且单张不超过 512 KiB，代码块里的图片语法不改写。
- 从 **1.7.1** 起，原生 Fleet 会话的等待上限从 5 分钟/4 分钟放宽：
  本机 `prompt-wait` 请求 40 分钟，远端先等当前回合 5 分钟，再轮询 30 分钟。
  两端都需要 1.7.1；旧的 1.6.0/1.7.0 仍会先超时。

## 添加实例（SSH 账号密码）

实例列右上角的 `＋` 打开添加表单：填 **主机/IP、端口、用户名、密码**（可选备注名），勾选是否安装后重启
目标 DSH，点「添加」。本机会通过 SSH 自动完成：

1. 用你给的密码登录（密码只放在 SSH 子进程的环境变量里，**不落盘、不写日志**，连接结束即销毁）；
2. 确认目标是 Windows，并找到目标上的 DSH（优先取正在运行的 `dsh web` 进程，其次常见安装路径）；
3. 把整个 Fleet kit 上传到 `%USERPROFILE%\.dsh\plugins\dsh-fleet`；
4. 运行 `install.ps1`：写 `fleet.json`、建 profile 联接、选中 bundle、清理 BOM；
5. 如勾选重启：停掉目标 `dsh web`，用它自己的 `start.ps1` 重新拉起（**会中断目标机当前会话**）。

限制与注意：

- 目前只支持 **Windows 目标**，且目标机**必须已经装好 DSH**（脚本自动找 `node_modules\@deepseek-ai\dsh\lib\bin.js`）；
- 首次连接会接受目标的 SSH 主机指纹（TOFU）；
- 目标机需要开放 SSH 且允许密码登录；
- 添加成功后实例列会自动刷新；页面逐条显示结果，失败时给出原始错误。

## 打开集群里的 DSH（原生界面）

选中实例后，页面顶部会出现 **「打开 <实例名> 的 DSH」**：在新标签里打开那台机器自己的 DSH Web UI，
**就是 100% 原生界面**（真正属于那台机器的会话、输入框、侧边栏）。

- 登录不需要你手动找 token：远端用 DSH 自己的 `connection.authenticatedUrl()` 生成带一次性登录凭证的
  地址，再经中转回传，浏览器直接打开即可；
- **可用前提是那台 DSH 的 Web 端口对你的浏览器可达**：它自己必须用 `--public-url`/`--host`/Tailscale
  serve/公网反代暴露过；默认只监听 `127.0.0.1` 的实例，只有它自己那台机器能打开，按钮会先提示；
- 远端插件需要 **1.4.0+**（会随连接上报自己的地址）；旧版实例显示“未上报可访问地址”。

安全提示：这个地址里带着该实例的启动 token，等于那把实例的 GUI 钥匙；只在受控浏览器里打开，别复制外传。

## 配置 `~/.dsh/fleet.json`

```json
{
  "hubUrl": "https://39-107-32-117.sslip.io",
  "hubUrls": ["https://39-107-32-117.sslip.io", "http://100.105.75.71:8787"],
  "token": "<共享令牌>",
  "name": "",
  "serve": false
}
```

- `hubUrls` 按顺序尝试，第一个通了就用它；换网络/中转只改这里，再 `fleet_reconnect` 即可。
- 第二个是 tailnet 内网地址，只有装了 Tailscale 的机器能用；公网机器会自动跳过它。
- `fleet.json` 优先于 profile 里的行配置。
- 只有把中转跑在 DSH 进程内才需要 `serve: true`；默认的独立中转不需要。

## 中转（已部署，2026-11-19）

| 项 | 值 |
|---|---|
| 机器 | 阿里云北京 `beijing-peer-relay` |
| 公网入口 | **`https://39-107-32-117.sslip.io`**（标准 443，Let's Encrypt，Caddy 自动续期） |
| 中转进程 | `/opt/dsh-fleet/fleet-hub.mjs`，systemd `dsh-fleet`，`0.0.0.0:8787` |
| TLS 前置 | `/opt/caddy/caddy`，systemd `caddy-fleet`，反代到 `127.0.0.1:8787` |
| Node | `/opt/node22/bin/node` v22.20.0（独立目录） |

```bash
systemctl status dsh-fleet caddy-fleet --no-pager
journalctl -u dsh-fleet -n 50 --no-pager
journalctl -u caddy-fleet -n 30 --no-pager
curl -s https://39-107-32-117.sslip.io/fleet/health
```

自己重建中转（换机器时）：把 `fleet-hub.mjs` 放上去用 systemd 跑起来，前面套任意 HTTPS 反代；
客户端只认一个公网 `https://` 地址。

## 排障与自愈

先跑体检脚本，它会**自动修**能修的问题（BOM、缺链接、缺 bundle、缺配置），并逐个探测中转：

```powershell
powershell -ExecutionPolicy Bypass -File .\doctor.ps1
```

只检查不修改：加 `-CheckOnly`。

| 现象 | 处理 |
|---|---|
| DSH 启动报 `Unexpected token '锘?'` | profile 的 `package.json` 被旧脚本写进了 BOM；`doctor.ps1` 会自动去掉 |
| 重启后 `fleet_hosts` 没有那台机器 | 先看 `fleet_relay`；再让 agent 调 `fleet_reconnect` |
| 同一台机器换网络后连不上 | 改 `fleet.json` 的 `hubUrls` 顺序或地址，然后 `fleet_reconnect` |
| 安装脚本提示 relay 不可达 | 那台机器到公网 443 被挡；用 `doctor.ps1` 看两个地址哪个通 |
| 日志在哪 | `~/.dsh/fleet.log`（超过 256KB 自动轮转） |

## 安全

- `token` 等于“可以给这些 DSH 的任何会话下指令”的密码，等同于远程执行权限。**不要外传，换令牌时
  服务端 unit、安装脚本默认值、各机 `fleet.json` 一起换。**
- 中转不保存消息，断线期间不补发；客户端断线后按 `hubUrls` 顺序重试。
- 公网入口必须 HTTPS；当前用 Let's Encrypt 证书。

## 已知限制

- 目标会话必须由目标机器可写；被其他进程占用时 prompt 会原样报错。
- 单中转；没有多中转选举，`accountId` 仅做展示。
- 还没有 UI 面板：通过对话里的工具使用（下一步可加“集群”侧栏）。

## 验证记录

- 3080/3081 两实例经公网 HTTPS 中转同屏；
- `fleet_new_session` + `fleet_ask(wait_seconds)` 在远程实例实际执行并取回回复；
- `fleet_reconnect` 切换 `hubUrls` 顺序后立即切换连接（公网 ↔ tailnet）；
- 真实第三台机器（`DESKTOP-2A9P3SJ`）接入成功；
- `doctor.ps1` 全项通过并正确探测两个中转地址。
