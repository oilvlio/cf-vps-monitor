import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { ChevronDown, ChevronRight, Info, RefreshCw, Save, Trash2, Zap } from 'lucide-react';
import { useApi } from '../../contexts/AuthContext';
import type { ClientInfo } from '../../types';
import {
  createTrafficLimitFormValue,
  serializeTrafficLimitFormValue,
  type TrafficLimitFormValue,
} from '../../utils/traffic';
import {
  Badge,
  Button,
  ConfirmDialog,
  Dialog,
  Switch,
} from '../../components/ui/minimal';
import { PolicyField } from '../../components/admin/PolicyField';
import { POLICY_FIELDS, type PolicyKey, type PolicySource } from '../agent/policySchema';

interface ProbeStackStatus {
  ip?: string;
  ok?: boolean;
  error?: string;
  checked_at?: number;
}

interface EffectivePolicyResponse {
  effective: Record<string, unknown>;
  sources: Record<PolicyKey, PolicySource>;
  forced_public_ip_probe: boolean;
  version: string;
  runtime: {
    online: boolean;
    applied_policy_version: string | null;
    public_ip_probe_status: { v4?: ProbeStackStatus; v6?: ProbeStackStatus } | null;
  };
}

interface AlertRuleItem {
  id: number;
  kind: string;
  name: string;
  enabled: boolean;
  scope: { mode: 'all' | 'groups' | 'servers'; ids: string[] };
}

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

const CELL_STYLE = {
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 6,
  padding: '10px 12px',
  border: '1px solid var(--sa-border, #e2e8f0)',
  borderRadius: 8,
};

