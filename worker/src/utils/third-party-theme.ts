/**
 * 第三方 Monitor 主题托管工具：GitHub 仓库/release 解析、静态文件缓存、HTML 注入与 CSP。
 *
 * 与 CF-Server-Monitor 的 frontend handler 保持同一套做法（反代 raw.githubusercontent.com），
 * 主题资源挂在 `/mt/` 下，避免与 cf-vps-monitor 自己的 `/assets/*` 冲突。
 */

import { Gunzip } from 'fflate';
import { clearGitHubReleaseCache, resolveGitHubReleaseAsset, type GitHubReleaseAsset } from './github-release';

export const THIRD_PARTY_THEME_SETTING_KEY = 'third_party_theme';
/** monitor 主题的静态资源前缀（`/assets`、`/fonts`、`/images`…都被挪到这里）。 */
export const THIRD_PARTY_THEME_PREFIX = '/mt/';
export const THIRD_PARTY_THEME_HTML_CACHE_SECONDS = 60;
export const THIRD_PARTY_THEME_BRANCH_ASSET_CACHE_SECONDS = 300;
export const THIRD_PARTY_THEME_COMMIT_ASSET_CACHE_SECONDS = 31_536_000;

export type ThirdPartyThemeSettings = {
  enabled: boolean;
  theme_url: string;
  sha256?: string;
};

const MAX_THEME_FILE_BYTES = 4 * 1024 * 1024;
const MAX_THEME_ARCHIVE_BYTES = 16 * 1024 * 1024;
const MAX_THEME_UNPACKED_BYTES = 32 * 1024 * 1024;
const THEME_FETCH_TIMEOUT_MS = 15_000;

class ThemeSizeError extends Error {}

