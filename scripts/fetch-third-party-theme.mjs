import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

const modulePath = fileURLToPath(import.meta.url);
const defaultRoot = dirname(dirname(modulePath));

export const THIRD_PARTY_THEME_PREFIX = '/mt/';
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 4096;
const FETCH_TIMEOUT_MS = 60_000;

function readNullTerminatedAscii(buf, start, length) {
  const slice = buf.subarray(start, start + length);
  const zero = slice.indexOf(0);
  return Buffer.from(zero === -1 ? slice : slice.subarray(0, zero)).toString('utf8');
}

function parseTarSize(buf) {
  const field = buf.subarray(124, 136);
  if (field[0] & 0x80) {
    let value = 0n;
    for (let i = 1; i < field.length; i += 1) {
      value = (value << 8n) | BigInt(field[i]);
    }
    return Number(value);
  }
  const raw = readNullTerminatedAscii(buf, 124, 12).trim();
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 8);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid tar entry size: ${raw}`);
  }
  return parsed;
}

function normalizeExtractedPath(rawPath) {
  const cleaned = String(rawPath || '').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\\') || cleaned.includes('\0')) return '';
  if (cleaned === 'theme.json') return 'theme.json';
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length < 2 || parts[0] !== 'dist') return '';
  const relativeParts = parts.slice(1);
  if (relativeParts.some(part => part === '.' || part === '..')) return '';
  return relativeParts.join('/');
}

/**
 * Parse a gzipped tar archive (`theme.tar.gz`) and return files under `dist/`.
 */
export function extractThemeArchive(compressedBytes) {
  const tar = gunzipSync(compressedBytes, { maxOutputLength: MAX_UNPACKED_BYTES });
  const files = new Map();
  let offset = 0;
  let totalUnpacked = 0;
  let nextPaxPath = '';
  let nextGnuLongName = '';
  let rootThemeMetadata;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;

    if (header.every(byte => byte === 0)) break;

    const typeFlag = header[156];
    const size = parseTarSize(header);
    if (offset + size > tar.length) {
      throw new Error('Truncated tar archive entry');
    }

    const content = tar.subarray(offset, offset + size);
    const paddedSize = Math.ceil(size / 512) * 512;
    offset += paddedSize;

    // PAX extended header ('x')
    if (typeFlag === 120) {
      const text = Buffer.from(content).toString('utf8');
      for (const line of text.split('\n')) {
        const space = line.indexOf(' ');
        if (space <= 0) continue;
        const kv = line.slice(space + 1);
        if (kv.startsWith('path=')) {
          nextPaxPath = kv.slice('path='.length);
        }
      }
      continue;
    }

    // GNU tar long name ('L')
    if (typeFlag === 76) {
      nextGnuLongName = Buffer.from(content).toString('utf8').replace(/\0+$/, '');
      continue;
    }

    const headerName = readNullTerminatedAscii(header, 0, 100);
    const headerPrefix = readNullTerminatedAscii(header, 345, 155);
    const rawName = nextPaxPath || nextGnuLongName || (headerPrefix ? `${headerPrefix}/${headerName}` : headerName);
    nextPaxPath = '';
    nextGnuLongName = '';

    // Regular file ('0' or '\0')
    if (typeFlag !== 0 && typeFlag !== 48) {
      continue;
    }

    const cleanedName = String(rawName || '').replace(/^\.\//, '').replace(/^\/+/, '');
    const relativePath = normalizeExtractedPath(rawName);
    if (!relativePath) continue;

    totalUnpacked += content.byteLength;
    if (totalUnpacked > MAX_UNPACKED_BYTES) {
      throw new Error(`Theme unpacked size exceeds ${MAX_UNPACKED_BYTES} bytes`);
    }
    if (files.size >= MAX_FILES) {
      throw new Error(`Theme file count exceeds ${MAX_FILES}`);
    }
    files.set(relativePath, new Uint8Array(content));
    // Monitor theme packages keep their metadata at archive root, while the
    // browser assets live under dist/. Prefer the root metadata if both forms
    // are present; the root file is the package identity, not the PWA manifest.
    if (cleanedName === 'theme.json') rootThemeMetadata = new Uint8Array(content);
  }

  if (!files.has('index.html')) {
    throw new Error('Theme archive does not contain dist/index.html');
  }
  if (rootThemeMetadata) files.set('theme.json', rootThemeMetadata);
  return files;
}

/**
 * Rewrite root-relative Monitor theme asset paths to `/mt/*` while keeping `/api/*` at root.
 */
