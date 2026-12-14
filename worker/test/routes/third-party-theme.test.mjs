import assert from 'node:assert/strict';
import { gzipSync } from 'fflate';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

const THEME_URL = 'https://github.com/o/r/releases/tag/v2';
const THEME_HTML = [
  '<!doctype html><html lang="zh-CN"><head>',
  '<title>Theme</title>',
  '<link rel="icon" href="/favicon.svg">',
  '<script src="/title-probe.js" async></script>',
  '<script type="module" src="/assets/index.js"></script>',
  '</head><body><div id="app"></div></body></html>',
].join('');

const files = new Map([
  ['index.html', THEME_HTML],
  ['assets/index.js', 'console.log("theme")'],
  ['assets/chunk.js', 'const u=`modulepreload`,d=function(e){return`/`+e},f={},p=function(e,t,n){};import("/assets/charts-CnsZ1jie.css")'],
  ['assets/index.css', 'body{background:url(/images/bg.png)}'],
  ['assets/app-abcdefgh.js', 'console.log("hashed")'],
  ['fonts/x.woff2', 'font-bytes'],
  ['images/logo/os-x.svg', '<svg></svg>'],
  ['style.css', '.x{color:red}'],
]);

function tarEntry(name, value) {
  const data = Buffer.from(value);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12);
  header[156] = 48;
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([header, data, padding]);
}
const releaseArchive = gzipSync(Buffer.concat([
  tarEntry('dist/index.html', '<!doctype html><html><head><title>Release theme</title><link href="/style.css"></head><body></body></html>'),
  tarEntry('dist/style.css', 'body{color:red}'),
  Buffer.alloc(1024),
]));
const mainArchive = gzipSync(Buffer.concat([
  ...[...files].map(([name, text]) => tarEntry(`dist/${name}`, text)), Buffer.alloc(1024),
]));
const checksum = async bytes => Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
const mainSha = await checksum(mainArchive);
const releaseSha = await checksum(releaseArchive);

const fetched = [];
const fetchStub = async (input) => {
  const url = typeof input === 'string' ? input : input.url;
  fetched.push(url);
  if (url === 'https://github.com/o/r/releases/download/v2/theme.tar.gz') {
    return files.has('index.html') ? new Response(mainArchive) : new Response('not found', { status: 404 });
  }
  if (url === 'https://github.com/o/r/releases/download/v1/theme.tar.gz') {
    return new Response(releaseArchive, { status: 200 });
  }
  return new Response('not found', { status: 404 });
};

let settingsRaw = JSON.stringify({ enabled: true, theme_url: THEME_URL });

const cacheStore = new Map();
const loader = createWorkerLoader({
  db: {
    getSetting: async (_database, key) => key === 'third_party_theme' ? settingsRaw : null,
    getSettingsByKeys: async () => ({}),
  },
  overrides: {
    'worker/src/routes/public.ts': {
      getPublicSettings: async () => ({ site_title: '站点名' }),
    },
  },
  globals: {
    fetch: fetchStub,
    caches: { default: {
      match: async key => cacheStore.get(key.url)?.clone(),
      put: async (key, response) => { cacheStore.set(key.url, response.clone()); },
      delete: async key => cacheStore.delete(key.url),
    } },
  },
});

const { thirdPartyThemeRoutes, invalidateThirdPartyThemeCache } = loader.load('worker/src/routes/third-party-theme.ts');

const BUILTIN_HTML = '<!doctype html><html><body>builtin</body></html>';
const env = {
  ASSETS: {
    fetch: async (request) => {
      const url = new URL(typeof request === 'string' ? request : request.url);
      if (url.pathname === '/index.html') {
        return new Response(BUILTIN_HTML, {
          status: 200,
          headers: { 'Content-Type': 'text/html', 'Cache-Control': 'public, max-age=0' },
        });
      }
      if (url.pathname === '/favicon-32x32.png') {
        return new Response('png-bytes', {
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600' },
        });
      }
      return new Response('asset not found', { status: 404 });
    },
  },
};

const get = (path, headers) => thirdPartyThemeRoutes.request(path, { method: 'GET', headers }, env);
const getHtml = (path) => get(path, { Accept: 'text/html,application/xhtml+xml' });

