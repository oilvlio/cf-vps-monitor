# CF VPS Monitor

跑在 Cloudflare Workers 上的轻量 VPS 监控面板：Cloudflare Workers 承载前端、API、WebSocket 与定时任务，Supabase Postgres 保存配置与历史数据，Go Agent 在被监控服务器上采集指标。

## 特性

- **服务器监控**：在线状态、CPU、GPU（需 `--enable-gpu`）、内存、Swap、磁盘、负载、CPU 温度（Linux）、网络速率、月度流量与到期提醒。
- **实时看板**：首页与详情页通过 WebSocket 实时刷新，支持自定义主题与构建时从 GitHub Release 下载并打包的第三方主题。
- **延迟监测**：支持 ICMP、TCP、HTTP/HTTPS 探测任务，展示延迟历史与丢包。
- **告警通知**：支持 Telegram 与 Webhook，覆盖离线、到期、负载与 IP 变更告警。
- **省配额与安全**：无人观看时自动拉长采样与批量上报间隔；后台使用 HttpOnly Cookie + CSRF + 可选 MFA / Turnstile；支持用 `SUPABASE_SECRET_KEY` 重置管理员。

## 部署

需要 GitHub、Cloudflare、Supabase 三个账号。

### 1. Fork 并发布 Agent

1. Fork 本仓库。
2. 打开自己 Fork 仓库的 **Actions** 页启用 workflows，运行 **Agent Release**，填入版本号（如 `v2.1.1`），等待 Release 生成。
   > Agent 安装脚本会从你自己的仓库 Release 下载二进制；不运行 Agent Release 会导致安装时下载 404。

### 2. 准备 Supabase 与环境变量

