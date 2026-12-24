import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { prepareCloudflareVerificationEnv } from './cloudflare-build-tools.mjs';
import { resolveAgentRepository } from './repository.mjs';
import { buildWranglerEnv } from './wrangler-wrapper.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const wrangler = join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const sourceConfig = join(root, 'wrangler.toml');
const deployConfig = join(root, 'worker', '.tmp', 'wrangler-deploy.toml');
const deploySecretsFile = join(root, 'worker', '.tmp', 'wrangler-secrets.json');
const requiredSecrets = ['JWT_SECRET', 'SETTINGS_ENCRYPTION_KEY'];
const supabaseSecretNames = ['SUPABASE_SECRET_KEY'];
const deployArgs = process.argv.slice(2);
const isDryRun = deployArgs.includes('--dry-run');
const isWorkersBuild = process.env.WORKERS_CI === '1';
const wranglerDeployArgs = deployArgs.filter(arg => arg !== '--skip-migrations');
const deployCommand = process.env.CF_MONITOR_DEPLOY_COMMAND === 'versions-upload'
  ? ['versions', 'upload']
  : ['deploy'];

// This is also the entrypoint used by the Wrangler wrapper and Workers Builds.
// Reuse the same commit's GitHub verification in Workers Builds. Local deploys
// still verify locally. Neither path may publish before its checks pass.
if (!isDryRun && isWorkersBuild) {
  const verifiedCommit = currentGitCommit();
  const ci = spawnSync(process.execPath, [join(root, 'scripts', 'github-ci-gate.mjs')], {
    cwd: root, env: process.env, stdio: 'inherit', windowsHide: true,
  });
  if (ci.status !== 0) fail('Deployment stopped: GitHub CI for this commit did not pass.');

  console.log('GitHub CI passed. Building deployment assets without repeating the test suite.');
  const build = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
    cwd: root, env: process.env, stdio: 'inherit', shell: process.platform === 'win32', windowsHide: true,
  });
  if (build.status !== 0) fail('Deployment stopped: build did not pass.');
  const unchanged = spawnSync('git', ['diff', '--quiet', 'HEAD', '--'], { cwd: root, windowsHide: true });
  if (!verifiedCommit || currentGitCommit() !== verifiedCommit || unchanged.status !== 0) {
    fail('Deployment stopped: source changed after GitHub CI verification.');
  }
} else if (!isDryRun) {
  let verificationEnv;
  try {
    verificationEnv = prepareCloudflareVerificationEnv({ root });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const verification = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'verify'], {
    cwd: root,
    env: verificationEnv,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (verification.status !== 0) fail('Deployment stopped: full verification did not pass.');
}

function runWrangler(args, options = {}) {
  return spawnSync(process.execPath, [wrangler, ...args], {
    cwd: root,
    encoding: 'utf8',
    ...options,
    env: buildWranglerEnv(options.env ?? process.env),
  });
}

function currentGitCommit() {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : '';
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

/**
 * 解析本次部署的目标 Worker 名。优先级：--name 参数 > CF_WORKER_NAME 环境变量 > wrangler.toml 的 name。
 *
 * Workers Builds 文档保证 CI / WORKERS_CI / WORKERS_CI_BUILD_UUID，不保证 Worker 名，
 * 因此当实际 Worker 名与仓库默认名不同时，
 * 必须由部署命令的 --name 或 CF_WORKER_NAME 指定。
 */
function resolveWorkerName() {
  const flagIndex = deployArgs.indexOf('--name');
  if (flagIndex >= 0 && deployArgs[flagIndex + 1] && !deployArgs[flagIndex + 1].startsWith('-')) {
    return { name: deployArgs[flagIndex + 1].trim(), fromEnv: false };
  }
  const inline = deployArgs.find(arg => arg.startsWith('--name='));
  if (inline) return { name: inline.slice('--name='.length).trim(), fromEnv: false };
  const envName = process.env.CF_WORKER_NAME?.trim();
  if (envName) return { name: envName, fromEnv: true };
  const source = readFileSync(sourceConfig, 'utf8');
  return { name: source.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1]?.trim() || '', fromEnv: false };
}

/** 目标 Worker 是否已经部署过。已存在 ⇒ 这是更新部署，线上变量已配置好。 */
function workerAlreadyDeployed(name) {
  if (!name) return false;
  return runWrangler(['secret', 'list', '--name', name]).status === 0;
}

const { name: workerName, fromEnv: workerNameFromEnv } = resolveWorkerName();
/** true 表示复用线上已有的 SUPABASE_URL：从生成的配置里省略它，并强制 --keep-vars。 */
let reuseDeployedSupabaseUrl = false;

function resolveSupabaseUrl({ allowDryRunFallback = false } = {}) {
  const envUrl = process.env.SUPABASE_URL?.trim();
  const source = readFileSync(sourceConfig, 'utf8');
  const configUrl = source.match(/SUPABASE_URL\s*=\s*"([^"]+)"/i)?.[1]?.trim() || '';
  const url = envUrl || configUrl;
  if (!url || /PROJECT_REF/i.test(url)) {
    if (allowDryRunFallback) return 'https://dry-run.supabase.co';
    // 更新部署：目标 Worker 已存在，线上已有正确的 SUPABASE_URL。
    // 从生成的配置里省略该变量并强制 --keep-vars，让 Cloudflare 保留线上原值，
    // 这样 CI（Workers Builds）无需把 Supabase 地址配进构建环境或提交进公开仓库。
    if (workerAlreadyDeployed(workerName)) {
      reuseDeployedSupabaseUrl = true;
      console.log(`SUPABASE_URL not provided; reusing the value already deployed on Worker "${workerName}".`);
      return null;
    }
    fail([
      'SUPABASE_URL must be set to a real Supabase project URL before deploying.',
      `Worker "${workerName || '(unnamed)'}" has not been deployed yet, so there is no existing value to reuse.`,
      '',
      '- New deployment: set SUPABASE_URL locally, or in Workers Builds > Settings > Variables and Secrets.',
      '- Updating an existing Worker: its real name differs from the one above. Pass',
      '  `--name <worker>` in the deploy command, or set CF_WORKER_NAME, and the deployed',
      '  SUPABASE_URL will be reused automatically.',
    ].join('\n'));
  }
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/i.test(url)) {
    fail('SUPABASE_URL must be set to a real Supabase project URL before deploying.');
  }
  return url.replace(/\/$/, '');
}