export function rewriteThemeAssetPaths(text) {
  const rewritten = text
    .replace(/(["'`(])\/assets\//g, `$1${THIRD_PARTY_THEME_PREFIX}assets/`)
    .replace(/(["'`(])\/(fonts|images|icons)\//g, `$1${THIRD_PARTY_THEME_PREFIX}$2/`)
    .replace(
      /(["'`(])\/(title-probe\.js|manifest\.json|site\.webmanifest|background\.svg)\b/g,
      `$1${THIRD_PARTY_THEME_PREFIX}$2`,
    );

  return rewritten.replace(
    /(["'`]modulepreload["'`][,;]\s*[\w$]+\s*=\s*function\s*\(\s*([\w$]+)\s*\)\s*\{\s*return\s*)(["'`])\/(?:\3)\s*\+\s*\2/g,
    (_match, prefix, argument, quote) => `${prefix}${quote}${THIRD_PARTY_THEME_PREFIX}${quote}+${argument}`,
  );
}

function insertBeforeHeadClose(html, content) {
  if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, `${content}\n</head>`);
  return `${content}\n${html}`;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readThemeShort(files) {
  const metadataBytes = files.get('theme.json');
  if (!metadataBytes) return '';
  try {
    const metadata = JSON.parse(Buffer.from(metadataBytes).toString('utf8'));
    return typeof metadata?.short === 'string' ? metadata.short.trim() : '';
  } catch {
    return '';
  }
}

function ensureFetchPreload(html, href) {
  const escaped = escapeRegExp(href);
  const alreadyPresent = new RegExp(`<link\\b[^>]*rel\\s*=\\s*["']preload["'][^>]*href\\s*=\\s*["']${escaped}["']`, 'i').test(html)
    || new RegExp(`<link\\b[^>]*href\\s*=\\s*["']${escaped}["'][^>]*rel\\s*=\\s*["']preload["']`, 'i').test(html);
  if (alreadyPresent) return html;
  return insertBeforeHeadClose(
    html,
    `<link rel="preload" as="fetch" href="${href}" crossorigin="use-credentials">`,
  );
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function injectTitle(html, title) {
  const safeTitle = escapeHtml(title);
  if (/<title>.*?<\/title>/is.test(html)) {
    return html.replace(/<title>.*?<\/title>/is, `<title>${safeTitle}</title>`);
  }
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `<title>${safeTitle}</title>\n</head>`);
  }
  return `<title>${safeTitle}</title>\n${html}`;
}

export function transformThemeIndexHtml(html, { themeShort = '', siteTitle = '' } = {}) {
  let output = rewriteThemeAssetPaths(
    html.replace(/<meta\b[^>]*http-equiv\s*=\s*["']Content-Security-Policy["'][^>]*>/gi, ''),
  );
  const title = String(siteTitle || '').trim();
  if (title) {
    output = injectTitle(output, title);
  }
  const apiBaseTag = '<meta name="apiBase" content="">';
  if (/<meta\b[^>]*name\s*=\s*["']apiBase["'][^>]*>/i.test(output)) {
    output = output.replace(/<meta\b[^>]*name\s*=\s*["']apiBase["'][^>]*>/gi, apiBaseTag);
  } else {
    output = insertBeforeHeadClose(output, apiBaseTag);
  }
  const short = String(themeShort || '').trim();
  const preloadPaths = [
    '/api/me',
    ...(short ? [`/api/themes/${encodeURIComponent(short)}/config`] : []),
    '/api/nodes',
  ];
  for (const preloadPath of preloadPaths) {
    output = ensureFetchPreload(output, preloadPath);
  }
  return output;
}

function splitThemeUrlAndTag(rawInput) {
  const input = String(rawInput || '').trim();
  const schemeEnd = input.indexOf('://');
  if (schemeEnd === -1) return { urlWithoutTag: input, inlineTag: '' };
  const pathStart = input.indexOf('/', schemeEnd + 3);
  if (pathStart === -1) return { urlWithoutTag: input, inlineTag: '' };
  const atIndex = input.lastIndexOf('@');
  if (atIndex > pathStart && atIndex < input.length - 1) {
    return {
      urlWithoutTag: input.slice(0, atIndex).trim(),
      inlineTag: input.slice(atIndex + 1).trim(),
    };
  }
  return { urlWithoutTag: input, inlineTag: '' };
}

/**
 * Resolve the archive download URL and optional sha256 from `THEME_URL` (`url@tag`, default `@latest`) and `sha256`.
 */
export function resolveThemeDownload({
  themeUrl = '',
  tag = '',
  sha256 = '',
} = {}) {
  const { urlWithoutTag: rawUrl, inlineTag } = splitThemeUrlAndTag(themeUrl);
  if (!rawUrl) return null;

  const explicitTag = String(tag || '').trim();
  if (inlineTag && explicitTag && inlineTag !== explicitTag) {
    throw new Error(`Conflicting theme tags: THEME_URL has "@${inlineTag}" while tag is "${explicitTag}".`);
  }
  const rawTag = inlineTag || explicitTag;
  const rawSha = String(sha256 || '').trim().toLowerCase();
  if (rawSha && !/^[a-f0-9]{64}$/.test(rawSha)) {
    throw new Error('THEME_SHA256 / sha256 must be a 64-character hex SHA-256 digest.');
  }

  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid THEME_URL: ${rawUrl}`);
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('THEME_URL must be an https:// URL without credentials.');
  }

  if (url.hostname === 'github.com') {
    const parts = url.pathname.split('/').filter(Boolean);
    const owner = parts[0] || '';
    const repo = (parts[1] || '').replace(/\.git$/i, '');
    if (!owner || !repo || !/^[A-Za-z0-9._-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) {
      throw new Error(`Invalid GitHub repository in THEME_URL: ${rawUrl}`);
    }
    if (parts.some(part => part === '.' || part === '..' || /[%\\]/.test(part))) {
      throw new Error(`Invalid path segment in THEME_URL: ${rawUrl}`);
    }

    if (parts.length === 2) {
      const effectiveTag = rawTag || 'latest';
      if (effectiveTag !== 'latest' && !/^[A-Za-z0-9._-]+$/.test(effectiveTag)) {
        throw new Error(`Invalid theme tag: ${effectiveTag}`);
      }
      const downloadUrl = effectiveTag === 'latest'
        ? `https://github.com/${owner}/${repo}/releases/latest/download/theme.tar.gz`
        : `https://github.com/${owner}/${repo}/releases/download/${encodeURIComponent(effectiveTag)}/theme.tar.gz`;
      return { downloadUrl, tag: effectiveTag, sha256: rawSha };
    }

    if (parts[2] === 'releases' && parts[3] === 'tag' && parts.length === 5) {
      const urlTag = parts[4] || '';
      if (!/^[A-Za-z0-9._-]+$/.test(urlTag)) {
        throw new Error(`Invalid release tag in THEME_URL: ${rawUrl}`);
      }
      if (rawTag && rawTag !== urlTag) {
        throw new Error(`Conflicting theme tags: THEME_URL has "${urlTag}" while tag env is "${rawTag}".`);
      }
      return {
        downloadUrl: `https://github.com/${owner}/${repo}/releases/download/${encodeURIComponent(urlTag)}/theme.tar.gz`,
        tag: urlTag,
        sha256: rawSha,
      };
    }

    if (parts[2] === 'releases' && parts[3] === 'download' && parts.length >= 6) {
      return { downloadUrl: url.toString(), tag: rawTag || parts[4] || '', sha256: rawSha };
    }

    throw new Error(`Unsupported GitHub THEME_URL format: ${rawUrl}`);
  }

  return { downloadUrl: url.toString(), tag: rawTag, sha256: rawSha };
}

function shouldRewriteTextFile(relativePath) {
  const lower = relativePath.toLowerCase();
  return lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.css') || lower.endsWith('.html');
}

/**
 * Parse a GitHub Releases download URL into the corresponding GitHub REST API metadata URL and asset name.
 */
export function resolveGitHubReleaseAssetInfo(downloadUrl) {
  let url;
  try {
    url = new URL(downloadUrl);
  } catch {
    return null;
  }
  if (url.hostname !== 'github.com') return null;
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length < 6 || parts[2] !== 'releases') return null;

  const owner = parts[0];
  const repo = parts[1];
  if (parts[3] === 'latest' && parts[4] === 'download' && parts.length >= 6) {
    const assetName = decodeURIComponent(parts.slice(5).join('/'));
    return {
      apiUrl: `https://api.github.com/repos/${owner}/${repo}/releases/latest`,
      assetName,
    };
  }
  if (parts[3] === 'download' && parts.length >= 6) {
    const tag = parts[4];
    const assetName = decodeURIComponent(parts.slice(5).join('/'));
    return {
      apiUrl: `https://api.github.com/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`,
      assetName,
    };
  }
  return null;
}

async function fetchGitHubReleaseAssetSha256(downloadUrl, { env = process.env, fetchImpl = globalThis.fetch, log = console.log } = {}) {
  const info = resolveGitHubReleaseAssetInfo(downloadUrl);
  if (!info) return '';

  const headers = {
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'cf-vps-monitor-build',
  };
  const token = (env.GITHUB_TOKEN || env.GH_TOKEN || '').trim();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let response;
  try {
    response = await fetchImpl(info.apiUrl, {
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers,
    });
  } catch (error) {
    log(`[third-party-theme] Warning: could not query GitHub Release API for SHA-256 (${error instanceof Error ? error.message : String(error)})`);
    return '';
  }

  if (!response.ok) {
    log(`[third-party-theme] Warning: GitHub Release API returned ${response.status} for ${info.apiUrl}; skipping automatic SHA-256 verification.`);
    return '';
  }

  let release;
  try {
    release = await response.json();
  } catch {
    log(`[third-party-theme] Warning: invalid JSON from GitHub Release API ${info.apiUrl}; skipping automatic SHA-256 verification.`);
    return '';
  }

  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const asset = assets.find((item) => item && item.name === info.assetName);
  const digest = typeof asset?.digest === 'string' ? asset.digest.trim() : '';
  const match = /^sha256:([a-f0-9]{64})$/i.exec(digest);
  if (!match) {
    log(`[third-party-theme] Warning: release asset "${info.assetName}" has no sha256 digest in GitHub Release API; skipping automatic verification.`);
    return '';
  }
  return match[1].toLowerCase();
}

export async function fetchAndInstallThirdPartyTheme({
  root = defaultRoot,
  env = process.env,
  fetchImpl = globalThis.fetch,
  log = console.log,
} = {}) {
  const targetDir = join(root, 'frontend', 'dist', 'mt');
  const themeUrl = env.THEME_URL?.trim() || '';
  const tag = '';
  const sha256 = (env.THEME_SHA256 ?? env.sha256 ?? '').trim().toLowerCase();

  const distDir = join(root, 'frontend', 'dist');
  const rootIndexPath = join(distDir, 'index.html');
  const adminIndexPath = join(distDir, 'admin', 'index.html');
  const restoreBuiltInRoot = () => {
    if (existsSync(adminIndexPath)) {
      copyFileSync(adminIndexPath, rootIndexPath);
      rmSync(adminIndexPath, { force: true });
    }
  };

  if (!themeUrl) {
    rmSync(targetDir, { recursive: true, force: true });
    restoreBuiltInRoot();
    return { installed: false, files: 0 };
  }

  const resolved = resolveThemeDownload({ themeUrl, tag, sha256 });
  if (!resolved) {
    rmSync(targetDir, { recursive: true, force: true });
    restoreBuiltInRoot();
    return { installed: false, files: 0 };
  }

  let expectedSha256 = resolved.sha256;
  if (!expectedSha256) {
    expectedSha256 = await fetchGitHubReleaseAssetSha256(resolved.downloadUrl, { env, fetchImpl, log });
    if (expectedSha256) {
      log(`[third-party-theme] Using GitHub Release digest for verification (sha256:${expectedSha256.slice(0, 12)})`);
    }
  }

  log(`[third-party-theme] Fetching ${resolved.downloadUrl}`);
  const response = await fetchImpl(resolved.downloadUrl, {
    redirect: 'follow',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { 'User-Agent': 'cf-vps-monitor-build' },
  });
  if (!response.ok) {
    throw new Error(`Failed to download third-party theme (${response.status} ${response.statusText}): ${resolved.downloadUrl}`);
  }

  const contentLength = Number(response.headers.get('Content-Length') || '0');
  if (contentLength > MAX_ARCHIVE_BYTES) {
    throw new Error(`Theme archive exceeds ${MAX_ARCHIVE_BYTES} bytes.`);
  }
  const archiveBytes = new Uint8Array(await response.arrayBuffer());
  if (archiveBytes.byteLength > MAX_ARCHIVE_BYTES) {
    throw new Error(`Theme archive exceeds ${MAX_ARCHIVE_BYTES} bytes.`);
  }

  const actualSha256 = createHash('sha256').update(archiveBytes).digest('hex');
  if (expectedSha256 && actualSha256 !== expectedSha256) {
    throw new Error(`Theme archive SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}`);
  }

  const files = extractThemeArchive(archiveBytes);
  const themeShort = readThemeShort(files);
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });

  for (const [relativePath, bytes] of files) {
    const outPath = join(targetDir, relativePath);
    mkdirSync(dirname(outPath), { recursive: true });
    if (relativePath === 'index.html') {
      const siteTitle = (env.SITE_TITLE || '').trim() || 'CF VPS Monitor';
      const html = transformThemeIndexHtml(Buffer.from(bytes).toString('utf8'), { themeShort, siteTitle });
      writeFileSync(outPath, html, 'utf8');
      // 保留内置后台入口到 dist/admin/index.html，并将预注入标题后的主题入口提升到 dist/index.html，
      // 让首页 `/` 与主题 SPA 路由完全跳过 Worker 由 Cloudflare Static Assets 直出。
      if (existsSync(rootIndexPath) && !existsSync(adminIndexPath)) {
        mkdirSync(dirname(adminIndexPath), { recursive: true });
        copyFileSync(rootIndexPath, adminIndexPath);
      }
      mkdirSync(distDir, { recursive: true });
      writeFileSync(rootIndexPath, html, 'utf8');
    } else if (shouldRewriteTextFile(relativePath)) {
      const rewritten = rewriteThemeAssetPaths(Buffer.from(bytes).toString('utf8'));
      writeFileSync(outPath, rewritten, 'utf8');
    } else {
      writeFileSync(outPath, bytes);
    }
  }

  log(`[third-party-theme] Installed ${files.size} files into frontend/dist/mt/ and promoted index.html (sha256:${actualSha256.slice(0, 12)})`);
  return { installed: true, files: files.size, sha256: actualSha256, tag: resolved.tag };
}

if (process.argv[1] && resolve(process.argv[1]) === modulePath) {
  fetchAndInstallThirdPartyTheme().catch((error) => {
    console.error(`[third-party-theme] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
