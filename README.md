# CF VPS Monitor

基于 Cloudflare Workers、Supabase Postgres 与 Go Agent 的轻量 VPS 监控面板。Workers 承载前端、API、WebSocket 与定时任务，Supabase 保存配置与历史数据，Agent 负责采集节点指标。

## 特性

- **节点监控**：在线状态、CPU、GPU（`--enable-gpu`）、内存、Swap、磁盘、负载、CPU 温度（Linux）、网络速率、月度流量与到期提醒。
- **实时看板**：WebSocket 实时推送，支持自定义主题及构建时打包的第三方主题（`/mt/`）。
- **延迟监测**：ICMP、TCP、HTTP/HTTPS 探测，展示延迟历史与丢包率。
- **告警通知**：Telegram 与 Webhook，覆盖离线、恢复、到期、负载与 IP 变更。
- **配额与安全**：无人观看时自动拉长采样与上报间隔；后台采用 HttpOnly Cookie + CSRF + 可选 MFA / Turnstile；支持用 `SUPABASE_SECRET_KEY` 重置管理员。

## 部署

需要 GitHub、Cloudflare 与 Supabase 账号。

### 1. Fork 并发布 Agent

1. Fork 本仓库，在 **Actions** 中启用 workflows。
2. 运行 **Agent Release**，填入版本号（如 `v2.1.1`），等待 Release 生成（安装脚本从你自己的 Release 下载二进制）。

### 2. 创建 Supabase 项目并关联 Cloudflare

