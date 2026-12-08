第三方托管主题只接受 GitHub Release：仓库地址默认解析最新 Release（latest），也可指定 Release tag，不接受分支或直接托管 commit 目录。Worker 会读取 Release 资产的 SHA-256 摘要并自动校验 theme.tar.gz，管理员无需手工抄写；可选 SHA-256 用于把主题锁定到已审核的归档字节，手动填写后不再依赖 GitHub API。自动摘要校验失败、Release 未提供摘要或归档不匹配时拒绝托管并回落内置主题。主题页面的 connect-src 仅允许同源连接。主题仍在站点同源上下文运行，因此通知测试、节点、Ping、通知规则、Logo 等敏感写接口均受 MFA 二次验证保护（账户已启用 MFA 时）。安装第三方主题等同于信任该主题的代码：它在管理员已登录的同源页面中运行，可以读取管理员可见的数据并发起同源请求；MFA 只约束敏感写操作，不能把恶意主题降权。

修改密码会轮换数据库 session_version，清除当前 isolate 的会话缓存，并删除当前 Cloudflare 机房中旧版本的 Cache API 键。Cache API 按机房隔离，其他机房的已缓存会话仍可能在最长 30 秒的缓存有效期内被接受；这不是全局即时撤销。敏感操作的 MFA 门禁会重新读取数据库会话版本。退出登录只清除当前设备的 Cookie，不会撤销其他设备；需要让所有设备同时失效时请修改密码。

JWT_SECRET 同时用于派生 MFA/TOTP 密钥与恢复码 HMAC。轮换 JWT_SECRET 会使已启用的 TOTP 密钥无法解密、恢复码全部失效，现有管理员会话也会失效；轮换前应先为管理员重新绑定 MFA（或先禁用 MFA），否则只能使用恢复入口重新初始化管理员。

历史数据存储在 records、ping_snapshots、host_rollup、ping_rollup 四张普通表中，不再创建分区。1_schema.sql 对这些表开启并强制 RLS，回收 PUBLIC、anon 和 authenticated 的全部表权限，并向 cf_monitor_app 和 service_role 授予业务读写权限；不会修改共享 schema 中其他应用的默认权限。

Agent 上报为尽力而为：载荷无效返回 REPORT_REJECTED；服务端暂时故障返回 REPORT_TEMPORARY_FAILURE 并以 1013 关闭连接，由 Agent 既有重连退避恢复，失败批次不重放。机器基本信息每 30 分钟随上报附带一次，不等待确认。流量由服务端根据网卡累计读数统计，不读取或导入旧版 Agent 的本地流量文件。

托管主题归档当前接受 USTAR 路径，PAX 的 x/g 和 GNU 的 L/K 扩展头明确返回 422，避免静默截断长路径后返回文件不存在。Webhook 与 Agent 使用 agent/blocked-target-cidrs.json 同一份保留网段表；域名解析及传输层限制仍由各自运行环境执行。