function resolveWorkersDevFlag() {
  const raw = process.env.CF_WORKERS_DEV?.trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'true' || raw === '1' || raw === 'on') return true;
  if (raw === 'false' || raw === '0' || raw === 'off') return false;
  fail('CF_WORKERS_DEV must be "true" or "false".');
}


function extractProvisionedId(output) {
  const text = String(output || '').trim();
  if (!text) return '';
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.id === 'string' && parsed.id) return parsed.id;
  } catch {}
  const tomlMatch = text.match(/\bid\s*=\s*"([0-9a-f-]{16,64})"/i);
  if (tomlMatch) return tomlMatch[1];
  const uuidMatch = text.match(/\b[0-9a-f]{32}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i);
  return uuidMatch ? uuidMatch[0] : '';
}

function resolvePlacementConfig() {
  const mode = process.env.PLACEMENT_MODE?.trim().toLowerCase() || '';
  const zone = process.env.PLACEMENT_ZONE?.trim() || '';
  if (!mode) return null;
  if (mode === 'smart') return { mode: 'smart' };
  if (mode === 'zone') {
    if (!zone) fail('PLACEMENT_ZONE must be set when PLACEMENT_MODE is "zone" (e.g., aws:ap-northeast-1).');
    if (!/^[a-z0-9:_-]+$/i.test(zone)) {
      fail(`Invalid PLACEMENT_ZONE "${zone}". Expected a cloud region hint such as aws:ap-northeast-1.`);
    }
    return { region: zone };
  }
  fail(`Invalid PLACEMENT_MODE "${mode}". Expected "smart" or "zone".`);
}

function ensureHyperdriveId(sourceToml) {
  if (/binding\s*=\s*"HYPERDRIVE"/.test(sourceToml)) return '';
  return process.env.HYPERDRIVE_ID?.trim() || '';
}

const VALID_D1_LOCATION_HINTS = new Set(['wnam', 'enam', 'weur', 'eeur', 'apac', 'oc']);

function resolveD1LocationHint() {
  const hint = process.env.D1_LOCATION_HINT?.trim().toLowerCase() || '';
  if (!hint) return '';
  if (!VALID_D1_LOCATION_HINTS.has(hint)) {
    throw new Error(
      `Invalid D1_LOCATION_HINT "${hint}". Expected one of: ${[...VALID_D1_LOCATION_HINTS].join(', ')}.`,
    );
  }
  return hint;
}

