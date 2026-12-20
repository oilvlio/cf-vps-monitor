import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const deployConfigPath = join(root, 'wrangler.toml');

function assetsSection(toml) {
  const match = toml.match(/\[assets\]\r?\n([\s\S]*?)(?=\r?\n\[|$)/);
  assert.ok(match, 'wrangler 配置必须声明 [assets] 段');
  return match[1];
}

function stringValue(section, key) {
  const match = section.match(new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, 'm'));
  return match ? match[1] : null;
}

function booleanValue(section, key) {
  const match = section.match(new RegExp(`^\\s*${key}\\s*=\\s*(true|false)`, 'm'));
  return match ? match[1] === 'true' : null;
}

function numberValue(section, key) {
  const match = section.match(new RegExp(`^\\s*${key}\\s*=\\s*([0-9.]+)`, 'm'));
  return match ? Number(match[1]) : null;
}

function tableSection(toml, name) {
  const match = toml.match(new RegExp(`\\[${name}\\]\\r?\\n([\\s\\S]*?)(?=\\r?\\n\\[|$)`));
  assert.ok(match, `wrangler 配置必须声明 [${name}] 段`);
  return match[1];
}

function stringList(section, key) {
  const match = section.match(new RegExp(`^\\s*${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`, 'm'));
  if (!match) return null;
  return match[1]
    .split(',')
    .map(item => item.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
}

const deployToml = await readFile(deployConfigPath, 'utf8');

function rateLimitBindings(toml) {
  const bindings = new Map();
  for (const part of toml.split('[[ratelimits]]').slice(1)) {
    const block = part.split(/\[\[(?!ratelimits)|\[(?!ratelimits\.simple)/)[0];
    const name = stringValue(block, 'name');
    if (!name) continue;
    bindings.set(name, { limit: numberValue(block, 'limit'), period: numberValue(block, 'period') });
  }
  return bindings;
}

test('wrangler config declares native rate limit bindings', () => {
  const expected = new Map([
    ['RATE_LIMIT_120', { limit: 120, period: 60 }],
    ['RATE_LIMIT_30', { limit: 30, period: 60 }],
  ]);
  assert.deepEqual(rateLimitBindings(deployToml), expected, '根配置必须声明高频入口使用的全部原生限流绑定');
});

test('wrangler config declares static asset hosting and run_worker_first rules', () => {
  const assets = assetsSection(deployToml);
  assert.equal(
    stringValue(assets, 'binding'),
    'ASSETS',
    '根 wrangler.toml 必须声明 binding = "ASSETS"，否则运行时 c.env.ASSETS 是 undefined',
  );
  assert.equal(stringValue(assets, 'not_found_handling'), 'single-page-application');

  const routes = stringList(assets, 'run_worker_first');
  assert.ok(routes, '根 wrangler.toml 必须声明 run_worker_first');
  assert.ok(routes.includes('/*'), 'run_worker_first 需要 /*');
  assert.ok(routes.includes('!/assets/*'), 'run_worker_first 需要排除内置资源目录');
  assert.ok(routes.includes('!/mt/*'), 'run_worker_first 需要排除构建时打包的第三方主题静态目录');
  assert.ok(routes.includes('!/images/*'), 'run_worker_first 需要排除静态图片目录');
  assert.ok(routes.includes('!/favicon*'), 'run_worker_first 需要排除 favicon 静态资源');
  const allowedExclusions = new Set(['!/assets/*', '!/mt/*', '!/images/*', '!/favicon*']);
  for (const required of ['/fonts/*', '/nodes', '/node/*', '/me', '/traffic', '/instance/*', '/404']) {
    assert.ok(!routes.some(rule => rule.startsWith('!') && !allowedExclusions.has(rule) && rule.includes(required.replace('/*', ''))),
      `run_worker_first 不应排除 ${required}`);
  }
});

test('deploy script keeps reading the root wrangler.toml', () => {
  return readFile(join(root, 'scripts', 'deploy-cloudflare.mjs'), 'utf8').then(source => {
    assert.match(
      source,
      /const sourceConfig = join\(root, 'wrangler\.toml'\)/,
      'deploy-cloudflare.mjs 的 sourceConfig 应指向仓库根 wrangler.toml',
    );
  });
});

test('worker logs stay error-only at the deploy config', () => {
  const logs = tableSection(deployToml, 'observability.logs');
  assert.equal(booleanValue(logs, 'invocation_logs'), false, '根 wrangler.toml 应关闭 invocation_logs');
  assert.equal(numberValue(logs, 'head_sampling_rate'), 1, '根 wrangler.toml 的错误日志采样率应为 1');
});

test('wrangler config declares DO lifecycle with exports instead of migrations', () => {
  assert.match(deployToml, /name = "LIVE_DATA"\s*\nclass_name = "LiveDataDOv2"/, 'LIVE_DATA must bind LiveDataDOv2');
  assert.match(deployToml, /name = "RATE_LIMIT"\s*\nclass_name = "RateLimitDOv2"/, 'RATE_LIMIT must bind RateLimitDOv2');
  assert.match(
    deployToml,
    /\[exports\.LiveDataDOv2\]\s*\ntype = "durable-object"\s*\nstorage = "sqlite"/,
    'LiveDataDOv2 must be declared as a live sqlite export',
  );
  assert.match(
    deployToml,
    /\[exports\.RateLimitDOv2\]\s*\ntype = "durable-object"\s*\nstorage = "sqlite"/,
    'RateLimitDOv2 must be declared as a live sqlite export',
  );
  assert.doesNotMatch(deployToml, /\[\[migrations\]\]/, 'migrations cannot be mixed with exports');
  assert.doesNotMatch(deployToml, /\[exports\.(?:LiveDataDO|RateLimitDO)\]/, 'no stale legacy class tombstones should remain');
});

test('wrangler config agrees on public deployment flags and omits placement by default', () => {
  const top = deployToml.split(/^\[/m)[0];
  assert.equal(booleanValue(top, 'workers_dev'), true);
  assert.equal(booleanValue(top, 'preview_urls'), true);
  assert.doesNotMatch(deployToml, /^\[placement\]/m);
});
