# 部署、更新与排查

首次部署见 [README](../README.md#部署)。本文补充命令行部署、更新和构建排查。

## 构建环境

- Node 版本见根目录 `package.json` 的 `engines`。在 Workers Builds 里设置 `NODE_VERSION=24`。
- Go 版本跟随 `agent/go.mod`。需要显式指定时，设置 `GO_VERSION`。
- 部署会等待同一提交的 GitHub CI 通过。Fork 后，先在 Actions 页启用 workflows。
- 本地 `npm run deploy` 会先运行 `npm run verify`，通过后发布，不依赖 GitHub CI token。

## 命令行部署

安装 Node.js 和 Go，进入 Fork 的检出目录。以下为 PowerShell：

```powershell
npm ci
npx wrangler login
$env:SUPABASE_URL="https://xxxx.supabase.co"
npx wrangler secret put SUPABASE_SECRET_KEY
npx wrangler secret put JWT_SECRET
npx wrangler secret put SETTINGS_ENCRYPTION_KEY
npm run deploy
```

变量含义见 README。部署后仍需打开 `/db-init` 初始化，再到 `/admin/login` 创建管理员。

- 改 Worker 名：修改 `wrangler.toml` 的 `name`，或用 `npm run deploy -- --name 名称`，也可设 `CF_WORKER_NAME`。
- 更新已有 Worker 时，未提供 `SUPABASE_URL` 会沿用已部署的值。首次部署必须提供。

## 更新与迁移

- 本仓库不保留旧版数据库迁移。从上游或更早版本迁入，请使用新的 Supabase 项目，或备份后清空专用数据库，再执行 `/db-init`。不要清空与其他应用共用的项目。
- 顺序：先部署 Worker 并完成初始化，再安装或更新 Agent。
- Agent 不自动更新。为节点重新生成安装命令，在原 VPS 上执行。
- 旧 Agent 的本地流量历史不会导入。
- Agent 从 Fork 自己的 GitHub Release 下载，所以必须先成功运行 **Agent Release**。仓库默认取自 Git origin，特殊情况可用构建变量 `CF_MONITOR_AGENT_REPOSITORY` 指定。

## 构建报 GitHub HTTP 403

日志出现 `GitHub CI gate: GitHub returned HTTP 403` 时，给 CI 查询配一个只读 token：

1. 在 GitHub **Settings → Developer settings → Personal access tokens → Fine-grained tokens** 新建 token。
2. **Repository access** 只选自己的 Fork，**Actions** 权限设为 **Read-only**。
3. 在 Cloudflare **Settings → Build → Build Variables and Secrets** 添加 `GH_TOKEN`，类型选 **Secret**，然后重试构建。

日志出现 `GitHub CI passed for …` 即成功。token 过期后需要更新。不要把 token 提交到仓库。
