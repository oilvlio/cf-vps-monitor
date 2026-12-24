import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 已移除 RateLimitDO，全站统一使用原生 Rate Limiting 绑定 + 可选 Turnstile，
// 仅在绑定不可用时退回 isolate 本地计数。
const root = dirname(dirname(fileURLToPath(import.meta.url)));

async function source(path) {
  return readFile(join(root, 'worker', 'src', 'routes', path), 'utf8');
}

test('routes no longer import or call the removed rate limit DO', async () => {
  for (const file of ['public.ts', 'setup.ts', 'client.ts', 'websocket.ts']) {
    const text = await source(file);
    assert.doesNotMatch(text, /rate-limit-object/, `${file}: 不应再引用 rate-limit-object`);
    assert.doesNotMatch(text, /rateLimitStub\(/, `${file}: 不应再调用 rateLimitStub`);
    assert.match(text, /checkNativeRateLimit/, `${file}: 应使用原生限流绑定`);
  }
});
