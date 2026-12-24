import assert from 'node:assert/strict';
import test from 'node:test';
import { buildWranglerEnv, resolveWrapperCommand, wranglerCommandNeedsWorkerd } from './wrangler-wrapper.mjs';

test('wrangler wrapper disables banner update check and telemetry by default', () => {
  const env = buildWranglerEnv({ PATH: '/bin' });
  assert.equal(env.PATH, '/bin');
  assert.equal(env.WRANGLER_HIDE_BANNER, 'true');
  assert.equal(env.WRANGLER_SEND_METRICS, 'false');
});

test('wrangler wrapper keeps explicit environment overrides', () => {
  const env = buildWranglerEnv({
    WRANGLER_HIDE_BANNER: 'false',
    WRANGLER_SEND_METRICS: 'true',
  });
  assert.equal(env.WRANGLER_HIDE_BANNER, 'false');
  assert.equal(env.WRANGLER_SEND_METRICS, 'true');
});

test('wrangler wrapper routes deploy commands through the managed deploy script', () => {
  assert.deepEqual(resolveWrapperCommand(['deploy', '--dry-run']), {
    type: 'managed-deploy',
    mode: 'deploy',
    args: ['--dry-run'],
  });
  assert.deepEqual(resolveWrapperCommand(['types', '--check']), {
    type: 'passthrough',
    args: ['types', '--check'],
  });
});

test('wrangler wrapper swaps in an immediate-fail workerd shim when workerd cannot run', () => {
  const env = buildWranglerEnv({ PATH: '/bin' }, {
    commandArgs: ['types'],
    workerdRuns: false,
  });
  assert.match(env.MINIFLARE_WORKERD_PATH, /scripts\/workerd-unavailable\.mjs$/);
});

test('wrangler wrapper leaves workerd alone when it works or is not needed', () => {
  assert.equal(
    buildWranglerEnv({}, { commandArgs: ['types'], workerdRuns: true }).MINIFLARE_WORKERD_PATH,
    undefined,
  );
  assert.equal(
    buildWranglerEnv({}, { commandArgs: ['types', '--check'], workerdRuns: false }).MINIFLARE_WORKERD_PATH,
    undefined,
  );
  assert.equal(wranglerCommandNeedsWorkerd(['types', '--check']), false);
  assert.equal(wranglerCommandNeedsWorkerd(['types']), true);
  assert.equal(wranglerCommandNeedsWorkerd(['dev']), true);
});

test('wrangler wrapper keeps an explicit MINIFLARE_WORKERD_PATH override', () => {
  const env = buildWranglerEnv(
    { MINIFLARE_WORKERD_PATH: '/custom/workerd' },
    { commandArgs: ['types'], workerdRuns: false },
  );
  assert.equal(env.MINIFLARE_WORKERD_PATH, '/custom/workerd');
});
