import { useEffect, useState } from 'react';
import { Palette, RotateCcw } from 'lucide-react';
import { toast } from 'sonner';
import Loading from '../../components/Loading';
import { useApi } from '../../contexts/AuthContext';
import {
  Badge,
  Button,
  Card,
  CardHeader,
  FormInput,
  Notice,
  Switch,
} from '../../components/ui/minimal';

type ThirdPartyThemeProbe = {
  ok: boolean;
  status: number;
  version: string;
  error: string;
  tag: string;
  sha256: string;
};

type ThirdPartyThemeState = {
  enabled: boolean;
  theme_url: string;
  sha256: string;
  archive_url: string;
  probe: ThirdPartyThemeProbe | null;
};

const emptyThirdPartyTheme: ThirdPartyThemeState = {
  enabled: false,
  theme_url: '',
  sha256: '',
  archive_url: '',
  probe: null,
};

function readThirdPartyThemeState(payload: unknown): ThirdPartyThemeState {
  const record = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
  const probeRaw = record.probe;
  let probe: ThirdPartyThemeProbe | null = null;
  if (probeRaw && typeof probeRaw === 'object') {
    const value = probeRaw as Record<string, unknown>;
    probe = {
      ok: value.ok === true,
      status: Number(value.status) || 0,
      version: String(value.version || ''),
      error: String(value.error || ''),
      tag: String(value.tag || ''),
      sha256: String(value.sha256 || ''),
    };
  }
  return {
    enabled: record.enabled === true,
    theme_url: String(record.theme_url || ''),
    sha256: String(record.sha256 || ''),
    archive_url: String(record.archive_url || ''),
    probe,
  };
}

export default function AdminThemes() {
  const apiFetch = useApi();
  const [loading, setLoading] = useState(true);
  const [thirdPartyTheme, setThirdPartyTheme] = useState<ThirdPartyThemeState>(emptyThirdPartyTheme);
  const [thirdPartySaving, setThirdPartySaving] = useState(false);
  const [thirdPartyRefreshing, setThirdPartyRefreshing] = useState(false);

  async function loadThirdPartyTheme() {
    setLoading(true);
    try {
      const result = await apiFetch('/admin/third-party-theme');
      setThirdPartyTheme(readThirdPartyThemeState(result));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '第三方主题配置加载失败');
    } finally {
      setLoading(false);
    }
  }

  async function saveThirdPartyTheme() {
    setThirdPartySaving(true);
    try {
      const result = await apiFetch('/admin/third-party-theme', {
        method: 'POST',
        body: JSON.stringify({
          enabled: thirdPartyTheme.enabled,
          theme_url: thirdPartyTheme.theme_url,
          sha256: thirdPartyTheme.sha256,
        }),
      });
      if (result?.success) {
        const next = readThirdPartyThemeState(result);
        setThirdPartyTheme(next);
        if (next.enabled && next.probe && !next.probe.ok) {
          toast.error(`已保存，但上游不可用：${next.probe.error}`);
        } else {
          toast.success('第三方主题配置已保存');
        }
      } else {
        toast.error(result?.error || '第三方主题配置保存失败');
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '第三方主题配置保存失败');
    } finally {
      setThirdPartySaving(false);
    }
  }

  async function refreshThirdPartyTheme() {
    setThirdPartyRefreshing(true);
    try {
      const result = await apiFetch('/admin/third-party-theme/refresh', {
        method: 'POST',
      });
      if (result?.success) {
        const next = readThirdPartyThemeState(result);
        setThirdPartyTheme(next);
        if (next.enabled && next.probe && !next.probe.ok) {
          toast.error(`缓存已清理，但上游不可用：${next.probe.error}`);
        } else {
          toast.success('第三方主题缓存已刷新');
        }
      } else {
        toast.error(result?.error || '第三方主题缓存刷新失败');
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '第三方主题缓存刷新失败');
    } finally {
      setThirdPartyRefreshing(false);
    }
  }

  useEffect(() => {
    void loadThirdPartyTheme();
  }, []);

  if (loading) return <Loading />;

  return (
    <div className="sa-scope sa-page admin-themes-page">
      <div className="admin-parent-title-row">
        <div className="sa-page-title">
          <Palette size={20} />
          <span>主题管理</span>
        </div>
      </div>

      <Card>
        <CardHeader
          title="第三方主题"
          action={thirdPartyTheme.enabled ? <Badge variant="success">已启用</Badge> : <Badge variant="secondary">未启用</Badge>}
        />
        <div className="sa-card-body sa-thirdparty-body">
          <div className="sa-row">
            <div className="sa-row-label">
              <span className="sa-label">启用第三方主题</span>
            </div>
            <div className="sa-control">
              <Switch
                checked={thirdPartyTheme.enabled}
                onCheckedChange={(checked) => setThirdPartyTheme(current => ({ ...current, enabled: checked }))}
                aria-label="启用第三方主题"
              />
            </div>
          </div>
          <p className="sa-muted" style={{ fontSize: 12.5, lineHeight: 1.6, margin: 0 }}>
            启用后首页与详情页由 Monitor 主题接管。仓库地址默认跟随最新 Release（latest），也可以写具体 Release tag。Release 需要提供包含 <code>dist/index.html</code> 的 <code>theme.tar.gz</code>；归档 SHA-256 会自动与 GitHub Release 资产摘要比对，无需手工填写。若想锁定已审核的归档字节，可填写可选 SHA-256。
          </p>
          <FormInput
            label="主题仓库地址"
            placeholder="https://github.com/owner/repo（默认 latest）"
            value={thirdPartyTheme.theme_url}
            onChange={(next) => setThirdPartyTheme(current => ({ ...current, theme_url: next }))}
          />
          <FormInput
            label="归档 SHA-256（可选，留空自动比对）"
            placeholder="留空则自动使用 GitHub Release 资产摘要"
            value={thirdPartyTheme.sha256}
            onChange={next => setThirdPartyTheme(current => ({ ...current, sha256: next }))}
          />
          {thirdPartyTheme.archive_url ? (
            <p className="sa-muted" style={{ fontSize: 12, margin: 0 }}>归档地址：{thirdPartyTheme.archive_url}</p>
          ) : null}
          {thirdPartyTheme.enabled && thirdPartyTheme.probe ? (
            thirdPartyTheme.probe.ok ? (
              <Notice tone="success" title="上游探活正常">
                HTTP {thirdPartyTheme.probe.status}
                {thirdPartyTheme.probe.tag ? ` · ${thirdPartyTheme.probe.tag}` : ''}
                {thirdPartyTheme.probe.version ? ` · ${thirdPartyTheme.probe.version}` : ''}
                {thirdPartyTheme.probe.sha256 ? ` · sha256:${thirdPartyTheme.probe.sha256.slice(0, 12)}…` : ''}
              </Notice>
            ) : (
              <Notice tone="warning" title="上游不可用">
                {thirdPartyTheme.probe.error}
                {thirdPartyTheme.probe.status ? `（HTTP ${thirdPartyTheme.probe.status}）` : ''}。首页会继续显示默认页面。
              </Notice>
            )
          ) : null}
          <div className="sa-page-actions">
            <Button disabled={thirdPartySaving} onClick={() => void saveThirdPartyTheme()}>
              {thirdPartySaving ? '保存中…' : '保存配置'}
            </Button>
            <Button variant="outline" disabled={thirdPartyRefreshing} onClick={() => void refreshThirdPartyTheme()}>
              <RotateCcw size={14} /> {thirdPartyRefreshing ? '刷新中…' : '刷新缓存'}
            </Button>
          </div>
        </div>
      </Card>
    </div>
  );
}
