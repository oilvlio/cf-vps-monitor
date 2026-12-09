# 与上游的差异

基于 [kadidalax/cf-vps-monitor](https://github.com/kadidalax/cf-vps-monitor) v2.0.3 维护。本文面向从上游迁入的用户。迁移步骤见[部署说明](deployment.md#更新与迁移)。

## 移除

- 网站监控、后台一键同步更新、SMTP 邮件通知、GPU 历史。保留节点 GPU 名称和实时读数。
- 面板备份/恢复、容量估算、手动清除记录、手动 cron 入口。备份请用 Supabase/Postgres 工具。
- 旧版 Agent 的本地流量文件，以及 `--traffic-reset-day` 参数。

## 新增或变化

- 新增首页探测点、Load5/Load15 上报、第三方 Monitor 主题兼容。
- 安装使用一次性注册码。Agent 默认从 Fork 自己的 GitHub Release 下载，脚本和二进制绑定同一个 tag。
- 历史数据用四张普通表，不用分区。到期自动清理。
- 流量由服务端按天累计。修改重置日不会清零历史。
- 上报不重放失败批次，网络中断会在图表上留下缺口。
