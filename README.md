# CF VPS Monitor

基于 Cloudflare Workers、D1（可选 Supabase Postgres）与 Go Agent 的轻量 VPS 监控面板。

## 与上游的区别

相比上游 [kadidalax/cf-vps-monitor](https://github.com/kadidalax/cf-vps-monitor)，本分支做了以下精简与改造：

| 维度 | 上游 | 本分支 |
| --- | --- | --- |
| **存储架构** | 全量依赖 Supabase Postgres（284 KB SQL / RPC） | **D1 优先**：元数据（`DB`）与 6 分钟聚合（`ROLLUP_DB`）默认在 D1；原始时序层支持在后台切换 `RAW_DB`（D1 双表轮换、无二级索引）或 Supabase |
| **外部依赖** | 必选 Supabase | **可选 Supabase**：纯 D1 模式无需 Supabase 账号、`SUPABASE_URL` / `SUPABASE_SECRET_KEY` 或 `/db-init` |
| **功能范围** | 含网站监控、SMTP 邮件、内置 aurora 主题、容量估算等 | 移除网站监控、SMTP、多余内置主题与虚假语言开关，聚焦 VPS 指标、延迟探测、Telegram / Webhook 告警与第三方主题（`/mt/`） |
| **额度与限流** | `*/2 * * * *` Cron、开启全量 invocation 日志 | `*/6 * * * *` + 每日 `17 3 * * *` Cron、关闭 invocation 日志；高频入口改用原生 Rate Limiting 绑定 |
| **部署配置** | 需手动配置较多变量与迁移 | 自动创建并绑定 `DB`、`ROLLUP_DB`、`RAW_DB`；支持 `D1_LOCATION_HINT` 与 `PLACEMENT_MODE` |

## 部署流程

### 1. Fork 并发布 Agent

1. Fork 本仓库，在 **Actions** 中启用 workflows。
2. 运行 **Agent Release**，填入版本号（如 `v2.1.1`），等待 Release 生成。

### 2. 连接 Cloudflare Workers 部署

在 Cloudflare **Workers & Pages → 创建应用程序 → Continue with GitHub** 选择你的 Fork：
- **构建命令**：`npm run build`
- **部署命令**：`npm run deploy`

### 3. 配置环境变量

**构建变量（Settings → Build → Variables and Secrets）**

| 名称 | 必填 | 说明 |
| --- | --- | --- |
| `NODE_VERSION` | 是 | 填 `24` |
| `CF_WORKER_NAME` | 否 | 覆盖 `wrangler.toml` 中的 Worker 名称 |
| `CF_MONITOR_AGENT_REPOSITORY` | 无 `.git` 时必填 | Agent Release 仓库（`owner/repo`） |
| `D1_DATABASE_ID` / `ROLLUP_DB_DATABASE_ID` / `RAW_DB_DATABASE_ID` | 否 | 留空时部署脚本自动创建对应 D1 库 |
| `D1_LOCATION_HINT` | 否 | 新建 D1 地域提示（`wnam`/`enam`/`weur`/`eeur`/`apac`/`oc`） |
| `PLACEMENT_MODE` / `PLACEMENT_ZONE` | 否 | Worker 放置模式（`smart` 或 `zone`） |
| `THEME_URL` / `THEME_TAG` / `THEME_SHA256` | 否 | 构建时打包第三方主题至 `/mt/` |
| `HYPERDRIVE_ID` | 否 | 使用 Supabase 时可选 Hyperdrive 直连 |

**运行时变量（Settings → Variables and Secrets）**

| 名称 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `JWT_SECRET` | Secret | 是 | 会话签名密钥（至少 32 位随机字符） |
| `SETTINGS_ENCRYPTION_KEY` | Secret | 是 | 凭据加密密钥（另一份至少 32 位随机字符，**长期保留**） |
| `SUPABASE_URL` | Variable | 仅 Supabase 模式 | `https://xxxx.supabase.co` |
| `SUPABASE_SECRET_KEY` | Secret | 仅 Supabase 模式 | `sb_secret_...` |
| `DO_LOCATION_HINT` | Variable | 否 | Durable Object 首次创建地域提示 |

### 4. 初始化与使用

- **纯 D1 模式**：部署完成直接访问 `/login` 创建管理员即可；在后台 **数据保留与持久化** 将 `raw_storage_backend` 设为 `Cloudflare D1（RAW_DB）`。
- **Supabase 模式**：先访问 `/db-init`（使用短期 Supabase Access Token 初始化原始表），再访问 `/login` 创建管理员。
- 切换 `raw_storage_backend` **不会迁移已有原始记录**，新写入与原始查询立即切至目标库，`ROLLUP_DB` 汇总历史保持连续。

## Agent 管理

- **安装 / 升级**：在后台 **服务器 → 安装命令** 复制对应系统命令（Linux / macOS / FreeBSD / Windows）执行；升级或重置 Token 后重新执行即可原地更新。
- **卸载**：`--uninstall-all --yes`（Unix）或 `-UninstallAll -Yes`（Windows）。

许可证：[MIT](LICENSE)。
