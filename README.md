# CF VPS Monitor

基于 Cloudflare Workers、D1（可选 Supabase Postgres）与 Go Agent 的轻量 VPS 监控面板。

## 与上游的区别

相比上游 [kadidalax/cf-vps-monitor](https://github.com/kadidalax/cf-vps-monitor)，主要增删改如下：

- **新增**：元数据（`DB`）与 6 分钟聚合（`ROLLUP_DB`）落入 D1；新增 `RAW_DB`（D1 双表轮换、无二级索引），通过部署期环境变量 `RAW_STORAGE_BACKEND` 选择 `d1` / `supabase`（不迁移旧数据；账期流量统计始终位于主库 `DB`）；部署脚本自动创建 `DB` / `ROLLUP_DB` / `RAW_DB`；支持第三方主题（`/mt/`）与原生 Rate Limiting 绑定。
- **删除**：移除网站监控、SMTP 邮件、内置 aurora 主题、容量估算页面及未被 i18n 消费的 `language` 开关；纯 D1 模式无需 Supabase 依赖与 `/db-init`。
- **修改**：Cron 由 `*/2 * * * *` 改为 `*/6 * * * *` + 每日 `17 3 * * *`；关闭 `invocation_logs`；移除 Supabase REST API 回退链路，Postgres/Supabase 原始层统一通过 Hyperdrive 直连；单机级策略仅允许覆盖空闲上报间隔、延迟探测间隔与公网 IP 探测模式/地址列表（活跃上报间隔、公网 IP 缓存/重试 TTL、断线重连间隔与日志等级保留为全局策略）；Supabase SQL 精简为仅保留原始时序与保留期配置 3 张表（`settings`、`records`、`ping_snapshots`，账期流量已迁回 D1 `DB`）。

## 部署流程

### 1. Fork 并发布 Agent

1. Fork 本仓库，在 **Actions** 中启用 workflows。
2. 运行 **Agent Release**，填入版本号（如 `v2.1.1`），等待 Release 生成。

### 2. 连接 Cloudflare Workers 部署

在 Cloudflare **Workers & Pages → 创建应用程序 → Continue with GitHub** 选择你的 Fork：
- **构建命令**：`npm run build`
- **部署命令**：`npm run deploy`

### 3. 配置环境变量

无需手动修改 `wrangler.toml`，公开仓库 Fork 后直接填写以下变量即可部署。

**必填（纯 D1 模式开箱即用）**

| 位置 | 名称 | 类型 | 说明 |
| --- | --- | --- | --- |
| Build | `NODE_VERSION` | Variable | 填 `24` |
| Build | `CF_MONITOR_AGENT_REPOSITORY` | Variable | Workers Builds 必填（`owner/repo`）；本地 git 仓库部署可自动推导 |
| Runtime | `JWT_SECRET` | Secret | 会话签名密钥（至少 32 位随机字符） |
| Runtime | `SETTINGS_ENCRYPTION_KEY` | Secret | 凭据加密与管理员恢复密钥（另一份至少 32 位随机字符，**长期保留**） |

**按需配置**

| 位置 | 名称 | 适用场景 | 说明 |
| --- | --- | --- | --- |
| Build | `HYPERDRIVE_ID` | Supabase/Postgres 模式 | Hyperdrive 直连绑定 ID；配置后自动启用 `supabase` 模式并跳过自动创建 `RAW_DB` |
| Build | `CF_WORKER_NAME` | 可选 | 覆盖 `wrangler.toml` 中的 Worker 名称 |
| Build | `CF_WORKERS_DEV` | 可选 | `true` / `false`，同时控制 `workers.dev` 与预览域名 `preview_urls` |
| Build | `THEME_URL` | 可选 | 打包第三方主题至 `/mt/`，支持 `url@tag`（不写 `@tag` 默认 `@latest`） |

<details>
<summary>高级 / 兼容选项</summary>

| 位置 | 名称 | 说明 |
| --- | --- | --- |
| Build / Runtime | `RAW_STORAGE_BACKEND` | 显式覆盖原始时序存储后端：`d1` 或 `supabase`（未设置时按 `HYPERDRIVE_ID` 自动推导；已部署 Worker 保留线上原值） |
| Build | `D1_DATABASE_ID` / `ROLLUP_DB_DATABASE_ID` / `RAW_DB_DATABASE_ID` | 接管已有 D1 库；留空时自动按 `<worker>-db` / `<worker>-rollup-db` / `<worker>-raw-db` 查找或创建 |
| Build | `D1_LOCATION_HINT` | 新建 D1 地域提示（`wnam`、`enam`、`weur`、`eeur`、`apac`、`oc`） |
| Build | `PLACEMENT_MODE` / `PLACEMENT_ZONE` | Worker 放置模式：`smart` 或 `zone`（配合 `aws:ap-northeast-1` 等区域提示） |
| Build | `THEME_SHA256` | 可选的第三方主题包 SHA-256 校验值（64 位十六进制） |
| Runtime | `DO_LOCATION_HINT` | Durable Object 首次创建地域提示（不会由部署脚本持久化写入 `[vars]`） |

</details>

### 4. 初始化与使用

- **纯 D1 模式**：部署后直接访问 `/login` 创建管理员（使用 `SETTINGS_ENCRYPTION_KEY` 作为初始/恢复密钥）。
- **Supabase/Postgres 模式**：配置 `HYPERDRIVE_ID` 并部署后，先访问 `/db-init`，在页面表单中填写 Supabase Project URL（`https://xxxx.supabase.co`）与短期 Access Token 初始化原始表，再访问 `/login` 创建管理员。
- 调整 `RAW_STORAGE_BACKEND` **不会迁移已有原始记录**，新写入与原始查询立即切至目标库；账期流量统计位于主库 `DB`，`ROLLUP_DB` 汇总历史保持连续。

## Agent 管理

- **安装 / 升级**：在后台 **服务器 → 安装命令** 复制对应系统命令（Linux / macOS / FreeBSD / Windows）执行；升级或重置 Token 后重新执行即可原地更新。
- **卸载**：`--uninstall-all --yes`（Unix）或 `-UninstallAll -Yes`（Windows）。

许可证：[MIT](LICENSE)。
