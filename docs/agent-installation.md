# Agent 详情

安装和卸载命令见 [README](../README.md#安装-agent)。本文补充系统支持、权限和日志。

## 支持的系统

| 系统                          | 预编译架构           | 系统安装                      | 普通用户安装 |
| ----------------------------- | -------------------- | ----------------------------- | ------------ |
| Debian/Ubuntu、RHEL 等 Linux  | amd64、arm64         | 活动 systemd                  | 支持         |
| Alpine/Gentoo 等 OpenRC Linux | amd64、arm64         | 活动 OpenRC                   | 支持         |
| macOS                         | Intel、Apple Silicon | LaunchDaemon                  | 支持         |
| FreeBSD                       | amd64                | 使用用户模式                  | 支持         |
| Windows                       | x64                  | 管理员安装，LocalService 运行 | 不支持       |

此表说明安装路径和发行包范围，不代表每种组合都经过实机验证。

Linux 没有运行 systemd 或 OpenRC 时，安装器自动用用户模式。也可手动加 `--install-mode user`。

用户模式（含 Serv00 等共享主机）使用用户目录和 `nohup`：

- 系统允许时写入 `crontab @reboot`，否则不会开机自启。
- `nohup` 不会在崩溃后重启。共享主机还需允许常驻进程。
- OpenRC 的自定义安装路径，要让服务账户能够进入。安装器不会放宽已有的私有目录权限。

## 权限与指标

- ICMP 和部分硬件指标取决于系统权限。
- 温度仅支持 Linux 上可识别的 CPU/SoC 传感器，多个读数取最高值。没有传感器或读取失败时显示“不可用”。
- GPU 探测默认关闭，加 `--enable-gpu` 启用。GPU 温度单独显示。
- 容器里的宿主负载：`--allow-host-load`（默认）、`--no-host-load`、`--host-cpu-cores`。
- 磁盘按文件系统容量上报。

## 更新

为原节点重新生成安装命令，在原 VPS 上执行。Token 轮换后也要这样做。

下载报 404 时，先确认 Fork 的 **Actions → Agent Release** 已成功。直接运行源码安装器时，用 `--repository owner/repo` 指定来源（Windows 为 `-Repository owner/repo`）。

## 日志

- 级别：`--log-level debug|info|warn|error`，默认 `info`。也可用环境变量 `CF_MONITOR_LOG_LEVEL`。安装脚本同样支持 `--log-level`（Windows 为 `-LogLevel`）。
- 默认 `info` 只记录启动、停止、连接状态和恢复。`warn` 和 `error` 才表示需要处理。
- 同一类失败连续 3 次才升级为 `warn`，之后最多每 5 分钟一条。恢复时记一条 `info`。
- 日志不记录请求内容。
- Agent 不做日志轮转，长期运行请依赖 journald 或外部工具。

| 部署方式         | 日志位置                                            |
| ---------------- | --------------------------------------------------- |
| systemd          | `journalctl -u <服务名> -f`                         |
| OpenRC / launchd | `/var/log/<服务名>.log`                             |
| 用户模式         | `~/.local/state/cf-vps-monitor/<实例ID>/agent.log`  |
| Windows          | `<安装目录>\state\agent.log`，异常另见 `runner.log` |
| 前台 / 容器      | 直接输出到 stdout / stderr                          |
