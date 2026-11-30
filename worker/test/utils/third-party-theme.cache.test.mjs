import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync, Gunzip } from 'fflate';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

function archive(files) {
  const entries = Object.entries(files).map(([name, text]) => {
    const body = Buffer.from(text), header = Buffer.alloc(512);
    header.write(`dist/${name}`, 0, 100);
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 12);
    header[156] = 48;
    return Buffer.concat([header, body, Buffer.alloc((512 - body.length % 512) % 512)]);
  });
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}

async function sha256Hex(bytes) {
  return Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
}

function releaseJson(sha256, tag = 'v1') {
  return new Response(JSON.stringify({
    tag_name: tag,
    assets: [{
      name: 'theme.tar.gz',
      digest: `sha256:${sha256}`,
      browser_download_url: `https://github.com/o/r/releases/download/${tag}/theme.tar.gz`,
    }],
  }), { headers: { 'Content-Type': 'application/json' } });
}

test('release archive is indexed once; missing assets do not clear the cache or refetch', async () => {
  let files = { 'index.html': 'old', 'assets/old-abcdefgh.js': 'old-js' }, archiveFetches = 0, archiveReads = 0;
  const cache = new Map();
  const loader = createWorkerLoader({ globals: {
    caches: { default: {
      match: async key => {
        if (key.url.includes('/archive/')) archiveReads++;
        return cache.get(key.url)?.clone();
      },
      put: async (key, response) => { cache.set(key.url, response.clone()); },
      delete: async key => cache.delete(key.url),
    } },
    fetch: async input => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.startsWith('https://api.github.com/')) return releaseJson(await sha256Hex(archive(files)));
      archiveFetches++;
      return new Response(archive(files));
    },
  } });
  const { parseThemeUrl, fetchPublishedThemeFile, clearPublishedThemeCache } = loader.load('worker/src/utils/third-party-theme.ts');
  const theme = parseThemeUrl('https://github.com/o/r');
  await fetchPublishedThemeFile(theme, 'assets/old-abcdefgh.js', 'application/javascript', 31536000, undefined, true);
  const bundle = [...cache.entries()].find(([key]) => key.includes('/archive/'))[1];
  assert.equal(bundle.headers.get('cache-control'), 'public, max-age=60');
  assert.equal(await (await fetchPublishedThemeFile(theme, 'index.html', 'text/html', 60)).text(), 'old');
  assert.equal(archiveFetches, 1);

  // 新 release 里的资源缺失时，不能把整个归档缓存清掉再重试；否则每个坏资源
  // 都会触发一次下载 + 整包解压。
  files = { 'index.html': 'new', 'assets/new-abcdefgh.js': 'new-js' };
  const missing = await fetchPublishedThemeFile(theme, 'assets/new-abcdefgh.js', 'application/javascript', 31536000, undefined, true);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('cache-control'), 'public, max-age=60');
  assert.equal(archiveFetches, 1);
  // 重复缺失命中短期负缓存，连归档都不用再扫。
  const repeated = await fetchPublishedThemeFile(theme, 'assets/new-abcdefgh.js', 'application/javascript', 31536000, undefined, true);
  assert.equal(repeated.status, 404);
  assert.equal(archiveFetches, 1);
  // 第一次缺失会扫描到归档末尾并写入完整文件清单；之后其他缺失路径不再解压归档。
  const readsAfterMiss = archiveReads;
  const otherMissing = await fetchPublishedThemeFile(theme, 'assets/other-abcdefgh.js', 'application/javascript', 31536000, undefined, true);
  assert.equal(otherMissing.status, 404);
  assert.equal(archiveReads, readsAfterMiss, '完整文件清单应避免再次扫描归档');
  // 旧文件仍能正常命中归档缓存。
  assert.equal(await (await fetchPublishedThemeFile(theme, 'assets/old-abcdefgh.js', 'application/javascript', 31536000, undefined, true)).text(), 'old-js');
  assert.equal(archiveFetches, 1);

  // 只有后台显式刷新才清缓存；负缓存和文件清单也要一起失效。
  files = { 'index.html': 'refreshed', 'assets/new-abcdefgh.js': 'new-js' };
  await clearPublishedThemeCache(theme);
  assert.equal(await (await fetchPublishedThemeFile(theme, 'assets/new-abcdefgh.js', 'application/javascript', 31536000, undefined, true)).text(), 'new-js');
  assert.equal(await (await fetchPublishedThemeFile(theme, 'index.html', 'text/html', 60)).text(), 'refreshed');
  assert.equal(archiveFetches, 2);
});

