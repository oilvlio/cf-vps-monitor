import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useApi } from '../../contexts/AuthContext';
import { confirmDiscard } from '../../utils/confirmDiscard';
import {
  Badge,
  Button,
  Card,
  CardHeader,
  ConfirmDialog,
  Dialog,
  FormInput,
  FormSelect,
  Notice,
  Rows,
  Switch,
  SwitchRow,
} from '../../components/ui/minimal';
import { ScopePicker, type AlertScopeValue } from '../../components/admin/ScopePicker';

type AlertKind = 'offline' | 'expiry' | 'load' | 'ip_change';

interface AlertRule {
  id: number;
  kind: AlertKind;
  name: string;
  enabled: boolean;
  scope: AlertScopeValue;
  params: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

interface ClientSummary {
  uuid: string;
  name: string;
  group?: string;
}

const KIND_META: Record<AlertKind, { label: string; variant: 'danger' | 'warning' | 'info' | 'success' }> = {
  offline: { label: '离线通知', variant: 'danger' },
  expiry: { label: '到期提醒', variant: 'warning' },
  load: { label: '负载通知', variant: 'info' },
  ip_change: { label: 'IP 变更', variant: 'success' },
};

const DEFAULT_OFFLINE_AFTER_SEC = 600;

function defaultParamsForKind(kind: AlertKind): Record<string, unknown> {
  switch (kind) {
    case 'offline':
      return { offline_after_sec: DEFAULT_OFFLINE_AFTER_SEC, notify_never_reported: true };
    case 'expiry':
      return { advance_days: 7 };
    case 'load':
      return { metric: 'cpu', threshold: 80, ratio: 0.8, interval_min: 15 };
    case 'ip_change':
      return {};
  }
}

function formatScopeLabel(scope: AlertScopeValue, clientMap: Map<string, string>): string {
  if (!scope || scope.mode === 'all') return '全部服务器';
  if (scope.mode === 'groups') return `分组: ${scope.ids.join(', ') || '-'}`;
  const names = scope.ids.map(id => clientMap.get(id) || id);
  if (names.length <= 2) return `指定节点: ${names.join(', ')}`;
  return `指定节点: ${names.slice(0, 2).join(', ')} 等 ${names.length} 台`;
}

function formatParamsSummary(rule: AlertRule): string {
  const p = rule.params || {};
  switch (rule.kind) {
    case 'offline':
      return `离线 ${p.offline_after_sec ?? DEFAULT_OFFLINE_AFTER_SEC} 秒后通知${p.notify_never_reported === false ? ' · 忽略未上报' : ''}`;
    case 'expiry':
      return `提前 ${p.advance_days ?? 7} 天提醒`;
    case 'load':
      return `${String(p.metric || 'cpu').toUpperCase()} ≥ ${p.threshold ?? 80} · 占比 ${Math.round(Number(p.ratio ?? 0.8) * 100)}% · 窗口 ${p.interval_min ?? 15} 分钟`;
    case 'ip_change':
      return '公网 IPv4 / IPv6 变更时通知（覆盖节点自动强制开启公网 IP 探测）';
  }
}

export default function AlertRulesPage() {
  const apiFetch = useApi();
  const [loading, setLoading] = useState(true);
  const [rules, setRules] = useState<AlertRule[]>([]);
  const [clients, setClients] = useState<ClientSummary[]>([]);
  const [editing, setEditing] = useState<AlertRule | null>(null);
  const [creating, setCreating] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const formBaselineRef = useRef('');
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<AlertRule | null>(null);

  const [formKind, setFormKind] = useState<AlertKind>('offline');
  const [formName, setFormName] = useState('');
  const [formEnabled, setFormEnabled] = useState(true);
  const [formScope, setFormScope] = useState<AlertScopeValue>({ mode: 'all', ids: [] });
  const [formParams, setFormParams] = useState<Record<string, unknown>>(defaultParamsForKind('offline'));

  const loadData = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [rulesRes, clientsRes] = await Promise.all([
        apiFetch<AlertRule[]>('/admin/alert-rules'),
        apiFetch<ClientSummary[]>('/admin/clients'),
      ]);
      setRules(Array.isArray(rulesRes) ? rulesRes : []);
      setClients(Array.isArray(clientsRes) ? clientsRes : []);
    } catch (error) {
      const msg = error instanceof Error ? error.message : '加载通知规则失败';
      setLoadError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  }, [apiFetch]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const groups = useMemo(
    () => [...new Set(clients.map(c => (c.group || '').trim()).filter(Boolean))].sort(),
    [clients],
  );
  const clientNameMap = useMemo(
    () => new Map(clients.map(c => [c.uuid, c.name || c.uuid])),
    [clients],
  );

