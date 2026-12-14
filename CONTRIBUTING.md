# 本地开发

需要 Node.js 24 和 Go；Go 版本以 [agent/go.mod](agent/go.mod) 为准。

## 目录

| 目录                   | 用途                                                       |
| ---------------------- | ---------------------------------------------------------- |
| `frontend/`            | React + Vite + Radix UI，生产由 Workers Static Assets 托管 |
| `worker/`              | Hono API、Durable Objects、Cron、Supabase HTTP RPC         |
| `agent/`               | Go 采集器与 Unix / Windows 安装器                          |
| `supabase/migrations/` | 数据库终态定义                                             |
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
npm run verify           # 汇总上述检查（不含生成清单）
```

JavaScript 测试可单独运行 `npm run test:js`。Worker 测试位于 `worker/test/`，目录与 `worker/src/` 对应；数据库用例使用内嵌 PGlite，无需配置 `DATABASE_URL`。Go 测试可单独运行 `npm run test:go`。只检查某个模块时，可用 `node --test <测试文件路径>` 运行对应的 JavaScript 用例；具体命令以根目录 `package.json` 为准。

代码或 SQL 改变用户可见的行为时，同步更新文档。文档只写用户可见的行为和对外契约，不写函数名、常量和内部实现。README 只保留部署者需要的内容，进阶说明放在 `docs/`。