export function ServerManageDialog({
  client,
  open,
  onOpenChange,
  onUpdated,
  onDeleted,
}: {
  client: ClientInfo | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUpdated: () => void;
  onDeleted: () => void;
}) {
  const apiFetch = useApi();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const [profileForm, setProfileForm] = useState({
    name: '',
    group: '',
    region: '',
    remark: '',
    public_remark: '',
    weight: '0',
    hidden: false,
    price: '',
    billing_cycle: '30',
    currency: 'USD',
    expired_at: '',
  });
  const [trafficForm, setTrafficForm] = useState<TrafficLimitFormValue>(() => createTrafficLimitFormValue(0, 'sum'));

  const [loadingAdvanced, setLoadingAdvanced] = useState(false);
  const [effectivePolicy, setEffectivePolicy] = useState<EffectivePolicyResponse | null>(null);
  const [serverPatch, setServerPatch] = useState<Record<string, unknown>>({});
  const [savedServerPatch, setSavedServerPatch] = useState<Record<string, unknown>>({});
  const [alertRules, setAlertRules] = useState<AlertRuleItem[]>([]);

  useEffect(() => {
    if (!open || !client) return;
    setAdvancedOpen(false);
    setProfileForm({
      name: client.name || '',
      group: client.group || '',
      region: client.region || '',
      remark: client.remark || '',
      public_remark: client.public_remark || '',
      weight: String((client as ClientInfo & { weight?: number }).weight ?? client.sort_order ?? 0),
      hidden: Boolean(client.hidden),
      price: client.price !== undefined && client.price !== null ? String(client.price) : '',
      billing_cycle: String(client.billing_cycle ?? 30),
      currency: client.currency || 'USD',
      expired_at: client.expired_at ? client.expired_at.slice(0, 10) : '',
    });
    setTrafficForm(createTrafficLimitFormValue(client.traffic_limit, client.traffic_limit_type));
    setEffectivePolicy(null);
    setServerPatch({});
    setSavedServerPatch({});
    setAlertRules([]);
  }, [open, client]);

  const loadAdvanced = useCallback(async () => {
    if (!client) return;
    setLoadingAdvanced(true);
    try {
      const [effRes, patchRes, rulesRes] = await Promise.all([
        apiFetch<EffectivePolicyResponse>(`/admin/servers/${client.uuid}/effective-policy`),
        apiFetch<{ patch: Record<string, unknown> }>(`/admin/agent-policy/servers/${client.uuid}`),
        apiFetch<AlertRuleItem[]>('/admin/alert-rules').catch(() => [] as AlertRuleItem[]),
      ]);
      setEffectivePolicy(effRes);
      const p = patchRes?.patch ?? {};
      setServerPatch({ ...p });
      setSavedServerPatch({ ...p });
      setAlertRules(Array.isArray(rulesRes) ? rulesRes : []);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '加载高级配置失败');
    } finally {
      setLoadingAdvanced(false);
    }
  }, [apiFetch, client]);

  useEffect(() => {
    if (open && advancedOpen && client && !effectivePolicy && !loadingAdvanced) {
      void loadAdvanced();
    }
  }, [open, advancedOpen, client, effectivePolicy, loadingAdvanced, loadAdvanced]);

  const coveredAlerts = useMemo(() => {
    if (!client) return [];
    const grp = (client.group || '').trim();
    return alertRules.filter(rule => {
      if (!rule.scope || rule.scope.mode === 'all') return true;
      if (rule.scope.mode === 'groups') return Boolean(grp && rule.scope.ids.includes(grp));
      if (rule.scope.mode === 'servers') return rule.scope.ids.includes(client.uuid);
      return false;
    });
  }, [alertRules, client]);

  const handleSaveProfile = async () => {
    if (!client) return;
    setSavingProfile(true);
    try {
      const trafficPayload = serializeTrafficLimitFormValue(trafficForm);
      await apiFetch(`/admin/clients/${client.uuid}/edit`, {
        method: 'POST',
        body: JSON.stringify({
          name: profileForm.name.trim(),
          group: profileForm.group.trim(),
          region: profileForm.region.trim(),
          remark: profileForm.remark.trim(),
          public_remark: profileForm.public_remark.trim(),
          sort_order: Number(profileForm.weight) || 0,
          hidden: profileForm.hidden,
          price: profileForm.price ? Number(profileForm.price) : 0,
          billing_cycle: Number(profileForm.billing_cycle) || 0,
          currency: profileForm.currency.trim() || 'USD',
          expired_at: profileForm.expired_at || null,
          traffic_limit: trafficPayload.traffic_limit,
          traffic_limit_type: trafficPayload.traffic_limit_type,
        }),
      });
      toast.success('节点基础配置已保存');
      onUpdated();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存失败');
    } finally {
      setSavingProfile(false);
    }
  };

  const handleSavePolicy = async () => {
    if (!client) return;
    setSavingPolicy(true);
    try {
      const payload: Record<string, unknown> = {};
      const keys = new Set([...Object.keys(savedServerPatch), ...Object.keys(serverPatch)]);
      for (const k of keys) {
        payload[k] = k in serverPatch ? serverPatch[k] : null;
      }
      await apiFetch(`/admin/agent-policy/servers/${client.uuid}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      toast.success('单机策略已保存并尝试推送');
      await loadAdvanced();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存策略失败');
    } finally {
      setSavingPolicy(false);
    }
  };

  const handlePushPolicy = async () => {
    if (!client) return;
    setPushing(true);
    try {
      const res = await apiFetch<{ pushed?: boolean }>(`/admin/servers/${client.uuid}/actions/push-policy`, {
        method: 'POST',
      });
      toast.success(res.pushed ? '已向在线节点下发策略' : '节点当前离线，上线后自动生效');
      await loadAdvanced();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '下发失败');
    } finally {
      setPushing(false);
    }
  };

  const handleReportNow = async () => {
    if (!client) return;
    setPushing(true);
    try {
      const res = await apiFetch<{ sent?: boolean }>(`/admin/servers/${client.uuid}/actions/report-now`, {
        method: 'POST',
      });
      toast.success(res.sent ? '已触发立即上报' : '节点当前离线');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '触发失败');
    } finally {
      setPushing(false);
    }
  };

  const handleToggleAlertRule = async (rule: AlertRuleItem, enabled: boolean) => {
    try {
      await apiFetch(`/admin/alert-rules/${rule.id}`, {
        method: 'PUT',
        body: JSON.stringify({ enabled }),
      });
      toast.success(enabled ? `已启用规则「${rule.name}」` : `已停用规则「${rule.name}」`);
      await loadAdvanced();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '切换失败');
    }
  };

  const handleDeleteServer = async () => {
    if (!client) return;
    try {
      await apiFetch(`/admin/clients/${client.uuid}/remove`, { method: 'POST' });
      toast.success('节点已删除');
      setConfirmDelete(false);
      onOpenChange(false);
      onDeleted();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '删除失败');
    }
  };

  const policyDirty = JSON.stringify(serverPatch) !== JSON.stringify(savedServerPatch);
  const versionMatched = Boolean(
    effectivePolicy?.runtime?.applied_policy_version
    && effectivePolicy?.version
    && effectivePolicy.runtime.applied_policy_version === effectivePolicy.version,
  );

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={onOpenChange}
        title={client ? `管理服务器 · ${client.name || client.uuid}` : '管理服务器'}
        size="xl"
      >
        {client && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <span className="sa-muted" style={{ fontSize: 12, fontFamily: 'var(--font-mono, monospace)' }}>
                UUID: {client.uuid}
              </span>
              <div style={{ display: 'flex', gap: 8 }}>
                <Button variant="outline" size="sm" onClick={() => setConfirmDelete(true)}>
                  <Trash2 size={13} /> 删除节点
                </Button>
                <Button size="sm" onClick={() => void handleSaveProfile()} disabled={savingProfile}>
                  <Save size={13} /> {savingProfile ? '保存中…' : '保存基础配置'}
                </Button>
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 10 }}>
              <div style={CELL_STYLE}>
                <span style={{ fontSize: 13, fontWeight: 500 }}>节点名称</span>
                <input
                  type="text"
                  className="sa-input"
                  value={profileForm.name}
                  onChange={(e) => setProfileForm(p => ({ ...p, name: e.target.value }))}
                />
              </div>

              <div style={CELL_STYLE}>
                <span style={{ fontSize: 13, fontWeight: 500 }}>分组</span>
                <input
                  type="text"
                  className="sa-input"
                  value={profileForm.group}
                  onChange={(e) => setProfileForm(p => ({ ...p, group: e.target.value }))}
                />
              </div>

              <div style={CELL_STYLE}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 500 }}>
                  <span>地区代码</span>
                  <HintIcon text="例如 JP / US / SG，留空由 GeoIP 自动识别。" />
                </div>
                <input
                  type="text"
                  className="sa-input"
                  value={profileForm.region}
                  onChange={(e) => setProfileForm(p => ({ ...p, region: e.target.value }))}
                  placeholder="JP / US / SG"
                />
              </div>

              <div style={CELL_STYLE}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 500 }}>
                  <span>排序权重</span>
                  <HintIcon text="数值越大越靠前。" />
                </div>
                <input
                  type="number"
                  className="sa-input"
                  value={profileForm.weight}
                  onChange={(e) => setProfileForm(p => ({ ...p, weight: e.target.value }))}
                />
              </div>

              <div style={CELL_STYLE}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 500 }}>
                  <span>私有备注</span>
                  <HintIcon text="仅管理员后台可见。" />
                </div>
                <input
                  type="text"
                  className="sa-input"
                  value={profileForm.remark}
                  onChange={(e) => setProfileForm(p => ({ ...p, remark: e.target.value }))}
                />
              </div>

              <div style={CELL_STYLE}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 500 }}>
                  <span>公开备注</span>
                  <HintIcon text="展示在公开监控页面。" />
                </div>
                <input
                  type="text"
                  className="sa-input"
                  value={profileForm.public_remark}
                  onChange={(e) => setProfileForm(p => ({ ...p, public_remark: e.target.value }))}
                />
              </div>

              <div style={CELL_STYLE}>
                <span style={{ fontSize: 13, fontWeight: 500 }}>价格 / 币种</span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    type="number"
                    className="sa-input"
                    value={profileForm.price}
                    onChange={(e) => setProfileForm(p => ({ ...p, price: e.target.value }))}
                    placeholder="0"
                    style={{ flex: 1 }}
                  />
                  <input
                    type="text"
                    className="sa-input"
                    value={profileForm.currency}
                    onChange={(e) => setProfileForm(p => ({ ...p, currency: e.target.value }))}
                    style={{ width: 76 }}
                  />
                </div>
              </div>

              <div style={CELL_STYLE}>
                <span style={{ fontSize: 13, fontWeight: 500 }}>计费周期 / 到期日</span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <select
                    className="sa-input sa-select"
                    aria-label="计费周期"
                    value={profileForm.billing_cycle}
                    onChange={(e) => setProfileForm(p => ({ ...p, billing_cycle: e.target.value }))}
                    style={{ width: 100 }}
                  >
                    <option value="30">月付</option>
                    <option value="92">季付</option>
                    <option value="184">半年</option>
                    <option value="365">年付</option>
                    <option value="730">两年</option>
                    <option value="1095">三年</option>
                    <option value="-1">一次性</option>
                    <option value="0">不设置</option>
                    {!['30', '92', '184', '365', '730', '1095', '-1', '0'].includes(profileForm.billing_cycle) && (
                      <option value={profileForm.billing_cycle}>{profileForm.billing_cycle} 天</option>
                    )}
                  </select>
                  <input
                    type="date"
                    className="sa-input"
                    value={profileForm.expired_at}
                    onChange={(e) => setProfileForm(p => ({ ...p, expired_at: e.target.value }))}
                    style={{ flex: 1 }}
                  />
                </div>
              </div>

              <div style={CELL_STYLE}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 500 }}>
                  <span>月流量限额 (GB)</span>
                  <HintIcon text="0 或留空表示不限制。" />
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    type="number"
                    className="sa-input"
                    value={trafficForm.mode === 'unlimited' ? '' : trafficForm.value}
                    onChange={(e) => {
                      const val = e.target.value;
                      const num = Number(val);
                      setTrafficForm(prev => ({
                        ...prev,
                        mode: val.trim() && Number.isFinite(num) && num > 0 ? 'quota' : 'unlimited',
                        value: val,
                      }));
                    }}
                    placeholder="0 = 不限"
                    style={{ flex: 1 }}
                  />
                  <select
                    className="sa-input sa-select"
                    aria-label="流量统计方式"
                    value={trafficForm.type}
                    onChange={(e) => setTrafficForm(prev => ({ ...prev, type: e.target.value as TrafficLimitFormValue['type'] }))}
                    style={{ width: 110 }}
                  >
                    <option value="sum">双向求和</option>
                    <option value="max">取较大值</option>
                    <option value="up">仅出站</option>
                    <option value="down">仅入站</option>
                  </select>
                </div>
              </div>

              <div style={{ ...CELL_STYLE, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 500 }}>
                  <span>在公开首页隐藏</span>
                  <HintIcon text="开启后仅后台可见。" />
                </div>
                <Switch
                  checked={profileForm.hidden}
                  onCheckedChange={(checked) => setProfileForm(p => ({ ...p, hidden: checked }))}
                />
              </div>
            </div>

            <div style={{ borderTop: '1px solid var(--sa-border, #e2e8f0)', paddingTop: 12 }}>
              <button
                type="button"
                onClick={() => setAdvancedOpen(v => !v)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  background: 'none',
                  border: 'none',
                  padding: 0,
                  cursor: 'pointer',
                  fontSize: 14,
                  fontWeight: 600,
                  color: 'inherit',
                }}
              >
                {advancedOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                <span>高级配置（单机策略覆盖、公网 IP 探测诊断与告警覆盖）</span>
              </button>

              {advancedOpen && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 12 }}>
                  {loadingAdvanced ? (
                    <div className="sa-muted" style={{ fontSize: 13 }}>加载高级配置中…</div>
                  ) : (
                    <>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <Badge variant={versionMatched ? 'success' : 'warning'}>
                            {versionMatched ? '策略已生效' : '等待同步'}
                          </Badge>
                          {effectivePolicy?.forced_public_ip_probe && (
                            <Badge variant="warning">命中 IP 变更规则，探测强制开启</Badge>
                          )}
                          {effectivePolicy?.runtime?.public_ip_probe_status && (
                            <span className="sa-muted" style={{ fontSize: 12 }}>
                              探测状态: v4={effectivePolicy.runtime.public_ip_probe_status.v4?.ip || (effectivePolicy.runtime.public_ip_probe_status.v4?.ok === false ? '失败' : '-')}
                              {' / '}
                              v6={effectivePolicy.runtime.public_ip_probe_status.v6?.ip || (effectivePolicy.runtime.public_ip_probe_status.v6?.ok === false ? '失败' : '-')}
                            </span>
                          )}
                        </div>
                        <div style={{ display: 'flex', gap: 8 }}>
                          <Button variant="outline" size="sm" onClick={() => void handlePushPolicy()} disabled={pushing}>
                            <RefreshCw size={13} /> 强制下发
                          </Button>
                          <Button variant="outline" size="sm" onClick={() => void handleReportNow()} disabled={pushing}>
                            <Zap size={13} /> 立即上报
                          </Button>
                          <Button size="sm" onClick={() => void handleSavePolicy()} disabled={savingPolicy || !policyDirty}>
                            <Save size={13} /> {savingPolicy ? '保存中…' : '保存策略'}
                          </Button>
                        </div>
                      </div>

                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 10 }}>
                        {POLICY_FIELDS.filter(f => !f.globalOnly).map(field => {
                          const overridden = field.key in serverPatch;
                          const value = overridden
                            ? serverPatch[field.key]
                            : effectivePolicy?.effective?.[field.key] ?? field.defaultValue;
                          const source: PolicySource = overridden
                            ? 'server'
                            : effectivePolicy?.sources?.[field.key] ?? 'default';
                          return (
                            <PolicyField
                              key={field.key}
                              meta={field}
                              value={value}
                              source={source}
                              overridden={overridden}
                              forcedNote={field.key === 'publicIp.probe' && effectivePolicy?.forced_public_ip_probe ? '规则强制开启' : undefined}
                              disabled={savingPolicy}
                              onChange={(nextVal) => setServerPatch(prev => ({ ...prev, [field.key]: nextVal }))}
                              onReset={() => setServerPatch(prev => {
                                const next = { ...prev };
                                delete next[field.key];
                                return next;
                              })}
                            />
                          );
                        })}
                      </div>

                      <div style={{ borderTop: '1px solid var(--sa-border, #e2e8f0)', paddingTop: 12 }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                          <span style={{ fontWeight: 600, fontSize: 13 }}>命中当前节点的告警规则 ({coveredAlerts.length})</span>
                          <Link to="/admin/alerts/rules" style={{ fontSize: 12 }}>管理全部规则 →</Link>
                        </div>
                        {coveredAlerts.length === 0 ? (
                          <div className="sa-muted" style={{ fontSize: 12 }}>暂无规则覆盖该节点。</div>
                        ) : (
                          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 8 }}>
                            {coveredAlerts.map(rule => (
                              <div key={rule.id} style={{ ...CELL_STYLE, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                                  <span style={{ fontWeight: 500, fontSize: 13 }}>{rule.name}</span>
                                  <Badge variant="outline">{rule.kind}</Badge>
                                </div>
                                <Switch
                                  checked={rule.enabled}
                                  onCheckedChange={(checked) => void handleToggleAlertRule(rule, checked)}
                                />
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </Dialog>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="删除服务器"
        description={`确定要删除「${client?.name || client?.uuid || ''}」吗？历史数据与单机策略也会一并清理。`}
        confirmLabel="删除"
        destructive
        onConfirm={() => void handleDeleteServer()}
      />
    </>
  );
}
