import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { RefreshCw, Save } from 'lucide-react';
import { useApi } from '../../contexts/AuthContext';
import { Button, Card, CardHeader, Notice } from '../../components/ui/minimal';
import { notifyPublicDataUpdated } from '../../utils/publicDataEvents';
import { PolicyField } from '../../components/admin/PolicyField';
import { confirmDiscard } from '../../utils/confirmDiscard';
import { POLICY_FIELDS, type PolicyFieldMeta, type PolicyKey, type PolicySource } from './policySchema';

interface PolicyResponse {
  scope: 'global' | 'server';
  scope_id: string;
  patch: Record<string, unknown>;
  effective?: Record<string, unknown>;
  sources?: Record<PolicyKey, PolicySource>;
  impact?: {
    affected_total?: number;
    online?: number;
    offline?: number;
    total?: number;
  };
}

const FIELD_MAP = new Map<PolicyKey, PolicyFieldMeta>(POLICY_FIELDS.map(f => [f.key, f]));

const BASIC_KEYS: PolicyKey[] = [
  'report.activeIntervalSec',
  'report.idleIntervalSec',
  'viewer.holdSec',
  'runtime.reconnectSec',
  'runtime.logLevel',
];

const PUBLIC_IP_META_KEYS: PolicyKey[] = [
  'publicIp.probe',
  'publicIp.okTtlSec',
  'publicIp.retryTtlSec',
];

const PUBLIC_IP_URL_KEYS: PolicyKey[] = [
  'publicIp.v4Urls',
  'publicIp.v6Urls',
];

const GEOIP_KEYS: PolicyKey[] = [
  'geoip.enabled',
  'geoip.url',
];

function pickFields(keys: PolicyKey[]): PolicyFieldMeta[] {
  return keys.map(k => FIELD_MAP.get(k)).filter((f): f is PolicyFieldMeta => Boolean(f));
}

export default function AgentPolicyPage() {
  const apiFetch = useApi();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const [savedPatch, setSavedPatch] = useState<Record<string, unknown>>({});
  const [draftPatch, setDraftPatch] = useState<Record<string, unknown>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [impactMsg, setImpactMsg] = useState<string | null>(null);

  const loadPolicy = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const globalRes = await apiFetch<PolicyResponse>('/admin/agent-policy/global');
      const p = globalRes.patch ?? {};
      setSavedPatch(p);
      setDraftPatch({ ...p });
      setLoaded(true);
    } catch (error) {
      const msg = error instanceof Error ? error.message : '加载策略失败';
      setLoadError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  }, [apiFetch]);

  useEffect(() => {
    void loadPolicy();
  }, [loadPolicy]);

  const dirty = useMemo(() => {
    return JSON.stringify(draftPatch) !== JSON.stringify(savedPatch);
  }, [draftPatch, savedPatch]);

  const handleSave = async () => {
    setSaving(true);
    setImpactMsg(null);
    try {
      const payload: Record<string, unknown> = {};
      const allKeys = new Set([...Object.keys(savedPatch), ...Object.keys(draftPatch)]);
      for (const k of allKeys) {
        if (k in draftPatch) payload[k] = draftPatch[k];
        else payload[k] = null;
      }

      const res = await apiFetch<PolicyResponse>('/admin/agent-policy/global', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      toast.success('运行策略已保存');
      notifyPublicDataUpdated({ force: true });
      await loadPolicy();
      // 放在重新加载之后，避免提示被清掉。
      if (res.impact) {
        const total = res.impact.affected_total ?? res.impact.total ?? 0;
        const offline = res.impact.offline ?? 0;
        const online = res.impact.online ?? Math.max(0, total - offline);
        setImpactMsg(`将影响 ${total} 台服务器（在线 ${online} 台已推送，离线 ${offline} 台上线后生效）`);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存策略失败');
    } finally {
      setSaving(false);
    }
  };

  const getFieldState = (key: PolicyKey): { value: unknown; source: PolicySource; overridden: boolean } => {
    if (key in draftPatch) {
      return { value: draftPatch[key], source: 'global', overridden: true };
    }
    const meta = FIELD_MAP.get(key);
    return { value: meta?.defaultValue, source: 'default', overridden: false };
  };

  const basicFields = useMemo(() => pickFields(BASIC_KEYS), []);
  const publicIpMetaFields = useMemo(() => pickFields(PUBLIC_IP_META_KEYS), []);
  const publicIpUrlFields = useMemo(() => pickFields(PUBLIC_IP_URL_KEYS), []);
  const geoipFields = useMemo(() => pickFields(GEOIP_KEYS), []);

  const renderFieldCard = (field: PolicyFieldMeta) => {
    const state = getFieldState(field.key);
    return (
      <PolicyField
        key={field.key}
        meta={field}
        value={state.value}
        source={state.source}
        overridden={state.overridden}
        disabled={saving || loading}
        onChange={(nextVal) => {
          setDraftPatch(prev => ({ ...prev, [field.key]: nextVal }));
        }}
        onReset={() => {
          setDraftPatch(prev => {
            const next = { ...prev };
            delete next[field.key];
            return next;
          });
        }}
      />
    );
  };

  return (
    <div className="sa-page">
      <div className="sa-page-head">
        <div>
          <h1 className="sa-page-title">Agent 策略</h1>
          <p className="sa-page-desc">
            生效优先级：系统默认 → 全局 → 单机（说明悬停 <code style={{ fontSize: 12 }}>ⓘ</code> 查看，单机覆盖请在服务器列表的「Agent」中配置，延迟探测间隔请在「探测任务」中配置）。
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <Button variant="outline" size="sm" onClick={() => { if (dirty && !confirmDiscard()) return; setImpactMsg(null); void loadPolicy(); }} disabled={loading}>
            <RefreshCw size={14} /> 刷新
          </Button>
          <Button size="sm" onClick={() => void handleSave()} disabled={saving || loading || !loaded || !dirty}>
            <Save size={14} /> {saving ? '保存中…' : '保存并下发'}
          </Button>
        </div>
      </div>

      {loadError && (
        <div className="sa-alert" role="alert">
          <span>加载失败：{loadError}</span>
          <Button variant="outline" size="sm" onClick={() => void loadPolicy()} disabled={loading}>重试</Button>
        </div>
      )}

      {impactMsg && (
        <Notice tone="success">
          策略已保存并向在线探针推送：{impactMsg}。
        </Notice>
      )}

      {loaded && (
        <>
        <Card>
          <CardHeader title="基础运行" description="上报频率、观看保持、断线重连与日志级别。" />
          <div className="sa-policy-grid">
            {basicFields.map(renderFieldCard)}
          </div>
        </Card>

        <Card>
          <CardHeader title="公网 IP 探测" description="探测模式、缓存周期与自定义探测地址列表。" />
          <div className="sa-policy-sections">
            <div className="sa-policy-row-3">
              {publicIpMetaFields.map(renderFieldCard)}
            </div>
            <div className="sa-policy-row-2">
              {publicIpUrlFields.map(renderFieldCard)}
            </div>
          </div>
        </Card>

        <Card>
          <CardHeader title="GeoIP 归属地" description="根据节点公网 IP 自动识别国家与地区旗帜。" />
          <div className="sa-policy-sections">
            <div className="sa-policy-row-2">
              {geoipFields.map(renderFieldCard)}
            </div>
          </div>
        </Card>
        </>
      )}
    </div>
  );
}
