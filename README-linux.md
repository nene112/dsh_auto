# DeepSeek Harness — Windows / Linux 一键运行与部署包

针对 `@deepseek-ai/dsh` **0.2.1-rc.3** 校准。`start.sh` 是 `start.ps1` 的 Linux 对等版。

## 包内容

| 文件 | 用途 |
| --- | --- |
| `start.bat` | Windows 双击入口：绕过执行策略并调用 `start.ps1` |
| `start.sh` | Linux 一键脚本：环境检查 → 装依赖 → 打补丁 → 配 tailnet → systemd 启动 → 自验证 |
| `start.ps1` | Windows 一键脚本：检测环境 → 下载私有 Node → 装依赖 → 打补丁 → 启动 |
| `package.json` / `package-lock.json` | 依赖清单，`npm ci` 用；已锁定 `@deepseek-ai/dsh@0.2.1-rc.3` |
| `README-linux.md` | 本文件 |
| `pack.ps1` | 在开发机上打出 `dist/deepseek-harness.zip`，不放进压缩包 |

包里**不含 `node_modules`**：脚本会在服务器上 `npm ci`（Linux 原生模块必须在目标机编译）。

## 前提

- Windows x64/arm64，或 Linux x86_64/arm64
- Linux 需要 `curl` 或 `wget` 以及支持 `.tar.xz` 的 `tar`；补丁可使用 Node，无需预装 Python
- Tailscale：Windows 版 `start.ps1` **默认启用** tailnet HTTPS 入口（本机装了 Tailscale 时），加 `-NoTailscale` 关掉；Linux 版仍默认不启用，需要时加 `--tailscale`
- 只有安装或卸载 systemd 服务需要 root；私有 Node 下载到仓库内，不需要 root
- **浏览器要求（0.2.x 强制）**：Firefox ≥ **121** / Chrome ≥ **119** / Safari ≥ **17.4**。
  更旧的浏览器会**白屏**，控制台报 `Promise.withResolvers is not a function` 或
  `SyntaxError: expected property name, got '{'`（后者是看不懂 `class { static {} }`，Firefox 93+ 才有）。
  0.1.x 没有这些新语法，所以旧浏览器能跑老版。

## 参数

| 参数 | 说明 |
| --- | --- |
| `--port N` | dsh 监听端口，默认 `3080` |
| `--tailscale` | 显式启用可选的 Tailscale HTTPS 入口；默认只监听本机 |
| `--ts-port N` | tailscale serve 的 HTTPS 端口，默认 `443` |
| `--no-tailscale` | 兼容参数；保持默认的本机模式 |
| `--mirror auto\|china\|official` | 下载源；默认优先国内镜像，失败回退官方源 |
| `--install-service` | 装 systemd 单元并开机自启 |
| `--uninstall-service` | 卸掉 systemd 单元（tailnet 入口不动） |
| `--user NAME` | 服务以哪个用户运行，默认 `$SUDO_USER` 或 `root` |
| `--service-name NAME` | systemd 单元名，默认 `dsh` |
| `--node-prefix DIR` | 私有 Node 安装目录，默认 `<仓库>/.runtime/node` |
| `--check-only` | 只出环境报告，不做任何改动 |
| `--selftest` | 只验脚本自身逻辑（版本比较、打补丁、信任行），零副作用 |
| `--diagnose` | **只读诊断**：页面空白时跑这个，直接给结论（见下） |
| `--force` | 明知有冲突仍继续（见下） |
| `--clone` | 不在仓库目录时先 `git clone` |

## 系统足迹：这个脚本会碰服务器上的什么

| 位置 | 什么时候 | 会覆盖别人的东西吗 |
| --- | --- | --- |
| `<仓库目录>/node_modules` | 总是 | 不会，只在这个目录里 |
| `<仓库>/.runtime/node` | 主机没有兼容 Node 时自动下载 | 不会；只对本次脚本及其服务生效，不覆盖系统 Node |
| `<服务用户 home>/.dsh/profiles/web/cordis.patch.yml` | 有 tailnet 入口时（Windows 默认就有） | 只**追加**一行 `connection`；已存在则跳过 |
| `/etc/systemd/system/<服务名>.service` | 仅 `--install-service` | 文件已存在且不是本脚本写的 → **拒绝**，除非 `--force` |
| `tailscale serve --https=<端口>` 映射 | 有 tailnet 入口时 | 该端口已被别的服务占用 → Linux 拒绝（除非 `--force`）；Windows 自动换下一个空闲端口，绝不覆盖别人的入口 |

