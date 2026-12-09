import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  DndContext,
  DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  SortableContext,
  verticalListSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  Badge as SaBadge,
  Button as SaButton,
  Card as SaCard,
  Checkbox as SaCheckbox,
  ConfirmDialog,
  Dialog as MinimalDialog,
  FormInput,
  FormSection,
  FormSelect,
  FormSwitch,
  Segmented,
  StatGrid,
} from '../../components/ui/minimal';
import {
  Plus, Pencil, Trash2, Copy, Search,
  Grip, RefreshCw, Download, EyeOff, Server, Wifi, Layers, KeyRound
} from 'lucide-react';
import { toast } from 'sonner';
import Loading from '../../components/Loading';
import { useApi } from '../../contexts/AuthContext';
import { useLiveData } from '../../contexts/LiveDataContext';
import Flag from '../../components/Flag';
import PriceTags from '../../components/PriceTags';
import { BillingCycleSelect, CurrencySymbols, ExpiryDateInput } from '../../components/admin/BillingControls';
import { TrafficLimitEditor } from '../../components/admin/TrafficLimitEditor';
import { formatBytes } from '../../utils/format';
import { isValidDisplayPrice, toDateInputValue } from '../../utils/billing';
import {
  createTrafficLimitFormValue,
  serializeTrafficLimitFormValue,
  TrafficLimitFormValue,
} from '../../utils/traffic';
import { ClientInfo, LiveDataMap } from '../../types';
import {
  AgentInstallOptions,
  AgentLogLevel,
  AgentInstallPlatform,
  buildAgentInstallCommand,
  buildAgentUninstallAllCommand,
  defaultAgentInstallOptions,
  normalizeServerUrl,
} from '../../utils/agentInstallCommand';
import {
  AdminSortKey,
  getNodeGroups,
  NodeStatusFilter,
  normalizeLiveData,
  sortAdminNodes,
} from '../../utils/monitorView';
import { fetchPublicSettings } from '../../utils/publicSettings';
import { notifyPublicDataUpdated, subscribePublicDataUpdated } from '../../utils/publicDataEvents';
import type { PublicDataUpdateDetail } from '../../utils/publicDataEvents';
import { moveAdminNodeInVisibleOrder } from '../../utils/adminNodeOrder';

interface AdminClient extends ClientInfo {
  token?: string;
  token_last_used_at?: string | null;
  token_last_used_ip?: string;
  token_rotated_at?: string | null;
  remark: string;
  public_remark: string;
  version: string;
  virtualization: string;
  kernel_version: string;
  cpu_name: string;
  gpu_name: string;
  created_at: string;
  updated_at: string;
  auto_renewal: boolean;
  traffic_limit_type: string;
  traffic_reset_day?: number;
}

type CommandClient = Partial<AdminClient> & Pick<AdminClient, 'uuid' | 'name'> & { token?: string };

function optimisticAdminClient(created: CommandClient): AdminClient {
  const now = new Date().toISOString();
  const { uuid, name, token, ...rest } = created;
  return {
    uuid,
    name,
    cpu_name: '',
    cpu_cores: 0,
    os: '',
    arch: '',
    region: '',
    mem_total: 0,
    swap_total: 0,
    disk_total: 0,
    group: '',
    tags: '',
    hidden: false,
    price: 0,
    billing_cycle: 0,
    currency: '$',
    expired_at: '',
    traffic_limit: 0,
    // 新增节点默认按「总计」统计流量，与 parseTrafficLimitType 的兜底值保持一致
    traffic_limit_type: 'sum',
    sort_order: 0,
    token,
    token_last_used_at: null,
    token_last_used_ip: '',
    token_rotated_at: null,
    remark: '',
    public_remark: '',
    version: '',
    virtualization: '',
    kernel_version: '',
    gpu_name: '',
    created_at: now,
    updated_at: now,
    auto_renewal: false,
    ...rest,
  };
}

function applyAdminClientUpdate(current: AdminClient[], detail?: PublicDataUpdateDetail): AdminClient[] {
  const clientDelta = detail?.clients;
  if (!clientDelta) return current;
  const remove = new Set(clientDelta.remove || []);
  const upserts = (clientDelta.upsert || [])
    .filter((client): client is Partial<AdminClient> & { uuid: string } =>
      Boolean(client && typeof client === 'object' && typeof (client as { uuid?: unknown }).uuid === 'string'),
    );
  const byUuid = new Map(
    current
      .filter((client) => !remove.has(client.uuid))
      .map((client) => [client.uuid, client]),
  );
  for (const client of upserts) {
    const existing = byUuid.get(client.uuid);
    if (existing) byUuid.set(client.uuid, { ...existing, ...client });
    else byUuid.set(client.uuid, {
      ...optimisticAdminClient({ uuid: client.uuid, name: client.name || client.uuid }),
      ...client,
    });
  }
  return [...byUuid.values()];
}

interface SortableRowProps {
  node: AdminClient;
  selected: boolean;
  onSelect: (uuid: string) => void;
  liveData: LiveDataMap;
  onDetail: (client: AdminClient) => void;
  onEdit: (client: AdminClient) => void;
  onDelete: (client: AdminClient) => void;
  onCmd: (client: CommandClient) => void;
  onRotateToken: (client: AdminClient) => void;
  dragDisabled?: boolean;
}

async function copyToClipboard(text: string, message = '已复制到剪贴板') {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(message);
  } catch {
    toast.error('复制失败，请手动复制');
  }
}

function CopyableIp({ value, muted }: { value: string; muted?: boolean }) {
  const family = value.includes(':') ? 'v6' : 'v4';
  return (
    <span className={`admin-ip-line admin-ip-${family}${muted ? ' is-muted' : ''}`}>
      <span title={value} className="admin-ip-value">{value}</span>
      <button
        type="button"
        aria-label="复制 IP"
        title="复制 IP"
        className="admin-ip-copy"
        onClick={() => copyToClipboard(value, 'IP 已复制')}
      >
        <Copy size={12} />
      </button>
    </span>
  );
}

