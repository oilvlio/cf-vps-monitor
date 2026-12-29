import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Info, Save } from 'lucide-react';
import { useApi } from '../../contexts/AuthContext';
import { Button, Card, CardHeader, Notice, Switch } from '../../components/ui/minimal';
import { notifyPublicDataUpdated } from '../../utils/publicDataEvents';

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

export default function SiteDataPage() {
  const apiFetch = useApi();
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<Record<string, string>>({});

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await apiFetch<Record<string, string>>('/admin/settings?scope=general');
      setForm(res || {});
      setLoaded(true);
    } catch (error) {
      const msg = error instanceof Error ? error.message : '加载数据保留设置失败';
      setLoadError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  }, [apiFetch]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const update = (key: string, value: string) => {
    setForm(prev => ({ ...prev, [key]: value }));
  };

  const handleSave = async () => {
    const recordPreserveTime = form.record_preserve_time?.trim() || '72';
    const pingRecordPreserveTime = form.ping_record_preserve_time?.trim() || '72';
    const rollupPreserveTime = form.rollup_preserve_time?.trim() || '360';
    const auditLogPreserveTime = form.audit_log_preserve_time?.trim() || '360';
    const rawMax = Math.max(Number(recordPreserveTime), Number(pingRecordPreserveTime));
    const rollupHours = Number(rollupPreserveTime);
    if (rollupHours <= rawMax + 2) {
      toast.error(`汇总保留期必须大于原始保留期最大值加 2 小时（至少 ${rawMax + 3} 小时）`);
      return;
    }
    setSaving(true);
    try {
      await apiFetch('/admin/settings', {
        method: 'POST',
        body: JSON.stringify({
          record_enabled: form.record_enabled ?? 'true',
          record_preserve_time: recordPreserveTime,
          ping_record_preserve_time: pingRecordPreserveTime,
          rollup_preserve_time: rollupPreserveTime,
          rollup_bucket_minutes: form.rollup_bucket_minutes ?? '6',
          audit_log_preserve_time: auditLogPreserveTime,
        }),
      });
      toast.success('数据保留设置已保存');
      notifyPublicDataUpdated({ force: true });
      await loadSettings();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="sa-page">
      <div className="sa-page-head">
        <div>
          <h1 className="sa-page-title">数据保留与持久化</h1>
          <p className="sa-page-desc">
            控制监控历史、延迟快照、汇总表与审计日志的落库与保留周期（说明悬停 <code style={{ fontSize: 12 }}>ⓘ</code> 查看）。
          </p>
        </div>
        <Button size="sm" onClick={() => void handleSave()} disabled={saving || loading || !loaded}>
          <Save size={14} /> {saving ? '保存中…' : '保存'}
        </Button>
      </div>

      {loadError && (
        <div className="sa-alert" role="alert">
          <span>加载失败：{loadError}</span>
          <Button variant="outline" size="sm" onClick={() => void loadSettings()} disabled={loading}>重试</Button>
        </div>
      )}

      <Notice>
        汇总层保留时长（rollup_preserve_time）必须严格大于主机原始数据与延迟原始数据的保留时长最大值加 2 小时。
      </Notice>

      <Card>
        <CardHeader title="持久化开关" />
        <div style={{ padding: 14, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 12 }}>
          <div style={{ ...CELL_STYLE, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 500 }}>
              <span>启用历史记录持久化</span>
              <HintIcon text="关闭后仅保留实时内存看板，不向数据库写入历史记录。" />
            </div>
            <Switch
              checked={form.record_enabled !== 'false'}
              onCheckedChange={(checked) => update('record_enabled', checked ? 'true' : 'false')}
            />
          </div>

          <div style={CELL_STYLE}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 500 }}>
              <span>原始数据存储引擎</span>
              <HintIcon text="已改为部署期环境变量 RAW_STORAGE_BACKEND（d1 / supabase）控制，账期流量统计始终位于主库 DB。" />
            </div>
            <div className="sa-muted" style={{ fontSize: 12 }}>
              由部署期环境变量 <code>RAW_STORAGE_BACKEND</code> 控制（<code>d1</code> 或 <code>supabase</code>）。
            </div>
          </div>
        </div>
      </Card>

      <Card>
        <CardHeader title="保留时长（小时）" />
        <div style={{ padding: 14, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 12 }}>
          <div style={CELL_STYLE}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 500 }}>
              <span>主机监控原始记录 (record_preserve_time)</span>
              <HintIcon text="48 ~ 720 小时，默认 72 小时（3 天）。" />
            </div>
            <input
              type="number"
              className="sa-input"
              value={form.record_preserve_time ?? '72'}
              onChange={(e) => update('record_preserve_time', e.target.value)}
            />
          </div>

          <div style={CELL_STYLE}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 500 }}>
              <span>延迟探测原始记录 (ping_record_preserve_time)</span>
              <HintIcon text="48 ~ 720 小时，默认 72 小时（3 天）。" />
            </div>
            <input
              type="number"
              className="sa-input"
              value={form.ping_record_preserve_time ?? '72'}
              onChange={(e) => update('ping_record_preserve_time', e.target.value)}
            />
          </div>

          <div style={CELL_STYLE}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 500 }}>
              <span>汇总数据保留 (rollup_preserve_time)</span>
              <HintIcon text="168 ~ 750 小时，默认 360 小时。" />
            </div>
            <input
              type="number"
              className="sa-input"
              value={form.rollup_preserve_time ?? '360'}
              onChange={(e) => update('rollup_preserve_time', e.target.value)}
            />
          </div>

          <div style={CELL_STYLE}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 500 }}>
              <span>汇总分桶粒度 (rollup_bucket_minutes)</span>
              <HintIcon text="仅对后续新写入的 D1 汇总桶生效（需为 6 分钟整数倍以对齐 Cron）；调大可按比例降低 D1 写入行数与存储占用。" />
            </div>
            <select
              className="sa-input"
              value={form.rollup_bucket_minutes ?? '6'}
              onChange={(e) => update('rollup_bucket_minutes', e.target.value)}
            >
              <option value="6">6 分钟（默认）</option>
              <option value="12">12 分钟（约省 50% 写入）</option>
              <option value="18">18 分钟（约省 67% 写入）</option>
              <option value="30">30 分钟（约省 80% 写入）</option>
            </select>
          </div>

          <div style={CELL_STYLE}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 500 }}>
              <span>审计日志保留 (audit_log_preserve_time)</span>
              <HintIcon text="24 ~ 750 小时，默认 360 小时。" />
            </div>
            <input
              type="number"
              className="sa-input"
              value={form.audit_log_preserve_time ?? '360'}
              onChange={(e) => update('audit_log_preserve_time', e.target.value)}
            />
          </div>
        </div>
      </Card>
    </div>
  );
}