不会做的事：**不安装任何全局 npm 包、不添加防火墙规则、不动其他服务、不杀任何进程、不使用 Funnel**。

### 预检（Preflight）

跑任何有副作用的步骤之前先检查三件事，冲突就停下来告诉你：

1. dsh 端口被别的进程占用 → 拒绝，提示换 `--port N`
2. 显式启用 Tailscale 后，其 HTTPS 端口已在服务别的东西 → 拒绝，提示换 `--ts-port N`
3. 同名 systemd 单元存在但不是本脚本写的 → 拒绝，提示 `--service-name` 或 `--force`

（若端口是被本脚本自己装的单元占用，则识别为"重装"，正常继续。）

## Windows 上手

把 `dist/deepseek-harness.zip` 拷到目标机，解压后双击 `start.bat`。不需要预装 Node。第一次运行会下载私有 Node、按锁文件安装依赖并打补丁，然后启动。

**Tailscale 默认就开**：本机装了 Tailscale 时，脚本会建一个 tailnet-only 的 `tailscale serve` HTTPS 入口（dsh 进程本身始终只绑 `127.0.0.1`），启动后打印可以直接发给别的机器的地址。启动末尾还会**自己探一次那个 tailnet 地址**，不是 401/200 就直接报出来，不会把坏掉的地址当成成功打印。

窗口模式、后台模式、守护模式三选一：

- 不加参数：前台运行，**窗口关掉服务就停**；
- `-Background`：后台运行，脚本打印地址后退出，**关掉窗口服务继续跑**，停用 `Stop-Process -Id <pid>`；
- `-Supervise`：后台运行 + **看门狗**。dsh 被 `kill`、崩溃、OOM 之后约 5~15 秒自动拉起来，并重新确认 tailnet 入口；日志 `logs\dsh-supervisor.log`。再加 `-InstallTask` 就注册一个登录自启的计划任务，重启电脑后也会自己回来。

再次运行脚本是幂等的：记录里的实例还活着就不起第二个，顺手把丢掉的 tailnet 入口补回去，再把当前可用地址打印一遍。

### 异常退出会自动恢复吗？

Linux 版靠 systemd（`Restart=always` / `RestartSec=5`）。Windows 没有对等物，所以脚本自己带一个看门狗：

| 场景 | 不加参数 | `-Background` | `-Supervise` | `-Supervise -InstallTask` |
| --- | --- | --- | --- | --- |
| 关掉控制台窗口 | 停 | 继续 | 继续 | 继续 |
| dsh 进程崩溃/被杀 | **不会恢复**（入口留成 502） | **不会恢复** | 约 5~15 秒自动恢复 | 自动恢复 |
| dsh 端口被别的程序抢走 | — | — | 自动换端口并重指入口 | 同左 |
| 注销 / 重启电脑 | 停 | 停 | 停 | 登录后自动回来 |

看门狗是**独立的后台 PowerShell 进程**，同时只会有一个（`logs\dsh-supervisor.txt` 记 pid）；拉起失败会指数退避（5s→60s 封顶），避免配置错了以后疯狂重启。它会把当前开关（`-Port`、`-NoTailscale` 等）记在 `logs\dsh-supervise-args.txt`，重启时沿用同样的参数，不会悄悄改变行为。

```powershell
# 想要"崩了自动拉起"：起看门狗
powershell -ExecutionPolicy Bypass -File .\start.ps1 -Supervise

# 还想要登录自启（注册计划任务 dsh-harness，非管理员即可）
powershell -ExecutionPolicy Bypass -File .\start.ps1 -InstallTask

# 取消自启 / 摘掉看门狗
powershell -ExecutionPolicy Bypass -File .\start.ps1 -UninstallTask
Stop-Process -Id <看门狗 pid>
```

默认优先使用 `npmmirror.com` 下载 Node，并将 npm 临时指向 `registry.npmmirror.com`；镜像不可用时自动回退官方源。配置只对当前启动生效，不修改用户的全局 npm 设置。

在开发机上重新打包：

```powershell
powershell -ExecutionPolicy Bypass -File .\pack.ps1
```

