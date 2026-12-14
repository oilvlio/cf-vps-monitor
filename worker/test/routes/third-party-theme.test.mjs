import assert from 'node:assert/strict';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

const THEME_HTML = [
  '<!doctype html><html lang="zh-CN"><head>',
  '<meta name="theme-version" content="2.0.0">',
  '<title>Theme</title>',
  '<script type="module" src="/mt/assets/index.js"></script>',
  '</head><body><div id="app"></div></body></html>',
].join('');

const BUILTIN_HTML = '<!doctype html><html><head><title>Builtin</title></head><body>builtin</body></html>';

let hasBundledTheme = true;
let siteTitle = '站点名';

const loader = createWorkerLoader({
  db: {
    getSettingsByKeys: async () => ({}),
  },
  overrides: {
    'worker/src/routes/public.ts': {
      getPublicSettings: async () => ({ site_title: siteTitle }),
    },
  },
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
      if (url.pathname === '/index.html') {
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
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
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
