/**
 * GitHub Release 资产解析：把仓库/`latest`/指定 tag 解析成具体 Release 的
 * `theme.tar.gz` 下载地址和 SHA-256 摘要。
 *
 * GitHub 会为 Release 资产提供 `digest: sha256:<hex>`，用它自动校验归档字节，
 * 管理员不必再手工抄写 SHA-256。手动填写 SHA-256 仍可作为“锁定已审核字节”的
 * 可选加固，此时不会访问 GitHub API。
 */

export type GitHubReleaseAsset = {
  /** 具体 Release tag（`latest` 会解析成当前 tag）。 */
  tag: string;
  /** `theme.tar.gz` 的 SHA-256（64 位小写十六进制）。 */
  sha256: string;
  /** 固定到该 tag 的归档下载地址。 */
  downloadUrl: string;
};

export type GitHubReleaseResult =
  | { ok: true; asset: GitHubReleaseAsset }
  | { ok: false; status: number; error: string };

type CachedRelease = { expiresAt: number; asset: GitHubReleaseAsset };

const GITHUB_API = 'https://api.github.com';
const METADATA_TIMEOUT_MS = 10_000;
const LATEST_CACHE_MS = 60_000;
// Release tag 一旦发布就不再变化；把元数据缓存一天，避免大量 Worker isolate
// 反复消耗 GitHub 未认证 API 的 60 次/小时额度。只有改地址或 latest 刷新才清掉它。
const TAG_CACHE_MS = 24 * 60 * 60_000;
// Cache API 里的条目要保留得比新鲜期更久：GitHub 返回 403/429/5xx 时还能用
// 上一次成功解析的 tag + SHA-256 继续服务，而不是把首页回落成内置主题。
const RELEASE_CACHE_RETENTION_SECONDS = 30 * 24 * 60 * 60;
// 限流/故障期间用旧元数据继续服务，但每个 isolate 最多每 5 分钟再试一次 GitHub，
// 避免请求越限流越多、把共享的未认证额度彻底打满。
const STALE_RETRY_MS = 5 * 60_000;
const THEME_ASSET_NAME = 'theme.tar.gz';
const releaseMemoryCache = new Map<string, CachedRelease>();

function releaseCacheKey(owner: string, repo: string, ref: string): string {
  return `${owner}/${repo}/${ref}`;
}

function releaseCacheUrl(owner: string, repo: string, ref: string): string {
  return `https://third-party-theme-cache.local/v5/release/${owner}/${repo}/${encodeURIComponent(ref)}`;
}

function cacheTtlMs(ref: string): number {
  return ref === 'latest' ? LATEST_CACHE_MS : TAG_CACHE_MS;
}

function validDownloadUrl(value: unknown): string {
  if (typeof value !== 'string') return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'github.com') return '';
    if (!url.pathname.includes('/releases/download/')) return '';
    return url.toString();
  } catch {
    return '';
  }
}

/** 清掉内存与 Cache API 中的 Release 元数据，让下次请求重新解析 latest。 */
export async function clearGitHubReleaseCache(owner: string, repo: string, ref: string, cache: Cache | null): Promise<void> {
  releaseMemoryCache.delete(releaseCacheKey(owner, repo, ref));
  await cache?.delete(new Request(releaseCacheUrl(owner, repo, ref))).catch(() => false);
}

function validCachedRelease(value: unknown): CachedRelease | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.expiresAt !== 'number' || !Number.isFinite(record.expiresAt)) return null;
  const asset = record.asset;
  if (!asset || typeof asset !== 'object' || Array.isArray(asset)) return null;
  const assetRecord = asset as Record<string, unknown>;
  const tag = typeof assetRecord.tag === 'string' ? assetRecord.tag.trim() : '';
  const sha256 = typeof assetRecord.sha256 === 'string' ? assetRecord.sha256.trim().toLowerCase() : '';
  const downloadUrl = validDownloadUrl(assetRecord.downloadUrl);
  if (!tag || !/^[a-f0-9]{64}$/.test(sha256) || !downloadUrl) return null;
  return { expiresAt: record.expiresAt, asset: { tag, sha256, downloadUrl } };
}

function cachedReleaseResult(memoryKey: string, cached: CachedRelease): GitHubReleaseResult {
  releaseMemoryCache.set(memoryKey, cached);
  return { ok: true, asset: cached.asset };
}

function staleReleaseResult(memoryKey: string, cached: CachedRelease, reason: string): GitHubReleaseResult {
  console.warn(
    `[third-party-theme] GitHub Release metadata refresh failed (${reason}); using cached ${cached.asset.tag}`,
  );
  // 只把内存里的重试时间往后推，不改写 Cache API 的 30 天保留期。
  releaseMemoryCache.set(memoryKey, { ...cached, expiresAt: Date.now() + STALE_RETRY_MS });
  return { ok: true, asset: cached.asset };
}

