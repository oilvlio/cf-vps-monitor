/**
 * 匿名访客的边缘缓存（Cloudflare `caches.default`）。
 *
 * - get：命中新鲜期直接返回（hit）；若配置了 `staleWhileRevalidateSeconds`，
 *   在过期后的宽限期内先返回旧副本（stale），并在 `waitUntil` 中后台异步刷新；
 * - put：给响应标 miss、写入副本（附带写入时间戳与 stored 标记，Cache API 保留期
 *   覆盖 `seconds + staleWhileRevalidateSeconds`），失败静默。
 *
 * 键由调用方构造：主题会带随机 query 绕过浏览器缓存，键必须只包含语义参数，
 * 否则边缘缓存会被切碎。
 */
export type AnonEdgeCacheOptions = {
  /** 新鲜期（秒），与响应的 max-age / s-maxage 一致。 */
  seconds: number;
  /** 可选 SWR 宽限期（秒）：过期后在此窗口内先返回旧缓存并后台刷新。 */
  staleWhileRevalidateSeconds?: number;
  /** 命中/未命中标记头，例如 X-CF-VPS-Monitor-Nodes-Cache。 */
  header: string;
  /** 写入时间戳头，用于判定是否过期，例如 X-CF-VPS-Monitor-Nodes-Cached-At。 */
  cachedAtHeader: string;
};

export type AnonEdgeCacheGetOptions = {
  waitUntil?: (task: Promise<unknown>) => void;
  revalidate?: () => Promise<Response | null | undefined>;
  /** 仅在显式开启 Server-Timing 时下发 edge-cache 指标头。 */
  serverTiming?: boolean;
};

export type AnonEdgeCache = {
  get(request: Request, options?: AnonEdgeCacheGetOptions): Promise<Response | null>;
  put(
    waitUntil: ((task: Promise<unknown>) => void) | undefined,
    request: Request,
    response: Response,
  ): void;
};

export function createAnonEdgeCache(options: AnonEdgeCacheOptions): AnonEdgeCache {
  const { seconds, header, cachedAtHeader } = options;
  const swrSeconds = Math.max(0, Math.floor(options.staleWhileRevalidateSeconds ?? 0));
  const clientSwrSeconds = swrSeconds > 0 ? swrSeconds : seconds * 2;
  const inFlightRevalidations = new Set<string>();

  function cacheControlHeader(maxAge: number): string {
    return `public, max-age=${maxAge}, s-maxage=${maxAge}, stale-while-revalidate=${clientSwrSeconds}`;
  }

  async function get(request: Request, getOptions?: AnonEdgeCacheGetOptions): Promise<Response | null> {
    if (typeof caches === 'undefined') return null;
    try {
      const cached = await caches.default.match(request);
      if (!cached) return null;
      const cachedAt = Number(cached.headers.get(cachedAtHeader) || 0);
      if (!Number.isFinite(cachedAt) || cachedAt <= 0) return null;
      const ageMs = Date.now() - cachedAt;
      if (ageMs <= seconds * 1000) {
        const headers = new Headers(cached.headers);
        headers.delete(cachedAtHeader);
        // 与边缘缓存 TTL 对齐：慢设备上主题 JS 执行较久时，预加载的响应也还在新鲜期内。
        headers.set('Cache-Control', cacheControlHeader(seconds));
        headers.set(header, 'hit');
        if (getOptions?.serverTiming) {
          headers.set('Server-Timing', 'edge-cache;desc="hit";dur=0');
        }
        return new Response(cached.body, { status: cached.status, headers });
      }
      if (swrSeconds > 0 && ageMs <= (seconds + swrSeconds) * 1000) {
        if (getOptions?.revalidate && !inFlightRevalidations.has(request.url)) {
          inFlightRevalidations.add(request.url);
          const task = Promise.resolve()
            .then(() => getOptions.revalidate!())
            .then((fresh) => {
              if (fresh) {
                put(undefined, request, fresh);
              }
            })
            .catch(() => undefined)
            .finally(() => {
              inFlightRevalidations.delete(request.url);
            });
          if (getOptions.waitUntil) getOptions.waitUntil(task);
          else void task;
        }
        const headers = new Headers(cached.headers);
        headers.delete(cachedAtHeader);
        headers.set('Cache-Control', cacheControlHeader(1));
        headers.set(header, 'stale');
        if (getOptions?.serverTiming) {
          headers.set('Server-Timing', 'edge-cache;desc="stale";dur=0');
        }
        return new Response(cached.body, { status: cached.status, headers });
      }
      return null;
    } catch {
      return null;
    }
  }

  function put(
    waitUntil: ((task: Promise<unknown>) => void) | undefined,
    request: Request,
    response: Response,
  ): void {
    const cacheControl = response.headers.get('Cache-Control') || '';
    if (response.headers.has('Set-Cookie') || /\b(private|no-store)\b/i.test(cacheControl)) {
      return;
    }
    if (!response.headers.has(header)) {
      response.headers.set(header, 'miss');
    }
    if (typeof caches === 'undefined') return;
    try {
      const copy = response.clone();
      const headers = new Headers(copy.headers);
      headers.set(cachedAtHeader, String(Date.now()));
      // Cache API 保留期覆盖新鲜期 + SWR 宽限期，否则过期后 match 会直接返回 undefined。
      headers.set('Cache-Control', cacheControlHeader(seconds + swrSeconds));
      headers.set(header, 'stored');
      const stored = caches.default.put(
        request,
        new Response(copy.body, { status: copy.status, headers }),
      );
      const task = stored.catch(() => undefined);
      if (waitUntil) waitUntil(task);
      else void task;
    } catch {
      // 边缘缓存只是省一次 DO/Supabase 往返，失败不影响响应正确性。
    }
  }

  return { get, put };
}