```powershell
# 只检查，不下载、不修改、不启动
powershell -ExecutionPolicy Bypass -File .\start.ps1 -CheckOnly

# 补齐环境、安装依赖并启动；本机有 Tailscale 就自动开 tailnet 入口
powershell -ExecutionPolicy Bypass -File .\start.ps1

# 后台常驻：脚本退出后服务继续跑（关窗口不掉）
powershell -ExecutionPolicy Bypass -File .\start.ps1 -Background

# 崩了自动拉起（看门狗）；再加 -InstallTask 就是登录自启
powershell -ExecutionPolicy Bypass -File .\start.ps1 -Supervise -InstallTask

# 只想本机用：不碰 tailscale serve
powershell -ExecutionPolicy Bypass -File .\start.ps1 -NoTailscale

# 换一个 tailnet HTTPS 端口（默认 8443；被别的服务占了会自动往后找）
powershell -ExecutionPolicy Bypass -File .\start.ps1 -TsHttpsPort 9443

# 强制只用官方源
powershell -ExecutionPolicy Bypass -File .\start.ps1 -Mirror official
```

> `tailscale serve` 的映射是**整个 tailnet 共用**的：`:443` 上如果已经有别的应用，脚本不会去覆盖它，而是换一个空闲端口（默认从 `8443` 起找），并把最终端口写进打印出来的地址。

## Linux 三步上手

```bash
chmod +x start.sh                 # 解包后补执行位（或直接用 bash ./start.sh）

./start.sh --selftest             # ① 零副作用：验脚本自身逻辑（版本比较、打补丁引擎）
sudo ./start.sh --check-only      # ② 只出环境报告，不装任何东西
sudo ./start.sh --install-service # ③ 正式装机 + 开机自启（默认不使用 Tailscale）
```

Linux 同样优先使用国内 Node/npm 镜像；可传 `--mirror official` 只使用官方源。需要 Tailscale 时使用 `sudo ./start.sh --install-service --tailscale`。

装完脚本自己会跑一遍验证：`401`（0.2.x 鉴权生效）→ 带 token 换 cookie（`303`）→ 页面 `200` → `WS /api/remote.mux` `101`。

## 取访问地址

```bash
journalctl -u dsh --no-pager | grep 'dsh web:'
# -> dsh web: http://127.0.0.1:3080/?token=XXXXXXXX
```

Windows 版直接看脚本最后打印的两行（并且已经替你把 tailnet 地址探过一次）：

```
  other machines : https://<节点名>.<tailnet>.ts.net:8443/?token=XXXXXXXX
  this machine   : http://127.0.0.1:3080/?token=XXXXXXXX
```

也可以随时重跑一次 `start.ps1`，它会先认出已在运行的实例，再把当前可用地址打印一遍。

首次访问必须带 token，之后 30 天内靠 cookie：

```
https://<你的节点名>.<tailnet>.ts.net/?token=XXXXXXXX
```

- 端口不一定在 `:443`：`:443` 被别的应用占用时脚本会退到 `8443` 之类，**以脚本打印的地址为准**（漏掉 `:8443` 会落到别的服务上）
- tailnet 地址必须用**节点名**（`*.ts.net`），不要用 `https://100.x.y.z:...`：证书只签给节点名，IP 形式会报证书错误
- token **每次启动都会重新生成**，但已发出的 cookie 不受影响（重启后仍免 token）
- 本机访问同样需要 token（0.2.x 对所有请求都鉴权）

## 常用命令

```bash
systemctl status dsh            # 状态
systemctl restart dsh           # 重启（token 会变，cookie 不变）
journalctl -u dsh -f            # 实时日志（找 token 看 'dsh web:'）
sudo ./start.sh --uninstall-service          # 卸服务
tailscale serve --https=443 off              # 撤掉 tailnet 入口
```

## 必须自己补的两件事

1. **模型配置与密钥**：服务器是全新的 `~/.dsh`，没有你本地的 provider 配置。两条路：
   - 推荐：登录 GUI → 设置 → 添加 provider（`baseURL`、模型 id、API key）。非 loopback 下设置页能用，正是脚本打的补丁在起作用。
   - 或者：把本地 `~/.dsh/.credentials.yaml` 复制到服务器同名路径，并把 `llm-pi-ai`、`agent-default-model` 两段配置贴进服务器的 `~/.dsh/profiles/web/cordis.patch.yml`。
