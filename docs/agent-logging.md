# Agent 日志分级与排障

本文说明 Go Agent 的日志等级约定、输出位置、节流与「连续失败升级」规则。目标是在默认 `info` 级别下只留下生命周期事件和需要处理的问题，同时保证排查时能看清问题何时开始、何时恢复。

## 等级约定

| 等级 | 用途 | 典型示例 |
|---|---|---|
| `DEBUG` | 每周期例行输出，以及会自行重试的瞬时失败 | 每次上报/ACK、单次 Ping 超时、样品 CPU/RAM 明细 |
| `INFO` | 生命周期、状态迁移、恢复 | reporter started/stopped、WebSocket connected、policy updated、`recovered after N consecutive failures`、迁移完成 |
| `WARN` | 持续降级或需要人工处理的配置问题，服务仍在运行 | GPU 工具持续不可用、磁盘容量读不到、策略接口持续失败、ICMP 命令不可用 |
| `ERROR` | 丢数据、完整性或安全问题 | 积压结果被丢弃、上报队列超过容量上限 |
| `FATAL` | 启动期配置错误，打印后退出（固定写 `ERROR` 并 `exit 1`） | 非法 server URL、缺少 token、非法 mode |

`DEBUG`/`INFO` 写 stdout，`WARN`/`ERROR` 写 stderr，因此默认 `info` 时 stderr 只包含真正的问题。

## 配置

- 命令行：`--log-level debug|info|warn|error`，默认 `info`。
- 环境变量：`CF_MONITOR_LOG_LEVEL`，仅在未显式传 `--log-level` 时生效。
- 安装脚本：`--log-level`（Unix）/ `-LogLevel`（Windows）写入服务环境。
- 取值大小写不敏感，`warn`/`warning` 均可；非法值会作为配置错误退出。

## 输出位置

| 部署方式 | 位置 |
|---|---|
| systemd | journald：`journalctl -u <service> -f` |
| OpenRC (Alpine) | `/var/log/<service>.log` |
| launchd (macOS) | `/var/log/<service>.log` |
| 用户态（无 init） | `~/.local/state/cf-vps-monitor/<id>/agent.log` |
| Windows | `<安装目录>\state\agent.log`，runner 异常另见 `state\runner.log` |
| 前台/容器 | 直接 stdout/stderr |

Agent 不内置日志轮转，长期运行依赖 journald 或外部轮转。

## 组件前缀

消息以 `[组件]` 开头，便于按子系统过滤：

| 前缀 | 覆盖范围 |
|---|---|
| `[config]` | 启动配置、参数/环境变量、接口与挂载筛选、致命配置错误 |
| `[transport]` | HTTP/WebSocket 连接、策略获取、上报投递、ACK 与消息处理 |
| `[probe]` | ICMP/TCP 探测执行、解析、调度滞后 |
| `[gpu]` | GPU 检测与字段可用性 |
| `[disk]` | 磁盘容量采集 |
| `[capacity]` | 宿主负载可信度、上报队列/重试队列容量 |
| `[migration]` | 旧版流量状态导入与清理 |

例如只看传输问题：

```bash
journalctl -u cf-vps-monitor -f | grep '\[transport\]'
```

## 节流

同一个 key 的告警每 5 分钟最多一条（`logWarnThrottled` / `logErrorThrottled`）。高频、可自愈的失败不应每个采样周期都写一行。被当前日志级别过滤的调用不会占用节流窗口，因此先降到 `warn` 级别再排查时仍能看到第一条。

## 连续失败升级与恢复

可自动重试的操作（HTTP 上报、HTTP 策略、WebSocket 连接、`nvidia-smi`/`rocm-smi` 查询）使用 `logFailure` / `logRecovered`：

1. 前 2 次连续失败：`DEBUG`，每次记录失败原因。
2. 第 3 次跨过阈值：立即打一条 `WARN`（边沿触发），并打开该 key 的节流窗口。
3. 之后持续失败：按 5 分钟节流写 `WARN`。
4. 成功一次：清除计数；如果之前已经升级到 `WARN`，写一条 `INFO ... recovered after N consecutive failures`，否则只写 `DEBUG`。

这样一次网络抖动不会污染 stderr，而持续故障仍然可见，恢复时间点也有记录。

## 不记录原始载荷

WebSocket 消息解析失败时只记录字节数，不打印原始 JSON；上报失败只记录错误，不打印请求体。避免敏感字段进入日志，也避免日志注入。

## 测试

日志行为由 `agent/logging_test.go` 覆盖：级别过滤与 stdout/stderr 路由、按 key 节流、失败升级、恢复日志、以及“被过滤的级别不消耗节流窗口”。