/** Bound both network reads and cached bodies before allocating a contiguous buffer. */
async function readBoundedThemeBody(response: Response, limit: number): Promise<Uint8Array> {
  if (Number(response.headers.get('Content-Length')) > limit) {
    await response.body?.cancel();
    throw new ThemeSizeError('Theme body too large');
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new ThemeSizeError('Theme body too large');
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

const ALLOWED_EXTENSIONS = new Set([
  '.js', '.mjs', '.css', '.json', '.map', '.txt', '.svg', '.png', '.jpg', '.jpeg',
  '.webp', '.gif', '.ico', '.avif', '.woff', '.woff2', '.ttf', '.otf',
  '.mp4', '.webm', '.mov', '.m4v', '.mp3', '.ogg',
]);

/** Rewrite root-relative Monitor theme asset paths; `/api/*` remains same-origin. */
export function rewriteThemeAssetPaths(text: string): string {
  let rewritten = text
    .replace(/(["'(])\/assets\//g, `$1${THIRD_PARTY_THEME_PREFIX}assets/`)
    .replace(/(["'(])\/(fonts|images|icons)\//g, `$1${THIRD_PARTY_THEME_PREFIX}$2/`)
    .replace(
      /(["'(])\/(title-probe\.js|manifest\.json|site\.webmanifest|background\.svg)\b/g,
      `$1${THIRD_PARTY_THEME_PREFIX}$2`,
    );

  // Vite/Rolldown's module-preload helper turns dependency names such as
  // "assets/charts-....css" into "/assets/charts-....css" at runtime. That
  // string is assembled from a slash prefix, so the literal-path replacements
  // above cannot see it. Keep these generated preload URLs inside the theme
  // namespace while leaving SPA routes and API URLs rooted at `/`.
  return rewritten.replace(
    /(["'`]modulepreload["'`][,;]\s*[\w$]+\s*=\s*function\s*\(\s*([\w$]+)\s*\)\s*\{\s*return\s*)(["'`])\/(?:\3)\s*\+\s*\2/g,
    (_match, prefix: string, argument: string, quote: string) => `${prefix}${quote}${THIRD_PARTY_THEME_PREFIX}${quote}+${argument}`,
  );
}

export type ParsedTheme = {
  themeUrl: string;
  ref: string;
  isCommit: boolean;
  rawBase: string;
  cacheBase: string;
  repository: boolean;
  owner: string;
  repo: string;
  sha256?: string;
};

/** 明确 tag/commit 的 Release 内容不可变，归档可以长期缓存；latest 仍需短缓存。 */
function themeArchiveCacheSeconds(theme: ParsedTheme): number {
  return theme.ref === 'latest' ? THIRD_PARTY_THEME_HTML_CACHE_SECONDS : THIRD_PARTY_THEME_COMMIT_ASSET_CACHE_SECONDS;
}

/** 第三方 Monitor 主题只支持 GitHub Release（仓库地址默认 latest，或指定 tag）。 */
export function isSupportedTheme(theme: ParsedTheme): boolean {
  return theme.repository;
}

export function normalizeThemeUrl(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.hostname !== 'github.com') return '';
    if (url.username || url.password) return '';

    const parts = url.pathname.split('/').filter(Boolean);
    const repo = (parts[1] || '').replace(/\.git$/i, '');
    if (!parts[0] || !repo || !/^[A-Za-z0-9._-]+$/.test(parts[0]) || !/^[A-Za-z0-9._-]+$/.test(repo)) return '';
    if (parts.some(part => part === '.' || part === '..' || /[%\\]/.test(part))) return '';
    if (parts[2] === 'releases' && parts[3] === 'tag') {
      if (parts.length !== 5 || !/^[A-Za-z0-9._-]+$/.test(parts[4] || '')) return '';
      return `https://github.com/${parts[0]}/${repo}/releases/tag/${parts[4]}`;
    }
    if (parts.length > 2 && parts[2] === 'tree') {
      if (parts.length < 4 || !/^[A-Za-z0-9._-]+$/.test(parts[3] || '')) return '';
      return `https://github.com/${parts[0]}/${repo}/${parts.slice(2).join('/')}`;
    }
    // Like Monitor hub's github_repo(), ignore branch/file paths and browser query/fragment.
    return `https://github.com/${parts[0]}/${repo}`;
  } catch {
    return '';
  }
}

export function parseThemeUrl(value: unknown, sha256?: string): ParsedTheme | null {
  const normalized = normalizeThemeUrl(value);
  if (!normalized) return null;
  const url = new URL(normalized);
  const parts = url.pathname.split('/').filter(Boolean);
  const owner = parts[0]!;
  const repo = parts[1]!;
  const releaseTag = parts[2] === 'releases' && parts[3] === 'tag' ? parts[4] : undefined;
  const repository = parts.length === 2 || Boolean(releaseTag);
  const ref = releaseTag || (repository ? 'latest' : parts[3]!);
  const themePathParts = repository ? [] : parts.slice(4);
  const encoded = [owner, repo, ref, ...themePathParts].map(part => encodeURIComponent(part)).join('/');
  return {
    themeUrl: normalized,
    ref,
    isCommit: /^[a-f0-9]{40}$/i.test(ref),
    rawBase: repository
      ? `https://github.com/${owner}/${repo}/releases/${releaseTag ? `download/${encodeURIComponent(releaseTag)}` : 'latest/download'}/theme.tar.gz`
      : `https://raw.githubusercontent.com/${encoded}`,
    cacheBase: `https://third-party-theme-cache.local/${encoded}`,
    repository,
    owner,
    repo,
    ...(sha256 ? { sha256 } : {}),
  };
}

export function parseThirdPartyThemeSettings(
  raw: string | null | undefined,
): ThirdPartyThemeSettings {
  const fallback: ThirdPartyThemeSettings = { enabled: false, theme_url: '' };
  if (!raw) return fallback;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fallback;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;
  const record = parsed as Record<string, unknown>;
  const themeUrl = normalizeThemeUrl(record.theme_url);
  const theme = parseThemeUrl(themeUrl);
  const checksum = typeof record.sha256 === 'string' ? record.sha256.trim().toLowerCase() : '';
  const validChecksum = !checksum || /^[a-f0-9]{64}$/.test(checksum);
  return {
    enabled: record.enabled === true && Boolean(theme && isSupportedTheme(theme)) && validChecksum,
    theme_url: themeUrl,
    ...(checksum ? { sha256: checksum } : {}),
  };
}

export function serializeThirdPartyThemeSettings(settings: ThirdPartyThemeSettings): string {
  return JSON.stringify({
    enabled: settings.enabled === true,
    theme_url: normalizeThemeUrl(settings.theme_url),
    ...(settings.sha256 ? { sha256: settings.sha256.trim().toLowerCase() } : {}),
  });
}

export function themeContentType(path: string): string {
  const clean = path.split('?')[0]!.toLowerCase();
  if (clean.endsWith('.html')) return 'text/html;charset=UTF-8';
  if (clean.endsWith('.js') || clean.endsWith('.mjs')) return 'application/javascript;charset=UTF-8';
  if (clean.endsWith('.css')) return 'text/css;charset=UTF-8';
  if (clean.endsWith('.json') || clean.endsWith('.map')) return 'application/json;charset=UTF-8';
  if (clean.endsWith('.svg')) return 'image/svg+xml';
  if (clean.endsWith('.png')) return 'image/png';
  if (clean.endsWith('.jpg') || clean.endsWith('.jpeg')) return 'image/jpeg';
  if (clean.endsWith('.webp')) return 'image/webp';
  if (clean.endsWith('.gif')) return 'image/gif';
  if (clean.endsWith('.ico')) return 'image/x-icon';
  if (clean.endsWith('.avif')) return 'image/avif';
  if (clean.endsWith('.woff2')) return 'font/woff2';
  if (clean.endsWith('.woff')) return 'font/woff';
  if (clean.endsWith('.ttf')) return 'font/ttf';
  if (clean.endsWith('.otf')) return 'font/otf';
  if (clean.endsWith('.mp4') || clean.endsWith('.m4v')) return 'video/mp4';
  if (clean.endsWith('.webm')) return 'video/webm';
  if (clean.endsWith('.mov')) return 'video/quicktime';
  if (clean.endsWith('.mp3')) return 'audio/mpeg';
  if (clean.endsWith('.ogg')) return 'audio/ogg';
  return 'application/octet-stream';
}

/**
 * Vite/Rolldown 的构建产物在文件名里带内容哈希（`index-CP_ec1xO.js`），内容变了
 * 文件名就会变，可以放心长缓存；手写主题的 `/style.css`、`/assets/index.js` 之类
 * 没有哈希，必须继续用短缓存，否则改完主题要等很久才能生效。
 */
export function isImmutableThemeAsset(path: string): boolean {
  if (!path.startsWith('assets/')) return false;
  const base = path.slice(path.lastIndexOf('/') + 1);
  return /-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$/.test(base);
}

/** Normalize a hosted theme asset path; reject traversal, backslashes and long paths. */
export function normalizeThemeAssetPath(path: string): string {
  const raw = String(path || '').replace(/^\/+/, '');
  if (!raw || raw.length > 512) return '';
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return '';
  }
  if (decoded.includes('\\') || decoded.includes('\0')) return '';
  const parts = decoded.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some(part => part === '.' || part === '..')) return '';
  const extension = `.${parts[parts.length - 1]!.split('.').pop()!.toLowerCase()}`;
  if (!ALLOWED_EXTENSIONS.has(extension)) return '';
  return parts.map(part => encodeURIComponent(part)).join('/');
}

/** 带 Cache API 的上游抓取；错误响应不缓存。`transform` 用于改写文本资源（CSS 里的绝对路径）。 */
function mutableCachedResponse(cached: Response): Response {
  return new Response(cached.body, {
    status: cached.status,
    statusText: cached.statusText,
    headers: new Headers(cached.headers),
  });
}

export async function fetchThemeFile(
  rawUrl: string,
  cacheUrl: string,
  contentType: string,
  cacheSeconds: number,
  transform?: (text: string) => string,
  /** 同一份文件按格式改写时会产出不同字节，缓存键要分开。 */
  cacheVariant = '1',
  immutable = false,
): Promise<Response> {
  // 改写后的内容单独占一个缓存键，避免与历史缓存的正文字节混淆。
  const cacheKey = new Request(transform ? `${cacheUrl}?rewritten=${cacheVariant}` : cacheUrl, { method: 'GET' });
  const cache = typeof caches !== 'undefined' ? caches.default : null;

  if (cache) {
    const cached = await cache.match(cacheKey).catch(() => undefined);
    if (cached) return mutableCachedResponse(cached);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), THEME_FETCH_TIMEOUT_MS);
  let upstream: Response;
  try {
    upstream = await fetch(rawUrl, {
      headers: { 'User-Agent': 'cf-vps-monitor-third-party-theme' },
      signal: controller.signal,
    });
  } catch {
    return new Response('Theme file unavailable', {
      status: 502,
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    });
  } finally {
    clearTimeout(timer);
  }

  if (!upstream.ok) {
    return new Response('Theme file not found', {
      status: upstream.status === 404 ? 404 : 502,
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    });
  }

  const declaredLength = Number(upstream.headers.get('Content-Length') || 0);
  if (declaredLength > MAX_THEME_FILE_BYTES) {
    return new Response('Theme file too large', {
      status: 413,
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    });
  }

  let bytes: Uint8Array;
  try { bytes = await readBoundedThemeBody(upstream, MAX_THEME_FILE_BYTES); }
  catch (error) { return new Response('Theme file unavailable or too large', { status: error instanceof ThemeSizeError ? 413 : 502 }); }
  if (bytes.byteLength > MAX_THEME_FILE_BYTES) {
    return new Response('Theme file too large', {
      status: 413,
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    });
  }

  // 只有纯文本资源才做改写；二进制（字体/图片/视频）原样透传。
  let body: Uint8Array | string = bytes;
  if (transform) {
    const text = new TextDecoder().decode(bytes);
    const rewritten = transform(text);
    body = rewritten;
    if (rewritten !== text) contentType = contentType.replace(/;charset=UTF-8$/i, '') + ';charset=UTF-8';
  }

  const headers = new Headers({
    'Content-Type': contentType,
    'Cache-Control': `public, max-age=${cacheSeconds}${immutable ? ', immutable' : ''}`,
    'X-Content-Type-Options': 'nosniff',
  });
  const etag = upstream.headers.get('ETag');
  if (etag) headers.set('ETag', etag);
  const response = new Response(body, { status: 200, headers });

  if (cache) {
    await cache.put(cacheKey, response.clone()).catch(() => undefined);
  }
  return response;
}

/** 缺失文件短期负缓存：主题引用不存在的资源时，避免每个请求都重新扫描整包归档。 */
const MISSING_THEME_FILE_TTL_MS = 30_000;
const MISSING_THEME_FILE_MAX_ENTRIES = 256;
const missingThemeFiles = new Map<string, number>();
const resolvedThemeReleases = new Map<string, GitHubReleaseAsset>();

type ResolvedTheme = { release: GitHubReleaseAsset } | { response: Response };

function themeResolveKey(theme: ParsedTheme): string {
  return `${theme.owner}/${theme.repo}/${theme.ref}`;
}

function themeErrorResponse(message: string, status: number): Response {
  return new Response(message, {
    status,
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
  });
}

/**
 * 把主题地址解析成具体 Release。手动 SHA-256 时不访问 GitHub API，直接用固定
 * 摘要校验；否则读取 Release 资产摘要（latest 会解析成当前 tag）。
 */
async function resolveTheme(theme: ParsedTheme, cache: Cache | null): Promise<ResolvedTheme> {
  if (theme.sha256) {
    const release: GitHubReleaseAsset = {
      tag: theme.ref === 'latest' ? 'latest' : theme.ref,
      sha256: theme.sha256,
      downloadUrl: theme.rawBase,
    };
    resolvedThemeReleases.set(themeResolveKey(theme), release);
    return { release };
  }
  if (!theme.repository) {
    return { response: themeErrorResponse('第三方主题必须使用 GitHub Release', 400) };
  }
  const result = await resolveGitHubReleaseAsset(theme.owner, theme.repo, theme.ref, cache);
  if (!result.ok) return { response: themeErrorResponse(result.error, result.status) };
  resolvedThemeReleases.set(themeResolveKey(theme), result.asset);
  return { release: result.asset };
}

function releaseIdentity(release: GitHubReleaseAsset): string {
  return `${encodeURIComponent(release.tag)}/${release.sha256}`;
}

function publishedThemeFileKey(theme: ParsedTheme, release: GitHubReleaseAsset, path: string, transformed = false): Request {
  return new Request(`https://third-party-theme-cache.local/v5/repo/${theme.owner}/${theme.repo}/${releaseIdentity(release)}/${path}${transformed ? '?rewritten=2' : ''}`);
}

function publishedThemeArchiveKey(theme: ParsedTheme, release: GitHubReleaseAsset): Request {
  return new Request(`https://third-party-theme-cache.local/v5/archive/${theme.owner}/${theme.repo}/${releaseIdentity(release)}`);
}

function publishedThemeManifestKey(theme: ParsedTheme, release: GitHubReleaseAsset): Request {
  return new Request(`https://third-party-theme-cache.local/v5/manifest/${theme.owner}/${theme.repo}/${releaseIdentity(release)}`);
}

/** 归档扫描到末尾时顺手记下文件清单，后续缺失路径不必再解压整包。 */
async function readThemeArchiveManifest(theme: ParsedTheme, release: GitHubReleaseAsset, cache: Cache | null): Promise<Set<string> | null> {
  if (!cache) return null;
  const cached = await cache.match(publishedThemeManifestKey(theme, release)).catch(() => undefined);
  if (!cached) return null;
  try {
    const parsed = await cached.json() as { complete?: unknown; files?: unknown };
    if (parsed?.complete !== true || !Array.isArray(parsed.files)) return null;
    return new Set(parsed.files.filter((file): file is string => typeof file === 'string'));
  } catch {
    return null;
  }
}

async function writeThemeArchiveManifest(theme: ParsedTheme, release: GitHubReleaseAsset, cache: Cache | null, files: string[]): Promise<void> {
  if (!cache) return;
  const cacheSeconds = theme.ref === 'latest'
    ? THIRD_PARTY_THEME_HTML_CACHE_SECONDS
    : THIRD_PARTY_THEME_COMMIT_ASSET_CACHE_SECONDS;
  const response = new Response(JSON.stringify({ complete: true, files }), {
    headers: {
      'Content-Type': 'application/json;charset=UTF-8',
      'Cache-Control': `public, max-age=${cacheSeconds}`,
    },
  });
  await cache.put(publishedThemeManifestKey(theme, release), response).catch(() => undefined);
}

function themeFileNotFound(): Response {
  return new Response('Theme file not found', {
    status: 404,
    headers: {
      'Content-Type': 'text/plain;charset=UTF-8',
      // 让浏览器/CDN 也短暂记住 404，避免一个坏资源反复触发归档扫描。
      'Cache-Control': 'public, max-age=60',
    },
  });
}

function isKnownMissingThemeFile(cacheKey: string): boolean {
  const expiresAt = missingThemeFiles.get(cacheKey);
  if (expiresAt === undefined) return false;
  if (expiresAt > Date.now()) return true;
  missingThemeFiles.delete(cacheKey);
  return false;
}

function rememberMissingThemeFile(cacheKey: string): void {
  if (missingThemeFiles.size >= MISSING_THEME_FILE_MAX_ENTRIES) {
    const oldest = missingThemeFiles.keys().next().value;
    if (oldest !== undefined) missingThemeFiles.delete(oldest);
  }
  missingThemeFiles.set(cacheKey, Date.now() + MISSING_THEME_FILE_TTL_MS);
}

/**
 * 保存/刷新主题时是否需要丢弃已解析的 Release 缓存。
 *
 * tag 一旦发布，归档字节不再变化；配置没变就不该清缓存，否则一次 GitHub 限流
 * 会把正在服务的版本连同 30 天兜底一起清掉，首页随即回落成默认首页。
 * `latest` 每次都按保存/刷新重新解析。
 */
export function shouldClearPublishedThemeCache(theme: ParsedTheme | null, targetChanged: boolean): boolean {
  if (!theme?.repository) return false;
  return theme.ref === 'latest' || targetChanged;
}

export async function clearPublishedThemeCache(theme: ParsedTheme): Promise<void> {
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const known = resolvedThemeReleases.get(themeResolveKey(theme))
    ?? (theme.sha256 ? { tag: theme.ref === 'latest' ? 'latest' : theme.ref, sha256: theme.sha256, downloadUrl: theme.rawBase } : null);

  // 已解析的 Release 明确知道缓存键；冷 isolate 里则清掉元数据，让下次解析
  // 得到新 digest，旧键自然失效（Cache API 不支持按前缀删除）。
  if (known) {
    archiveIndexes.delete(publishedThemeArchiveKey(theme, known).url);
    archiveLoads.delete(publishedThemeArchiveKey(theme, known).url);
    await Promise.all([
      cache?.delete(publishedThemeArchiveKey(theme, known)),
      cache?.delete(publishedThemeManifestKey(theme, known)),
      cache?.delete(publishedThemeFileKey(theme, known, 'index.html')),
      cache?.delete(publishedThemeFileKey(theme, known, 'index.html', true)),
    ].map(task => task?.catch(() => false)));
  }

  const archivePrefix = `https://third-party-theme-cache.local/v5/archive/${theme.owner}/${theme.repo}/`;
  const repoPrefix = `https://third-party-theme-cache.local/v5/repo/${theme.owner}/${theme.repo}/`;
  for (const key of archiveIndexes.keys()) {
    if (key.startsWith(archivePrefix)) archiveIndexes.delete(key);
  }
  for (const key of archiveLoads.keys()) {
    if (key.startsWith(archivePrefix)) archiveLoads.delete(key);
  }
  for (const key of missingThemeFiles.keys()) {
    if (key.startsWith(repoPrefix)) missingThemeFiles.delete(key);
  }

  await clearGitHubReleaseCache(theme.owner, theme.repo, theme.ref, cache);
  resolvedThemeReleases.delete(themeResolveKey(theme));
}

const TAR_BLOCK_SIZE = 512;
const TAR_UNSUPPORTED_TYPES = new Set([120, 103, 76, 75]); // x, g, L, K

type ThemeArchiveEntry =
  | { status: 'indexed'; files: Map<string, Uint8Array | null>; bytes: number }
  | { status: 'too-large' }
  | { status: 'unsupported' }
  | { status: 'invalid' };

const THEME_ARCHIVE_STOP = Symbol('theme-archive-stop');

function isZeroTarBlock(block: Uint8Array): boolean {
  for (let index = 0; index < block.length; index += 1) {
    if (block[index] !== 0) return false;
  }
  return true;
}

function readTarString(block: Uint8Array, start: number, length: number, decoder: TextDecoder): string {
  const end = Math.min(start + length, block.length);
  let stop = start;
  while (stop < end && block[stop] !== 0) stop += 1;
  return decoder.decode(block.subarray(start, stop)).trim();
}

/**
 * 一次解压并索引所有文件，后续资源共享索引；超大单文件只记录存在性。
 * 每次只向 Gunzip 推 1 KiB，避免高压缩比归档一次性展开到内存。
 */
function extractThemeArchive(compressed: Uint8Array): ThemeArchiveEntry {
  // gzip 尾部的 ISIZE 是解压后大小的低 32 位；先用它挡掉高压缩比归档，
  // 真正的上限仍由解压过程中的 totalBytes 兜底。
  if (compressed.length >= 18) {
    const end = compressed.length - 4;
    const isize = (compressed[end]! | (compressed[end + 1]! << 8) | (compressed[end + 2]! << 16) | (compressed[end + 3]! << 24)) >>> 0;
    if (isize > MAX_THEME_UNPACKED_BYTES) return { status: 'too-large' };
  }
  const decoder = new TextDecoder();
  let header = new Uint8Array(TAR_BLOCK_SIZE);
  let headerLength = 0;
  let mode: 'header' | 'skip' | 'collect' = 'header';
  let skipRemaining = 0;
  let collectRemaining = 0;
  let targetSize = 0;
  let targetPath = '';
  let retainedBytes = 0;
  let totalBytes = 0;
  let terminal: ThemeArchiveEntry | null = null;
  const chunks: Uint8Array[] = [];
  const files = new Map<string, Uint8Array | null>();

  const finish = (entry: ThemeArchiveEntry): never => {
    terminal = entry;
    throw THEME_ARCHIVE_STOP;
  };

  const feed = (value: Uint8Array): void => {
    let offset = 0;
    while (offset < value.byteLength) {
      if (mode === 'header') {
        const take = Math.min(TAR_BLOCK_SIZE - headerLength, value.byteLength - offset);
        header.set(value.subarray(offset, offset + take), headerLength);
        headerLength += take;
        offset += take;
        if (headerLength < TAR_BLOCK_SIZE) continue;

        if (isZeroTarBlock(header)) {
          finish({ status: 'indexed', files, bytes: retainedBytes });
        }

        const name = readTarString(header, 0, 100, decoder);
        const prefix = readTarString(header, 345, 155, decoder);
        const fullName = prefix ? `${prefix}/${name}` : name;
        const size = Number.parseInt(readTarString(header, 124, 12, decoder) || '0', 8);
        const type = header[156]!;
        header = new Uint8Array(TAR_BLOCK_SIZE);
        headerLength = 0;

        if (!Number.isFinite(size) || size < 0) finish({ status: 'invalid' });
        if (TAR_UNSUPPORTED_TYPES.has(type)) finish({ status: 'unsupported' });

        const normalized = fullName.replace(/^\.\//, '').replace(/^dist\//, '');
        if (normalized && (type === 0 || type === 48)) files.set(normalized, null);
        if (normalized && (type === 0 || type === 48) && size <= MAX_THEME_FILE_BYTES) {
          targetSize = size;
          targetPath = normalized;
          collectRemaining = size;
          mode = 'collect';
          if (size === 0) {
            files.set(normalized, new Uint8Array(0));
            mode = 'header';
          }
        } else {
          mode = 'skip';
          skipRemaining = Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
          if (skipRemaining === 0) mode = 'header';
        }
      } else if (mode === 'skip') {
        const take = Math.min(skipRemaining, value.byteLength - offset);
        offset += take;
        skipRemaining -= take;
        if (skipRemaining === 0) mode = 'header';
      } else {
        const take = Math.min(collectRemaining, value.byteLength - offset);
        chunks.push(value.slice(offset, offset + take));
        offset += take;
        collectRemaining -= take;
        if (collectRemaining === 0) {
          const data = new Uint8Array(targetSize);
          let written = 0;
          for (const chunk of chunks) {
            data.set(chunk, written);
            written += chunk.byteLength;
          }
          retainedBytes += data.byteLength;
          files.set(targetPath, data);
          chunks.length = 0;
          skipRemaining = (TAR_BLOCK_SIZE - targetSize % TAR_BLOCK_SIZE) % TAR_BLOCK_SIZE;
          mode = skipRemaining ? 'skip' : 'header';
        }
      }
    }
  };

  const stream = new Gunzip(chunk => {
    totalBytes += chunk.byteLength;
    if (totalBytes > MAX_THEME_UNPACKED_BYTES) finish({ status: 'too-large' });
    feed(chunk);
  });

  try {
    for (let offset = 0; offset < compressed.length; offset += 1024) {
      const end = Math.min(offset + 1024, compressed.length);
      stream.push(compressed.subarray(offset, end), end === compressed.length);
      if (terminal) break;
    }
  } catch (error) {
    if (error !== THEME_ARCHIVE_STOP) return { status: 'invalid' };
  }

  const final = terminal as ThemeArchiveEntry | null;
  if (final) return final;
  if ((mode as string) !== 'header' || headerLength > 0) return { status: 'invalid' };
  return { status: 'indexed', files, bytes: retainedBytes };
}

// 单 isolate 最多保留 32 MiB 文件正文，寿命与归档缓存相同。
// pending 同时合并不同资源的并发请求，避免首页并行加载重复下载、校验和解压。
const archiveIndexes = new Map<string, { expiresAt: number; index: Extract<ThemeArchiveEntry, { status: 'indexed' }> }>();
const archiveLoads = new Map<string, Promise<ThemeArchiveEntry | Response>>();

function rememberThemeArchive(
  key: string,
  index: Extract<ThemeArchiveEntry, { status: 'indexed' }>,
  cacheSeconds: number,
): void {
  const now = Date.now();
  for (const [cachedKey, value] of archiveIndexes) {
    if (value.expiresAt <= now) archiveIndexes.delete(cachedKey);
  }
  let bytes = index.bytes;
  for (const value of archiveIndexes.values()) bytes += value.index.bytes;
  while (bytes > MAX_THEME_UNPACKED_BYTES || archiveIndexes.size >= 2) {
    const oldest = archiveIndexes.keys().next().value;
    if (oldest === undefined) break;
    bytes -= archiveIndexes.get(oldest)!.index.bytes;
    archiveIndexes.delete(oldest);
  }
  archiveIndexes.set(key, { expiresAt: now + cacheSeconds * 1000, index });
}

async function loadThemeArchive(theme: ParsedTheme, release: GitHubReleaseAsset, cache: Cache | null): Promise<ThemeArchiveEntry | Response> {
  const archiveKey = publishedThemeArchiveKey(theme, release);
  const identity = archiveKey.url;
  const cached = archiveIndexes.get(identity);
  if (cached && cached.expiresAt > Date.now()) return cached.index;
  archiveIndexes.delete(identity);
  const pending = archiveLoads.get(identity);
  if (pending) return pending;
  const load = readThemeArchive(theme, release, cache).then(async result => {
    // 显式刷新会移除 pending；旧请求完成后不能重新填入已失效的内存索引。
    if (archiveLoads.get(identity) === load && !(result instanceof Response) && result.status === 'indexed') {
      rememberThemeArchive(identity, result, themeArchiveCacheSeconds(theme));
      await writeThemeArchiveManifest(theme, release, cache, [...result.files.keys()]);
    }
    return result;
  });
  archiveLoads.set(identity, load);
  try { return await load; }
  finally { if (archiveLoads.get(identity) === load) archiveLoads.delete(identity); }
}

async function readThemeArchive(theme: ParsedTheme, release: GitHubReleaseAsset, cache: Cache | null): Promise<ThemeArchiveEntry | Response> {
  const archiveKey = publishedThemeArchiveKey(theme, release);
  let archive = await cache?.match(archiveKey).catch(() => undefined);
  if (!archive) {
    let upstream: Response;
    try {
      upstream = await fetch(release.downloadUrl, {
        headers: { 'User-Agent': 'cf-vps-monitor-monitor-theme' },
        signal: AbortSignal.timeout(THEME_FETCH_TIMEOUT_MS),
      });
    } catch { return new Response('Theme release unavailable', { status: 502 }); }
    if (!upstream.ok) return new Response('Theme release unavailable', { status: upstream.status });
    archive = upstream;
  }
  let compressed: Uint8Array;
  try { compressed = await readBoundedThemeBody(archive, MAX_THEME_ARCHIVE_BYTES); }
  catch (error) { return new Response('Theme archive unavailable or too large', { status: error instanceof ThemeSizeError ? 413 : 502 }); }
  // 自动比对 GitHub Release 资产摘要；手动 SHA-256 也走同一路径。
  const digest = await crypto.subtle.digest('SHA-256', compressed);
  const actual = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  if (actual !== release.sha256) return new Response('Theme archive checksum mismatch', { status: 502 });
  const index = extractThemeArchive(compressed);
  if (index.status === 'indexed') {
    await cache?.put(archiveKey, new Response(compressed, {
      headers: { 'Cache-Control': `public, max-age=${themeArchiveCacheSeconds(theme)}` },
    })).catch(() => undefined);
  }
  return index;
}

/** Read a published Monitor theme bundle from a GitHub Release. The archive and
 * extracted responses are cached independently under the resolved tag + digest.
 *
 * Concurrent asset requests share one bounded archive load and in-memory index.
 * Missing entries never clear the archive or trigger a retry. */
export async function fetchPublishedThemeFile(
  theme: ParsedTheme,
  relativePath: string,
  contentType: string,
  cacheSeconds: number,
  transform?: (text: string) => string,
  immutable = false,
): Promise<Response> {
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const resolved = await resolveTheme(theme, cache);
  if ('response' in resolved) return resolved.response;
  const { release } = resolved;
  const key = publishedThemeFileKey(theme, release, relativePath, Boolean(transform));
  const cachedFile = await cache?.match(key).catch(() => undefined);
  if (cachedFile) return mutableCachedResponse(cachedFile);
  if (isKnownMissingThemeFile(key.url)) return themeFileNotFound();

  const manifest = await readThemeArchiveManifest(theme, release, cache);
  if (manifest && !manifest.has(relativePath)) {
    rememberMissingThemeFile(key.url);
    return themeFileNotFound();
  }

  const entry = await loadThemeArchive(theme, release, cache);
  if (entry instanceof Response) return entry.clone();
  if (entry.status === 'too-large') return new Response('Theme file too large', { status: 413 });
  if (entry.status === 'unsupported') return new Response('Theme archive uses unsupported PAX/GNU headers', { status: 422 });
  if (entry.status === 'invalid') return new Response('Theme archive is invalid', { status: 502 });

  if (entry.status !== 'indexed') return new Response('Theme archive is invalid', { status: 502 });
  const data = entry.files.get(relativePath);
  if (data === undefined) {
    rememberMissingThemeFile(key.url);
    return themeFileNotFound();
  }
  if (data === null) return new Response('Theme file too large', { status: 413 });
  let body: Uint8Array | string = data;
  if (transform && (contentType.startsWith('text/') || contentType.startsWith('application/javascript'))) {
    body = transform(new TextDecoder().decode(data));
  }
  const response = new Response(body, { headers: {
    'Content-Type': contentType,
    'Cache-Control': `public, max-age=${cacheSeconds}${immutable ? ', immutable' : ''}`,
    'X-Content-Type-Options': 'nosniff',
    'Server-Timing': 'theme-archive;desc="indexed"',
  } });
  // 探活请求用 max-age=0，不能把公开首页的缓存覆盖成不可用。
  if (cacheSeconds > 0) await cache?.put(key, response.clone()).catch(() => undefined);
  return response;
}

export function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function insertBeforeHeadClose(html: string, content: string): string {
  if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, `${content}\n</head>`);
  return `${content}\n${html}`;
}

function injectTitle(html: string, title: string): string {
  const safeTitle = escapeHtml(title);
  if (/<title>.*?<\/title>/is.test(html)) return html.replace(/<title>.*?<\/title>/is, `<title>${safeTitle}</title>`);
  return insertBeforeHeadClose(html, `<title>${safeTitle}</title>`);
}

function injectFavicon(html: string, favicon: string): string {
  const value = favicon.trim();
  if (!value) return html;
  const safe = escapeHtml(value);
  const iconTag = `<link rel="icon" href="${safe}">`;
  const touchTag = `<link rel="apple-touch-icon" href="${safe}">`;
  let hasIcon = false;
  let hasTouch = false;
  let result = html.replace(/<link\b[^>]*>/gi, tag => {
    const relMatch = tag.match(/(?:^|\s)rel\s*=\s*["']([^"']*)["']/i);
    if (!relMatch) return tag;
    const rel = relMatch[1]!.trim().toLowerCase().replace(/\s+/g, ' ');
    if (rel === 'icon' || rel === 'shortcut icon') {
      if (hasIcon) return '';
      hasIcon = true;
      return iconTag;
    }
    if (rel === 'apple-touch-icon' || rel === 'apple-touch-icon-precomposed') {
      if (hasTouch) return '';
      hasTouch = true;
      return touchTag;
    }
    return tag;
  });
  const missing: string[] = [];
  if (!hasIcon) missing.push(iconTag);
  if (!hasTouch) missing.push(touchTag);
  return missing.length ? insertBeforeHeadClose(result, missing.join('\n')) : result;
}

function injectApiBase(html: string): string {
  const tag = '<meta name="apiBase" content="">';
  if (/<meta\b[^>]*name\s*=\s*["']apiBase["'][^>]*>/i.test(html)) {
    return html.replace(/<meta\b[^>]*name\s*=\s*["']apiBase["'][^>]*>/gi, tag);
  }
  return insertBeforeHeadClose(html, tag);
}

/**
 * 首页的 `/api/nodes` 要等主题 JS 执行、并且 `/api/me`、主题配置都返回后才发起，
 * 首屏会多等一个串行的 200–300ms。提前在 HTML 里 preload，让它和 JS 下载并行。
 *
 * 主题的 fetch 用 `credentials: 'include'`，所以这里必须用 `use-credentials`；
 * 否则凭据模式不匹配，预加载的响应不会被复用（Network 面板会出现
 * "preloaded but not used"），等于白打一次请求。
 */
function injectApiPreload(html: string): string {
  if (/<link\b[^>]*rel\s*=\s*["']preload["'][^>]*\/api\/nodes/i.test(html)
    || /<link\b[^>]*\/api\/nodes[^>]*rel\s*=\s*["']preload["']/i.test(html)) {
    return html;
  }
  return insertBeforeHeadClose(
    html,
    '<link rel="preload" as="fetch" href="/api/nodes" crossorigin="use-credentials">',
  );
}

function injectBackground(html: string, desktop: string, mobile: string): string {
  const desktopUrl = desktop.trim();
  const mobileUrl = mobile.trim();
  if (!desktopUrl && !mobileUrl) return html;
  const escapeCssUrl = (value: string) => value.replace(/["'()\\\n\r]/g, ch => `\\${ch}`);
  const rules: string[] = ['html,body{background-size:cover;background-position:center;background-attachment:fixed;background-repeat:no-repeat;}'];
  if (desktopUrl) rules.push(`html,body{background-image:url("${escapeCssUrl(desktopUrl)}");}`);
  if (mobileUrl) rules.push(`@media (max-width: 768px){html,body{background-image:url("${escapeCssUrl(mobileUrl)}");}}`);
  return insertBeforeHeadClose(html, `<style>${rules.join('')}</style>`);
}

function stripCspMeta(html: string): string {
  return html.replace(/<meta\b[^>]*http-equiv\s*=\s*["']Content-Security-Policy["'][^>]*>/gi, '');
}

export type TransformThemeHtmlOptions = {
  siteTitle: string;
  favicon: string;
  backgroundDesktop: string;
  backgroundMobile: string;
};

/**
 * 给 Monitor 主题 index.html 注入同源运行所需的最小改动：
 * - 将会撞车的绝对静态路径改写到 `/mt/`
 * - 不注入 `<base>` 或 WS 桥接，保留根路径路由并直连 `/api/ws`
 * - 站点标题 / 图标 / 背景图由后台设置下发
 */
export function transformThemeHtml(html: string, options: TransformThemeHtmlOptions): string {
  let output = rewriteThemeAssetPaths(stripCspMeta(html));
  output = injectTitle(output, options.siteTitle);
  output = injectFavicon(output, options.favicon);
  output = injectApiBase(output);
  output = injectApiPreload(output);
  output = injectBackground(output, options.backgroundDesktop, options.backgroundMobile);
  return output;
}

async function sha256Base64(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  let binary = '';
  const view = new Uint8Array(digest);
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** 收集内联 `<script>` 的 sha256，用于放行主题自带的启动脚本。 */
export async function inlineScriptHashes(html: string): Promise<string[]> {
  const hashes: string[] = [];
  const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    const attributes = match[1] || '';
    if (/\bsrc\s*=/i.test(attributes)) continue;
    const body = match[2] || '';
    if (!body.trim()) continue;
    hashes.push(`'sha256-${await sha256Base64(body)}'`);
  }
  return hashes;
}

export function buildThemeCsp(scriptHashes: readonly string[]): string {
  const scripts = ["'self'", ...scriptHashes].join(' ');
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "form-action 'self'",
    "img-src 'self' data: https:",
    "style-src 'self'",
    "style-src-elem 'self' 'unsafe-inline'",
    "style-src-attr 'unsafe-inline'",
    `script-src ${scripts}`,
    "connect-src 'self'",
    "font-src 'self' data:",
    "worker-src 'self' blob:",
  ].join('; ');
}

export async function themeHtmlResponse(
  html: string,
  options: TransformThemeHtmlOptions,
  cacheSeconds: number,
): Promise<Response> {
  const transformed = transformThemeHtml(html, options);
  const hashes = await inlineScriptHashes(transformed);
  return new Response(transformed, {
    headers: {
      'Content-Type': 'text/html;charset=UTF-8',
      'Cache-Control': `public, max-age=${cacheSeconds}`,
      'Content-Security-Policy': buildThemeCsp(hashes),
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export async function readThemeVersion(html: string): Promise<string> {
  const match = html.match(/<meta\b[^>]*name\s*=\s*["']theme-version["'][^>]*content\s*=\s*["']([^"']*)["']/i);
  return match?.[1]?.trim() || '';
}

export type ThemeProbeResult = {
  ok: boolean;
  /** 上游 HTTP 状态；0 表示请求没有发出去或超时。 */
  status: number;
  version: string;
  error: string;
  /** 解析出的具体 Release tag（`latest` 会变成当前 tag）。 */
  tag?: string;
  /** 实际用于校验的归档 SHA-256。 */
  sha256?: string;
};

/**
 * 后台保存/刷新时校验主题地址是不是真能取到 index.html，并回传解析出的
 * Release tag 与自动比对用的 SHA-256。
 *
 * 主题不可达时首页会静默回落到内置 SPA，用户很难意识到地址填错了，
 * 所以这里主动探一次上游并把失败原因回传到后台。
 */
export async function probeTheme(themeUrl: string, sha256?: string): Promise<ThemeProbeResult> {
  const theme = parseThemeUrl(themeUrl, sha256);
  if (!theme || !theme.repository) {
    return { ok: false, status: 0, version: '', error: '主题地址必须是 GitHub 仓库地址（默认 latest Release）或 Release tag' };
  }
  if (theme.sha256 && !/^[a-f0-9]{64}$/.test(theme.sha256)) {
    return { ok: false, status: 0, version: '', error: 'SHA-256 必须是 64 位十六进制校验和' };
  }

  try {
    const response = await fetchPublishedThemeFile(theme, 'index.html', 'text/html;charset=UTF-8', 0);
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).trim();
      return {
        ok: false,
        status: response.status,
        version: '',
        error: detail || (response.status === 404
          ? 'Release 未提供 theme.tar.gz 或包内没有 dist/index.html'
          : response.status === 422 ? '主题归档含不支持的 PAX/GNU 扩展头，请使用 USTAR 格式'
          : `GitHub 返回 HTTP ${response.status}`),
      };
    }
    const html = await response.text();
    if (!/<html[\s>]/i.test(html)) return { ok: false, status: response.status, version: '', error: 'dist/index.html 内容不是 HTML' };
    const cache = typeof caches !== 'undefined' ? caches.default : null;
    const resolved = await resolveTheme(theme, cache);
    const release = 'release' in resolved ? resolved.release : null;
    return {
      ok: true,
      status: response.status,
      version: await readThemeVersion(html),
      error: '',
      ...(release ? { tag: release.tag, sha256: release.sha256 } : {}),
    };
  } catch {
    return { ok: false, status: 0, version: '', error: '无法访问 GitHub（超时或网络错误）' };
  }
}