function ensureNamedD1Database(sourceToml, binding, defaultSuffix, envIdKey, envNameKey) {
  if (new RegExp(`binding\\s*=\\s*"${binding}"`).test(sourceToml)) return null;
  const title = `${workerName}-${defaultSuffix}`;
  const fromEnv = process.env[envIdKey]?.trim();
  if (fromEnv) return { binding, id: fromEnv, name: process.env[envNameKey]?.trim() || title };
  if (isDryRun || !workerName) return null;

  const listResult = runWrangler(['d1', 'list', '--json']);
  if (listResult.status === 0 && listResult.stdout) {
    try {
      const items = JSON.parse(listResult.stdout);
      const found = Array.isArray(items)
        ? items.find(item => item?.name === title && (typeof item?.uuid === 'string' || typeof item?.database_id === 'string' || typeof item?.id === 'string'))
        : null;
      const foundId = found?.uuid || found?.database_id || found?.id || '';
      if (foundId) return { binding, id: foundId, name: title };
    } catch {}
  }

  const locationHint = resolveD1LocationHint();
  console.log(
    `Creating D1 database "${title}" for ${binding}${locationHint ? ` (location hint: ${locationHint})` : ''}...`,
  );
  const createArgs = ['d1', 'create', title];
  if (locationHint) createArgs.push('--location', locationHint);
  const createResult = runWrangler(createArgs);
  const createdId = extractProvisionedId(createResult.stdout) || extractProvisionedId(createResult.stderr);
  if (createResult.status !== 0 || !createdId) {
    throw new Error(`Could not auto-create D1 database "${title}" for required ${binding} binding.`);
  }
  return { binding, id: createdId, name: title };
}

function writeDeployConfig() {
  const source = readFileSync(sourceConfig, 'utf8');
  const supabaseUrl = resolveSupabaseUrl({ allowDryRunFallback: isDryRun });
  const commit = currentGitCommit();
  let generated = supabaseUrl === null
    // 整行删掉，配置里不含该变量 + --keep-vars ⇒ Cloudflare 保留线上已有值
    ? source.replace(/^[ \t]*SUPABASE_URL[ \t]*=[ \t]*"[^"]*"[ \t]*\r?\n/m, '')
    : source.replace(/SUPABASE_URL\s*=\s*"[^"]*"/, `SUPABASE_URL = "${supabaseUrl}"`);
  generated = /\nCURRENT_GIT_COMMIT\s*=/.test(generated)
    ? generated.replace(/CURRENT_GIT_COMMIT\s*=\s*"[^"]*"/, `CURRENT_GIT_COMMIT = "${commit}"`)
    : generated.replace(/(\[vars\]\s*)/, `$1\nCURRENT_GIT_COMMIT = "${commit}"\n`);
  const agentRepository = resolveAgentRepository(root);
  generated = /\nCF_MONITOR_AGENT_REPOSITORY\s*=/.test(generated)
    ? generated.replace(/CF_MONITOR_AGENT_REPOSITORY\s*=\s*"[^"]*"/, `CF_MONITOR_AGENT_REPOSITORY = "${agentRepository}"`)
    : generated.replace(/(\[vars\]\s*)/, `$1\nCF_MONITOR_AGENT_REPOSITORY = "${agentRepository}"\n`);
  const doLocationHint = process.env.DO_LOCATION_HINT?.trim().toLowerCase() || '';
  if (doLocationHint) {
    generated = /\nDO_LOCATION_HINT\s*=/.test(generated)
      ? generated.replace(/DO_LOCATION_HINT\s*=\s*"[^"]*"/, `DO_LOCATION_HINT = "${doLocationHint}"`)
      : generated.replace(/(\[vars\]\s*)/, `$1\nDO_LOCATION_HINT = "${doLocationHint}"\n`);
  }
  generated = generated
    // Same-account deployments must not share counters just because their
    // checked-in templates use the same namespace IDs. Stable per Worker/tier.
    .replace(/name = "RATE_LIMIT_(\d+)"\nnamespace_id = "\d+"/g, (_, tier) => {
      let hash = 2166136261;
      for (const char of workerName) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
      return `name = "RATE_LIMIT_${tier}"\nnamespace_id = "${hash * 10000 + Number(tier)}"`;
    })
    .replace('main = "worker/src/index.ts"', 'main = "../src/index.ts"')
    .replace('directory = "frontend/dist"', 'directory = "../../frontend/dist"');
  const workersDevFlag = resolveWorkersDevFlag();
  if (workersDevFlag !== null) {
    generated = /^\s*workers_dev\s*=/m.test(generated)
      ? generated.replace(/^\s*workers_dev\s*=.*$/m, `workers_dev = ${workersDevFlag}`)
      : `workers_dev = ${workersDevFlag}\n${generated}`;
  }
  const placement = resolvePlacementConfig();
  if (placement && !/^\[placement\]/m.test(generated)) {
    generated += placement.mode === 'smart'
      ? '\n[placement]\nmode = "smart"\n'
      : `\n[placement]\nregion = "${placement.region}"\n`;
  }
  const hyperdriveId = ensureHyperdriveId(source);
  if (hyperdriveId) {
    generated += `\n[[hyperdrive]]\nbinding = "HYPERDRIVE"\nid = "${hyperdriveId}"\n`;
  }
  for (const d1Target of [
    ensureNamedD1Database(source, 'DB', 'db', 'D1_DATABASE_ID', 'D1_DATABASE_NAME'),
    ensureNamedD1Database(source, 'ROLLUP_DB', 'rollup-db', 'ROLLUP_DB_DATABASE_ID', 'ROLLUP_DB_DATABASE_NAME'),
    ensureNamedD1Database(source, 'RAW_DB', 'raw-db', 'RAW_DB_DATABASE_ID', 'RAW_DB_DATABASE_NAME'),
  ]) {
    if (d1Target) {
      generated += `\n[[d1_databases]]\nbinding = "${d1Target.binding}"\ndatabase_name = "${d1Target.name}"\ndatabase_id = "${d1Target.id}"\n`;
    }
  }
  mkdirSync(dirname(deployConfig), { recursive: true });
  writeFileSync(deployConfig, generated);
}

