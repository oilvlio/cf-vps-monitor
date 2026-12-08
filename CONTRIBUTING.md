# 本地开发

需要 Node.js 24 和 Go；Go 版本以 [agent/go.mod](agent/go.mod) 为准。

## 目录

| 目录                   | 用途                                                       |
| ---------------------- | ---------------------------------------------------------- |
| `frontend/`            | React + Vite + Radix UI，生产由 Workers Static Assets 托管 |
| `worker/`              | Hono API、Durable Objects、Cron、Supabase HTTP RPC         |
| `agent/`               | Go 采集器与 Unix / Windows 安装器                          |
| `supabase/migrations/` | 新安装用的 `1_schema.sql` 与 `2_functions.sql`             |
| `scripts/`             | 构建、验证、部署和迁移清单生成                             |

## 启动

```bash
npm ci
cp .dev.vars.example worker/.dev.vars
```

在 `worker/.dev.vars` 中填入开发项目的 `SUPABASE_SECRET_KEY`、`JWT_SECRET`，另加独立的 `SETTINGS_ENCRYPTION_KEY`；在 `worker/wrangler.toml` 设置开发项目的 `SUPABASE_URL`。不要提交实际凭据。使用专用开发数据库并按 `/db-init` 页面提示初始化。

在两个终端分别运行：

```bash
npm run dev:frontend
```

```bash
npm run dev:worker
```

## 检查

```bash
npm run build:migrations  # 修改 SQL 后重新生成 Worker 迁移清单
npm run lint
npm run build
npm test
npm run security:check
npm run verify           # 汇总上述检查（不含生成清单）
npm --prefix frontend run test:browser
```

浏览器回归需要 Playwright Chromium，可用 `npx playwright install chromium` 安装。Worker 测试位于 `worker/test/`，目录与 `worker/src/` 对应；Go 测试可单独运行 `npm run test:go`。真实 Postgres 用例需要 `DATABASE_URL`，执行 `npm run test:postgres`，具体用例清单以根目录 `package.json` 为准。

代码或 SQL 改变行为时同步更新相应文档。历史默认值只在 [docs/history-heaps.md](docs/history-heaps.md) 维护并注明代码来源；协议限制集中在 [docs/agent-protocol.md](docs/agent-protocol.md)，限流集中在 [docs/rate-limits.md](docs/rate-limits.md)。README 保持为部署者入口。
