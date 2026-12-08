# 部署、更新与构建排查

首次部署按 [README](../README.md#怎么部署) 的 Fork → Cloudflare → 初始化流程操作。本文用于命令行部署、更新和构建排查。

## 构建环境与发布检查

Node.js 版本按根目录 [package.json](../package.json) 的 `engines` 配置，Go 工具链按 [agent/go.mod](../agent/go.mod) 自动选择。在 Workers Builds 的 **Settings → Build → Build Variables and Secrets** 设置 `NODE_VERSION=24`；需要显式指定 Go 时，用 `GO_VERSION` 填 `agent/go.mod` 中的版本。

所有分支的 Workers Builds 部署都会等待 GitHub 上同一提交的 [CI](../.github/workflows/ci.yml) 通过，失败或超时不会发布。Fork 后需要先在 Actions 页启用 workflows。本地 `npm run deploy` 会运行 `npm run verify`，通过后发布，不依赖 GitHub CI token。具体行为见 [deploy-cloudflare.mjs](../scripts/deploy-cloudflare.mjs)。

## 命令行部署

安装 Node.js 和 Go，进入自己的 Fork 检出目录。以下使用 PowerShell：

```powershell
npm ci
npx wrangler login
$env:SUPABASE_URL="https://xxxx.supabase.co"
npx wrangler secret put SUPABASE_SECRET_KEY
npx wrangler secret put JWT_SECRET
npx wrangler secret put SETTINGS_ENCRYPTION_KEY
npm run deploy
```

各变量的含义见 README 部署表。部署成功后仍需打开 `/db-init` 初始化，再到 `/admin/login` 创建管理员。

若 Worker 使用其他名字，将根目录 `wrangler.toml` 的 `name` 改为实际名称，也可通过 `npm run deploy -- --name 你的名称` 或 `CF_WORKER_NAME` 指定。更新已有 Worker 且未提供 `SUPABASE_URL` 时，部署脚本会尝试保留该 Worker 已部署的值；首次部署必须提供真实地址。

## 更新与数据库

本仓库不保留旧版本数据库迁移。从上游或本仓库更早版本迁入时，使用新的 Supabase 项目，或备份后清空专用数据库，再通过 `/db-init` 初始化。旧表与旧数据不会自动迁移。不要直接清空与其他应用共享的项目。

先部署 Worker、完成数据库初始化，再安装或更新 Agent。Agent 不自动更新：在后台为原节点重新生成安装命令，在原 VPS 上执行。旧 Agent 的本地流量历史不会导入。

Fork 构建从 Git origin 确定 Agent 仓库，也支持构建变量 `CF_MONITOR_AGENT_REPOSITORY` / `GITHUB_REPOSITORY`。默认安装脚本和二进制取自该仓库的 GitHub Release，所以必须先成功运行 **Agent Release** 工作流；安装器与二进制绑定到同一 release tag。

## 构建提示 GitHub HTTP 403 怎么办？

若日志出现 `GitHub CI gate: GitHub returned HTTP 403; deployment stopped.`，可给 CI 查询配置只读 token：

1. GitHub **Settings → Developer settings → Personal access tokens → Fine-grained tokens** 新建 token。
2. **Repository access → Only select repositories** 只选自己的 Fork；**Repository permissions → Actions** 设为 **Read-only**。
3. 在 Cloudflare **Settings → Build → Build Variables and Secrets** 添加 `GH_TOKEN`，类型为 **Secret**，保存并重试构建。

日志出现 `GitHub CI passed for …` 即查询成功。也识别 `GITHUB_TOKEN`，同时存在时优先 `GH_TOKEN`；过期后需更新。不要把 token 提交到仓库。