function RowActionButton({
  label,
  color,
  onClick,
  children,
}: {
  label: string;
  color?: 'red';
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={`admin-icon-button admin-row-action${color === 'red' ? ' admin-row-action-danger' : ''}`}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function normalizeAgentVersion(version?: string) {
  const value = version?.trim();
  if (!value) return '';
  const semver = value.match(/v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?/i)?.[0];
  if (semver) return /^v/i.test(semver) ? semver : `v${semver}`;
  if (/^v/i.test(value) || !/^\d/.test(value)) return value;
  return `v${value}`;
}

function compactOsLabel(os?: string) {
  const value = os?.trim();
  if (!value) return '';

  const lower = value.toLowerCase();
  const distroMap: Array<[RegExp, string]> = [
    [/debian/, 'debian'],
    [/ubuntu/, 'ubuntu'],
    [/centos/, 'centos'],
    [/rocky/, 'rocky'],
    [/alma/, 'alma'],
    [/fedora/, 'fedora'],
    [/alpine/, 'alpine'],
    [/openwrt/, 'openwrt'],
    [/open\s*suse|opensuse/, 'opensuse'],
    [/freebsd/, 'freebsd'],
    [/windows/, 'windows'],
    [/arch/, 'arch'],
  ];
  const distro = distroMap.find(([pattern]) => pattern.test(lower))?.[1] || lower.split(/\s+/)[0];
  const versionMatch = lower.match(/\b\d{1,3}(?:\.\d{1,2})?\b/);

  return `${distro}${versionMatch?.[0] || ''}`;
}

function formatSystemVersion(node: AdminClient) {
  const os = compactOsLabel(node.os) || node.os?.trim() || '';
  const arch = node.arch?.trim();
  return [os, arch].filter(Boolean).join(' / ') || '-';
}

function formatDetailTime(value?: string | null) {
  return value ? new Date(value).toLocaleString('zh-CN') : '-';
}

function SortableNodeRow({ node, selected, onSelect, liveData, onDetail, onEdit, onDelete, onCmd, onRotateToken, dragDisabled }: SortableRowProps) {
  const isOnline = liveData.online.includes(node.uuid);
  const agentVersion = normalizeAgentVersion(node.version) || '-';
  const systemVersion = formatSystemVersion(node);
  const fullVersionTitle = [
    `客户端版本: ${node.version || '-'}`,
    `系统版本: ${[node.os, node.arch].filter(Boolean).join(' / ') || '-'}`,
  ].join('\n');
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: node.uuid,
    disabled: dragDisabled,
  });

  const rowStyle = {
    transform: CSS.Transform.toString(transform),
    transition,
    position: 'relative',
    zIndex: isDragging ? 2 : 0,
  } as React.CSSProperties;

  const className = [
    'sa-tr',
    'admin-node-card',
    selected ? 'is-selected' : '',
    isOnline ? 'is-online' : 'is-offline',
    isDragging ? 'is-dragging' : '',
  ].filter(Boolean).join(' ');

  return (
    <tr ref={setNodeRef} className={className} style={rowStyle}>
      <td className="sa-td-narrow">
        <button
          type="button"
          className="admin-row-drag-handle"
          aria-label={`拖拽排序 ${node.name || node.uuid}`}
          title={dragDisabled ? '切到手动排序后可拖拽' : '拖拽排序'}
          disabled={dragDisabled}
          {...attributes}
          {...listeners}
        >
          <Grip size={15} />
        </button>
      </td>
      <td className="sa-td-narrow">
        <SaCheckbox checked={selected} onCheckedChange={() => onSelect(node.uuid)} aria-label={`选择 ${node.name || node.uuid}`} />
      </td>
      <td className="sa-td-name">
        <div className="sa-name-cell">
          <button type="button" className="admin-node-card-title" onClick={() => onDetail(node)} title={node.name || '查看详情'}>
            <span className="admin-node-card-name-row">
              <span className="admin-node-card-flag"><Flag region={node.region} size={18} /></span>
              <span className="admin-node-name-text">{node.name || '未命名'}</span>
            </span>
          </button>
          <SaBadge variant="outline" title={node.region || '未知'}>{node.region || '未知'}</SaBadge>
          {Boolean(node.hidden) && <SaBadge variant="warning">完全隐藏</SaBadge>}
        </div>
      </td>
      <td>
        <span className={`admin-node-status-text${isOnline ? ' is-online' : ' is-offline'}`} title={isOnline ? '在线' : '离线'}>
          <span className="sa-status-dot" aria-hidden="true" />
          <span className="sa-status-label">{isOnline ? '在线' : '离线'}</span>
        </span>
      </td>
      <td className="sa-col-md">
        <div className="admin-node-ip-stack">
          {node.ipv4 && <CopyableIp value={node.ipv4} />}
          {node.ipv6 && <CopyableIp value={node.ipv6} muted />}
          {!node.ipv4 && !node.ipv6 && <span className="sa-muted">-</span>}
        </div>
      </td>
      <td className="sa-col-md"><span className="admin-node-group-text" title={node.group}>{node.group || '-'}</span></td>
      <td className="sa-col-lg"><span className="admin-node-version-text" title={fullVersionTitle}>{agentVersion}</span></td>
      <td className="sa-col-xl"><span className="admin-node-version-os" title={fullVersionTitle}>{systemVersion}</span></td>
      <td className="sa-col-lg">
        <PriceTags price={node.price} billing_cycle={node.billing_cycle} expired_at={node.expired_at} currency={node.currency} showTags={false} />
      </td>
      <td className="sa-td-actions">
        <span className="admin-row-actions">
          <RowActionButton label="编辑" onClick={() => onEdit(node)}><Pencil size={14} /></RowActionButton>
          <RowActionButton label="安装命令" onClick={() => onCmd(node)}><Download size={14} /></RowActionButton>
          <RowActionButton label="重置 Token" onClick={() => onRotateToken(node)}><KeyRound size={14} /></RowActionButton>
          <RowActionButton label="删除" color="red" onClick={() => onDelete(node)}><Trash2 size={14} /></RowActionButton>
        </span>
      </td>
    </tr>
  );
}

