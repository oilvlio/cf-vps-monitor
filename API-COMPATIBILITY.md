# 兼容 API

以下接口保留为外部客户端、主题和旧管理工具的契约，即使当前内置前端未调用。公开历史接口仍受站点登录、节点可见性、速率限制和历史范围限制约束；隐藏节点不返回历史数据。

| 接口 | 契约 |
| --- | --- |
| `GET /api/records/ping/stats?uuid=…&start=…&end=…&task_ids=1,2` | 返回按任务 ID 索引的 Ping 窗口统计；缺少参数或范围非法返回 400，最多 16 个任务。与 Monitor metrics 共用统计实现。 |
| `GET /api/recent/:uuid?limit=30` | 返回最近 Host 记录，默认 30 条、最多 150 条；不可见节点返回空数组。 |
| `GET /api/setup/status` | 部署初始化状态探测，返回初始化与数据库诊断状态；不返回敏感凭据。初始化操作仍需独立授权。 |
| `GET /api/theme/manifest/:theme` | 返回内置或上传主题的 manifest/config；未知主题返回 404。此配置为公开主题配置，不应保存凭据。 |
| `GET /api/admin/clients/:uuid` | 管理员读取单个节点，隐藏 Token；节点不存在返回 404。 |
| `POST /api/admin/clients/:uuid/token` | 旧安装 Token 读取别名，请求体为 JSON 对象；返回现有明文 Token，不轮换。不存在返回 404，只有哈希无明文返回 409；受管理员与敏感操作验证约束。 |
| `POST /api/admin/notification/load/edit` | 旧负载通知编辑别名，JSON 带规则 `id` 和配置；与现有更新逻辑共用验证。 |
| `POST /api/admin/notification/load/delete` | 旧负载通知删除别名，JSON 带规则 `id`；非法 ID 返回 400。 |

`record_clear` 和 `record_clear_all` 保留为历史审计事件的显示标签及危险操作筛选项。当前没有写入方；删除标签会降低升级前日志的可读性。