test('concurrent assets share one fetch and decompression, and later assets reuse the index', async () => {
  const files = { 'index.html': 'home', 'assets/a.js': 'first', 'assets/b.js': 'second' };
  let archiveFetches = 0, inflations = 0;
  class MeasuredGunzip extends Gunzip {
    constructor(callback) { super(callback); inflations++; }
  }
  const bytes = archive(files);
  const sha256 = await sha256Hex(bytes);
  const api = createWorkerLoader({
    overrides: { fflate: { Gunzip: MeasuredGunzip } },
    globals: { fetch: async input => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.startsWith('https://api.github.com/')) return releaseJson(sha256);
      archiveFetches++;
      await Promise.resolve();
      return new Response(bytes);
    } },
  }).load('worker/src/utils/third-party-theme.ts');
  const theme = api.parseThemeUrl('https://github.com/o/r/releases/tag/v1');
  const responses = await Promise.all(Object.keys(files).map(path => api.fetchPublishedThemeFile(theme, path, 'text/plain', 60)));
  assert.deepEqual(await Promise.all(responses.map(response => response.text())), Object.values(files));
  assert.equal(archiveFetches, 1);
  assert.equal(inflations, 1, 'parallel asset requests must inflate only once');
  assert.equal(await (await api.fetchPublishedThemeFile(theme, 'assets/b.js', 'text/plain', 60)).text(), 'second');
  assert.equal((await api.fetchPublishedThemeFile(theme, 'missing.js', 'text/plain', 60)).status, 404);
  assert.equal(inflations, 1, 'subsequent assets and misses must reuse the index');
  await api.clearPublishedThemeCache(theme);
  await api.fetchPublishedThemeFile(theme, 'index.html', 'text/html', 60);
  assert.equal(archiveFetches, 2);
  assert.equal(inflations, 2, 'explicit refresh must invalidate the index');
});

test('a failed shared load is retryable and returns independently readable responses', async () => {
  const recovered = archive({ 'index.html': 'recovered' });
  const sha256 = await sha256Hex(recovered);
  let archiveFetches = 0;
  const api = createWorkerLoader({ globals: { fetch: async input => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.startsWith('https://api.github.com/')) return releaseJson(sha256);
    archiveFetches++;
    return archiveFetches === 1 ? new Response('unavailable', { status: 503 }) : new Response(recovered);
  } } }).load('worker/src/utils/third-party-theme.ts');
  const theme = api.parseThemeUrl('https://github.com/o/r/releases/tag/v1');
  const failed = await Promise.all(['index.html', 'a.js'].map(path => api.fetchPublishedThemeFile(theme, path, 'text/plain', 60)));
  assert.deepEqual(failed.map(response => response.status), [503, 503]);
  assert.deepEqual(await Promise.all(failed.map(response => response.text())), ['Theme release unavailable', 'Theme release unavailable']);
  assert.equal(archiveFetches, 1);
  assert.equal(await (await api.fetchPublishedThemeFile(theme, 'index.html', 'text/plain', 60)).text(), 'recovered');
  assert.equal(archiveFetches, 2);
});

test('expired archive indexes reload once and share the next concurrent batch', async () => {
  let now = Date.now(), archiveFetches = 0, inflations = 0;
  class Clock extends Date { static now() { return now; } }
  class MeasuredGunzip extends Gunzip {
    constructor(callback) { super(callback); inflations++; }
  }
  const bytesFor = fetchNumber => archive({ 'index.html': String(fetchNumber), 'a.js': 'asset' });
  const api = createWorkerLoader({
    overrides: { fflate: { Gunzip: MeasuredGunzip } },
    globals: {
      Date: Clock,
      fetch: async input => {
        const url = typeof input === 'string' ? input : input.url;
        if (url.startsWith('https://api.github.com/')) return releaseJson(await sha256Hex(bytesFor(archiveFetches + 1)));
        archiveFetches++;
        return new Response(bytesFor(archiveFetches));
      },
    },
  }).load('worker/src/utils/third-party-theme.ts');
  const theme = api.parseThemeUrl('https://github.com/o/r/releases/tag/v1');
  assert.equal(await (await api.fetchPublishedThemeFile(theme, 'index.html', 'text/html', 60)).text(), '1');
  // Release 元数据与归档索引都按 TTL 过期后重新解析，digest 随新归档一起更新。
  now += 5 * 60_000 + 1;
  const responses = await Promise.all(['index.html', 'a.js'].map(path => api.fetchPublishedThemeFile(theme, path, 'text/plain', 60)));
  assert.deepEqual(await Promise.all(responses.map(response => response.text())), ['2', 'asset']);
  assert.equal(archiveFetches, 2);
  assert.equal(inflations, 2);
});