function GenerateCommandDialog({ client, open, onOpenChange }: { client: CommandClient; open: boolean; onOpenChange: (v: boolean) => void }) {
  const apiFetch = useApi();
  const [platform, setPlatform] = useState<AgentInstallPlatform>('unix');
  const [serverUrl, setServerUrl] = useState('');
  const [installOptions, setInstallOptions] = useState<AgentInstallOptions>(defaultAgentInstallOptions);
  const [agentToken, setAgentToken] = useState('');
  const [loadingToken, setLoadingToken] = useState(false);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  useEffect(() => {
    let cancelled = false;
    if (open) {
      setInstallOptions({ ...defaultAgentInstallOptions });
      setAgentToken('');
      fetchPublicSettings()
        .then(d => {
          if (!cancelled) setServerUrl(d.script_domain || window.location.origin);
        })
        .catch(() => {
          if (!cancelled) setServerUrl(window.location.origin);
        });
    }
    return () => { cancelled = true; };
  }, [client.uuid, open]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoadingToken(true);
    void (async () => {
      try {
        const result = await apiFetch('/admin/clients/' + client.uuid + '/enrollment', { method: 'POST' });
        if (cancelled) return;
        if (typeof result.enrollment === 'string' && result.enrollment) {
          setAgentToken(result.enrollment);
        } else {
          toast.error(result.error || '获取一次性注册码失败');
          onOpenChangeRef.current(false);
        }
      } catch (error) {
        if (!cancelled) {
          toast.error(error instanceof Error ? error.message : '获取一次性注册码失败');
          onOpenChangeRef.current(false);
        }
      } finally {
        if (!cancelled) setLoadingToken(false);
      }
    })();
    return () => { cancelled = true; };
  }, [apiFetch, client.uuid, open]);

  const setOption = <K extends keyof AgentInstallOptions>(key: K, value: AgentInstallOptions[K]) => {
    setInstallOptions(prev => ({ ...prev, [key]: value }));
  };

  const normalizedServerUrl = useMemo(() => {
    return normalizeServerUrl(serverUrl, window.location.origin);
  }, [serverUrl]);

  const cmd = buildAgentInstallCommand({
      platform,
      serverUrl: normalizedServerUrl,
      enrollment: agentToken,
      options: installOptions,
      instanceId: client.uuid,
      nodeName: client.name,
    });
  const uninstallAllCmd = buildAgentUninstallAllCommand({
      platform,
      serverUrl: normalizedServerUrl,
      ghproxy: installOptions.ghproxy,
      scriptRef: installOptions.scriptRef,
    });

  return (
    <MinimalDialog
      open={open}
      onOpenChange={onOpenChange}
      title="生成 CF VPS Monitor Agent 安装命令"
      description={`节点: ${client.name}。注册码 10 分钟内有效，仅可使用一次；升级复用本机凭据。`}
      size="xl"
      className="admin-command-dialog"
      footer={(
        <>
          <SaButton variant="outline" className="sa-modal-footer-start" onClick={() => copyToClipboard(uninstallAllCmd, '彻底卸载命令已复制')}>
            <Trash2 size={14} /> 彻底卸载
          </SaButton>
          <SaButton variant="outline" onClick={() => onOpenChange(false)}>关闭</SaButton>
          <SaButton onClick={() => copyToClipboard(cmd, '命令已复制')} disabled={loadingToken || !agentToken}><Copy size={14} /> 复制命令</SaButton>
        </>
      )}
    >
      <Segmented
        label="目标系统"
        value={platform}
        onChange={(value) => setPlatform(value as AgentInstallPlatform)}
        options={[{ value: 'unix', label: 'Unix 自动检测' }, { value: 'windows', label: 'Windows' }]}
      />

      <pre className="sa-code-block sa-pre admin-command-code" aria-label="安装命令">{loadingToken ? '正在获取一次性注册码...' : cmd}</pre>

      <div className="sa-form-grid">
        <div className="sa-form-span">
          <FormInput label="连接地址" value={serverUrl} onChange={setServerUrl} placeholder={window.location.origin} />
        </div>
        <FormSection title="安装选项" />
        <FormSelect
          label="安装模式"
          value={installOptions.installMode}
          onChange={(v) => setOption('installMode', v as AgentInstallOptions['installMode'])}
          options={[{ value: 'auto', label: '自动选择' }, { value: 'system', label: '系统服务' }, { value: 'user', label: '用户模式' }]}
        />
        <FormSelect
          label="上报通道"
          value={installOptions.reportMode}
          onChange={(v) => setOption('reportMode', v as AgentInstallOptions['reportMode'])}
          options={[{ value: 'websocket', label: 'WebSocket（失败自动降级 HTTP）' }, { value: 'http', label: 'HTTP（仅 HTTP）' }]}
        />
        <FormInput label="GitHub 代理" value={installOptions.ghproxy} onChange={(v) => setOption('ghproxy', v)} placeholder="为空则不使用代理" />
        <FormInput label="下载代理" value={installOptions.downloadProxy} onChange={(v) => setOption('downloadProxy', v)} placeholder="例如 http://127.0.0.1:10808" />
        <FormInput label="安装目录" value={installOptions.dir} onChange={(v) => setOption('dir', v)} placeholder={platform === 'windows' ? 'C:\\Program Files\\CF VPS Monitor' : '自动选择系统目录或用户目录'} />
        <FormInput label="服务名称" value={installOptions.serviceName} onChange={(v) => setOption('serviceName', v)} placeholder={platform === 'windows' ? 'CFVpsMonitorAgent' : 'cf-vps-monitor-agent'} />
        <FormInput label="Release Tag" value={installOptions.releaseTag || ''} onChange={(v) => setOption('releaseTag', v)} placeholder="为空则使用最新发布版" />
        <FormInput label="二进制下载地址" value={installOptions.binaryUrl || ''} onChange={(v) => setOption('binaryUrl', v)} placeholder="为空则自动下载预编译二进制" />
        <FormInput label="SHA256SUMS 地址" value={installOptions.checksumUrl || ''} onChange={(v) => setOption('checksumUrl', v)} placeholder="自定义二进制地址必须填写" />
        <FormInput label="上报间隔 (秒)" value={installOptions.reportInterval} onChange={(v) => setOption('reportInterval', v)} type="number" min={1} step={1} placeholder="默认 3（写入配置文件，仍受后台策略动态调整）" />
        <FormInput label="Ping 间隔 (秒)" value={installOptions.pingInterval} onChange={(v) => setOption('pingInterval', v)} type="number" min={1} step={1} placeholder="默认 120（写入配置文件，仍受后台策略动态调整）" />
        <FormInput label="重连间隔 (秒)" value={installOptions.reconnectInterval} onChange={(v) => setOption('reconnectInterval', v)} type="number" min={1} step={1} placeholder="默认 5" />
        <FormInput label="公网 IPv4 探测 URL" value={installOptions.publicIpv4Urls} onChange={(v) => setOption('publicIpv4Urls', v)} placeholder="逗号分隔，默认 https://api.ipify.org,https://ipv4.icanhazip.com" />
        <FormInput label="公网 IPv6 探测 URL" value={installOptions.publicIpv6Urls} onChange={(v) => setOption('publicIpv6Urls', v)} placeholder="逗号分隔，默认 https://api6.ipify.org,https://ipv6.icanhazip.com" />
        <FormInput label="磁盘包含" value={installOptions.mountInclude} onChange={(v) => setOption('mountInclude', v)} placeholder="例如 /,/data,/dev/sd*" />
        <FormInput label="磁盘排除" value={installOptions.mountExclude} onChange={(v) => setOption('mountExclude', v)} placeholder="例如 /boot,tmpfs,/run" />
        <FormInput label="网卡包含" value={installOptions.nicInclude} onChange={(v) => setOption('nicInclude', v)} placeholder="例如 eth*,ens*" />
        <FormInput label="网卡排除" value={installOptions.nicExclude} onChange={(v) => setOption('nicExclude', v)} placeholder="例如 lo,docker*,veth*" />
        <FormSelect
          label="GPU 采集"
          value={installOptions.enableGpu ? 'on' : 'off'}
          onChange={(v) => setOption('enableGpu', v === 'on')}
          options={[{ value: 'off', label: '关闭（默认，不探测、不上报 GPU）' }, { value: 'on', label: '开启（探测 nvidia-smi / rocm-smi）' }]}
        />
        <FormSelect
          label="日志等级"
          value={installOptions.logLevel}
          onChange={(v) => setOption('logLevel', v as AgentLogLevel)}
          options={[
            { value: 'info', label: 'info（默认，仅记录启动、连接与异常）' },
            { value: 'debug', label: 'debug（含每次上报与 ack）' },
            { value: 'warn', label: 'warn' },
            { value: 'error', label: 'error' },
          ]}
        />
        {platform === 'unix' && (
          <>
            <FormSelect
              label="容器宿主机负载"
              value={installOptions.allowHostLoad ? 'on' : 'off'}
              onChange={(v) => setOption('allowHostLoad', v === 'on')}
              options={[{ value: 'on', label: '上报宿主机负载（默认）' }, { value: 'off', label: '不上报（LXC/Incus 等容器无法获得本机负载时留空）' }]}
            />
            {installOptions.allowHostLoad && (
              <FormInput label="宿主机核数" value={installOptions.hostCpuCores} onChange={(v) => setOption('hostCpuCores', v)} type="number" min={1} step={1} placeholder="按容器核数折算，使负载色点反映宿主机利用率" />
            )}
          </>
        )}
      </div>
    </MinimalDialog>
  );
}

