# Agent 接口与上报协议

面向自定义 Agent 和维护者。普通部署者请使用后台生成的安装命令，见[安装指南](agent-installation.md)。

## 认证与入口

所有入口使用 `Authorization: Bearer <节点 Token>` 请求头。节点身份来自 Token，不由请求体指定；WebSocket 不接受 `?token=`。Token 在后台轮换后，应同步更新 Agent 配置。认证缓存的边界见 [client.ts](../worker/src/routes/client.ts) 的 `getAgentClientByToken`。

| 入口                       | 用途                                 |
| -------------------------- | ------------------------------------ |
| `GET /api/clients/report`  | 升级为 WebSocket，上报并接收动态策略 |
| `POST /api/clients/report` | HTTP JSON 上报                       |
| `GET /api/clients/policy`  | HTTP 模式获取动态策略，无请求体      |

## HTTP 请求体

单份报告直接作为 JSON 对象发送；批量使用 `{"reports":[报告对象]}`。请求头包含 `Content-Type: application/json`。以下展示常用字段；数字仅为格式示例，Ping 任务必须已分配给该节点：

```json
{
  "cpu": 12.5,
  "ram": 536870912,
  "ram_total": 2147483648,
  "swap": 0,
  "swap_total": 0,
  "disk": 1073741824,
  "disk_total": 21474836480,
  "load": 0.2,
  "load5": 0.3,
  "load15": 0.4,
  "temp": null,
  "net_in": 1024,
  "net_out": 2048,
  "uptime": 3600,
  "report_interval": 120,
  "timestamp": 1796688000000,
  "version": "v1.0.0",
  "ping_results": [{ "task_id": 1, "value": 23, "timestamp": 1796688000000 }]
}
```

| 字段组                                                         | 含义与单位                                                                                |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `cpu`、`gpu`                                                   | 利用率，百分比                                                                            |
| `ram`、`ram_total`、`swap`、`swap_total`、`disk`、`disk_total` | 使用量/总量，字节                                                                         |
| `net_in`、`net_out`                                            | 接收/发送速率，字节/秒                                                                    |
| `load`、`load5`、`load15`、`temp`                              | 负载与摄氏温度，不可用可为 `null`                                                         |
| `uptime`、`report_interval`                                    | 开机时长与报告间隔，秒                                                                    |
| `timestamp`                                                    | Unix 毫秒                                                                                 |
| `process_count`、`connections`、`connections_udp`              | 进程、TCP、UDP 数量                                                                       |
| `ipv4`、`ipv6`、`version`                                      | 公网地址与 Agent 版本                                                                     |
| `basic_info`                                                   | 可选机器信息对象，如 `cpu_name`、`cpu_cores`、`os`、`arch`、`kernel_version`、`mem_total` |
| `gpus`                                                         | 可选逐设备读数数组，完整字段见 Go `GPUInfo`                                               |
| `ping_results`                                                 | `task_id`、`value`、`timestamp` 数组；延迟为毫秒，`-1` 表示丢包；时间为探测实际开始时间   |

完整报告定义见 [main.go](../agent/main.go) 的 `Report`、`BasicInfo`、`GPUInfo`，服务端归一化见 [monitor-report.ts](../worker/src/utils/monitor-report.ts)。机器基本信息每 30 分钟随报告附带，间隔由 `basicInfoRefreshInterval` 定义，不依赖确认重试。

HTTP 成功响应为 `{"success":true,"persisted":false}` 或 `persisted:true`；`persisted` 不表示所有 Ping 已经可靠落库。实时接受与后台历史写入是不同阶段。格式错误、认证失败、超大请求、限流和内部错误分别可能返回 400、401、413、429、500。

## WebSocket 消息

单份报告包装为 `{"type":"report","data":报告对象}`；批量为 `{"type":"reports","reports":[报告对象]}`。服务端发送 `type: "policy"` 消息，包含 `mode`、`sample_interval_sec`、`report_interval_sec`、`ping_interval_sec`、`ping_tasks`、`ping_policy_version`、`report_now` 等字段。HTTP policy 返回相同类别的策略，客户端应按响应安排采样与探测。

协议不提供逐报告的可靠交付 ACK。无效消息可能收到 `REPORT_REJECTED`；临时处理失败返回 `REPORT_TEMPORARY_FAILURE` 并以 1013 关闭连接，Agent 按退避策略重连。超大消息以 1009 关闭。代码见 [live-data.ts](../worker/src/do/live-data.ts) 的 `webSocketMessage`。

## 缓冲、拆分与校验

| 限制                      | 当前值                | 代码来源                                                                                   |
| ------------------------- | --------------------- | ------------------------------------------------------------------------------------------ |
| Agent 每任务待发送 Ping   | 60 条，超出丢最旧     | [report_delivery.go](../agent/report_delivery.go) `maxBufferedPingResultsPerTask`          |
| 每份报告 Ping             | 50 条，每任务至多一条 | 同文件 `maxPingResultsPerReport`、`appendPendingResultsLocked`                             |
| 每批报告                  | 300 份                | 同文件 `maxReportsPerEnvelope`                                                             |
| Agent JSON 批次预算       | 480 KiB               | 同文件 `maxReportEnvelopeBytes`                                                            |
| 服务端 HTTP / WS 请求预算 | 512 KiB               | [client.ts](../worker/src/routes/client.ts)、[live-data.ts](../worker/src/do/live-data.ts) |
| Ping 延迟值               | `-1` 或 0–60,000 ms   | [ping-result.ts](../worker/src/utils/ping-result.ts)                                       |

以上是传输和内存边界，不是可靠消息队列。Ping 仅在 Agent 内存暂存，下一次报告取出即消耗，失败批次不跨连接补发，服务端也不持久化重放。网络中断、重启或落库失败会让图表留下无法补回的缺口。

服务端检查任务是否存在、是否属于节点、探测时间是否在允许范围及请求容量。探测按实际开始时间保存，不对齐 Token 网格，不再维护逐任务 lastAccepted 抽稀状态。历史保留与汇总规则统一见 [history-heaps.md](history-heaps.md)。

## 流量样本

Agent 上报网卡内核累计读数，服务端计算增量与计费周期合计。Go Agent 的 `traffic_sample` 格式如下，`boot` 为开机时间的 Unix 秒数，`utc_offset` 为本地 UTC 偏移秒数。采样时间使用报告顶层的 `timestamp`；服务端归一化样本类型中的 `ts` 是内部字段：

```json
{
  "traffic_sample": {
    "boot": 1796684400,
    "scope": "default",
    "utc_offset": 28800,
    "interfaces": { "eth0": { "up": 123456, "down": 654321 } }
  }
}
```

`up` / `down` 为累计发送/接收字节。字段定义和校验以 [traffic-samples.ts](../worker/src/utils/traffic-samples.ts) 为准。不导入旧版 Agent 本地流量文件；修改流量重置日改变求和区间，不会清空日账本。日志说明见 [agent-logging.md](agent-logging.md)。