  const openCreate = () => {
    setEditing(null);
    setFormKind('offline');
    setFormName('');
    setFormEnabled(true);
    setFormScope({ mode: 'all', ids: [] });
    setFormParams(defaultParamsForKind('offline'));
    formBaselineRef.current = JSON.stringify(['offline', '', true, { mode: 'all', ids: [] }, defaultParamsForKind('offline')]);
    setCreating(true);
  };

  const openEdit = (rule: AlertRule) => {
    setCreating(false);
    setEditing(rule);
    setFormKind(rule.kind);
    setFormName(rule.name);
    setFormEnabled(rule.enabled);
    setFormScope(rule.scope || { mode: 'all', ids: [] });
    setFormParams({ ...defaultParamsForKind(rule.kind), ...(rule.params || {}) });
    formBaselineRef.current = JSON.stringify([rule.kind, rule.name, rule.enabled, rule.scope || { mode: 'all', ids: [] }, { ...defaultParamsForKind(rule.kind), ...(rule.params || {}) }]);
  };

  const closeModal = () => {
    setCreating(false);
    setEditing(null);
  };

  const requestClose = () => {
    const current = JSON.stringify([formKind, formName, formEnabled, formScope, formParams]);
    if (current !== formBaselineRef.current && !confirmDiscard()) return;
    closeModal();
  };

