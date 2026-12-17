import { useEffect, useState } from 'react';
import { Palette } from 'lucide-react';
import Loading from '../../components/Loading';
import {
  Badge,
  Card,
  CardHeader,
  Notice,
} from '../../components/ui/minimal';

type BundledThemeState = {
  bundled: boolean;
  name: string;
  short: string;
  version: string;
};

const emptyState: BundledThemeState = {
  bundled: false,
  name: '',
  short: '',
  version: '',
};

export default function AdminThemes() {
  const [loading, setLoading] = useState(true);
  const [themeState, setThemeState] = useState<BundledThemeState>(emptyState);

  useEffect(() => {
    let active = true;
    async function detectBundledTheme() {
      try {
        // Check Worker response header on '/' instead of '/mt/index.html' directly,
        // because static-asset SPA fallback returns 200 '/index.html' when '/mt/' is absent.
        const rootRes = await fetch('/', { method: 'HEAD', cache: 'no-store' });
        const themeHeader = rootRes.headers.get('X-Third-Party-Theme');
        if (!rootRes.ok || themeHeader !== 'bundled') {
          if (active) setThemeState(emptyState);
          return;
        }
        let name = '';
        let short = '';
        let version = rootRes.headers.get('X-Third-Party-Theme-Version') || '';
        const manifestRes = await fetch('/mt/theme.json', { cache: 'no-store' }).catch(() => null);
        const contentType = (manifestRes?.headers.get('Content-Type') || '').toLowerCase();
        if (manifestRes?.ok && contentType.includes('json')) {
          const manifest = await manifestRes.json().catch(() => null) as Record<string, unknown> | null;
          if (manifest && typeof manifest === 'object') {
            name = typeof manifest.name === 'string' ? manifest.name : '';
            short = typeof manifest.short === 'string' ? manifest.short : '';
            if (typeof manifest.version === 'string' && manifest.version) {
              version = manifest.version;
            }
          }
        }
        if (active) {
          setThemeState({ bundled: true, name, short, version });
        }
      } catch {
        if (active) setThemeState(emptyState);
      } finally {
        if (active) setLoading(false);
      }
    }
    void detectBundledTheme();
    return () => {
      active = false;
    };
  }, []);

  if (loading) return <Loading />;

  const summary = [themeState.name, themeState.short, themeState.version]
    .filter(Boolean)
    .join(' · ');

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
          title="第三方主题（构建时打包）"
          action={themeState.bundled ? <Badge variant="success">已打包</Badge> : <Badge variant="secondary">未打包</Badge>}
        />
        <div className="sa-card-body sa-thirdparty-body">
          {themeState.bundled ? (
            <Notice tone="success" title="已加载构建时打包的第三方主题">
              当前首页由 <code>frontend/dist/mt/</code> 中的第三方主题提供服务
              {summary ? `（${summary}）` : ''}。站点标题仍由后台设置实时注入。
            </Notice>
          ) : (
            <Notice tone="info" title="当前使用内置默认主题">
              构建时未指定 <code>THEME_URL</code>，首页使用内置 React 前端。
            </Notice>
          )}
          <p className="sa-muted" style={{ fontSize: 12.5, lineHeight: 1.6, margin: 0 }}>
            第三方主题在前端构建阶段由 <code>scripts/fetch-third-party-theme.mjs</code> 拉取并写入{' '}
            <code>frontend/dist/mt/</code>，由环境变量 <code>THEME_URL</code>、<code>tag</code>（或{' '}
            <code>THEME_TAG</code>）与可选的 <code>sha256</code>（或 <code>THEME_SHA256</code>；未填时自动使用 GitHub Release 提供的 digest 校验）决定。如需切换或更新主题，请修改构建环境变量后重新构建并部署。
          </p>
        </div>
      </Card>
    </div>
  );
}