2. **工作区**：agent 只能操作**服务器上的文件**，看不到你本机（或 Mac）的项目目录。

## 安全边界

- dsh 进程始终只绑定 `127.0.0.1`，所以**不需要**给 dsh 端口开任何防火墙规则；远程入口只有一个 `tailscale serve`（**tailnet only，脚本从不使用 Funnel**）
- Windows 版默认就把这个入口建好（tailnet 内可见）；只想本机用就加 `-NoTailscale`，任何时刻都可以 `tailscale serve --https=<端口> off` 撤掉
- 0.2.x 对所有请求鉴权；token + 30 天 cookie
- 门禁范围 = 整个 tailnet。公网服务器上的 tailnet 成员、以及带 tag 的设备（如 app-connector / exit node）都能访问这个 GUI
- **不要**给 dsh 端口开公网防火墙规则；脚本也不会开

## 页面空白？先跑这一条

```bash
sudo ./start.sh --diagnose
```

它只读不改动，会跑完探针后**直接给结论**。空白的成因只有两种，本版已能自动区分：

| 探针结果 | 含义 | 页面上看到 |
| --- | --- | --- |
| `tailnet /api, no cookie : 403` | **信任围栏拒绝**：页面 HTML 能加载，但每个 API 调用都 403 | **真·空白页** |
| `tailnet /api, no cookie : 401` | 围栏没问题，只是**没带 token**（0.2.x 对所有请求鉴权） | 一行英文提示的"准空白"页 |

- **403 的修法（自愈）**：`sudo ./start.sh --install-service` 重跑——它会把 `connection` 信任行写进 **systemd 单元实际读取的 home** 并重启，然后自动复测。
  常见成因：用旧版脚本 `sudo` 安装时，信任行写进了 `/root/.dsh`，而服务以普通用户身份读 `/home/<用户>/.dsh`。
- **401 的修法**：首次访问要带 token，从 `--diagnose` / `dsh-web-token.txt` / journal 里取：
  `journalctl -u dsh --no-pager | grep 'dsh web:'`，访问 `https://<节点名>.<tailnet>.ts.net/?token=XXXX`，之后 30 天免 token（cookie）。

## 故障排查

| 现象 | 原因 / 处理 |
| --- | --- |
| 别的 tailnet 机器打不开 | 先看脚本最后那行 `tailnet entry ... ->`：`401` = 入口是通的，问题在地址/浏览器（**漏了 `:8443`**、用了 `https://100.x` 的 IP 形式、或没带 token）；`502` = 入口在但 dsh 没跑（窗口被关了）；`000` 或证书报错 = 用了 IP 地址，或 tailnet 没开 HTTPS 证书 |
| 关了窗口后别的机器就打不开 | 前台模式（默认）会随窗口退出。用 `-Background` 或 `-Supervise` 重启 |
| 进程崩溃后地址变 502、没人管 | 没有看门狗。用 `-Supervise` 起守护（crash 后 5~15 秒自动恢复）；重启电脑要恢复则加 `-InstallTask` |
| 看门狗日志在哪 | `logs\dsh-supervisor.log`（重启记录 + 退避）；它拉起的 dsh 输出在 `logs\dsh-supervisor-child.out.log` |
| 页面能开但一片空白、`/api` 403 | 见上一节"页面空白"；Windows 直接重跑 `start.ps1`（它会补 `connection` 信任行并复测），Linux 用 `--diagnose` + `--install-service` |
| 控制台 `Promise.withResolvers is not a function` 或 `expected property name, got '{'` | **浏览器太旧**（Firefox <121 / Chrome <119 / Safari <17.4）。升级浏览器；脚本无法修补压缩包的语法错误 |
| 访问只有一行英文 `dsh web authentication required` | 401：正常鉴权，首次要带 `?token=`（见上） |
| `crypto.randomUUID is not a function` | 用了明文 HTTP 访问。必须走 HTTPS（tailscale serve 的 https 入口） |
| 补丁报告 `pattern changed upstream` | 上游改动了那段代码，补丁跳过。功能可能仍可用，也可能失效——看具体哪一条 |
| 终端功能异常 | 原生模块没编译：`npm approve-scripts --all && npm rebuild`，或重跑 `start.sh` |
| 非 Linux | 用 `start.ps1` |
