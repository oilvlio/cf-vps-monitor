# Agent 协议

面向自定义 Agent。普通部署请使用后台生成的安装命令。

## 获取凭据

1. 在后台为节点生成安装命令，取得注册码（10 分钟内有效，只能用一次）。
2. Agent 在本机生成随机 Token，计算 `sha256:<十六进制摘要>`。
3. 调用 `POST /api/clients/enroll`，请求体为 `{"enrollment":"<注册码>","token_hash":"sha256:..."}`。
4. 成功返回 `{"success":true}`。注册码过期或已用返回 401，格式错误返回 400。

服务端只保存 Token 的摘要。之后所有请求都使用本机的 Token。

## 认证与入口

所有入口使用 `Authorization: Bearer <Token>`。节点身份由 Token 决定，WebSocket 不接受 `?token=`。

| 入口                       | 用途                             |
| -------------------------- | -------------------------------- |
| `GET /api/clients/report`  | 升级为 WebSocket，上报并接收策略 |
| `POST /api/clients/report` | HTTP JSON 上报                   |
| `GET /api/clients/policy`  | HTTP 模式获取策略，无请求体      |

## 报告格式

单份报告直接发送 JSON 对象。批量用 `{"reports":[...]}`。常用字段示例：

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

| 字段                                              | 含义和单位                                           |
| ------------------------------------------------- | ---------------------------------------------------- |
| `cpu`、`gpu`                                      | 利用率，百分比                                       |
| `ram`、`swap`、`disk` 及其 `_total`               | 已用和总量，字节                                     |
| `net_in`、`net_out`                               | 接收、发送速率，字节/秒                              |
| `load`、`load5`、`load15`、`temp`                 | 负载和摄氏温度，不可用时为 `null`                    |
| `uptime`、`report_interval`                       | 开机时长、上报间隔，秒                               |
| `timestamp`                                       | Unix 毫秒                                            |
| `process_count`、`connections`、`connections_udp` | 进程数、TCP 连接数、UDP 连接数                       |
| `ipv4`、`ipv6`、`version`                         | 公网地址、Agent 版本                                 |
| `basic_info`                                      | 可选，机器信息，约每 30 分钟附带一次                 |
| `ping_results`                                    | `task_id`、`value`（毫秒，`-1` 为丢包）、`timestamp` |

Ping 任务必须已分配给该节点。完整字段以 Agent 源码 `agent/main.go` 的 `Report` 为准。

流量样本放在报告的 `traffic_sample` 里。`up`、`down` 是网卡累计的发送、接收字节，`boot` 是开机时间（Unix 秒），`utc_offset` 是本地 UTC 偏移（秒）：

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

## 响应与策略

- HTTP 成功返回 `{"success":true,"persisted":false|true}`。`persisted` 不代表所有 Ping 已落库。
- 常见错误码：400 格式错误，401 认证失败，413 请求过大，429 被限流，500 内部错误。
- WebSocket 单份报告为 `{"type":"report","data":{...}}`，批量为 `{"type":"reports","reports":[...]}`。
- 服务端会下发 `type:"policy"` 消息，包含采样间隔、上报间隔、Ping 任务等。HTTP 的 `policy` 返回同类内容。Agent 应按策略安排采样和探测。
- 无效消息返回 `REPORT_REJECTED`。服务端暂时故障时返回 `REPORT_TEMPORARY_FAILURE` 并以 1013 关闭连接，Agent 应退避后重连。超大消息以 1009 关闭。

## 可靠性

协议不保证每份报告都送达，也没有逐条确认。Ping 结果只在 Agent 内存中暂存，失败的批次不会补发。网络中断、重启或落库失败会在图表上留下缺口。