function setSettings(value) {
  settingsRaw = JSON.stringify({ ...value, sha256: value.sha256 || (value.theme_url === THEME_URL ? mainSha : releaseSha) });
  invalidateThirdPartyThemeCache();
}

// --- monitor 格式：首页与资源 ---
setSettings({ enabled: true, theme_url: THEME_URL });
{
  const res = await get('/');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('X-Third-Party-Theme'), 'upstream');
  assert.match(res.headers.get('Content-Security-Policy') || '', /script-src/);
  const html = await res.text();
  assert.match(html, /src="\/mt\/assets\/index\.js"/, '资源应挪到 /mt/ 下');
  assert.match(html, /src="\/mt\/title-probe\.js"/);
  assert.doesNotMatch(html, /<base /);
  assert.match(html, /<title>站点名<\/title>/);
}

{
  const res = await get('/mt/assets/index.js');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('Content-Type') || '', /javascript/);
  assert.equal(await res.text(), 'console.log("theme")');
  // 未哈希的文件仍按分支主题的短缓存，改完主题能及时生效。
   assert.equal(res.headers.get('Cache-Control'), 'public, max-age=300');

  const hashed = await get('/mt/assets/app-abcdefgh.js');
  assert.equal(hashed.status, 200);
  assert.equal(
    hashed.headers.get('Cache-Control'),
    'public, max-age=31536000, immutable',
    '带内容哈希的构建产物可以长缓存',
  );

  const chunk = await get('/mt/assets/chunk.js');
  assert.equal(chunk.status, 200);
  const chunkJs = await chunk.text();
  assert.match(chunkJs, /\/mt\/assets\/charts-CnsZ1jie\.css/, 'JS 动态导入里的绝对资源路径也要改写');
  assert.match(chunkJs, /return`\/mt\/`\+e/, 'module-preload helper must not escape the theme asset prefix');

  const css = await get('/mt/assets/index.css');
  assert.equal(css.status, 200);
  assert.match(await css.text(), /url\(\/mt\/images\/bg\.png\)/, 'CSS 里的绝对路径也要挪走');

  assert.equal((await get('/fonts/x.woff2')).status, 200);
  assert.equal((await get('/images/logo/os-x.svg')).status, 200);
  // 手写主题的根路径文件（crt 就是 /style.css + /app.js），枚举不出来，由兜底路由取上游。
  const rootCss = await get('/style.css');
  assert.equal(rootCss.status, 200);
  assert.equal(await rootCss.text(), '.x{color:red}');
  assert.equal((await get('/mt/evil.exe')).status, 404, '非白名单扩展名不代理');
}

// --- monitor 格式：客户端路由刷新回到主题 index ---
for (const path of ['/nodes', '/node/12', '/me', '/traffic', '/instance/abc', '/404']) {
  const res = await getHtml(path);
  assert.equal(res.status, 200, `${path} 应返回主题页面`);
  assert.match(await res.text(), /\/mt\/assets\/index\.js/, `${path} 应返回主题 index.html`);
}

// --- 内置路径不被主题接管 ---
{
  const res = await getHtml('/admin');
  assert.equal(res.status, 200);
  assert.equal(await res.text(), BUILTIN_HTML);
  assert.equal(res.headers.get('X-Third-Party-Theme'), 'builtin');
}

