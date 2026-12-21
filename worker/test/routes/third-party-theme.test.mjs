import assert from 'node:assert/strict';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

const THEME_HTML = [
  '<!doctype html><html lang="zh-CN"><head>',
  '<meta name="theme-version" content="2.0.0">',
  '<title>我的探针 &lt;Monitor&gt;</title>',
  '<script type="module" src="/mt/assets/index.js"></script>',
  '</head><body><div id="app"></div></body></html>',
].join('');

const BUILTIN_HTML = '<!doctype html><html><head><title>Builtin</title></head><body>builtin</body></html>';

let hasBundledTheme = true;
let siteTitle = '站点名';

// 最小化的 Cache API 替身：按 URL 存取 Response，用于验证根页面边缘缓存。
const edgeStore = new Map();
const edgeCacheStats = { matches: 0, puts: 0 };
const fakeCaches = {
  default: {
    match: async (request) => {
      edgeCacheStats.matches += 1;
      const hit = edgeStore.get(request.url);
      return hit ? hit.clone() : undefined;
    },
    put: async (request, response) => {
      edgeCacheStats.puts += 1;
      edgeStore.set(request.url, response.clone());
    },
    delete: async (request) => edgeStore.delete(request.url),
  },
};
const resetEdgeCache = () => {
  edgeStore.clear();
  edgeCacheStats.matches = 0;
  edgeCacheStats.puts = 0;
};

const loader = createWorkerLoader({
  db: {
    getSettingsByKeys: async () => ({}),
  },
  overrides: {
    'worker/src/routes/public.ts': {
      getPublicSettings: async () => ({ site_title: siteTitle }),
      thirdPartyThemeRootCacheRequest: () =>
        new Request('https://cf-monitor.internal/cache/third-party-theme/root/v1', { method: 'GET' }),
    },
  },
  globals: { caches: fakeCaches },
});

const { thirdPartyThemeRoutes } = loader.load('worker/src/routes/third-party-theme.ts');

const env = {
  ASSETS: {
    fetch: async (request) => {
      const url = new URL(typeof request === 'string' ? request : request.url);
      if (url.pathname === '/mt/index.html') {
        if (!hasBundledTheme) return new Response('not found', { status: 404 });
        return new Response(THEME_HTML, {
          status: 200,
          headers: { 'Content-Type': 'text/html;charset=UTF-8' },
        });
      }
      if (url.pathname === '/mt/assets/index.js') {
        if (!hasBundledTheme) return new Response('not found', { status: 404 });
        return new Response('console.log("theme")', {
          status: 200,
          headers: { 'Content-Type': 'application/javascript;charset=UTF-8' },
        });
      }
      if (url.pathname === '/mt/style.css') {
        if (!hasBundledTheme) return new Response('not found', { status: 404 });
        return new Response('.x{color:red}', {
          status: 200,
          headers: { 'Content-Type': 'text/css;charset=UTF-8' },
        });
      }
      if (url.pathname === '/admin/index.html' || url.pathname === '/index.html') {
        return new Response(BUILTIN_HTML, {
          status: 200,
          headers: { 'Content-Type': 'text/html', 'Cache-Control': 'public, max-age=0' },
        });
      }
      if (url.pathname === '/favicon-32x32.png') {
        return new Response('png-bytes', {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      }
      return new Response('asset not found', { status: 404 });
    },
  },
};

const get = (path, headers) => thirdPartyThemeRoutes.request(path, { method: 'GET', headers }, env);

// --- 已打包第三方主题：/ 注入标题，/mt 重定向，/mt/* 返回静态资源 ---
{
  hasBundledTheme = true;
  siteTitle = '我的探针 <Monitor>';
  const res = await get('/');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('X-Third-Party-Theme'), 'bundled');
  assert.equal(res.headers.get('X-Third-Party-Theme-Version'), '2.0.0');
  assert.equal(res.headers.get('X-Third-Party-Theme-Cache'), 'miss');
  assert.match(res.headers.get('Cache-Control'), /^public, max-age=60, s-maxage=60, stale-while-revalidate=120$/);
  const html = await res.text();
  assert.match(html, /<title>我的探针 &lt;Monitor&gt;<\/title>/);
  assert.match(html, /src="\/mt\/assets\/index\.js"/);

  const mtRedirect = await get('/mt');
  assert.equal(mtRedirect.status, 302);
  assert.equal(mtRedirect.headers.get('Location'), '/');

  const asset = await get('/mt/assets/index.js');
  assert.equal(asset.status, 200);
  assert.equal(await asset.text(), 'console.log("theme")');

  const rootCss = await get('/style.css');
  assert.equal(rootCss.status, 200);
  assert.equal(await rootCss.text(), '.x{color:red}');

  const spaRoute = await get('/instance/abc', { Accept: 'text/html' });
  assert.equal(spaRoute.status, 200);
  assert.equal(spaRoute.headers.get('X-Third-Party-Theme'), 'bundled');
  assert.match(await spaRoute.text(), /<title>我的探针 &lt;Monitor&gt;<\/title>/);
}

// --- 根页面边缘缓存：第二次请求命中缓存，并保留主题响应头 ---
{
  hasBundledTheme = true;
  siteTitle = '缓存站名';
  resetEdgeCache();

  const first = await get('/');
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('X-Third-Party-Theme-Cache'), 'miss');
  await first.text();
  assert.equal(edgeCacheStats.puts, 1);

  // 命中缓存后即使标题变了也应返回缓存内容（失效由 purgeThirdPartyThemeRootCache 负责）。
  siteTitle = '不应出现';
  const second = await get('/');
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('X-Third-Party-Theme-Cache'), 'edge-hit');
  assert.equal(second.headers.get('X-Third-Party-Theme'), 'bundled');
  assert.equal(second.headers.get('X-Third-Party-Theme-Version'), '2.0.0');
  assert.match(await second.text(), /<title>我的探针 &lt;Monitor&gt;<\/title>/);
  assert.equal(edgeCacheStats.puts, 1);

  resetEdgeCache();
}

// --- 内置路径始终走内置前端 ---
{
  const adminRes = await get('/admin/servers', { Accept: 'text/html' });
  assert.equal(adminRes.status, 200);
  assert.equal(adminRes.headers.get('X-Third-Party-Theme'), 'builtin');
  assert.equal(await adminRes.text(), BUILTIN_HTML);

  const apiRes = await get('/api/unknown');
  assert.equal(apiRes.status, 404);
}

// --- 未打包第三方主题：/ 回落内置前端 ---
{
  resetEdgeCache();
  hasBundledTheme = false;
  const res = await get('/');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('X-Third-Party-Theme'), 'disabled');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal(await res.text(), BUILTIN_HTML);

  const favicon = await get('/favicon.ico');
  assert.equal(favicon.status, 200);
  assert.equal(await favicon.text(), 'png-bytes');
}

// --- 缺少 ASSETS 绑定时返回 503 ---
{
  const res = await thirdPartyThemeRoutes.request('/', { method: 'GET' }, {});
  assert.equal(res.status, 503);
}

console.log('third-party-theme route tests passed');
