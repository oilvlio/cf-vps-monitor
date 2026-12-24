# CF VPS Monitor

基于 Cloudflare Workers、D1（可选 Supabase Postgres）与 Go Agent 的轻量 VPS 监控面板。

## 与上游的区别

相比上游 [kadidalax/cf-vps-monitor](https://github.com/kadidalax/cf-vps-monitor)，本魔改版主要增删改如下：

- **新增**：元数据（`DB`）与 6 分钟聚合（`ROLLUP_DB`）落入 D1；新增 `RAW_DB`（D1 双表轮换、无二级索引），通过部署期环境变量 `RAW_STORAGE_BACKEND` 选择 `d1` / `supabase`（不迁移旧数据；账期流量统计始终位于主库 `DB`）；部署脚本自动创建 `DB` / `ROLLUP_DB` / `RAW_DB`；支持第三方主题（`/mt/`）与原生 Rate Limiting 绑定。
- **删除**：移除网站监控、SMTP 邮件、内置 aurora 主题、容量估算页面及未被 i18n 消费的 `language` 开关；纯 D1 模式无需 Supabase 依赖与 `/db-init`。
- **修改**：Cron 由 `*/2 * * * *` 改为 `*/6 * * * *` + 每日 `17 3 * * *`；关闭 `invocation_logs`；移除 Supabase REST API 回退链路，Postgres/Supabase 原始层统一通过 Hyperdrive 直连；单机级策略仅允许覆盖空闲上报间隔、延迟探测间隔与公网 IP 探测模式/地址列表（活跃上报间隔、公网 IP 缓存/重试 TTL、断线重连间隔与日志等级保留为全局策略）；Supabase SQL 精简为仅保留原始时序与流量 4 张表。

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
| `D1_DATABASE_ID` / `ROLLUP_DB_DATABASE_ID` / `RAW_DB_DATABASE_ID` | 否 | 留空时自动创建对应 D1 库 |
| `D1_LOCATION_HINT` | 否 | 新建 D1 地域提示（`wnam`、`enam`、`weur`、`eeur`、`apac`、`oc`） |
| `PLACEMENT_MODE` | 否 | Worker 放置模式：留空为就近边缘，`smart` 为 Smart Placement，`zone` 为指定区域 |
| `PLACEMENT_ZONE` | `PLACEMENT_MODE=zone` 时必填 | 区域提示（如 `aws:ap-northeast-1`、`gcp:asia-east1`、`azure:eastasia`） |
| `THEME_URL` / `THEME_TAG` / `THEME_SHA256` | 否 | 构建时打包第三方主题至 `/mt/` |
| `HYPERDRIVE_ID` | 仅 Supabase/Postgres 模式 | Hyperdrive 直连绑定 ID（已移除 Supabase REST API 回退） |

**运行时变量（Settings → Variables and Secrets）**

| 名称 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `JWT_SECRET` | Secret | 是 | 会话签名密钥（至少 32 位随机字符） |
| `SETTINGS_ENCRYPTION_KEY` | Secret | 是 | 凭据加密密钥（另一份至少 32 位随机字符，**长期保留**） |
| `RAW_STORAGE_BACKEND` | Variable | 否 | 部署期选择原始时序存储后端：`d1`（默认，需绑定 `RAW_DB`）或 `supabase`（需绑定 `HYPERDRIVE`） |
| `SUPABASE_URL` | Variable | 仅 `/db-init` | `https://xxxx.supabase.co` |
| `SUPABASE_SECRET_KEY` | Secret | 否 | 可选的管理员恢复秘钥（未配置时使用 `SETTINGS_ENCRYPTION_KEY`） |
| `DO_LOCATION_HINT` | Variable | 否 | Durable Object 首次创建地域提示（如 `apac`、`wnam`、`enam`、`weur`、`eeur`）；首次部署时放在构建变量也会由部署脚本自动持久化至 `[vars]`，留空则保留线上已有值 |

### 4. 初始化与使用

- **纯 D1 模式**：设置 `RAW_STORAGE_BACKEND=d1`（绑定 `RAW_DB` 时可省略），部署后直接访问 `/login` 创建管理员。
- **Supabase/Postgres 模式**：设置 `RAW_STORAGE_BACKEND=supabase` 并配置 `HYPERDRIVE_ID`，先访问 `/db-init`（使用短期 Supabase Access Token 初始化原始表），再访问 `/login` 创建管理员。
- 调整 `RAW_STORAGE_BACKEND` **不会迁移已有原始记录**，新写入与原始查询立即切至目标库；账期流量统计位于主库 `DB`，`ROLLUP_DB` 汇总历史保持连续。

## Agent 管理

- **安装 / 升级**：在后台 **服务器 → 安装命令** 复制对应系统命令（Linux / macOS / FreeBSD / Windows）执行；升级或重置 Token 后重新执行即可原地更新。
- **卸载**：`--uninstall-all --yes`（Unix）或 `-UninstallAll -Yes`（Windows）。

许可证：[MIT](LICENSE)。