  const handleToggleRule = async (rule: AlertRule, enabled: boolean) => {
    try {
      await apiFetch(`/admin/alert-rules/${rule.id}`, {
        method: 'PUT',
        body: JSON.stringify({ enabled }),
      });
      setRules(prev => prev.map(item => (item.id === rule.id ? { ...item, enabled } : item)));
      toast.success(enabled ? '规则已启用' : '规则已停用');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '更新状态失败');
    }
  };

  const handleSave = async () => {
    if (!formName.trim()) {
      toast.error('请输入规则名称');
      return;
    }
    const ranges: Record<AlertKind, Array<[string, string, number, number, boolean]>> = {
      offline: [['offline_after_sec', '离线时长', 30, 87480, true]],
      expiry: [['advance_days', '提前提醒天数', 1, 365, true]],
      load: [
        ['threshold', '通知阈值', 0, Number.MAX_SAFE_INTEGER, false],
        ['ratio', '超标样本占比', 0, 1, false],
        ['interval_min', '统计窗口', 1, 10080, true],
      ],
      ip_change: [],
    };
    const params = { ...formParams };
    for (const [key, label, min, max, integer] of ranges[formKind]) {
      const raw = String(params[key] ?? '').trim();
      const num = Number(raw);
      if (!raw || !Number.isFinite(num) || num < min || num > max || (integer && !Number.isInteger(num))) {
        const range = max === Number.MAX_SAFE_INTEGER ? `不小于 ${min}` : `${min} 到 ${max} 之间`;
        toast.error(`${label}必须是${range}的${integer ? '整数' : '数字'}`);
        return;
      }
      params[key] = num;
    }
    setSaving(true);
    try {
      const payload = {
        ...(editing ? {} : { kind: formKind }),
        name: formName.trim(),
        enabled: formEnabled,
        scope: formScope,
        params,
      };
      if (editing) {
        await apiFetch(`/admin/alert-rules/${editing.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        toast.success('规则已更新');
      } else {
        await apiFetch('/admin/alert-rules', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        toast.success('规则已创建');
      }
      closeModal();
      await loadData();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存规则失败');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      await apiFetch(`/admin/alert-rules/${deleteTarget.id}`, { method: 'DELETE' });
      toast.success('规则已删除');
      setDeleteTarget(null);
      await loadData();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '删除失败');
    }
  };

  return (
    <div className="sa-page">
      <div className="sa-page-head">
        <div>
          <h1 className="sa-page-title">通知规则</h1>
          <p className="sa-page-desc">
            统一管理离线、到期、负载和公网 IP 变更规则，支持按全部节点、分组或指定服务器生效。
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <Button variant="outline" size="sm" onClick={() => void loadData()} disabled={loading}>
            <RefreshCw size={14} /> 刷新
          </Button>
          <Button size="sm" onClick={openCreate}>
            <Plus size={14} /> 新建规则
          </Button>
        </div>
      </div>

      <Notice>
        当节点命中已启用的「IP 变更」规则且其公网 IP 探测策略为 auto 时，系统会自动为该节点开启公网 IP 探测。
      </Notice>

      <Card>
        <CardHeader title={`规则列表 (${rules.length})`} description="所有通知规则通过配置好的通知渠道发送。" />
        {loadError && (
          <div className="sa-alert" role="alert">
            <span>加载失败：{loadError}</span>
            <Button variant="outline" size="sm" onClick={() => void loadData()} disabled={loading}>重试</Button>
          </div>
        )}
        {loading && rules.length === 0 ? (
          <div style={{ padding: 24 }} className="sa-muted">加载中…</div>
        ) : rules.length === 0 ? (
          <div style={{ padding: 24, textAlign: 'center' }} className="sa-muted">
            {loadError ? '暂时无法显示规则。' : '暂无通知规则，点击右上角「新建规则」添加。'}
          </div>
        ) : (
          <Rows>
            {rules.map(rule => {
              const meta = KIND_META[rule.kind] || KIND_META.offline;
              return (
                <div key={rule.id} className="sa-row" style={{ alignItems: 'center', gap: 12 }}>
                  <div style={{ flex: 1, minWidth: 220 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span style={{ fontWeight: 600 }}>{rule.name}</span>
                      <Badge variant={meta.variant}>{meta.label}</Badge>
                      <Badge variant="outline">{formatScopeLabel(rule.scope, clientNameMap)}</Badge>
                    </div>
                    <div className="sa-muted" style={{ fontSize: 12, marginTop: 4 }}>
                      {formatParamsSummary(rule)}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <Switch
                      checked={rule.enabled}
                      onCheckedChange={(checked) => void handleToggleRule(rule, checked)}
                    />
                    <Button variant="outline" size="sm" onClick={() => openEdit(rule)}>
                      <Pencil size={13} /> 编辑
                    </Button>
                    <Button variant="outline" size="sm" onClick={() => setDeleteTarget(rule)} aria-label={`删除规则 ${rule.name}`}>
                      <Trash2 size={13} />
                    </Button>
                  </div>
                </div>
              );
            })}
          </Rows>
        )}
      </Card>

      <Dialog
        open={creating || Boolean(editing)}
        onOpenChange={(open) => { if (!open) requestClose(); }}
        title={editing ? '编辑通知规则' : '新建通知规则'}
        size="lg"
        footer={(
          <>
            <Button variant="outline" onClick={requestClose}>取消</Button>
            <Button onClick={() => void handleSave()} disabled={saving}>
              {saving ? '保存中…' : '保存'}
            </Button>
          </>
        )}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="sa-form-grid">
            {!editing && (
              <FormSelect
                label="规则类型"
                value={formKind}
                onChange={(val) => {
                  const nextKind = val as AlertKind;
                  setFormKind(nextKind);
                  setFormParams(defaultParamsForKind(nextKind));
                }}
                options={[
                  { value: 'offline', label: '离线通知' },
                  { value: 'expiry', label: '到期提醒' },
                  { value: 'load', label: '负载通知' },
                  { value: 'ip_change', label: 'IP 变更' },
                ]}
              />
            )}

            <div className={editing ? 'sa-form-span' : undefined}>
              <FormInput
                label="规则名称"
                value={formName}
                onChange={setFormName}
                placeholder="例如：核心节点离线通知"
              />
            </div>

            <div className="sa-form-switch-box sa-form-span">
              <SwitchRow
                label="启用规则"
                description="停用后规则保留配置，但不会触发通知或强制公网 IP 探测。"
                checked={formEnabled}
                onCheckedChange={setFormEnabled}
              />
            </div>
          </div>

          <div className="sa-form-field">
            <span className="sa-form-label">作用范围</span>
            <ScopePicker
              value={formScope}
              onChange={setFormScope}
              groups={groups}
              servers={clients}
            />
          </div>

          {formKind === 'offline' && (
            <div className="sa-form-grid">
              <div className="sa-form-span">
                <FormInput
                  label="离线多久后通知"
                  type="number"
                  min={30}
                  max={87480}
                  step={1}
                  hint="单位：秒。从最后一次收到上报起计时；从未上报的节点从创建时起计时。"
                  value={String(formParams.offline_after_sec ?? DEFAULT_OFFLINE_AFTER_SEC)}
                  onChange={(v) => setFormParams(prev => ({ ...prev, offline_after_sec: v }))}
                />
              </div>
              <div className="sa-form-switch-box sa-form-span">
                <SwitchRow
                  label="从未上报节点也计入离线"
                  checked={formParams.notify_never_reported !== false}
                  onCheckedChange={(checked) => setFormParams(prev => ({ ...prev, notify_never_reported: checked }))}
                />
              </div>
            </div>
          )}

          {formKind === 'expiry' && (
            <div className="sa-form-grid">
              <div className="sa-form-span">
                <FormInput
                  label="提前提醒天数"
                  type="number"
                  value={String(formParams.advance_days ?? 7)}
                  onChange={(v) => setFormParams(prev => ({ ...prev, advance_days: v }))}
                />
              </div>
            </div>
          )}

          {formKind === 'load' && (
            <div className="sa-form-grid">
              <FormSelect
                label="监控指标"
                value={String(formParams.metric || 'cpu')}
                onChange={(v) => setFormParams(prev => ({ ...prev, metric: v }))}
                options={[
                  { value: 'cpu', label: 'CPU 利用率 (%)' },
                  { value: 'ram', label: '内存利用率 (%)' },
                  { value: 'disk', label: '磁盘利用率 (%)' },
                  { value: 'load', label: '系统负载 (Load1)' },
                  { value: 'temp', label: '温度 (°C)' },
                ]}
              />
              <FormInput
                label="通知阈值"
                type="number"
                value={String(formParams.threshold ?? 80)}
                onChange={(v) => setFormParams(prev => ({ ...prev, threshold: v }))}
              />
              <FormInput
                label="超标样本占比 (0 ~ 1)"
                type="number"
                step="0.05"
                tip="例如 0.8 表示统计窗口内 80% 以上样本超过阈值时触发通知。"
                value={String(formParams.ratio ?? 0.8)}
                onChange={(v) => setFormParams(prev => ({ ...prev, ratio: v }))}
              />
              <FormInput
                label="统计窗口与冷却期（分钟）"
                type="number"
                value={String(formParams.interval_min ?? 15)}
                onChange={(v) => setFormParams(prev => ({ ...prev, interval_min: v }))}
              />
            </div>
          )}
        </div>
      </Dialog>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}
        title="删除通知规则"
        description={`确定要删除规则「${deleteTarget?.name || ''}」吗？此操作不可撤销。`}
        confirmLabel="删除"
        destructive
        onConfirm={() => void handleDelete()}
      />
    </div>
  );
}
