import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { RefreshCw, RotateCcw, Save, Zap } from 'lucide-react';
import { useApi } from '../../contexts/AuthContext';
import type { ClientInfo } from '../../types';
import { Badge, Button, Dialog } from '../../components/ui/minimal';
import { confirmDiscard } from '../../utils/confirmDiscard';
import { PolicyField } from '../../components/admin/PolicyField';
import { POLICY_FIELDS, type PolicyFieldMeta, type PolicyKey, type PolicySource } from '../agent/policySchema';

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

const FIELD_MAP = new Map<PolicyKey, PolicyFieldMeta>(POLICY_FIELDS.map(f => [f.key, f]));

const SERVER_POLICY_ROWS: Array<{ cols: 2 | 3; keys: PolicyKey[] }> = [
  { cols: 3, keys: ['report.idleIntervalSec', 'ping.intervalSec', 'publicIp.probe'] },
  { cols: 2, keys: ['publicIp.v4Urls', 'publicIp.v6Urls'] },
];

export function ServerPolicyDialog({
  client,
  open,
  onOpenChange,
  onRotateToken,
}: {
  client: ClientInfo | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRotateToken?: (client: ClientInfo) => void;
}) {
  const apiFetch = useApi();
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [effectivePolicy, setEffectivePolicy] = useState<EffectivePolicyResponse | null>(null);
  const [serverPatch, setServerPatch] = useState<Record<string, unknown>>({});
  const [savedServerPatch, setSavedServerPatch] = useState<Record<string, unknown>>({});
  const loadedUuidRef = useRef<string | null>(null);

  const clientUuid = client?.uuid ?? null;

  const loadPolicy = useCallback(async (uuid: string, preserveDraft = false) => {
    setLoading(true);
    setLoadError(null);
    try {
      const [effRes, patchRes] = await Promise.all([
        apiFetch<EffectivePolicyResponse>(`/admin/servers/${uuid}/effective-policy`),
        preserveDraft ? Promise.resolve(null) : apiFetch<{ patch: Record<string, unknown> }>(`/admin/agent-policy/servers/${uuid}`),
      ]);
      setEffectivePolicy(effRes);
      if (!preserveDraft && patchRes) {
        const p = patchRes?.patch ?? {};
        setServerPatch({ ...p });
        setSavedServerPatch({ ...p });
      }
      loadedUuidRef.current = uuid;
    } catch (error) {
      const msg = error instanceof Error ? error.message : '加载运行策略失败';
      setLoadError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  }, [apiFetch]);

  useEffect(() => {
    if (!open || !clientUuid) {
      loadedUuidRef.current = null;
      setLoadError(null);
      return;
    }
    if (loadedUuidRef.current === clientUuid) return;
    setEffectivePolicy(null);
    setServerPatch({});
    setSavedServerPatch({});
    void loadPolicy(clientUuid, false);
  }, [open, clientUuid, loadPolicy]);

  const handleSavePolicy = async () => {
    if (!clientUuid) return;
    setSavingPolicy(true);
    try {
      const payload: Record<string, unknown> = {};
      const keys = new Set([...Object.keys(savedServerPatch), ...Object.keys(serverPatch)]);
      for (const k of keys) {
        payload[k] = k in serverPatch ? serverPatch[k] : null;
      }
      await apiFetch(`/admin/agent-policy/servers/${clientUuid}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      toast.success('单机策略已保存并尝试推送');
      await loadPolicy(clientUuid, false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存策略失败');
    } finally {
      setSavingPolicy(false);
    }
  };

  const handlePushPolicy = async () => {
    if (!clientUuid) return;
    setPushing(true);
    try {
      const res = await apiFetch<{ pushed?: boolean }>(`/admin/servers/${clientUuid}/actions/push-policy`, {
        method: 'POST',
      });
      toast.success(res.pushed ? '已向在线服务器下发策略' : '服务器当前离线，上线后自动生效');
      // 只刷新运行时状态，不覆盖用户尚未保存的策略草稿。
      await loadPolicy(clientUuid, true);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '下发失败');
    } finally {
      setPushing(false);
    }
  };

  const handleReportNow = async () => {
    if (!clientUuid) return;
    setPushing(true);
    try {
      const res = await apiFetch<{ sent?: boolean }>(`/admin/servers/${clientUuid}/actions/report-now`, {
        method: 'POST',
      });
      toast.success(res.sent ? '已触发立即上报' : '服务器当前离线');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '触发失败');
    } finally {
      setPushing(false);
    }
  };

  const ready = Boolean(effectivePolicy);
  const fieldsDisabled = savingPolicy || !ready;
  const policyDirty = JSON.stringify(serverPatch) !== JSON.stringify(savedServerPatch);
  const versionMatched = Boolean(
    effectivePolicy?.runtime?.applied_policy_version
    && effectivePolicy?.version
    && effectivePolicy.runtime.applied_policy_version === effectivePolicy.version,
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && policyDirty && !confirmDiscard()) return;
        onOpenChange(next);
      }}
      title={client ? `更多 · ${client.name || client.uuid}` : '更多'}
      size="xl"
    >
      {client && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {loadError && (
            <div className="sa-alert" role="alert">
              <span>加载运行策略失败：{loadError}</span>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void loadPolicy(client.uuid, false)}
                disabled={loading}
              >
                重试
              </Button>
            </div>
          )}

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Badge variant={!ready ? 'secondary' : versionMatched ? 'success' : 'warning'}>
                {!ready ? (loading ? '加载中…' : '未加载') : versionMatched ? '策略已生效' : '等待同步'}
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
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {onRotateToken && (
                <Button variant="destructive" size="sm" onClick={() => onRotateToken(client)}>
                  <RotateCcw size={13} /> 轮换 Token
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={() => void handlePushPolicy()} disabled={pushing || !ready}>
                <RefreshCw size={13} /> 强制下发
              </Button>
              <Button variant="outline" size="sm" onClick={() => void handleReportNow()} disabled={pushing}>
                <Zap size={13} /> 立即上报
              </Button>
              <Button size="sm" onClick={() => void handleSavePolicy()} disabled={savingPolicy || !ready || !policyDirty}>
                <Save size={13} /> {savingPolicy ? '保存中…' : '保存策略'}
              </Button>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {SERVER_POLICY_ROWS.map((row, rowIndex) => (
              <div key={rowIndex} className={row.cols === 3 ? 'sa-policy-row-3' : 'sa-policy-row-2'}>
                {row.keys.map(key => {
                  const field = FIELD_MAP.get(key);
                  if (!field) return null;
                  const overridden = ready && field.key in serverPatch;
                  const value = !ready
                    ? ''
                    : overridden
                      ? serverPatch[field.key]
                      : effectivePolicy?.effective?.[field.key] ?? field.defaultValue;
                  const source: PolicySource = !ready
                    ? 'default'
                    : overridden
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
                      disabled={fieldsDisabled}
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
            ))}
          </div>
        </div>
      )}
    </Dialog>
  );
}