在 [Supabase](https://supabase.com/dashboard/) 新建项目：
- `Project URL` 在 **Project Overview**（形如 `https://xxxx.supabase.co`）
- `Secret key` 在 **Project Settings → API Keys**（`sb_secret_...`，不要填 Publishable / anon key）

在 Cloudflare **Workers & Pages → 创建应用程序 → Continue with GitHub** 选择你的 Fork：
- **构建命令**：`npm run build`
- **部署命令**：`npm run deploy`
- **Worker 名称**：保持 `cf-vps-monitor`（若改名需同步修改 `wrangler.toml` 的 `name`）

在 **Settings → Build → Build Variables and Secrets** 与运行时 **Variables and Secrets** 配置以下变量：

| 名称 | 类型 | 阶段 | 说明 |
| --- | --- | --- | --- |
| `NODE_VERSION` | Variable | 构建 | 填 `24` |
| `GH_TOKEN` | Secret | 构建 | 可选。若构建报 `GitHub returned HTTP 403`，填仅对 Fork 具备 `Actions: Read-only` 权限的 Fine-grained Token |
| `CF_WORKERS_DEV` | Variable | 构建 | 可选。设为 `false` 可在部署时关闭 `*.workers.dev` 子域名，避免绕过自定义域 WAF |
| `SUPABASE_URL` | Variable | 运行时 | Project URL，如 `https://xxxx.supabase.co` |
| `SUPABASE_SECRET_KEY` | Secret | 运行时 | `sb_secret_...`（不要填 anon / publishable key） |
| `JWT_SECRET` | Secret | 运行时 | 随机字符串，至少 32 个英文/数字字符 |
| `SETTINGS_ENCRYPTION_KEY` | Secret | 运行时 | 另一份至少 32 字符随机值；**长期保留，不可更换**，否则已保存的通知/Turnstile 凭据无法解密 |
| `DO_LOCATION_HINT` | Variable | 运行时 | 可选。Durable Object 首次创建时的地域提示（如 `apac`、`apac-se`、`wnam`、`enam`、`weur`、`eeur`）；不填则由 Cloudflare 按首次请求就近自动分配，已有 DO 实例不会随此项迁移 |
| `META_KV_NAMESPACE_ID` | Variable | 构建 | 可选。在 CF Dashboard 创建 KV 命名空间后填入其 Namespace ID（用于跨区加速节点与任务元数据缓存） |
| `HYPERDRIVE_ID` | Variable | 构建 | 可选。在 CF Dashboard 创建 Hyperdrive 后填入其 ID（直连 Postgres 跳过 Supabase REST 网关） |

> **可选 `GH_TOKEN` 配置方法**：Cloudflare 构建共享出口偶发触发 GitHub API 匿名限流（`GitHub returned HTTP 403`）。可在 GitHub **Settings → Developer settings → Fine-grained tokens** 新建仅对当前 Fork 具备 **Actions: Read-only** 权限的 Token，填到 Cloudflare 构建变量 `GH_TOKEN`（Secret）后重试部署。

> **可选：在 Cloudflare Dashboard 配置 KV 与 Hyperdrive 加速（推荐）**：
> - **不要只在 Worker 的 Bindings 页面手动绑定**，否则下次 `git push` 触发 `wrangler deploy` 时会被配置覆盖。
> - **Hyperdrive（直连 Postgres）**：在 Cloudflare Dashboard 搜索并进入 **Hyperdrive → Create**，粘贴 Supabase **Get Connected → Direct connection string**（注意把 `[YOUR-DATABASE-PASSWORD]` 占位符手动覆写为真实数据库密码）。Dashboard 会**当场校验连通性与密码**，创建成功后点进配置 → **设置 → 右上角「如何连接」**查看 `id`（或直接复制详情页浏览器地址栏 URL 最后那段 32 位 ID），填到构建变量 `HYPERDRIVE_ID`（或在 `wrangler.toml` 添加 `[[hyperdrive]]`）。
> - **KV（元数据跨区缓存）**：在 **Storage & Databases → Workers KV → Create** 创建命名空间，复制 **Namespace ID** 填到构建变量 `META_KV_NAMESPACE_ID`（留空时 `npm run deploy` 也会尝试自动创建 `${workerName}-meta-kv`）。

### 3. 初始化数据库与登录

1. 到 [Supabase Access Tokens](https://supabase.com/dashboard/account/tokens) 创建一个短期 Access Token（勾选 Database 权限）。
2. 部署完成后打开 `https://你的域名/db-init`，输入该 Token 完成建表与迁移。
3. 访问 `/login` 创建管理员账号。

### 命令行部署（可选）

适合本地开发或手动发布（需 Node.js 24 与 Go）：

```powershell
npm ci
npx wrangler login
$env:SUPABASE_URL="https://xxxx.supabase.co"
npx wrangler secret put SUPABASE_SECRET_KEY
npx wrangler secret put JWT_SECRET
npx wrangler secret put SETTINGS_ENCRYPTION_KEY
npm run deploy
```

- 改 Worker 名可用 `npm run deploy -- --name 名称` 或设置 `CF_WORKER_NAME`。
- 绑定自定义域并希望关闭 `*.workers.dev` 时，可执行 `$env:CF_WORKERS_DEV="false"; npm run deploy`。

## Agent 安装、升级与卸载

### 安装与升级

1. 登录后台，在 **服务器** 页添加节点，点击该行的 **安装命令**，选择 `Linux / macOS` 或 `Windows`。
2. 复制命令到**被监控的 VPS** 上执行。安装码 10 分钟内有效且仅可使用一次。
3. **升级 / 重置 Token 后重连**：为原节点重新生成安装命令，在原 VPS 上直接执行即可原地更新，无需手动卸载。

| 系统 | 预编译架构 | 系统服务 | 普通用户模式 |
| --- | --- | --- | --- |
| Debian/Ubuntu、RHEL 等 Linux | amd64、arm64 | systemd | 支持（`--install-mode user`） |
| Alpine/Gentoo 等 OpenRC Linux | amd64、arm64 | OpenRC | 支持 |
| macOS | Intel、Apple Silicon | LaunchDaemon | 支持 |
| FreeBSD | amd64 | 用户模式 | 支持 |
| Windows | x64 | 管理员运行 | 不支持非管理员 |

### 卸载

- **彻底卸载（清理本机所有实例）**：在后台 **安装命令** 弹窗点击 **彻底卸载** 复制命令执行；或手动运行：
  - Unix：`wget -qO- 'https://github.com/你的用户名/cf-vps-monitor/releases/latest/download/install.sh' | sh -s -- --uninstall-all --yes`
  - Windows（管理员 PowerShell）：`iwr 'https://github.com/你的用户名/cf-vps-monitor/releases/latest/download/install-windows.ps1' -OutFile 'install-windows.ps1'; .\install-windows.ps1 -UninstallAll -Yes`
- **卸载单个实例**：Unix 加 `--uninstall -i 实例ID`，Windows 加 `-Uninstall -i '实例ID'`。

### 查看 Agent 日志

- **systemd**：`journalctl -u <服务名> -f`
- **OpenRC / launchd**：`/var/log/<服务名>.log`
- **Unix 用户模式**：`~/.local/state/cf-vps-monitor/<实例ID>/agent.log`
- **Windows**：`<安装目录>\state\agent.log`（异常另见 `runner.log`）

## 常见 QA

**1. 如何重置管理员密码？**
在 `/login` 点击 **忘记密码**，输入当前部署所用的 `SUPABASE_SECRET_KEY`（不是 Publishable / anon key，也不是 Access Token）即可重置唯一管理员账号与密码；密钥仅用于本次校验，不会被保存。

**2. 从上游或旧版本如何迁移？**
需要新建 Supabase 数据库并重新初始化（`/db-init`），不支持从旧版本原地升级迁移。

**3. 面板和 Agent 如何升级？**
- **面板升级**：同步 Fork 触发 Cloudflare 重新部署；如有新数据库迁移，先在当前域名登录 `/login`，再访问 `/db-init` 执行迁移（已有数据不会丢失）。
- **Agent 升级**：在后台为原节点重新生成安装命令，直接在原 VPS 上执行即可原地更新，无需先卸载或重置 Token。

---

许可证：[MIT](LICENSE)。