在 [Supabase](https://supabase.com/dashboard/) 新建项目，获取 `Project URL`（**Project Overview**）与 `Secret key`（**Project Settings → API Keys**，以 `sb_secret_` 开头）。

在 Cloudflare **Workers & Pages → 创建应用程序 → Continue with GitHub** 选择你的 Fork：
- **构建命令**：`npm run build`
- **部署命令**：`npm run deploy`
- **Worker 名称**：默认 `cf-vps-monitor`（若修改需同步 `wrangler.toml` 的 `name` 或设置 `CF_WORKER_NAME`）

### 3. 配置环境变量

#### 构建变量（Settings → Build → Variables and Secrets）

| 名称 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `NODE_VERSION` | Variable | 是 | 填 `24` |
| `GH_TOKEN` | Secret | 否 | 仅对 Fork 具备 `Actions: Read-only` 的 Fine-grained Token，用于避免 CI 门禁触发 GitHub API 403 |
| `CF_WORKER_NAME` | Variable | 否 | 覆盖 `wrangler.toml` 中的 Worker 名称 |
| `CF_WORKERS_DEV` | Variable | 否 | 设为 `false` 可关闭 `*.workers.dev` 子域名 |
| `CF_MONITOR_AGENT_REPOSITORY` | Variable | 无 Git 时必填 | Agent Release 仓库（`owner/repo`）；GitHub 连接构建会自动读取 `origin`，无 `.git` 源码包部署不填会回退为无效默认值导致安装命令失败 |
| `THEME_URL` | Variable | 否 | 第三方主题 `theme.tar.gz`、GitHub 仓库或 Release 标签 URL（构建时打包至 `/mt/`） |
| `THEME_TAG` | Variable | 否 | `THEME_URL` 为 GitHub 仓库时指定 Release 标签（默认 `latest`） |
| `THEME_SHA256` | Variable | 否 | 第三方主题压缩包的 64 位十六进制 SHA-256 校验值 |
| `HYPERDRIVE_ID` | Variable | 否 | Hyperdrive ID，用于直连 Postgres 跳过 Supabase REST 网关 |
| `D1_DATABASE_ID` | Variable | 否 | 已有 D1 数据库 ID（留空时自动创建 `${workerName}-db`） |
| `ROLLUP_DB_DATABASE_ID` | Variable | 否 | 已有汇总 D1 数据库 ID（留空时自动创建 `${workerName}-rollup-db`） |
| `RAW_DB_DATABASE_ID` | Variable | 否 | 已有原始时序 D1 数据库 ID（留空时自动创建 `${workerName}-raw-db`），可在后台切换 `raw_storage_backend` 至 D1 |
| `D1_LOCATION_HINT` | Variable | 否 | 自动新建 D1 数据库时的地域提示（可选 `wnam`、`enam`、`weur`、`eeur`、`apac`、`oc`；仅新建时生效，不会迁移已有库） |
| `PLACEMENT_MODE` | Variable | 否 | Worker 放置模式：留空为默认就近边缘，`smart` 为 Smart Placement，`zone` 为指定云区域（需配合 `PLACEMENT_ZONE`） |
| `PLACEMENT_ZONE` | Variable | `PLACEMENT_MODE=zone` 时必填 | 显式 Placement 区域提示（如 `aws:ap-northeast-1`、`gcp:asia-east1`、`azure:eastasia`），写入 `[placement] region` |

#### 运行时变量（Settings → Variables and Secrets）

| 名称 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `SUPABASE_URL` | Variable | 首次必填 | Supabase Project URL（`https://xxxx.supabase.co`）；后续更新可省略并自动复用线上值 |
| `SUPABASE_SECRET_KEY` | Secret | 是 | `sb_secret_...`（勿填 anon / publishable key） |
| `JWT_SECRET` | Secret | 是 | 会话签名密钥，至少 32 位随机字符 |
| `SETTINGS_ENCRYPTION_KEY` | Secret | 是 | 凭据加密密钥，另一份至少 32 位随机字符；**长期保留不可更换** |
| `DO_LOCATION_HINT` | Variable | 否 | Durable Object 首次创建时的地域提示（如 `apac`、`wnam`、`enam`、`weur`、`eeur`） |

首次部署需让部署脚本能读取 `SUPABASE_URL` 与三个 Secret（或在部署前通过 `wrangler secret put` 写入）；请勿仅在 Bindings 页面手动绑定 Hyperdrive 或 D1，以免下次部署时被生成的配置覆盖。

### 4. 初始化数据库与登录

1. 在 [Supabase Account Tokens](https://supabase.com/dashboard/account/tokens) 创建短期 Access Token（勾选 Database 权限）。
2. 部署完成后访问 `https://你的域名/db-init`，输入该 Token 完成建表与迁移。
3. 访问 `/login` 创建管理员账号。

## Agent 安装、升级与卸载

1. 在后台 **服务器** 页添加节点，点击 **安装命令**，选择 `Linux / macOS` 或 `Windows`。
2. 在目标 VPS 执行命令（安装码 10 分钟内有效且仅可使用一次）。
3. 升级或重置 Token 后，为原节点重新生成安装命令并直接执行即可原地更新。

| 系统 | 架构 | 服务模式 | 普通用户模式 |
| --- | --- | --- | --- |
| Debian/Ubuntu/RHEL 等 Linux | amd64、arm64 | systemd | 支持（`--install-mode user`） |
| Alpine/Gentoo 等 OpenRC Linux | amd64、arm64 | OpenRC | 支持 |
| macOS | Intel、Apple Silicon | LaunchDaemon | 支持 |
| FreeBSD | amd64 | 用户模式 | 支持 |
| Windows | x64 | 管理员运行 | 不支持 |

- **彻底卸载**：在后台 **安装命令** 弹窗点击 **彻底卸载** 复制命令，或手动执行：
  - Unix：`wget -qO- 'https://github.com/你的用户名/cf-vps-monitor/releases/latest/download/install.sh' | sh -s -- --uninstall-all --yes`
  - Windows（管理员 PowerShell）：`iwr 'https://github.com/你的用户名/cf-vps-monitor/releases/latest/download/install-windows.ps1' -OutFile 'install-windows.ps1'; .\install-windows.ps1 -UninstallAll -Yes`
- **卸载单个实例**：Unix 加 `--uninstall -i 实例ID`，Windows 加 `-Uninstall -i '实例ID'`。

## 常见 QA

1. **如何重置管理员密码？** 在 `/login` 点击 **忘记密码**，输入当前部署所用的 `SUPABASE_SECRET_KEY` 即可重置（密钥仅用于校验，不会被保存）。
2. **如何从旧版本迁移？** 需新建 Supabase 数据库并通过 `/db-init` 重新初始化，不支持旧版本原地升级。
3. **面板与 Agent 如何升级？** 同步 Fork 触发 Cloudflare 重新部署；若有新迁移，先登录 `/login` 再访问 `/db-init` 执行（已有数据不丢失）。Agent 重新执行后台生成的安装命令即可原地更新。

许可证：[MIT](LICENSE)。
