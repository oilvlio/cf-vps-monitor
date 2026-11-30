第三方托管主题只接受 GitHub Release：仓库地址默认解析最新 Release（latest），也可指定 Release tag，不接受分支或直接托管 commit 目录。Worker 会读取 Release 资产的 SHA-256 摘要并自动校验 theme.tar.gz，管理员无需手工抄写；可选 SHA-256 用于把主题锁定到已审核的归档字节，手动填写后不再依赖 GitHub API。自动摘要校验失败、Release 未提供摘要或归档不匹配时拒绝托管并回落内置主题。主题页面的 connect-src 仅允许同源连接。主题仍在站点同源上下文运行，因此通知测试、节点、Ping、通知规则、Logo 等敏感写接口均受 MFA 二次验证保护（账户已启用 MFA 时）。

修改密码会轮换数据库 session_version，清除当前 isolate 的会话缓存，并删除当前 Cloudflare 机房中旧版本的 Cache API 键。Cache API 按机房隔离，其他机房的已缓存会话仍可能在最长 30 秒的缓存有效期内被接受；这不是全局即时撤销。敏感操作的 MFA 门禁会重新读取数据库会话版本。

历史分区与父表使用相同业务角色：cf_monitor_app 和 service_role。新分区在创建事务内开启并强制 RLS，回收 PUBLIC、anon 和 authenticated 的全部表权限。重放 1_schema.sql 会回填存量分区的保护，不修改共享 schema 中其他应用的默认权限。

Agent 上报协议通过 X-CF-Monitor-Report-Retry: 1 声明原连接重试能力。载荷无效返回 REPORT_REJECTED（retryable=false）；服务端暂时故障返回 REPORT_TEMPORARY_FAILURE（retryable=true）。新 Agent 保留未确认批次，按指数退避重发；旧 Agent 由 1013 关闭码触发已有重连流程。

托管主题归档当前接受 USTAR 路径，PAX 的 x/g 和 GNU 的 L/K 扩展头明确返回 422，避免静默截断长路径后返回文件不存在。Webhook 与 Agent 使用 agent/blocked-target-cidrs.json 同一份保留网段表；域名解析及传输层限制仍由各自运行环境执行。