function DetailDialog({ client, open, onOpenChange }: { client: AdminClient; open: boolean; onOpenChange: (v: boolean) => void }) {
  const fields: [string, string][] = [
    ['UUID', client.uuid], ['名称', client.name], ['IPv4', client.ipv4 || '-'], ['IPv6', client.ipv6 || '-'],
    ['操作系统', client.os || '-'], ['架构', client.arch || '-'], ['内核', client.kernel_version || '-'],
    ['虚拟化', client.virtualization || '-'], ['CPU', client.cpu_name || '-'], ['CPU核心', String(client.cpu_cores || '-')],
    ['GPU', client.gpu_name || '-'], ['总内存', formatBytes(client.mem_total)], ['总磁盘', formatBytes(client.disk_total)],
    ['总Swap', formatBytes(client.swap_total)], ['区域', client.region || '-'], ['分组', client.group || '-'],
    ['标签', client.tags || '-'], ['客户端版本', client.version || '-'],
    ['Token 最近使用', formatDetailTime(client.token_last_used_at)],
    ['Token 最近使用 IP', client.token_last_used_ip || '-'],
    ['Token 轮换时间', formatDetailTime(client.token_rotated_at)],
    ['创建时间', formatDetailTime(client.created_at)],
    ['更新时间', formatDetailTime(client.updated_at)],
  ];

  return (
    <MinimalDialog
      open={open}
      onOpenChange={onOpenChange}
      title="机器详细信息"
      description={client.name}
      size="lg"
      footer={<SaButton onClick={() => onOpenChange(false)}>完成</SaButton>}
    >
      <div className="sa-kv">
        {fields.map(([label, value]) => (
          <div key={label} className="sa-kv-row">
            <span className="sa-kv-label">{label}</span>
            <span className="sa-kv-value">
              {label === 'IPv4' && client.ipv4 ? (
                <CopyableIp value={client.ipv4} />
              ) : label === 'IPv6' && client.ipv6 ? (
                <CopyableIp value={client.ipv6} muted />
              ) : (
                value
              )}
            </span>
          </div>
        ))}
      </div>
    </MinimalDialog>
  );
}

