import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync, Gunzip } from 'fflate';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

test('high-ratio gzip is rejected before expanding its full output', async () => {
  const compressed = gzipSync(new Uint8Array(40 * 1024 * 1024));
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
  const response = await api.fetchPublishedThemeFile(api.parseThemeUrl('https://github.com/o/r/releases/tag/v1'), 'index.html', 'text/html', 60);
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
  assert.equal((await api.fetchPublishedThemeFile(api.parseThemeUrl('https://github.com/o/r/releases/tag/v1'), 'index.html', 'text/html', 60)).status, 413);
  assert.equal(cancelled, true);
  assert.ok(reads <= 18);
});

test('pinned settings, checksum verification and same-origin CSP fail closed', async () => {
  const api = createWorkerLoader({ globals: { fetch: async () => new Response(gzipSync(new Uint8Array(1024))) } }).load('worker/src/utils/third-party-theme.ts');
  for (const url of ['https://github.com/o/r', 'https://github.com/o/r/tree/main/dist']) {
    assert.equal(api.parseThirdPartyThemeSettings(JSON.stringify({ enabled: true, theme_url: url })).enabled, false);
  }
  const url = 'https://github.com/o/r/releases/tag/v1';
  assert.equal(api.parseThirdPartyThemeSettings(JSON.stringify({ enabled: true, theme_url: url })).enabled, false);
  assert.equal(api.parseThirdPartyThemeSettings(JSON.stringify({ enabled: true, theme_url: url, sha256: 'a'.repeat(64) })).enabled, true);
  assert.equal((await api.fetchPublishedThemeFile(api.parseThemeUrl(url, '0'.repeat(64)), 'index.html', 'text/html', 60)).status, 502);
  const csp = api.buildThemeCsp(["'sha256-fixture'"]);
  assert.equal(csp.split('; ').find(part => part.startsWith('connect-src')), "connect-src 'self'");
});

for (const type of ['x', 'g', 'L', 'K']) test(`tar extension ${type} fails explicitly instead of returning a missing-file 404`, async () => {
  const tar = new Uint8Array(1536);
  tar[0] = 97;
  tar[156] = type.charCodeAt(0);
  const api = createWorkerLoader({ globals: { fetch: async () => new Response(gzipSync(tar)) } }).load('worker/src/utils/third-party-theme.ts');
  const response = await api.fetchPublishedThemeFile(api.parseThemeUrl('https://github.com/o/r/releases/tag/v1'), 'index.html', 'text/html', 60);
  assert.equal(response.status, 422);
  assert.match(await response.text(), /PAX\/GNU/);
});
