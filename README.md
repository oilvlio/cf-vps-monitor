# CF VPS Monitor

部署在 Cloudflare Workers 上的轻量 VPS 监控面板，用 Go Agent 采集节点指标，用 Supabase 保存配置和历史。

<img width="800" alt="CF VPS Monitor 看板预览（上游项目截图）" src="https://github.com/user-attachments/assets/78a5c78b-143c-4874-aa6e-4dbe17c3597d" />

- **节点监控**：查看在线状态、CPU、内存、磁盘、网络和月度流量。
- **Ping 探测**：支持 ICMP、TCP、HTTP，查看延迟与丢包历史。
- **通知告警**：通过 Telegram 或 Webhook 接收离线、到期、负载和 IP 变更通知。
- **实时看板**：首页和节点详情实时刷新，支持内置主题与第三方 Monitor 主题。

本仓库基于上游 v2.0.3 维护：[与上游差异](docs/fork-notes.md)。预览图来自[上游项目](https://github.com/kadidalax/cf-vps-monitor)，具体功能以本仓库为准。许可证：[MIT](LICENSE)。

## 怎么部署

主路径：**Fork 仓库 → 在 Cloudflare 连接 → 填环境变量 → 打开页面初始化**。需要 GitHub、Cloudflare 和 Supabase 账号。

1. **Fork 并发布 Agent**。Fork [本仓库](https://github.com/oilvlio/cf-vps-monitor)，在自己的仓库 **Actions** 页启用 workflows；选择 **Agent Release → Run workflow**，填写版本号并运行，等待自己的仓库出现 Agent Release。
2. **连接 Cloudflare**。进入 **Workers & Pages → 创建应用程序 → Continue with GitHub**，选择 Fork 仓库。构建命令填 `npm run build`，部署命令填 `npm run deploy`。Worker 名称使用 `cf-vps-monitor`；如需改名，同步修改仓库 `wrangler.toml` 的 `name`。
3. **准备 Supabase 并填变量**。在 [Supabase](https://supabase.com/dashboard/) 新建项目，从 **Project Overview** 复制 Project URL，从 **Project Settings → API Keys → Publishable and secret API keys** 复制 Secret key。在 Cloudflare 创建页的 **高级设置 → 变量和机密** 填入下表；构建环境设置 `NODE_VERSION=24`（后续入口为 **Settings → Build → Build Variables and Secrets**），然后点击部署。

   | 名称                      | 类型     | 填什么                                                         |
   | ------------------------- | -------- | -------------------------------------------------------------- |
   | `SUPABASE_URL`            | Variable | Project URL，例如 `https://xxxx.supabase.co`                   |
   | `SUPABASE_SECRET_KEY`     | Secret   | `sb_secret_...`，不要填 Publishable / anon key                 |
   | `JWT_SECRET`              | Secret   | 随机字符串，至少 32 个英文或数字字符                           |
   | `SETTINGS_ENCRYPTION_KEY` | Secret   | 另生成一份至少 32 个字符的随机值，长期保留，用于加密通知等凭据 |

4. **初始化并创建管理员**。在 [Supabase Access Tokens](https://supabase.com/dashboard/account/tokens) 创建 Access Token，打开 `https://你的域名/db-init`，按页面提示填入并初始化；然后访问 `/admin/login` 创建管理员。Access Token 与上表的 Secret key 是两种凭据。

从旧版本或上游迁入时需要重建数据库，请先阅读[部署与更新说明](docs/deployment.md)。命令行部署、构建失败排查也在该文档。

## 怎么用

1. 登录后台，在“服务器”添加节点。
2. 打开该节点的安装命令，选择 Unix 或 Windows，复制到对应 VPS 的终端执行，等待上线。
3. 在“Ping”创建任务并分配节点；需要首页延迟色块时，编辑服务器并选择“首页探测点”。
4. 在“通知”配置 Telegram 或 Webhook，并开启需要的告警。

网络中断或上报失败时，图表可能留下缺口，恢复连接后不会补回丢失的采样。

**安装命令在哪执行？可以普通用户安装吗？**

在被监控的 VPS 上执行，不是在 Cloudflare。Unix 安装器自动识别系统，支持普通用户模式；Windows 需要管理员 PowerShell。同机可安装多个实例。更新、卸载和权限说明见 [Agent 安装指南](docs/agent-installation.md)。

**忘记账号或密码怎么办？**

打开登录页的管理员恢复入口，输入当前部署使用的 `SUPABASE_SECRET_KEY`，重设唯一管理员。请从自己的 Supabase 项目取 Secret key。[登录与恢复说明](docs/login-security.md)

**节点一直显示离线怎么办？**

安装命令携带 10 分钟有效的一次性注册码（`--enrollment`），Agent 在本机生成 runtime token，服务端只保存哈希。后台通过 `/api/admin/clients/:uuid/enrollment` 签发注册码，Agent 向 `/api/clients/enroll` 提交 token 哈希；首次鉴权时将 pending 哈希原子提升为正式凭据。重新生成命令会使该节点之前未用的注册码失效。升级可省略 `--enrollment`，沿用本机已有凭据；过期或已用的安装命令需要重新生成。

先检查安装命令是否执行成功、Agent 进程是否仍在运行，再确认 VPS 能访问面板域名。若轮换过节点 Token，请重新生成并执行安装命令；下载报 404 时，检查自己的 Fork 是否已成功发布 Agent Release。继续排查可查看 [Agent 日志](docs/agent-logging.md)。

更多说明：[历史保留](docs/history-heaps.md) · [限流与资源保护](docs/rate-limits.md) · [Agent 协议](docs/agent-protocol.md) · [安全边界与主题](docs/security-boundaries.md) · [本地开发](CONTRIBUTING.md)
