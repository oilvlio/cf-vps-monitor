# Agent 安装、更新与卸载

登录后台，在“服务器”添加或选择节点，打开安装命令，选择 Unix 自动检测或 Windows，复制到被监控 VPS 的终端执行。Windows 使用管理员 PowerShell。每个命令带独立 `instance-id`，同机可运行多个实例，各有服务名和安装目录。

## 支持的安装方式

| 系统                          | 预编译架构           | 系统安装                      | 普通用户安装 |
| ----------------------------- | -------------------- | ----------------------------- | ------------ |
| Debian/Ubuntu、RHEL 等 Linux  | amd64、arm64         | 活动 systemd                  | 支持         |
| Alpine/Gentoo 等 OpenRC Linux | amd64、arm64         | 活动 OpenRC                   | 支持         |
| macOS                         | Intel、Apple Silicon | LaunchDaemon                  | 支持         |
| FreeBSD                       | amd64                | 使用用户模式                  | 支持         |
| Windows                       | x64                  | 管理员安装，LocalService 运行 | 不支持       |

该表说明安装路径与发行包范围，不代表每种系统和架构都经过实机验证。Unix 安装器自动判断系统、root/非 root 与服务管理器；Linux 没有运行 systemd 或 OpenRC 时自动使用用户模式，也可加 `--install-mode user`。

普通用户或 Serv00 等共享主机使用用户目录和 `nohup`。允许时添加 `crontab @reboot`；否则会提示未配置开机自启。`nohup` 不提供崩溃重启，共享主机还需允许常驻进程。OpenRC 系统服务的自定义路径必须允许服务账户进入，安装器不会放宽既有私有父目录权限。

## 下载失败或更新

下载返回 404 时，先确认自己的 Fork 已在 **Actions → Agent Release** 成功生成 Release。构建时自动识别 Fork 仓库；直接运行源码安装器时，Unix 可用 `--repository owner/repo`、Windows 可用 `-Repository owner/repo` 指定来源。版本来源见[部署说明](deployment.md)。

更新时为原节点重新生成安装命令，在同一 VPS 上执行；Token 轮换后也需更新安装配置。进程和日志排查见 [Agent 日志](agent-logging.md)。

## 权限和指标

ICMP 与部分硬件指标取决于系统权限。温度仅支持 Linux 上可识别的 CPU/SoC 传感器，多个读数取最高值；没有传感器、读取失败或其他系统显示“不可用”。GPU 温度独立显示，GPU 探测需使用 `--enable-gpu`。

容器可用 `--allow-host-load`（默认开启）、`--no-host-load` 和 `--host-cpu-cores` 控制宿主负载显示；磁盘按文件系统 `statfs` 上报。

## 卸载

Unix 卸载单个实例（将仓库替换为自己的 Fork，实例 ID 取自安装命令）：

```bash
wget -qO- 'https://raw.githubusercontent.com/你的用户名/cf-vps-monitor/refs/heads/main/agent/install.sh' | sh -s -- --uninstall -i 实例ID
```

Windows 使用下载的安装脚本：

```powershell
.\install-windows.ps1 -Uninstall -i '实例ID'
```

`--uninstall-all --yes`（Windows 为 `-UninstallAll -Yes`）会清理本机全部 Agent 实例。
