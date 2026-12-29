import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

const env = { CURRENT_GIT_COMMIT: '0'.repeat(40) };
const request = () => new Request('https://panel.example.test/api/version');

test('version uses the build commit, not a stale runtime variable', async () => {
  const loader = createWorkerLoader({ globals: { __CF_MONITOR_BUILD_COMMIT__: '1234abc' + 'd'.repeat(33) } });
  const { default: worker } = loader.load('worker/src/index.ts');
  const response = await worker.fetch(request(), env, {});
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    version: loader.load('worker/package.json').version,
    name: 'CF VPS Monitor',
    hash: '1234abc',
    build: '1234abc',
  });
});

test('version still works with no build commit in local development', async () => {
  const loader = createWorkerLoader();
  const { default: worker } = loader.load('worker/src/index.ts');
  const response = await worker.fetch(request(), env, {});
  assert.equal(response.status, 200);
  const { version, hash, build } = await response.json();
  assert.equal(hash, 'dev');
  assert.equal(build, `release-${version}`);
});
