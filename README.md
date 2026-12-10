# CF VPS Monitor

跑在 Cloudflare Workers 上的轻量 VPS 监控面板。Go Agent 采集指标，Supabase 保存配置和历史。

- **节点监控**：在线状态、CPU、内存、磁盘、网络、月度流量。
- **Ping 探测**：支持 ICMP、TCP、HTTP，查看延迟和丢包。
- **通知告警**：通过 Telegram 或 Webhook 通知离线、到期、负载、IP 变更。
- **实时看板**：首页和详情页实时刷新，支持第三方主题。

## 部署

需要 GitHub、Cloudflare、Supabase 三个账号。

1. **Fork 并发布 Agent**
   Fork 本仓库。在 Fork 的 **Actions** 页启用 workflows，运行 **Agent Release** 并填写版本号，等待 Release 生成。
2. **连接 Cloudflare**
   进入 **Workers & Pages → 创建应用程序 → Continue with GitHub**，选择 Fork。构建命令填 `npm run build`，部署命令填 `npm run deploy`。Worker 名称保持 `cf-vps-monitor`。要改名，请同步修改 `wrangler.toml` 的 `name`。
3. **准备 Supabase 并填变量**
   在 [Supabase](https://supabase.com/dashboard/) 新建项目。Project URL 在 **Project Overview**，Secret key 在 **Project Settings → API Keys**。
   在 Cloudflare 的 **高级设置 → 变量和机密** 填下表，再添加构建变量 `NODE_VERSION=24`，然后部署。

   | 名称                      | 类型     | 填什么                                           |
   | ------------------------- | -------- | ------------------------------------------------ |
   | `SUPABASE_URL`            | Variable | Project URL，如 `https://xxxx.supabase.co`       |
   | `SUPABASE_SECRET_KEY`     | Secret   | `sb_secret_...`，不要填 Publishable / anon key   |
   | `JWT_SECRET`              | Secret   | 随机字符串，至少 32 个英文或数字字符             |
   | `SETTINGS_ENCRYPTION_KEY` | Secret   | 另一份随机值，至少 32 个字符，长期保留，不要更换 |

4. **初始化并创建管理员**
   在 [Supabase Access Tokens](https://supabase.com/dashboard/account/tokens) 创建 Access Token，它与 Secret key 是两种凭据。打开 `https://你的域名/db-init`，按提示初始化。再访问 `/admin/login` 创建管理员。

命令行部署、更新、旧版迁移和构建报错，见[部署说明](docs/deployment.md)。

## 安装 Agent

1. 登录后台，在“服务器”页点“添加服务器”。
2. 在该节点所在行点“安装命令”，选择 Unix 或 Windows。
3. 把命令复制到**被监控的 VPS** 上执行，等待节点上线。

- Unix 自动识别系统，支持普通用户安装。Windows 需要管理员 PowerShell。
- 命令里的注册码 10 分钟内有效，只能用一次。过期后请重新生成。
- 同一台机器可以装多个实例，每个命令带独立的实例 ID。
- 升级：为原节点重新生成命令，在原 VPS 上执行。不需要先重置 Token。
- 下载报 404：说明 Fork 还没有成功发布 Agent Release。

上线后，在“延迟监测”页创建探测任务，在“通知管理”里配置告警。

## 卸载 Agent

Unix：把用户名换成你的 GitHub 用户名，实例 ID 见安装命令中的 `-i`。

```bash
wget -qO- 'https://raw.githubusercontent.com/你的用户名/cf-vps-monitor/refs/heads/main/agent/install.sh' | sh -s -- --uninstall -i 实例ID
```

Windows：使用下载的安装脚本，管理员 PowerShell 执行。

```powershell
.\install-windows.ps1 -Uninstall -i '实例ID'
```

清理本机全部实例：Unix 加 `--uninstall-all --yes`，Windows 加 `-UninstallAll -Yes`。

## FAQ

**安装命令在哪里执行？**
在被监控的 VPS 上，不是在 Cloudflare。

**节点一直显示离线？**
按顺序检查：

1. 安装命令是否执行成功，Agent 进程是否在运行。
2. VPS 能否访问面板域名。
3. 注册码是否过期或已用过。是的话，重新生成命令再执行。
4. 是否轮换过节点 Token。是的话，也重新生成命令再执行。
5. 下载报 404：先确认 Fork 已成功发布 Agent Release。
6. 仍然不行，看 [Agent 日志](docs/agent-installation.md#日志)。

**忘记账号或密码？**
在登录页点“忘记密码”，输入当前部署的 `SUPABASE_SECRET_KEY`，重置管理员。

**图表上为什么有缺口？**
网络中断或上报失败时的采样不会补回。

**可以更换 `SETTINGS_ENCRYPTION_KEY` 吗？**
不可以。更换或丢失后，已保存的通知凭据无法读取。

**从上游或旧版本迁移？**
需要新建数据库，不能原地升级。见[部署说明](docs/deployment.md#更新与迁移)。

---

更多：[Agent 详情](docs/agent-installation.md) · [运维说明](docs/operations.md) · [Agent 协议](docs/agent-protocol.md) · [与上游差异](docs/fork-notes.md) · [本地开发](CONTRIBUTING.md)

基于 [kadidalax/cf-vps-monitor](https://github.com/kadidalax/cf-vps-monitor) v2.0.3 维护。许可证：[MIT](LICENSE)。
