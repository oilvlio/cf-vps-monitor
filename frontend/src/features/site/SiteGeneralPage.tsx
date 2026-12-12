import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Save } from 'lucide-react';
import { useApi } from '../../contexts/AuthContext';
import { Button, Card, CardHeader, InfoTip, Rows, SwitchRow } from '../../components/ui/minimal';

export default function SiteGeneralPage() {
  const apiFetch = useApi();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<Record<string, string>>({});

  const loadSettings = useCallback(async () => {
    setLoading(true);
    try {
      const [siteRes, generalRes] = await Promise.all([
        apiFetch<Record<string, string>>('/admin/settings?scope=site'),
        apiFetch<Record<string, string>>('/admin/settings?scope=general'),
      ]);
      setForm({ ...siteRes, ...generalRes });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '加载站点设置失败');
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
        language: form.language ?? 'zh-CN',
        script_domain: form.script_domain ?? '',
        turnstile_enabled: form.turnstile_enabled ?? 'false',
        turnstile_site_key: form.turnstile_site_key ?? '',
        turnstile_secret_key: form.turnstile_secret_key ?? '',
      };
      await apiFetch('/admin/settings', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      toast.success('站点信息已保存');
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
          <p className="sa-page-desc">配置站点标题、语言、安装脚本域名与登录人机验证。</p>
        </div>
        <Button size="sm" onClick={() => void handleSave()} disabled={saving || loading}>
          <Save size={14} /> {saving ? '保存中…' : '保存'}
        </Button>
      </div>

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

            <div className="sa-form-field">
              <label htmlFor="site-language" className="sa-form-label">默认语言</label>
              <select
                id="site-language"
                className="sa-input sa-select"
                value={form.language || 'zh-CN'}
                onChange={(e) => update('language', e.target.value)}
                style={{ width: '100%' }}
              >
                <option value="zh-CN">简体中文 (zh-CN)</option>
                <option value="en-US">English (en-US)</option>
              </select>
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

      <Card>
        <CardHeader title="Cloudflare Turnstile" description="为管理员登录开启人机验证。" />
        <Rows>
          <SwitchRow
            label="启用 Turnstile 验证"
            checked={form.turnstile_enabled === 'true'}
            onCheckedChange={(checked) => update('turnstile_enabled', checked ? 'true' : 'false')}
          />
        </Rows>
        {form.turnstile_enabled === 'true' && (
          <div className="sa-card-body" style={{ borderTop: '1px solid var(--sa-border)' }}>
            <div className="sa-form-grid">
              <div className="sa-form-field">
                <label htmlFor="turnstile-site-key" className="sa-form-label">Site Key</label>
                <input
                  id="turnstile-site-key"
                  type="text"
                  className="sa-input"
                  value={form.turnstile_site_key || ''}
                  onChange={(e) => update('turnstile_site_key', e.target.value)}
                />
              </div>
              <div className="sa-form-field">
                <label htmlFor="turnstile-secret-key" className="sa-form-label">Secret Key</label>
                <input
                  id="turnstile-secret-key"
                  type="password"
                  className="sa-input"
                  value={form.turnstile_secret_key || ''}
                  onChange={(e) => update('turnstile_secret_key', e.target.value)}
                />
              </div>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}