// --- 仓库根地址：按 Monitor 原版约定读取最新 Release 的 theme.tar.gz ---
setSettings({ enabled: true, theme_url: 'https://github.com/o/r/releases/tag/v1' });
{
  const res = await get('/');
  assert.equal(res.headers.get('X-Third-Party-Theme'), 'upstream');
  const html = await res.text();
  assert.match(html, /<title>站点名<\/title>/);
  assert.match(html, /href="\/style\.css"/);
  assert.ok(fetched.includes('https://github.com/o/r/releases/download/v1/theme.tar.gz'));
  const css = await get('/style.css');
  assert.equal(css.status, 200);
  assert.equal(await css.text(), 'body{color:red}');
  assert.match(css.headers.get('Server-Timing') || '', /desc="indexed"/, '归档资源应共享解压索引');
  const archiveFetches = fetched.filter(url => url === 'https://github.com/o/r/releases/download/v1/theme.tar.gz');
  assert.equal(archiveFetches.length, 1, '同一归档只应下载一次');

  const favicon = await get('/favicon.ico');
  assert.equal(favicon.status, 200, '主题未带 favicon.ico 时应回落到内置图标');
  assert.equal(favicon.headers.get('Content-Type'), 'image/png');
  assert.equal(favicon.headers.get('X-Third-Party-Theme'), 'asset-missing');
  assert.equal(favicon.headers.get('Cache-Control'), 'no-store');
  assert.equal(await favicon.text(), 'png-bytes');

  const missingAsset = await get('/does-not-exist.png');
  assert.equal(missingAsset.status, 404, '其余缺失静态资源不应回落成内置 index.html');
  assert.equal(missingAsset.headers.get('Cache-Control'), 'public, max-age=60', '缺失资源 404 应允许边缘短期缓存');

  // 模拟冷 isolate：共享同一个 caches.default，但不应再下载或解包归档。
  const fetchedBeforeCold = fetched.length;
  const coldLoader = createWorkerLoader({
    db: {
      getSetting: async (_database, key) => key === 'third_party_theme' ? settingsRaw : null,
      getSettingsByKeys: async () => ({}),
    },
    overrides: {
      'worker/src/routes/public.ts': {
        getPublicSettings: async () => ({ site_title: '站点名' }),
      },
    },
    globals: {
      fetch: fetchStub,
      caches: { default: {
        match: async key => cacheStore.get(key.url)?.clone(),
        put: async (key, response) => { cacheStore.set(key.url, response.clone()); },
        delete: async key => cacheStore.delete(key.url),
      } },
    },
  });
  const coldRoutes = coldLoader.load('worker/src/routes/third-party-theme.ts').thirdPartyThemeRoutes;
  const coldMissing = await coldRoutes.request('/does-not-exist.png', { method: 'GET' }, env);
  assert.equal(coldMissing.status, 404);
  assert.equal(coldMissing.headers.get('Cache-Control'), 'public, max-age=60');
  assert.equal(fetched.length, fetchedBeforeCold, '跨 isolate 应命中 caches.default 负缓存而不回源');
}

// --- 停用：首页回落内置 SPA，且不能被边缘缓存 ---
setSettings({ enabled: false, theme_url: THEME_URL });
{
  const res = await get('/');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('X-Third-Party-Theme'), 'disabled');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal(await res.text(), BUILTIN_HTML);
}

// --- 没有第三方主题配置：回落到内置 SPA ---
settingsRaw = null;
invalidateThirdPartyThemeCache();
{
  const res = await get('/');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('X-Third-Party-Theme'), 'disabled');
  assert.equal(await res.text(), BUILTIN_HTML);
}

// --- 上游 index.html 404：回落到内置并标注原因 ---
setSettings({ enabled: true, theme_url: THEME_URL });
{
  const saved = files.get('index.html');
  files.delete('index.html');
  cacheStore.clear();
  const { clearPublishedThemeCache, parseThemeUrl } = loader.load('worker/src/utils/third-party-theme.ts');
  await clearPublishedThemeCache(parseThemeUrl(THEME_URL, mainSha));
  try {
    const res = await get('/');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('X-Third-Party-Theme'), 'upstream-404');
    assert.equal(await res.text(), BUILTIN_HTML);
  } finally {
    files.set('index.html', saved);
  }
}

// --- 地址非法：解析时启用标记会被丢掉，仍回落内置 ---
setSettings({ enabled: true, theme_url: 'https://example.com/not-github' });
{
  const res = await get('/');
  assert.equal(res.headers.get('X-Third-Party-Theme'), 'disabled');
  assert.equal(await res.text(), BUILTIN_HTML);
}

// --- 没有 ASSETS 绑定时不要抛 500 ---
{
  const res = await thirdPartyThemeRoutes.request('/', { method: 'GET' }, {});
  assert.equal(res.status, 503);
}

console.log('third-party-theme route tests passed');
