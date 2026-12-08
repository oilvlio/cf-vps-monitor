# 与上游的差异

本仓库基于 [kadidalax/cf-vps-monitor](https://github.com/kadidalax/cf-vps-monitor) v2.0.3 维护。以下面向从上游迁入的使用者；当前部署要求见 [deployment.md](deployment.md)。

## 功能取舍

- 移除网站监控、后台一键同步更新与版本更新、SMTP 邮件通知、GPU 历史；保留节点 GPU 名称与实时读数。
- 移除面板备份/恢复、容量估算、手动清除记录与手动 cron 入口。备份使用 Supabase/Postgres 工具，历史按保留期自动回收；维护 API 只执行当前历史维护流程。
- 增加首页探测点、Load5/Load15 上报和第三方 Monitor 主题兼容接口。
- Agent 安装默认使用 Fork 自己的 GitHub Release，脚本与二进制绑定同一 tag；显式 `scriptRef` 仅用于开发调试。应用版本与 Agent Release 版本独立管理。

## 数据与协议

- 历史迁移收敛为两份新安装 SQL，四张历史表均为普通表；不再使用分区、全局行数水位线或写入熔断。保留期和 rollup 规则只在 [history-heaps.md](history-heaps.md) 维护。
- 实时状态保存在内存，上报不提供失败批次重放。网络中断后图表可能留有缺口。接口、请求体和缓冲规则见 [agent-protocol.md](agent-protocol.md)。
- 流量改为服务端按天累计网卡增量；不再读取 Agent 本地流量文件，移除 `--traffic-reset-day` 参数。月度流量按当前重置日区间求和，修改重置日不会清零历史日账本。若落库失败期间节点又重启，可能丢失尚未保存的流量。
- 清理前端、主题和脚本未使用的旧接口；当前 Monitor 主题依赖的兼容接口保留。安装注册码使用 `/api/admin/clients/:uuid/enrollment`，负载通知按 ID 更新/删除。

## 主题

内置 `monitor`、`aurora`，支持主题包和自定义 CSS。第三方托管只接受 GitHub Release：填仓库地址跟随最新 Release，或填 `https://github.com/owner/repo/releases/tag/vX.Y.Z` 固定版本，不接受分支和 commit 目录。

Worker 自动读取 Release 资产 SHA-256 并校验 `theme.tar.gz`；手工填写 SHA-256 可以锁定归档字节并跳过 GitHub API。校验失败会回落内置主题；API 临时失败时可继续使用先前成功解析的版本。主题在站点同源上下文运行，安装前需信任其代码。详细边界见 [security-boundaries.md](security-boundaries.md)。

Agent 平台与参数见 [agent-installation.md](agent-installation.md)，限流与资源预算见 [rate-limits.md](rate-limits.md)，开发方式见 [CONTRIBUTING.md](../CONTRIBUTING.md)。
