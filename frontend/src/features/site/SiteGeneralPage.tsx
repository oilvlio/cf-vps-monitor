import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Save } from 'lucide-react';
import { useApi } from '../../contexts/AuthContext';
import { Button, Card, CardHeader, InfoTip } from '../../components/ui/minimal';
import { notifyPublicDataUpdated } from '../../utils/publicDataEvents';

export default function SiteGeneralPage() {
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
      const siteRes = await apiFetch<Record<string, string>>('/admin/settings?scope=site');
      setForm(siteRes || {});
      setLoaded(true);
    } catch (error) {
      const msg = error instanceof Error ? error.message : '加载站点设置失败';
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
    setSaving(true);
    try {
      const payload = {
        site_title: form.site_title ?? 'CF VPS Monitor',
        site_subtitle: form.site_subtitle ?? '',
        site_description: form.site_description ?? '',
        script_domain: form.script_domain ?? '',
      };
      await apiFetch('/admin/settings', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      toast.success('站点信息已保存');
      notifyPublicDataUpdated({ force: true });
      await loadSettings();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存站点信息失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="sa-page admin-settings-body">
      <div className="sa-page-head">
        <div>
          <h1 className="sa-page-title">站点信息</h1>
          <p className="sa-page-desc">配置站点标题与安装脚本域名。</p>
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

      <Card>
        <CardHeader title="基础信息" description="公开首页与安装命令使用的站点属性。" />
        <div className="sa-card-body">
          <div className="sa-form-grid">
            <div className="sa-form-field">
              <label htmlFor="site-title" className="sa-form-label">站点标题</label>
              <input
                id="site-title"
                type="text"
                className="sa-input"
                value={form.site_title || ''}
                onChange={(e) => update('site_title', e.target.value)}
              />
            </div>

            <div className="sa-form-field">
              <label htmlFor="site-subtitle" className="sa-form-label">站点副标题</label>
              <input
                id="site-subtitle"
                type="text"
                className="sa-input"
                value={form.site_subtitle || ''}
                onChange={(e) => update('site_subtitle', e.target.value)}
              />
            </div>

            <div className="sa-form-field">
              <label htmlFor="site-description" className="sa-form-label">站点描述</label>
              <input
                id="site-description"
                type="text"
                className="sa-input"
                value={form.site_description || ''}
                onChange={(e) => update('site_description', e.target.value)}
              />
            </div>

            <div className="sa-form-field sa-form-span">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <label htmlFor="site-script-domain" className="sa-form-label">脚本域名 (Script Domain)</label>
                <InfoTip text="生成安装命令时使用的面板访问域名，留空自动使用当前域名。" />
              </div>
              <input
                id="site-script-domain"
                type="text"
                className="sa-input"
                value={form.script_domain || ''}
                onChange={(e) => update('script_domain', e.target.value)}
                placeholder="https://status.example.com"
              />
            </div>
          </div>
        </div>
      </Card>
    </div>
  );
}