test('archives above the old 8 MiB index limit still decompress only once', async () => {
  const text = 'x'.repeat(3 * 1024 * 1024);
  const bytes = archive({ 'a.js': text, 'b.js': text, 'c.js': text });
  const sha256 = await sha256Hex(bytes);
  let inflations = 0;
  class MeasuredGunzip extends Gunzip {
    constructor(callback) { super(callback); inflations++; }
  }
  const api = createWorkerLoader({
    overrides: { fflate: { Gunzip: MeasuredGunzip } },
    globals: { fetch: async input => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.startsWith('https://api.github.com/')) return releaseJson(sha256);
      return new Response(bytes);
    } },
  }).load('worker/src/utils/third-party-theme.ts');
  const theme = api.parseThemeUrl('https://github.com/o/r/releases/tag/v1');
  for (const path of ['a.js', 'b.js', 'c.js']) {
    const response = await api.fetchPublishedThemeFile(theme, path, 'text/plain', 60);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), text);
  }
  assert.equal(inflations, 1, 'large valid archives must not fall back to per-file decompression');
});

test('tag URLs fetch and cache the requested release independently from latest', async () => {
  const pinned = archive({ 'index.html': 'pinned' });
  const latest = archive({ 'index.html': 'latest' });
  const sha256 = await sha256Hex(pinned);
  const urls = [];
  const loader = createWorkerLoader({ globals: { fetch: async input => {
    const url = typeof input === 'string' ? input : input.url;
    urls.push(url);
    if (url === 'https://api.github.com/repos/o/r/releases/tags/v1.2.3') return releaseJson(sha256, 'v1.2.3');
    if (url === 'https://github.com/o/r/releases/download/v1.2.3/theme.tar.gz') return new Response(pinned);
    if (url === 'https://github.com/o/r/releases/latest/download/theme.tar.gz') return new Response(latest);
    return new Response('not found', { status: 404 });
  } } });
  const { parseThemeUrl, fetchPublishedThemeFile } = loader.load('worker/src/utils/third-party-theme.ts');
  const theme = parseThemeUrl('https://github.com/o/r/releases/tag/v1.2.3');
  assert.equal(theme.ref, 'v1.2.3');
  assert.equal(theme.repository, true);
  assert.equal(await (await fetchPublishedThemeFile(theme, 'index.html', 'text/html', 60)).text(), 'pinned');
  assert.deepEqual(urls.filter(url => !url.startsWith('https://api.github.com/')), ['https://github.com/o/r/releases/download/v1.2.3/theme.tar.gz']);
});

test('checksum identity prevents a previously cached unchecked file from bypassing verification', async () => {
  const bytes = archive({ 'index.html': 'verified' });
  const sha256 = await sha256Hex(bytes);
  const cache = new Map();
  const api = createWorkerLoader({ globals: {
    fetch: async input => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.startsWith('https://api.github.com/')) return releaseJson(sha256);
      return new Response(bytes);
    },
    caches: { default: {
      match: async key => cache.get(key.url)?.clone(),
      put: async (key, response) => cache.set(key.url, response.clone()),
    } },
  } }).load('worker/src/utils/third-party-theme.ts');
  const url = 'https://github.com/o/r/releases/tag/v1';
  assert.equal((await api.fetchPublishedThemeFile(api.parseThemeUrl(url), 'index.html', 'text/html', 60)).status, 200);
  assert.equal((await api.fetchPublishedThemeFile(api.parseThemeUrl(url, '0'.repeat(64)), 'index.html', 'text/html', 60)).status, 502);
  assert.equal(await (await api.fetchPublishedThemeFile(api.parseThemeUrl(url, sha256), 'index.html', 'text/html', 60)).text(), 'verified');
});
