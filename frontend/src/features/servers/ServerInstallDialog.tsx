import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { ChevronDown, ChevronRight, Copy, Info, KeyRound, RotateCcw, Save, Terminal } from 'lucide-react';
import { useApi } from '../../contexts/AuthContext';
import { useLiveData } from '../../contexts/LiveDataContext';
import { monitorNumericId } from '../../utils/monitorNodes';
import type { ClientInfo } from '../../types';
import {
  buildAgentInstallCommand,
  buildAgentUninstallCommand,
  loadSavedInstallDefaults,
  normalizeServerUrl,
  resetInstallDefaults,
  saveInstallDefaults,
  type AgentInstallOptions,
  type AgentInstallPlatform,
} from '../../utils/agentInstallCommand';
import { Badge, Button, Dialog, Segmented, Switch } from '../../components/ui/minimal';

function HintIcon({ text }: { text: string }) {
  return (
    <span
      title={text}
      aria-label={text}
      style={{ display: 'inline-flex', alignItems: 'center', opacity: 0.55, cursor: 'help' }}
    >
      <Info size={13} />
    </span>
  );
}

export function ServerInstallDialog({
  client,
  open,
  onOpenChange,
}: {
  client: ClientInfo | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const apiFetch = useApi();
  const { liveData } = useLiveData();
  const [platform, setPlatform] = useState<AgentInstallPlatform>('unix');
  const [scriptDomain, setScriptDomain] = useState('');
  const [generating, setGenerating] = useState(false);
  const [localEnrollment, setLocalEnrollment] = useState<string | undefined>(undefined);
  const [options, setOptions] = useState<AgentInstallOptions>(() => loadSavedInstallDefaults());
  const [paramsOpen, setParamsOpen] = useState(false);
  const [accessStatus, setAccessStatus] = useState<'pending' | 'online'>('pending');
  const [sawOffline, setSawOffline] = useState(false);
  const clientUuid = client?.uuid;
  const liveKey = clientUuid ? String(monitorNumericId(clientUuid)) : '';
  const isOnlineNow = Boolean(liveKey && liveData?.online.includes(liveKey));
  const isOnlineRef = useRef(isOnlineNow);
  isOnlineRef.current = isOnlineNow;

  useEffect(() => {
    if (!open || !clientUuid) return;
    let cancelled = false;
    setLocalEnrollment(undefined);
    setAccessStatus('pending');
    setSawOffline(!isOnlineRef.current);
    setOptions(loadSavedInstallDefaults());
    setParamsOpen(false);
    setGenerating(true);
    apiFetch<Record<string, string>>('/admin/settings?scope=site')
      .then((res) => {
        if (!cancelled) setScriptDomain(res?.script_domain || '');
      })
      .catch(() => {});
    apiFetch<{ enrollment: string }>(`/admin/clients/${clientUuid}/enrollment`, {
      method: 'POST',
    })
      .then((res) => {
        if (!cancelled) setLocalEnrollment(res.enrollment);
      })
      .catch((error) => {
        if (!cancelled) {
          toast.error(error instanceof Error ? error.message : '生成安装码失败');
        }
      })
      .finally(() => {
        if (!cancelled) setGenerating(false);
      });
    return () => {
      cancelled = true;
    };
  }, [apiFetch, open, clientUuid]);

  const updateOption = <K extends keyof AgentInstallOptions>(key: K, value: AgentInstallOptions[K]) => {
    setOptions(prev => ({ ...prev, [key]: value }));
  };

  const installCommand = useMemo(() => {
    if (!client) return '';
    const serverUrl = normalizeServerUrl(scriptDomain, window.location.origin);
    return buildAgentInstallCommand({
      platform,
      serverUrl,
      enrollment: localEnrollment,
      options,
      instanceId: client.uuid,
      nodeName: client.name,
    });
  }, [client, scriptDomain, platform, localEnrollment, options]);

  useEffect(() => {
    if (!open || !clientUuid || !localEnrollment || accessStatus === 'online') return;
    if (!isOnlineNow && !sawOffline) {
      setSawOffline(true);
      return;
    }
    if (isOnlineNow && sawOffline) {
      setAccessStatus('online');
      toast.success(`${client?.name || clientUuid} 已上线`);
    }
  }, [open, clientUuid, client?.name, localEnrollment, accessStatus, isOnlineNow, sawOffline]);

  const handleGenerateEnrollment = useCallback(async () => {
    if (!clientUuid) return;
    setGenerating(true);
    setAccessStatus('pending');
    setSawOffline(!isOnlineRef.current);
    try {
      const res = await apiFetch<{ enrollment: string }>(`/admin/clients/${clientUuid}/enrollment`, {
        method: 'POST',
      });
      setLocalEnrollment(res.enrollment);
      toast.success('已重新生成一次性安装码（10 分钟内有效）');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '生成失败');
    } finally {
      setGenerating(false);
    }
  }, [apiFetch, clientUuid]);

  const handleSaveDefaults = () => {
    try {
      saveInstallDefaults(options);
      toast.success('已保存为默认安装参数（本地浏览器）');
    } catch {
      toast.error('保存失败');
    }
  };

  const handleResetDefaults = () => {
    setOptions(resetInstallDefaults());
    toast.success('已恢复默认安装参数');
  };

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(installCommand);
      toast.success('安装命令已复制到剪贴板');
    } catch {
      toast.error('复制失败，请手动选中复制');
    }
  }, [installCommand]);

  const handleCopyUninstall = useCallback(async () => {
    if (!client) return;
    const command = buildAgentUninstallCommand({
      platform,
      instanceId: client.uuid,
      releaseTag: options.releaseTag,
      scriptRef: options.scriptRef,
    });
    try {
      await navigator.clipboard.writeText(command);
      toast.success(`卸载 Agent 命令已复制到剪贴板（${platform === 'windows' ? 'Windows' : 'Linux / macOS'}）`);
    } catch {
      toast.error('复制失败，请手动重试');
    }
  }, [client, platform, options.releaseTag, options.scriptRef]);

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={client ? (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <span>安装 · {client.name || client.uuid}</span>
          <Badge variant={accessStatus === 'online' ? 'success' : 'warning'}>
            {accessStatus === 'online' ? '已上线' : '待接入'}
          </Badge>
        </span>
      ) : '安装'}
      size="lg"
    >
      {client && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
            <Segmented<AgentInstallPlatform>
              value={platform}
              onChange={setPlatform}
              options={[
                { value: 'unix', label: 'Linux / macOS' },
                { value: 'windows', label: 'Windows' },
              ]}
            />
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Button variant="outline" size="sm" onClick={() => void handleGenerateEnrollment()} disabled={generating}>
                <KeyRound size={13} /> {generating ? '生成中…' : '重新生成'}
              </Button>
              <Button size="sm" onClick={() => void handleCopy()}>
                <Copy size={13} /> 复制命令
              </Button>
            </div>
          </div>

          <pre className="sa-code-block">
            {installCommand}
          </pre>

          <div style={{ borderTop: '1px solid var(--sa-border, #e2e8f0)', paddingTop: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <button
                type="button"
                onClick={() => setParamsOpen(v => !v)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  background: 'none',
                  border: 'none',
                  padding: 0,
                  cursor: 'pointer',
                  fontSize: 13,
                  fontWeight: 600,
                  color: 'inherit',
                }}
              >
                {paramsOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                <span>安装参数</span>
              </button>
              <Button variant="outline" size="sm" onClick={() => void handleCopyUninstall()}>
                <Terminal size={13} /> 卸载 Agent
              </Button>
            </div>

            {paramsOpen && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 12 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                  <span className="sa-muted sa-install-hint" style={{ fontSize: 12 }}>
                    引导参数（上报与 Ping 间隔由「运行策略」下发，悬停 <code style={{ fontSize: 11 }}>ⓘ</code> 查看说明）
                  </span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <Button variant="outline" size="sm" onClick={handleResetDefaults}>
                      <RotateCcw size={12} /> 恢复默认
                    </Button>
                    <Button variant="outline" size="sm" onClick={handleSaveDefaults}>
                      <Save size={12} /> 保存为默认
                    </Button>
                  </div>
                </div>

                <div className="sa-dialog-grid-2">
                  <div className="sa-dialog-cell">
                    <div className="sa-dialog-cell-label sa-install-cell-label">
                      <span>连接传输模式</span>
                      <HintIcon text="默认 WebSocket 长连接；受限网络可切换 HTTP 轮询。" />
                    </div>
                    <select
                      className="sa-input sa-select"
                      aria-label="连接传输模式"
                      value={options.reportMode}
                      onChange={(e) => updateOption('reportMode', e.target.value as 'websocket' | 'http')}
                    >
                      <option value="websocket">WebSocket (默认)</option>
                      <option value="http">HTTP 轮询</option>
                    </select>
                  </div>

                  <div className="sa-dialog-cell">
                    <div className="sa-dialog-cell-label sa-install-cell-label">
                      <span>Unix 安装模式</span>
                      <HintIcon text="auto 自动判断 root 与非 root 用户服务。" />
                    </div>
                    <select
                      className="sa-input sa-select"
                      aria-label="Unix 安装模式"
                      value={options.installMode}
                      onChange={(e) => updateOption('installMode', e.target.value as 'auto' | 'system' | 'user')}
                    >
                      <option value="auto">auto (自动)</option>
                      <option value="system">system (系统级)</option>
                      <option value="user">user (用户级)</option>
                    </select>
                  </div>
                </div>

                <div className="sa-dialog-grid-3">
                  <div className="sa-dialog-cell">
                    <div className="sa-dialog-cell-label sa-install-cell-label">
                      <span>运行时 HTTP 代理</span>
                      <HintIcon text="Agent 自身连接面板时使用的代理地址。" />
                    </div>
                    <input
                      type="text"
                      className="sa-input"
                      value={options.downloadProxy}
                      onChange={(e) => updateOption('downloadProxy', e.target.value)}
                      placeholder="http://127.0.0.1:7890"
                    />
                  </div>

                  <div className="sa-dialog-cell">
                    <div className="sa-dialog-cell-label sa-install-cell-label">
                      <span>安装目录</span>
                      <HintIcon text="留空使用脚本默认目录。" />
                    </div>
                    <input
                      type="text"
                      className="sa-input"
                      value={options.dir}
                      onChange={(e) => updateOption('dir', e.target.value)}
                      placeholder="/opt/cf-vps-monitor-agent"
                    />
                  </div>

                  <div className="sa-dialog-cell">
                    <div className="sa-dialog-cell-label sa-install-cell-label">
                      <span>服务名称</span>
                      <HintIcon text="systemd / Windows 服务名。" />
                    </div>
                    <input
                      type="text"
                      className="sa-input"
                      value={options.serviceName}
                      onChange={(e) => updateOption('serviceName', e.target.value)}
                      placeholder="cf-vps-monitor-agent"
                    />
                  </div>
                </div>

                <div className="sa-dialog-grid-2">
                  <div className="sa-dialog-cell">
                    <div className="sa-dialog-cell-label sa-install-cell-label">
                      <span>挂载点白名单</span>
                      <HintIcon text="逗号分隔需要采集的挂载点路径 (--mount-include)。" />
                    </div>
                    <input
                      type="text"
                      className="sa-input"
                      value={options.mountInclude}
                      onChange={(e) => updateOption('mountInclude', e.target.value)}
                    />
                  </div>

                  <div className="sa-dialog-cell">
                    <div className="sa-dialog-cell-label sa-install-cell-label">
                      <span>挂载点黑名单</span>
                      <HintIcon text="逗号分隔需要排除的挂载点路径 (--mount-exclude)。" />
                    </div>
                    <input
                      type="text"
                      className="sa-input"
                      value={options.mountExclude}
                      onChange={(e) => updateOption('mountExclude', e.target.value)}
                    />
                  </div>

                  <div className="sa-dialog-cell">
                    <div className="sa-dialog-cell-label sa-install-cell-label">
                      <span>网卡白名单</span>
                      <HintIcon text="逗号分隔需要统计流量的网卡名称 (--nic-include)。" />
                    </div>
                    <input
                      type="text"
                      className="sa-input"
                      value={options.nicInclude}
                      onChange={(e) => updateOption('nicInclude', e.target.value)}
                    />
                  </div>

                  <div className="sa-dialog-cell">
                    <div className="sa-dialog-cell-label sa-install-cell-label">
                      <span>网卡黑名单</span>
                      <HintIcon text="逗号分隔需要排除的网卡名称 (--nic-exclude)。" />
                    </div>
                    <input
                      type="text"
                      className="sa-input"
                      value={options.nicExclude}
                      onChange={(e) => updateOption('nicExclude', e.target.value)}
                    />
                  </div>

                  <div className="sa-dialog-cell-switch sa-dialog-span">
                    <div className="sa-dialog-cell-label sa-install-cell-label">
                      <span>启用 GPU 探测</span>
                      <HintIcon text="开启后调用 nvidia-smi / rocm-smi 采集 GPU (--enable-gpu)。" />
                    </div>
                    <Switch
                      checked={options.enableGpu}
                      onCheckedChange={(checked) => updateOption('enableGpu', checked)}
                    />
                  </div>

                  <div className="sa-dialog-cell sa-dialog-span">
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
                        <div className="sa-dialog-cell-label sa-install-cell-label">
                          <span>允许宿主机负载</span>
                          <HintIcon text="关闭后追加 --no-host-load，避免容器透传宿主机负载。" />
                        </div>
                        <Switch
                          checked={options.allowHostLoad}
                          onCheckedChange={(checked) => updateOption('allowHostLoad', checked)}
                        />
                      </div>

                      {options.allowHostLoad && (
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flex: '1 1 220px', justifyContent: 'flex-end' }}>
                          <div className="sa-dialog-cell-label sa-install-cell-label" style={{ whiteSpace: 'nowrap' }}>
                            <span>宿主机 CPU 核数折算</span>
                            <HintIcon text="配合宿主机负载按核数折算，留空不折算。" />
                          </div>
                          <input
                            type="text"
                            className="sa-input"
                            style={{ width: 120 }}
                            value={options.hostCpuCores}
                            onChange={(e) => updateOption('hostCpuCores', e.target.value)}
                            placeholder="留空"
                          />
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </Dialog>
  );
}