export async function resolveGitHubReleaseAsset(
  owner: string,
  repo: string,
  ref: string,
  cache: Cache | null,
): Promise<GitHubReleaseResult> {
  const memoryKey = releaseCacheKey(owner, repo, ref);
  const now = Date.now();
  const memory = releaseMemoryCache.get(memoryKey);
  if (memory && memory.expiresAt > now) return { ok: true, asset: memory.asset };

  // 保留过期缓存作为“最后一次成功解析”的兜底；tag 不可变，latest 也总比
  // 把整个首页换成内置主题更接近用户预期。
  let stale: CachedRelease | null = memory ?? null;
  const cacheKey = new Request(releaseCacheUrl(owner, repo, ref));
  const cached = await cache?.match(cacheKey).catch(() => undefined);
  if (cached) {
    const parsed = validCachedRelease(await cached.json().catch(() => null));
    if (parsed) {
      if (parsed.expiresAt > now) return cachedReleaseResult(memoryKey, parsed);
      stale = parsed;
    }
  }

  const apiUrl = ref === 'latest'
    ? `${GITHUB_API}/repos/${owner}/${repo}/releases/latest`
    : `${GITHUB_API}/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(ref)}`;

  let response: Response;
  try {
    response = await fetch(apiUrl, {
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'cf-vps-monitor-third-party-theme',
      },
      signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
    });
  } catch {
    if (stale) return staleReleaseResult(memoryKey, stale, 'network error');
    return { ok: false, status: 502, error: '无法访问 GitHub Release（超时或网络错误）' };
  }

  if (!response.ok) {
    if (response.status === 404) {
      return { ok: false, status: 404, error: 'GitHub Release 不存在或未提供 theme.tar.gz' };
    }
    if (response.status === 403 || response.status === 429 || response.status >= 500) {
      if (stale) return staleReleaseResult(memoryKey, stale, `HTTP ${response.status}`);
      return { ok: false, status: 502, error: 'GitHub API 暂时限流，无法校验主题归档；可填写 SHA-256 固定已审核版本' };
    }
    return { ok: false, status: 502, error: `GitHub 返回 HTTP ${response.status}` };
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    if (stale) return staleReleaseResult(memoryKey, stale, 'invalid JSON');
    return { ok: false, status: 502, error: 'GitHub Release 响应格式无效' };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    if (stale) return staleReleaseResult(memoryKey, stale, 'invalid payload');
    return { ok: false, status: 502, error: 'GitHub Release 响应格式无效' };
  }
  const record = payload as Record<string, unknown>;
  const tag = typeof record.tag_name === 'string' ? record.tag_name.trim() : '';
  if (!tag) {
    if (stale) return staleReleaseResult(memoryKey, stale, 'missing tag');
    return { ok: false, status: 502, error: 'GitHub Release 缺少 tag 名称' };
  }

  const assets = Array.isArray(record.assets) ? record.assets : [];
  const asset = assets.find((item): item is Record<string, unknown> =>
    Boolean(item) && typeof item === 'object' && !Array.isArray(item)
    && (item as Record<string, unknown>).name === THEME_ASSET_NAME);
  if (!asset) return { ok: false, status: 404, error: 'GitHub Release 未提供 theme.tar.gz' };

  const digest = typeof asset.digest === 'string' ? asset.digest.trim().toLowerCase() : '';
  const digestMatch = digest.match(/^sha256:([a-f0-9]{64})$/);
  if (!digestMatch) {
    if (stale) return staleReleaseResult(memoryKey, stale, 'missing digest');
    return { ok: false, status: 502, error: 'GitHub 未提供 theme.tar.gz 的 SHA-256 摘要；请填写 SHA-256 后重试' };
  }

  const downloadUrl = validDownloadUrl(asset.browser_download_url);
  if (!downloadUrl) {
    if (stale) return staleReleaseResult(memoryKey, stale, 'invalid download URL');
    return { ok: false, status: 502, error: 'GitHub Release 归档地址无效' };
  }

  const result: CachedRelease = {
    expiresAt: Date.now() + cacheTtlMs(ref),
    asset: { tag, sha256: digestMatch[1]!, downloadUrl },
  };
  releaseMemoryCache.set(memoryKey, result);
  if (cache) {
    await cache.put(cacheKey, new Response(JSON.stringify(result), {
      headers: {
        'Content-Type': 'application/json;charset=UTF-8',
        // 新鲜度由 expiresAt 判断；缓存本身保留更久，供限流/故障时回退。
        'Cache-Control': `public, max-age=${RELEASE_CACHE_RETENTION_SECONDS}`,
      },
    })).catch(() => undefined);
  }
  return { ok: true, asset: result.asset };
}