function EditDialog({ client, open, onOpenChange, onSaved }: { client: AdminClient | null; open: boolean; onOpenChange: (v: boolean) => void; onSaved: (uuid: string, patch: Partial<AdminClient>, saved?: Partial<AdminClient> & { uuid: string }) => void }) {
  const apiFetch = useApi();
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<Record<string, unknown>>({});
  useEffect(() => {
    if (client) setForm({
      name: client.name || '', remark: client.remark || '', public_remark: client.public_remark || '',
      group: client.group || '', tags: client.tags || '',
      ipv4: client.ipv4 || '', ipv6: client.ipv6 || '', region: client.region || '',
      price: client.price ?? 0, currency: client.currency || '¥', billing_cycle: client.billing_cycle || 30,
      traffic_limit_form: createTrafficLimitFormValue(client.traffic_limit, client.traffic_limit_type),
      traffic_reset_day: client.traffic_reset_day || 1,
      expired_at: toDateInputValue(client.expired_at),
      hidden: client.hidden || false, auto_renewal: client.auto_renewal || false,
    });
  }, [client]);

  const update = (key: string, val: unknown) => setForm(prev => ({ ...prev, [key]: val }));

  const handleSave = async () => {
    if (!client) return;
    setSaving(true);
    try {
      const payload = { ...form } as Record<string, unknown>;
      const price = Number(payload.price ?? 0);
      if (!isValidDisplayPrice(price)) {
        toast.error('价格无效：0 不显示，-1 表示免费');
        return;
      }
      payload.price = price;
      const billingCycle = parseInt(String(payload.billing_cycle || 30), 10);
      payload.billing_cycle = Number.isFinite(billingCycle) ? billingCycle : 30;
      payload.currency = String(payload.currency || '¥');
      const trafficLimit = serializeTrafficLimitFormValue(payload.traffic_limit_form as TrafficLimitFormValue);
      payload.traffic_limit = trafficLimit.traffic_limit;
      payload.traffic_limit_type = trafficLimit.traffic_limit_type;
      delete payload.traffic_limit_form;
      const resetDay = parseInt(String(payload.traffic_reset_day ?? 1), 10);
      if (!Number.isFinite(resetDay) || resetDay < 1 || resetDay > 31) {
        toast.error('流量重置日必须是 1 到 31 之间的整数');
        return;
      }
      payload.traffic_reset_day = resetDay;
      if (payload.expired_at === '') payload.expired_at = null;
      for (const netKey of ['ipv4', 'ipv6', 'region'] as const) {
        const nextVal = String(payload[netKey] ?? '').trim();
        const prevVal = String(client[netKey] ?? '').trim();
        if (nextVal === prevVal) {
          delete payload[netKey];
        } else {
          payload[netKey] = nextVal;
        }
      }
      const result = await apiFetch('/admin/clients/' + client.uuid + '/edit', { method: 'POST', body: JSON.stringify(payload) });
      if (result.success || result.uuid) {
        const saved = result.client && typeof result.client === 'object' && typeof result.client.uuid === 'string'
          ? result.client as Partial<AdminClient> & { uuid: string }
          : undefined;
        toast.success('保存成功');
        onOpenChange(false);
        onSaved(client.uuid, payload as Partial<AdminClient>, saved);
      }
      else toast.error(result.error || '保存失败');
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <MinimalDialog
      open={open}
      onOpenChange={onOpenChange}
      title="编辑服务器"
      description={client?.name}
      size="lg"
      className="admin-node-edit-dialog"
      footer={(
        <>
          <SaButton variant="outline" onClick={() => onOpenChange(false)}>取消</SaButton>
          <SaButton onClick={handleSave} disabled={saving}>{saving ? '保存中...' : '保存'}</SaButton>
        </>
      )}
    >
      <div className="sa-form-grid">
        <div className="sa-form-span">
          <FormInput label="名称" value={String(form.name || '')} onChange={v => update('name', v)} />
        </div>
        <FormInput label="私有备注" value={String(form.remark || '')} onChange={v => update('remark', v)} textarea rows={2} />
        <FormInput label="公开备注" value={String(form.public_remark || '')} onChange={v => update('public_remark', v)} textarea rows={2} />
        <FormInput label="分组" value={String(form.group || '')} onChange={v => update('group', v)} />
        <FormInput label="标签 (分号分隔)" value={String(form.tags || '')} onChange={v => update('tags', v)} />

        <FormSection title="网络与地区" />
        <FormInput
          label="IPv4"
          value={String(form.ipv4 || '')}
          onChange={v => update('ipv4', v)}
          placeholder="留空由探针或服务端自动识别"
          hint="手动填写后将锁定该字段，不会被探针后续上报覆盖；清空保存即可恢复自动识别。"
        />
        <FormInput
          label="IPv6"
          value={String(form.ipv6 || '')}
          onChange={v => update('ipv6', v)}
          placeholder="留空由探针或服务端自动识别"
        />
        <div className="sa-form-span">
          <FormInput
            label="地区 (Region)"
            value={String(form.region || '')}
            onChange={v => update('region', v)}
            placeholder="例如 Singapore / Tokyo, JP（留空自动识别）"
            hint="经代理连接时可在此手动指定真实归属地；清空保存后恢复 GeoIP / 请求来源自动识别。"
          />
        </div>

        <FormSection title="计费信息" />
        <FormInput
          label="价格"
          value={String(form.price ?? 0)}
          onChange={v => update('price', v)}
          type="number"
          min="-1"
          step="0.01"
          hint="0 不显示，-1 表示免费"
        />
        <FormInput label="货币" value={String(form.currency || '¥')} onChange={v => update('currency', v)} />
        <div className="sa-form-span">
          <CurrencySymbols onPick={(symbol) => update('currency', symbol)} />
        </div>
        <BillingCycleSelect value={form.billing_cycle as number | string | undefined} onChange={v => update('billing_cycle', v)} />
        <ExpiryDateInput value={String(form.expired_at || '')} onChange={v => update('expired_at', v)} />
        <TrafficLimitEditor
          value={(form.traffic_limit_form as TrafficLimitFormValue) || createTrafficLimitFormValue(0, 'sum')}
          onChange={(value) => update('traffic_limit_form', value)}
        />
        <FormInput
          label="流量重置日"
          value={String(form.traffic_reset_day ?? 1)}
          onChange={v => update('traffic_reset_day', v)}
          type="number"
          min="1"
          max="31"
          step="1"
          tip="每月几号开始重新计算流量，保存后由服务端下发给探针，无需重装。探针按天记录流量增量，改这个值只会换一个统计窗口，当期流量不会清零（探针保留最近一年的逐日数据）。"
        />
        <div />

        <FormSection title="显示与续费" />
        <FormSwitch
          inline
          label="对游客完全隐藏"
          tip="「完全隐藏」后节点整体不出现在游客前台；价格信息会下发给主题，由主题决定是否展示。"
          checked={Boolean(form.hidden)}
          onCheckedChange={v => update('hidden', v)}
        />
        <FormSwitch inline label="自动续费" checked={Boolean(form.auto_renewal)} onCheckedChange={v => update('auto_renewal', v)} />
      </div>
    </MinimalDialog>
  );
}

function AddDialog({ open, onOpenChange, onSaved }: { open: boolean; onOpenChange: (v: boolean) => void; onSaved: (created?: CommandClient) => void }) {
  const apiFetch = useApi();
  const [name, setName] = useState('');
  const [loading, setLoading] = useState(false);

  const handleAdd = async () => {
    setLoading(true);
    try {
      const result = await apiFetch('/admin/clients/add', { method: 'POST', body: JSON.stringify({ name }) });
      if (result.success || result.uuid) {
        toast.success('添加成功');
        const apiClient = result.client && typeof result.client === 'object' && typeof result.client.uuid === 'string'
          ? result.client as Partial<AdminClient> & { uuid: string; name?: string }
          : null;
        const created = apiClient
          ? {
              ...apiClient,
              name: apiClient.name || name.trim() || '未命名服务器',
              token: typeof result.token === 'string' ? result.token : undefined,
            }
          : typeof result.uuid === 'string'
            ? { uuid: result.uuid, name: name.trim() || '未命名服务器', token: typeof result.token === 'string' ? result.token : undefined }
          : undefined;
        setName('');
        onOpenChange(false);
        onSaved(created);
      }
      else toast.error(result.error || '添加失败');
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : '添加失败');
    } finally {
      setLoading(false);
    }
  };

  return (
    <MinimalDialog
      open={open}
      onOpenChange={onOpenChange}
      title="添加服务器"
      size="sm"
      footer={(
        <>
          <SaButton variant="outline" onClick={() => onOpenChange(false)}>取消</SaButton>
          <SaButton onClick={handleAdd} disabled={loading}>{loading ? '创建中...' : '创建'}</SaButton>
        </>
      )}
    >
      <FormInput label="服务器名称" value={name} onChange={setName} placeholder="可选，创建后可修改" hint="创建后将生成 Token，用于 Agent 连接" />
    </MinimalDialog>
  );
}

type DashboardModal =
  | { type: 'add' }
  | { type: 'batchDelete' }
  | { type: 'edit'; client: AdminClient }
  | { type: 'delete'; client: AdminClient }
  | { type: 'rotate'; client: AdminClient }
  | { type: 'detail'; client: AdminClient }
  | { type: 'cmd'; client: CommandClient };

