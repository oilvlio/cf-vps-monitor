# 限流与资源保护

面向维护者和需要排查 429 的部署者。限流在 Worker 内执行，返回 429 仍会消耗 Worker invocation，不是平台配额保证。

## 原生限流

当前只配置一个 Cloudflare 原生档位：**120 次 / 60 秒**，绑定 `RATE_LIMIT_120`。各业务桶与身份通过 key 隔离，共用绑定不等于共用计数。原生计数按机房近似生效；绑定缺失或失败时才退回当前 isolate 的本地计数，不叠加两套计数。

| 入口                                              | 计数身份与分桶           |
| ------------------------------------------------- | ------------------------ |
| Viewer Token                                      | IP，`viewer-token` 桶    |
| 内置 / 第三方 Viewer 建连                         | IP，共用 `monitor-ws` 桶 |
| 公开 metadata、历史、实时快照与管理员恢复状态查询 | IP + 业务桶              |
| Agent WebSocket 建连、HTTP 报告                   | Token 摘要 + 各自业务桶  |

IP 归一化规则含 IPv6 /64。具体路由、key 与回退实现见 [websocket.ts](../worker/src/routes/websocket.ts)、[public.ts](../worker/src/routes/public.ts)、[client.ts](../worker/src/routes/client.ts)。Agent WS 原生绑定不可用时的本地回退为 30 次/分钟，HTTP 报告回退为 120 次/分钟；不要把回退值当成生产原生档位。

配置来源：[wrangler.toml](../wrangler.toml)、[native-rate-limit.ts](../worker/src/utils/native-rate-limit.ts)。部署脚本按 Worker 名派生稳定 namespace，避免同账号多个实例共享计数；绕过脚本直接使用 Wrangler 时需自行保持 namespace 唯一。

## 敏感与鉴权入口

- 管理员恢复提交：5 次/分钟，使用 RATE_LIMIT DO，不可用时本地降级。见 [public.ts](../worker/src/routes/public.ts) 的 `PUBLIC_ADMIN_RECOVERY_RATE_LIMIT_MAX`。
- 数据库初始化：5 次/小时，见 [setup.ts](../worker/src/routes/setup.ts)。
- Agent 鉴权前防洪：同 IP 3,000 次/分钟；鉴权失败：IP + Token 标识 6 次/分钟。两者均为 isolate 本地计数，见 [client.ts](../worker/src/routes/client.ts) 的 `enforceAgentAuthAttemptLimit`、`enforceAgentAuthFailureLimit`。
- 登录和 MFA：独立的数据库失败计数，见 [登录安全说明](login-security.md)。

## 连接与历史查询预算

| 保护项                      | 当前值                   | 来源                                                                                        |
| --------------------------- | ------------------------ | ------------------------------------------------------------------------------------------- |
| Viewer 同 IP 连接数         | 8                        | [live-data.ts](../worker/src/do/live-data.ts) `VIEWER_MAX_SESSIONS_PER_IP`                  |
| Viewer 总连接数             | 128，其中 8 条预留管理员 | 同文件 `VIEWER_MAX_TOTAL_SESSIONS`、`VIEWER_ADMIN_RESERVED_SESSIONS`                        |
| Viewer 未续租过期           | 90 秒                    | 同文件 `VIEWER_LEASE_TIMEOUT_MS`                                                            |
| Viewer 最短续租间隔         | 10 秒                    | 同文件 `VIEWER_RENEW_MIN_INTERVAL_MS`                                                       |
| Monitor 历史缓存            | 10 秒                    | [monitor-compat.ts](../worker/src/routes/monitor-compat.ts) `MONITOR_HISTORY_CACHE_SECONDS` |
| 每 isolate 不同历史查询并发 | 16，相同请求合并         | [metrics-quota.ts](../worker/src/monitor/services/metrics-quota.ts)                         |

历史接口还限制查询范围与返回点数；这些预算不能保证共享 NAT 下任意数量的节点和访客都能使用。Agent 请求体边界见 [agent-protocol.md](agent-protocol.md)，历史数据生命周期见 [history-heaps.md](history-heaps.md)。
