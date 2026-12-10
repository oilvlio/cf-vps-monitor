import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync, Gunzip } from 'fflate';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Buffer.from(digest).toString('hex');
}

function tarEntry(name, value) {
  const data = Buffer.from(value);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12);
  header[156] = 48;
  return Buffer.concat([header, data, Buffer.alloc((512 - data.length % 512) % 512)]);
}

function archive(files) {
  return gzipSync(Buffer.concat([
    ...Object.entries(files).map(([name, text]) => tarEntry(`dist/${name}`, text)),
    Buffer.alloc(1024),
  ]));
}

/** Serves the GitHub Release metadata plus the pinned archive download. */
function releaseServer(bytes, { tag = 'v1', digest = null, downloadUrl } = {}) {
  return async input => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.startsWith('https://api.github.com/')) {
      const assetDigest = digest ?? await sha256Hex(bytes);
      return new Response(JSON.stringify({
        tag_name: tag,
        assets: [{
          name: 'theme.tar.gz',
          digest: `sha256:${assetDigest}`,
          browser_download_url: downloadUrl ?? `https://github.com/o/r/releases/download/${tag}/theme.tar.gz`,
        }],
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(bytes);
  };
}

test('high-ratio gzip is rejected before expanding its full output', async () => {
  const compressed = gzipSync(new Uint8Array(40 * 1024 * 1024));
  const sha256 = await sha256Hex(compressed);
  let output = 0;
  let largestInput = 0;
  class MeasuredGunzip extends Gunzip {
    constructor(callback) { super((chunk, final) => { output += chunk.length; callback(chunk, final); }); }
    push(chunk, final) { largestInput = Math.max(largestInput, chunk.length); return super.push(chunk, final); }
  }
  const loader = createWorkerLoader({ overrides: { fflate: { Gunzip: MeasuredGunzip } }, globals: {
    fetch: async () => new Response(compressed),
  } });
  const api = loader.load('worker/src/utils/third-party-theme.ts');
  const response = await api.fetchPublishedThemeFile(api.parseThemeUrl('https://github.com/o/r/releases/tag/v1', sha256), 'index.html', 'text/html', 60);
  assert.equal(response.status, 413);
  assert.ok(output < 36 * 1024 * 1024, `stopped after ${output} bytes, before full 40 MiB output`);
  assert.ok(largestInput <= 1024);
});

for (const declared of [true, false]) test(`archive byte limit cancels ${declared ? 'declared' : 'streamed'} oversized bodies`, async () => {
  let cancelled = false;
  let reads = 0;
  const body = new ReadableStream({ pull(controller) { reads++; controller.enqueue(new Uint8Array(1024 * 1024)); }, cancel() { cancelled = true; } });
  const api = createWorkerLoader({ globals: { fetch: async () => new Response(body, {
    headers: declared ? { 'Content-Length': String(17 * 1024 * 1024) } : {},
  }) } }).load('worker/src/utils/third-party-theme.ts');
  // 手动 SHA-256 不访问 GitHub API；读取上限会在摘要校验前触发。
  assert.equal((await api.fetchPublishedThemeFile(api.parseThemeUrl('https://github.com/o/r/releases/tag/v1', '0'.repeat(64)), 'index.html', 'text/html', 60)).status, 413);
  assert.equal(cancelled, true);
  assert.ok(reads <= 18);
});

test('latest and pinned tags resolve through GitHub Release metadata and auto-verify the asset digest', async () => {
  const bytes = archive({ 'index.html': '<html>ok</html>' });
  const urls = [];
  const loader = createWorkerLoader({ globals: { fetch: async input => {
    const url = typeof input === 'string' ? input : input.url;
    urls.push(url);
    return releaseServer(bytes, { tag: 'v9.9.9' })(input);
  } } });
  const api = loader.load('worker/src/utils/third-party-theme.ts');
  const response = await api.fetchPublishedThemeFile(api.parseThemeUrl('https://github.com/o/r'), 'index.html', 'text/html', 60);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '<html>ok</html>');
  assert.ok(urls.includes('https://api.github.com/repos/o/r/releases/latest'));
  assert.ok(urls.includes('https://github.com/o/r/releases/download/v9.9.9/theme.tar.gz'), 'latest 必须固定到解析出的 tag');

  const mismatch = createWorkerLoader({ globals: { fetch: releaseServer(bytes, { tag: 'v1', digest: '0'.repeat(64) }) } })
    .load('worker/src/utils/third-party-theme.ts');
  assert.equal((await mismatch.fetchPublishedThemeFile(mismatch.parseThemeUrl('https://github.com/o/r/releases/tag/v1'), 'index.html', 'text/html', 60)).status, 502);
});

test('manual SHA-256 pins verified bytes and skips the GitHub API', async () => {
  const bytes = archive({ 'index.html': '<html>pinned</html>' });
  const sha256 = await sha256Hex(bytes);
  let apiCalls = 0;
  const api = createWorkerLoader({ globals: { fetch: async input => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.startsWith('https://api.github.com/')) apiCalls++;
    return new Response(bytes);
  } } }).load('worker/src/utils/third-party-theme.ts');
  assert.equal((await api.fetchPublishedThemeFile(api.parseThemeUrl('https://github.com/o/r/releases/tag/v1', '0'.repeat(64)), 'index.html', 'text/html', 60)).status, 502);
  assert.equal(await (await api.fetchPublishedThemeFile(api.parseThemeUrl('https://github.com/o/r/releases/tag/v1', sha256), 'index.html', 'text/html', 60)).text(), '<html>pinned</html>');
  assert.equal(apiCalls, 0, '手动 SHA-256 不应依赖 GitHub API');
});

test('theme settings allow latest and tags but reject branch or commit directories; CSP stays same-origin', () => {
  const api = createWorkerLoader().load('worker/src/utils/third-party-theme.ts');
  for (const url of ['https://github.com/o/r', 'https://github.com/o/r/releases/tag/v1']) {
    assert.equal(api.parseThirdPartyThemeSettings(JSON.stringify({ enabled: true, theme_url: url })).enabled, true, url);
  }
  for (const url of ['https://github.com/o/r/tree/main/dist', `https://github.com/o/r/tree/${'a'.repeat(40)}/dist`]) {
    assert.equal(api.parseThirdPartyThemeSettings(JSON.stringify({ enabled: true, theme_url: url })).enabled, false, url);
  }
  const csp = api.buildThemeCsp(["'sha256-fixture'"]);
  assert.equal(csp.split('; ').find(part => part.startsWith('connect-src')), "connect-src 'self'");
});

for (const type of ['x', 'g', 'L', 'K']) test(`tar extension ${type} fails explicitly instead of returning a missing-file 404`, async () => {
  const tar = new Uint8Array(1536);
  tar[0] = 97;
  tar[156] = type.charCodeAt(0);
  const compressed = gzipSync(tar);
  const sha256 = await sha256Hex(compressed);
  const api = createWorkerLoader({ globals: { fetch: async () => new Response(compressed) } }).load('worker/src/utils/third-party-theme.ts');
  const response = await api.fetchPublishedThemeFile(api.parseThemeUrl('https://github.com/o/r/releases/tag/v1', sha256), 'index.html', 'text/html', 60);
  assert.equal(response.status, 422);
  assert.match(await response.text(), /PAX\/GNU/);
});
