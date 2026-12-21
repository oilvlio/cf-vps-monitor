/**
 * Monitor 第三方主题托管：构建时打包进 `frontend/dist/mt/`，
 * Worker 仅负责 `/`（及主题 SPA 路由）的标题注入与静态资源回落。
 *
 * `/admin` 始终是 cf-vps-monitor 自己的 React 应用。
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Bindings, Variables } from '../index';
import { readThemeVersion } from '../utils/third-party-theme';
import { thirdPartyThemeRootCacheRequest } from './public';

type ThemeContext = Context<{ Bindings: Bindings; Variables: Variables }>;

const BUILTIN_PATH_PREFIXES = ['/admin', '/login', '/db-init', '/agent', '/assets', '/ping'];

function isBuiltinPath(path: string): boolean {
  if (path === '/api' || path.startsWith('/api/')) return true;
  return BUILTIN_PATH_PREFIXES.some(prefix => path === prefix || path.startsWith(`${prefix}/`));
}

function isUnexpectedSpaFallback(path: string, response: Response): boolean {
  if (!response.ok || /\.html?$/i.test(path)) return false;
  const contentType = (response.headers.get('Content-Type') || '').toLowerCase();
  return contentType.includes('text/html');
}

/** `[assets] binding = "ASSETS"` 缺失时不要直接抛 500。 */
function assetsBinding(c: ThemeContext): Fetcher | null {
  const assets = c.env.ASSETS;
  return assets && typeof assets.fetch === 'function' ? assets : null;
}

async function fallbackToBuiltIn(c: ThemeContext, reason: string): Promise<Response> {
  const assets = assetsBinding(c);
  if (!assets) return c.text('ASSETS binding is not configured', 503);
  const url = new URL(c.req.url);
  let response: Response;
  if (reason === 'builtin' && (c.req.method === 'GET' || c.req.method === 'HEAD')) {
    // 主题提升到 dist/index.html 后，内置后台入口位于 dist/admin/index.html；
    // 未安装主题时回退到 dist/index.html。
    response = await assets.fetch(new Request(new URL('/admin/index.html', url).toString(), {
      method: c.req.method,
      headers: c.req.raw.headers,
    }));
    if (response.status === 404) {
      response = await assets.fetch(new Request(new URL('/index.html', url).toString(), {
        method: c.req.method,
        headers: c.req.raw.headers,
      }));
    }
  } else {
    response = await assets.fetch(c.req.raw);
  }
  if ((response.status === 404 || isUnexpectedSpaFallback(url.pathname, response)) && url.pathname === '/favicon.ico' && (c.req.method === 'GET' || c.req.method === 'HEAD')) {
    response = await assets.fetch(new Request(new URL('/favicon-32x32.png', url).toString(), {
      method: c.req.method,
      headers: c.req.raw.headers,
    }));
  }
  if (reason === 'asset-missing' && isUnexpectedSpaFallback(url.pathname, response)) {
    return c.text('Not Found', 404);
  }
  if (response.status === 404 && reason !== 'asset-missing' && c.req.method === 'GET') {
    response = await assets.fetch(new Request(new URL('/index.html', url).toString(), {
      method: 'GET',
      headers: c.req.raw.headers,
    }));
  }
  const headers = new Headers(response.headers);
  headers.delete('Cache-Control');
  headers.delete('CDN-Cache-Control');
  headers.set('Cache-Control', reason === 'asset-missing' && response.status === 404 ? 'public, max-age=60' : 'no-store');
  headers.set('X-Third-Party-Theme', reason);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

const THIRD_PARTY_THEME_ROOT_CACHE_SECONDS = 60;

function themeWaitUntil(c: ThemeContext): ((task: Promise<unknown>) => void) | undefined {
  try {
    const ctx = c.executionCtx;
    return ctx?.waitUntil ? (task: Promise<unknown>) => ctx.waitUntil(task) : undefined;
  } catch {
    return undefined;
  }
}

async function serveRoot(c: ThemeContext): Promise<Response> {
  const assets = assetsBinding(c);
  if (!assets) return c.text('ASSETS binding is not configured', 503);

  const cacheReq = thirdPartyThemeRootCacheRequest();
  if (c.req.method === 'GET' && typeof caches !== 'undefined') {
    try {
      const cached = await caches.default.match(cacheReq);
      if (cached) {
        const headers = new Headers(cached.headers);
        headers.set('X-Third-Party-Theme-Cache', 'edge-hit');
        return new Response(cached.body, { status: cached.status, headers });
      }
    } catch {
      // 边缘缓存读取异常时回退到正常渲染。
    }
  }

  const bundledIndex = await assets.fetch(new Request(new URL('/mt/index.html', c.req.url).toString(), {
    method: 'GET',
    headers: c.req.raw.headers,
  }));
  if (!bundledIndex.ok) {
    return fallbackToBuiltIn(c, 'disabled');
  }

  const html = await bundledIndex.text();
  const waitUntil = themeWaitUntil(c);
  const headers = new Headers({
    'Content-Type': 'text/html;charset=UTF-8',
    'Cache-Control': `public, max-age=${THIRD_PARTY_THEME_ROOT_CACHE_SECONDS}, s-maxage=${THIRD_PARTY_THEME_ROOT_CACHE_SECONDS}, stale-while-revalidate=${THIRD_PARTY_THEME_ROOT_CACHE_SECONDS * 2}`,
    'X-Content-Type-Options': 'nosniff',
    'X-Third-Party-Theme': 'bundled',
    'X-Third-Party-Theme-Cache': 'miss',
  });
  const version = readThemeVersion(html);
  if (version) headers.set('X-Third-Party-Theme-Version', version);
  const response = new Response(html, { status: 200, headers });
  if (c.req.method === 'GET' && typeof caches !== 'undefined') {
    const task = caches.default.put(cacheReq, response.clone()).catch(() => undefined);
    if (waitUntil) waitUntil(task);
    else void task;
  }
  return response;
}

export const thirdPartyThemeRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>();

thirdPartyThemeRoutes.get('/', async (c) => serveRoot(c));

thirdPartyThemeRoutes.get('/mt', (c) => c.redirect('/', 302));

thirdPartyThemeRoutes.get('/mt/*', async (c) => {
  const assets = assetsBinding(c);
  if (!assets) return c.text('ASSETS binding is not configured', 503);
  return assets.fetch(c.req.raw);
});

thirdPartyThemeRoutes.get('*', async (c) => {
  const path = c.req.path;
  if (path === '/api' || path.startsWith('/api/')) return c.json({ error: 'Not Found' }, 404);
  if (isBuiltinPath(path)) return fallbackToBuiltIn(c, 'builtin');

  const lastSegment = path.split('/').filter(Boolean).pop() ?? '';
  const looksLikeRoute = !/\.[a-z0-9]{1,8}$/i.test(lastSegment);
  const wantsHtml = looksLikeRoute || (c.req.header('Accept') ?? '').includes('text/html');
  if (!wantsHtml) {
    const assets = assetsBinding(c);
    if (!assets) return c.text('ASSETS binding is not configured', 503);
    const mtAsset = await assets.fetch(new Request(new URL(`/mt${path}`, c.req.url).toString(), {
      method: c.req.method,
      headers: c.req.raw.headers,
    }));
    if (mtAsset.status !== 404 && !isUnexpectedSpaFallback(path, mtAsset)) return mtAsset;
    const direct = await assets.fetch(c.req.raw);
    if (direct.status !== 404 && !isUnexpectedSpaFallback(path, direct)) return direct;
    return fallbackToBuiltIn(c, 'asset-missing');
  }
  return serveRoot(c);
});