export default function AdminDashboard() {
  const apiFetch = useApi();
  const { liveData: rawLiveData, refresh: refreshLive } = useLiveData();
  const [clients, setClients] = useState<AdminClient[]>([]);
  const [clientsReady, setClientsReady] = useState(false);
  const [clientsError, setClientsError] = useState(false);
  const clientsMountedRef = useRef(false);
  const clientsReadRef = useRef(0);
  const clientOrderRef = useRef(0);
  const clientUpdatesRef = useRef<Array<(current: AdminClient[]) => AdminClient[]> | null>(null);
  const clientsPollTimerRef = useRef<number | null>(null);
  const clientsLastRefreshRef = useRef(0);
  const updateClients = useCallback((update: React.SetStateAction<AdminClient[]>) => {
    if (!clientsMountedRef.current) return;
    const apply = typeof update === 'function' ? update : () => update;
    clientUpdatesRef.current?.push(apply);
    setClients(apply);
  }, []);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [selectedGroup, setSelectedGroup] = useState('all');
  const [statusFilter, setStatusFilter] = useState<NodeStatusFilter>('all');
  const [sortKey, setSortKey] = useState<AdminSortKey>('manual');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [modal, setModal] = useState<DashboardModal | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const liveData: LiveDataMap = useMemo(() => normalizeLiveData(rawLiveData), [rawLiveData]);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  // 批量选择
  const [selectedNodes, setSelectedNodes] = useState<string[]>([]);

  const toggleSelect = (uuid: string) => {
    setSelectedNodes(prev => prev.includes(uuid) ? prev.filter(id => id !== uuid) : [...prev, uuid]);
  };

  const toggleSelectAll = () => {
    const filteredUuids = filtered.map(c => c.uuid);
    const filteredSet = new Set(filteredUuids);
    setSelectedNodes(prev => {
      const allVisibleSelected = filteredUuids.length > 0 && filteredUuids.every((uuid) => prev.includes(uuid));
      if (allVisibleSelected) return prev.filter((uuid) => !filteredSet.has(uuid));
      return Array.from(new Set([...prev, ...filteredUuids]));
    });
  };

  const batchHideNodes = async () => {
    try {
      const result = await apiFetch('/admin/clients/batch-hide', {
        method: 'POST',
        body: JSON.stringify({ uuids: selectedNodes }),
      });
      if (!result.success) throw new Error(result.error || '批量隐藏失败');
      toast.success(`已对游客完全隐藏 ${result.updated ?? selectedNodes.length} 个节点`);
      updateClients((prev) => prev.map((client) => selectedNodes.includes(client.uuid) ? { ...client, hidden: true } : client));
      setSelectedNodes([]);
      notifyPublicDataUpdated({
        clients: {
          upsert: clients.filter((client) => selectedNodes.includes(client.uuid)).map((client) => ({ ...client, hidden: true })),
          remove: selectedNodes,
        },
      });
    } catch (error) { toast.error(error instanceof Error ? error.message : '批量隐藏失败'); }
  };

  const handleConfirmModal = async () => {
    if (!modal) return;
    setConfirmBusy(true);
    try {
      if (modal.type === 'batchDelete') {
        const result = await apiFetch('/admin/clients/batch-remove', {
          method: 'POST',
          body: JSON.stringify({ uuids: selectedNodes }),
        });
        if (!result.success) throw new Error(result.error || '批量删除失败');
        toast.success(`已删除 ${result.removed ?? selectedNodes.length} 个节点`);
        updateClients((prev) => prev.filter((client) => !selectedNodes.includes(client.uuid)));
        setSelectedNodes([]);
        setModal(null);
        notifyPublicDataUpdated({ clients: { remove: selectedNodes } });
      } else if (modal.type === 'delete') {
        const result = await apiFetch('/admin/clients/' + modal.client.uuid + '/remove', {
          method: 'POST',
          body: JSON.stringify({}),
        });
        if (!result.success) throw new Error(result.error || '删除失败');
        toast.success('已删除 ' + modal.client.name);
        setModal(null);
        updateClients((prev) => prev.filter((client) => client.uuid !== modal.client.uuid));
        notifyPublicDataUpdated({ clients: { remove: [modal.client.uuid] } });
      } else if (modal.type === 'rotate') {
        const result = await apiFetch('/admin/clients/' + modal.client.uuid + '/token/rotate', {
          method: 'POST',
          body: JSON.stringify({}),
        });
        if (!result.success) throw new Error(result.error || '重置 Token 失败');
        toast.success('Token 已重置，请重新复制安装命令');
        void loadClients(true);
        const token = typeof result.token === 'string' ? result.token : undefined;
        setModal(token ? { type: 'cmd', client: { uuid: modal.client.uuid, name: modal.client.name, token } } : null);
      }
    } catch (error) {
      const fallback = modal.type === 'rotate' ? '重置 Token 失败' : modal.type === 'batchDelete' ? '批量删除失败' : '删除失败';
      toast.error(error instanceof Error ? error.message : fallback);
    } finally {
      setConfirmBusy(false);
    }
  };

  const sortedClients = useMemo(() => {
    return sortAdminNodes(clients, liveData, {
      searchTerm: search,
      selectedGroup,
      statusFilter,
      sortKey,
      sortDir,
    }) as AdminClient[];
  }, [clients, liveData, search, selectedGroup, statusFilter, sortKey, sortDir]);

  const filtered = useMemo(() => sortedClients, [sortedClients]);
  const filteredUuids = useMemo(() => filtered.map((client) => client.uuid), [filtered]);
  const dragDisabled = sortKey !== 'manual' || Boolean(search.trim()) || selectedGroup !== 'all' || statusFilter !== 'all';

  const loadClients = useCallback(async (force = false) => {
    const request = ++clientsReadRef.current;
    const updates: Array<(current: AdminClient[]) => AdminClient[]> = [];
    clientUpdatesRef.current = updates;
    const isCurrent = () => clientsMountedRef.current && clientsReadRef.current === request;
    try {
      const data = await apiFetch(force ? '/admin/clients?refresh=1' : '/admin/clients');
      if (!Array.isArray(data) || data.some((client) =>
        !client || typeof client !== 'object' || typeof client.uuid !== 'string' || !client.uuid.trim() || typeof client.name !== 'string',
      )) throw new Error('Invalid server list');
      if (isCurrent()) {
        setClients(updates.reduce((list, update) => update(list), data));
        setClientsReady(true);
        setClientsError(false);
      }
    } catch {
      if (isCurrent()) setClientsError(true);
    }
    if (isCurrent()) {
      clientUpdatesRef.current = null;
      setLoading(false);
    }
  }, [apiFetch]);

  useEffect(() => {
    clientsMountedRef.current = true;
    void loadClients();
    return () => {
      clientsMountedRef.current = false;
      clientsReadRef.current += 1;
      clientUpdatesRef.current = null;
    };
  }, [loadClients]);
  useEffect(() => {
    const startPolling = () => {
      if (clientsPollTimerRef.current !== null) return;
      clientsPollTimerRef.current = window.setInterval(() => {
        if (!document.hidden) void loadClients();
      }, 60_000);
    };
    const stopPolling = () => {
      if (clientsPollTimerRef.current === null) return;
      window.clearInterval(clientsPollTimerRef.current);
      clientsPollTimerRef.current = null;
    };
    const refreshIfVisible = () => {
      if (document.hidden) return;
      // visibilitychange 与 focus 往往同时触发，合并成一次请求。
      const now = Date.now();
      if (now - clientsLastRefreshRef.current < 1000) return;
      clientsLastRefreshRef.current = now;
      void loadClients();
    };
    const handleVisibility = () => {
      if (document.hidden) {
        stopPolling();
        return;
      }
      refreshIfVisible();
      startPolling();
    };
    const handleFocus = () => refreshIfVisible();
    clientsLastRefreshRef.current = Date.now();
    if (!document.hidden) startPolling();
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', handleFocus);
    const unsubscribePublicData = subscribePublicDataUpdated((detail) => {
      if (detail?.clients) {
        updateClients((current) => applyAdminClientUpdate(current, detail));
        return;
      }
      void loadClients(true);
    });
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', handleFocus);
      unsubscribePublicData();
      stopPolling();
    };
  }, [loadClients, updateClients]);

  const groups = useMemo(() => getNodeGroups(clients), [clients]);

  const handleDragEnd = async (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id || dragDisabled) return;

    const previousClients = clients;
    const nextClients = moveAdminNodeInVisibleOrder(clients, filtered, String(active.id), String(over.id));
    if (nextClients === clients) return;
    const orderRequest = ++clientOrderRef.current;
    const applyOrder = (order: AdminClient[]) => (current: AdminClient[]) => {
      const positions = new Map(order.map((client) => [client.uuid, client.sort_order]));
      return current.map((client) => positions.has(client.uuid) ? { ...client, sort_order: positions.get(client.uuid)! } : client)
        .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
    };
    updateClients(applyOrder(nextClients));

    try {
      const result = await apiFetch('/admin/clients/reorder', {
        method: 'POST',
        body: JSON.stringify({ uuids: nextClients.map((client) => client.uuid) }),
      });
      if (clientOrderRef.current !== orderRequest) return;
      if (result.success) {
        toast.success('节点排序已更新');
        updateClients(applyOrder(nextClients));
        notifyPublicDataUpdated({ clients: { upsert: nextClients.map(({ uuid, sort_order }) => ({ uuid, sort_order })) } });
      } else {
        toast.error(result.error || '排序失败');
        updateClients(applyOrder(previousClients));
        void loadClients(true);
      }
    } catch (error) {
      if (clientOrderRef.current !== orderRequest) return;
      toast.error(error instanceof Error ? error.message : '排序失败');
      updateClients(applyOrder(previousClients));
      void loadClients(true);
    }
  };

  const selectedVisibleCount = useMemo(() => {
    const visible = new Set(filtered.map((client) => client.uuid));
    return selectedNodes.filter((uuid) => visible.has(uuid)).length;
  }, [filtered, selectedNodes]);

  const allFilteredSelected = filtered.length > 0 && selectedVisibleCount === filtered.length;
  const overviewCards = useMemo(() => {
    const onlineCount = clients.filter((client) => liveData.online.includes(client.uuid)).length;
    const hiddenCount = clients.filter((client) => client.hidden).length;

    return [
      {
        label: '服务器总数',
        value: String(clients.length),
        detail: `${filtered.length} 个当前结果`,
        icon: <Server size={18} />,
      },
      {
        label: '在线节点',
        value: `${onlineCount} / ${clients.length}`,
        detail: '来自实时上报状态',
        icon: <Wifi size={18} />,
      },
      {
        label: '节点分组',
        value: String(groups.length),
        detail: groups.length ? groups.slice(0, 3).join(' / ') : '暂无分组',
        icon: <Layers size={18} />,
      },
      {
        label: '对游客完全隐藏',
        value: String(hiddenCount),
        detail: '不会出现在游客前台',
        icon: <EyeOff size={18} />,
      },
    ];
  }, [clients, filtered.length, groups, liveData.online]);

  if (loading) return <Loading />;

  return (
    <div className="sa-scope admin-dashboard-page">
      <div className="admin-parent-title-row admin-server-title-row">
        <div className="sa-page-title">
          <Server size={20} />
          <span>服务器</span>
        </div>
      </div>

      <StatGrid
        label="服务器概览"
        items={overviewCards.map((card) => ({
          label: card.label,
          value: clientsReady ? card.value : '—',
          detail: clientsReady ? card.detail : '尚未读取到服务器列表',
          icon: card.icon,
          title: clientsReady ? card.detail : '尚未读取到服务器列表',
        }))}
      />

      {clientsError && (
        <div className="sa-alert" role="alert">
          <span>{clientsReady ? '刷新服务器列表失败，当前保留上次读取的数据。' : '读取服务器列表失败，尚无法确认服务器数量。'}</span>
          <SaButton variant="outline" size="sm" onClick={() => void loadClients(true)}>重试读取</SaButton>
        </div>
      )}

      <SaCard className="admin-node-card-panel">
        <div className="sa-toolbar admin-filter-toolbar">
          <div className="sa-toolbar-group">
            <div className="sa-search">
              <Search size={14} aria-hidden="true" />
              <input
                className="sa-input admin-server-search"
                placeholder="查找服务器"
                aria-label="查找服务器"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            <Segmented
              label="状态筛选"
              value={statusFilter}
              onChange={(value) => setStatusFilter(value as NodeStatusFilter)}
              options={[{ value: 'all', label: '全部' }, { value: 'online', label: '在线' }, { value: 'offline', label: '离线' }]}
            />
            <select className="sa-input sa-select admin-filter-group-select" aria-label="分组筛选" value={selectedGroup} onChange={(event) => setSelectedGroup(event.target.value)}>
              <option value="all">全部分组</option>
              {groups.map((group) => <option key={group} value={group}>{group}</option>)}
            </select>
          </div>
          <div className="sa-toolbar-group">
            <Segmented
              label="排序方式"
              value={sortKey}
              onChange={(value) => setSortKey(value as AdminSortKey)}
              options={[{ value: 'manual', label: '手动' }, { value: 'name', label: '名称' }, { value: 'status', label: '状态' }]}
            />
            <SaButton className="admin-sort-dir-button" variant="outline" size="sm" disabled={sortKey === 'manual'} onClick={() => setSortDir((value) => value === 'asc' ? 'desc' : 'asc')}>
              {sortDir === 'asc' ? '升序' : '降序'}
            </SaButton>
            <button type="button" className="admin-icon-button admin-refresh-button" onClick={() => { void loadClients(true); void refreshLive(); }} title="刷新" aria-label="刷新">
              <RefreshCw size={14} />
            </button>
            <SaButton className="admin-add-server-button" size="sm" onClick={() => setModal({ type: 'add' })}><Plus size={16} /> 添加服务器</SaButton>
          </div>
        </div>

        {selectedNodes.length > 0 && (
          <div className="sa-selection admin-selection-inline">
            <span className="sa-selection-count">已选 {selectedNodes.length}</span>
            {selectedVisibleCount !== selectedNodes.length && (
              <span className="sa-muted">当前结果 {selectedVisibleCount}</span>
            )}
            <span className="sa-selection-actions">
              <SaButton variant="outline" size="sm" onClick={batchHideNodes}><EyeOff size={14} /> 完全隐藏</SaButton>
              <SaButton variant="destructive" size="sm" onClick={() => setModal({ type: 'batchDelete' })}><Trash2 size={14} /> 删除</SaButton>
              <SaButton variant="outline" size="sm" onClick={() => setSelectedNodes([])}>清除</SaButton>
            </span>
          </div>
        )}

        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
          <SortableContext items={filteredUuids} strategy={verticalListSortingStrategy}>
            <div className="sa-table-scroll">
              <table className="sa-table">
                <thead>
                  <tr>
                    <th className="sa-td-narrow" aria-label="排序" />
                    <th className="sa-td-narrow">
                      <SaCheckbox
                        checked={allFilteredSelected}
                        indeterminate={selectedVisibleCount > 0 && !allFilteredSelected}
                        onCheckedChange={toggleSelectAll}
                        aria-label="选择当前全部服务器"
                      />
                    </th>
                    <th>服务器</th>
                    <th>状态</th>
                    <th className="sa-col-md">IP 地址</th>
                    <th className="sa-col-md">分组</th>
                    <th className="sa-col-lg">Agent</th>
                    <th className="sa-col-xl">系统</th>
                    <th className="sa-col-lg">账单</th>
                    <th className="sa-td-actions">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.length === 0 ? (
                    <tr>
                      <td colSpan={10} className="sa-empty">{!clientsReady ? '请重试读取服务器列表' : search ? '未找到匹配的服务器' : '暂无服务器'}</td>
                    </tr>
                  ) : filtered.map((client) => (
                    <SortableNodeRow
                      key={client.uuid}
                      node={client}
                      selected={selectedNodes.includes(client.uuid)}
                      onSelect={toggleSelect}
                      liveData={liveData}
                      dragDisabled={dragDisabled}
                      onDetail={(client) => setModal({ type: 'detail', client })}
                      onEdit={(client) => setModal({ type: 'edit', client })}
                      onDelete={(client) => setModal({ type: 'delete', client })}
                      onCmd={(client) => setModal({ type: 'cmd', client })}
                      onRotateToken={(client) => setModal({ type: 'rotate', client })}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          </SortableContext>
        </DndContext>
        <div className="sa-table-footer">{clientsReady ? `当前 ${filtered.length} 个，共 ${clients.length} 个` : '数量未知'}</div>
      </SaCard>
      <ConfirmDialog
        open={modal?.type === 'batchDelete' || modal?.type === 'delete' || modal?.type === 'rotate'}
        onOpenChange={(open) => { if (!open) setModal(null); }}
        title={modal?.type === 'rotate' ? '重置 Agent Token' : modal?.type === 'batchDelete' ? '批量删除确认' : '确认删除'}
        description={modal?.type === 'batchDelete'
          ? `确定要删除选中的 ${selectedNodes.length} 个节点吗？此操作不可撤销。`
          : modal?.type === 'delete'
            ? <>确定要删除服务器 <strong>{modal.client.name}</strong> 吗？此操作不可撤销。</>
            : modal?.type === 'rotate'
              ? <><p>确定要重置 <strong>{modal.client.name}</strong> 的 Agent Token 吗？</p><p>旧 Agent 会立刻无法继续上报，需要用新的安装命令或配置重新启动。</p></>
              : ''}
        confirmLabel={modal?.type === 'rotate'
          ? (confirmBusy ? '重置中...' : '确认重置')
          : modal?.type === 'batchDelete'
            ? (confirmBusy ? '删除中...' : `确认删除 ${selectedNodes.length} 个节点`)
            : (confirmBusy ? '删除中...' : '确认删除')}
        destructive
        keepOpenOnConfirm
        confirmDisabled={confirmBusy}
        onConfirm={handleConfirmModal}
      />
      <AddDialog
        open={modal?.type === 'add'}
        onOpenChange={(open) => { if (!open) setModal(null); }}
        onSaved={(created) => {
          if (created) {
            const optimistic = optimisticAdminClient(created);
            updateClients(prev => prev.some(client => client.uuid === created.uuid)
              ? prev
              : [...prev, optimistic]);
            notifyPublicDataUpdated({ clients: { upsert: [optimistic] } });
          } else {
            notifyPublicDataUpdated();
          }
          if (created?.token) setModal({ type: 'cmd', client: created });
        }}
      />
      <EditDialog
        client={modal?.type === 'edit' ? modal.client : null}
        open={modal?.type === 'edit'}
        onOpenChange={(open) => { if (!open) setModal(null); }}
        onSaved={(uuid, patch, saved) => {
          const baseClient = modal?.type === 'edit' ? modal.client : { uuid };
          const updated = saved || { ...baseClient, ...patch, uuid };
          updateClients((prev) => prev.map((client) => client.uuid === uuid ? { ...client, ...updated } : client));
          notifyPublicDataUpdated({
            clients: {
              upsert: [updated],
              remove: updated.hidden ? [uuid] : undefined,
            },
          });
        }}
      />
      {modal?.type === 'detail' && (
        <DetailDialog
          client={modal.client}
          open
          onOpenChange={(open) => { if (!open) setModal(null); }}
        />
      )}
      {modal?.type === 'cmd' && (
        <GenerateCommandDialog
          client={modal.client}
          open
          onOpenChange={(open) => { if (!open) setModal(null); }}
        />
      )}
    </div>
  );
}