function writeDeploySecretsFile() {
  const secrets = Object.fromEntries(
    [...requiredSecrets, ...supabaseSecretNames]
      .map(name => [name, process.env[name]?.trim() || ''])
      .filter(([, value]) => value),
  );
  if (Object.keys(secrets).length === 0) return false;
  const missing = requiredSecrets.filter(name => !secrets[name]);
  if (missing.length) fail(`Missing required Worker secrets in build environment: ${missing.join(', ')}`);
  if (!supabaseSecretNames.some(name => secrets[name])) {
    console.warn('[deploy] SUPABASE_SECRET_KEY not set; deploying in D1-only (RAW_DB) mode.');
  }
  mkdirSync(dirname(deploySecretsFile), { recursive: true });
  writeFileSync(deploySecretsFile, JSON.stringify(secrets), { mode: 0o600 });
  return true;
}

function checkSecrets() {
  // 按实际目标 Worker 查询，而不是按配置里的 name——CI 可能用 --name 覆盖了目标。
  const result = runWrangler(['secret', 'list', '--name', workerName]);
  if (result.status !== 0) {
    fail(`Could not list Worker secrets. Set them first with: npx wrangler secret put JWT_SECRET and npx wrangler secret put SETTINGS_ENCRYPTION_KEY\n${result.stderr || result.stdout}`);
  }

  let secrets;
  try {
    secrets = JSON.parse(result.stdout);
  } catch {
    fail(`Could not parse Worker secret list.\n${result.stdout}`);
  }

  const names = new Set(secrets.map(secret => secret.name));
  const missing = requiredSecrets.filter(name => !names.has(name));
  if (missing.length) {
    fail(`Missing required Worker secrets: ${missing.join(', ')}\nSet them with: npx wrangler secret put <NAME>`);
  }
  if (!supabaseSecretNames.some(name => names.has(name))) {
    fail('Missing required Worker secret: SUPABASE_SECRET_KEY\nSet it with: npx wrangler secret put SUPABASE_SECRET_KEY');
  }
}

function buildWranglerDeployArgs() {
  const args = [...deployCommand, '--config', deployConfig, ...wranglerDeployArgs];
  // 名字来自 CF_WORKER_NAME 时要显式传给 wrangler，否则它会用配置里的默认名。
  if (workerNameFromEnv) args.push('--name', workerName);
  // 复用线上 SUPABASE_URL 时必须带 --keep-vars，否则 Cloudflare 会删掉配置里没有的变量。
  if (reuseDeployedSupabaseUrl && !wranglerDeployArgs.includes('--keep-vars')) args.push('--keep-vars');
  if (hasDeploySecretsFile) args.push('--secrets-file', deploySecretsFile);
  return args;
}

writeDeployConfig();
const hasDeploySecretsFile = writeDeploySecretsFile();

if (isDryRun) {
  const args = buildWranglerDeployArgs();
  const deploy = runWrangler(args, { stdio: 'inherit' });
  if (hasDeploySecretsFile) rmSync(deploySecretsFile, { force: true });
  process.exit(deploy.status ?? 1);
}

if (!hasDeploySecretsFile) checkSecrets();

console.log('Deploying Worker. Initialize the database after deploy at /db-init.');

const args = buildWranglerDeployArgs();
const deploy = runWrangler(args, { stdio: 'inherit' });
if (hasDeploySecretsFile) rmSync(deploySecretsFile, { force: true });
if (deploy.status !== 0) process.exit(deploy.status ?? 1);
