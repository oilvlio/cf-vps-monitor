#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const managedDeploy = join(root, 'scripts', 'deploy-cloudflare.mjs');
const realWrangler = join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const workerdBin = join(root, 'node_modules', 'workerd', 'bin', 'workerd');
const workerdUnavailable = join(root, 'scripts', 'workerd-unavailable.mjs');

export function resolveWrapperCommand(args) {
  if (args[0] === 'deploy') {
    return { type: 'managed-deploy', mode: 'deploy', args: args.slice(1) };
  }
  if (args[0] === 'versions' && args[1] === 'upload') {
    return { type: 'managed-deploy', mode: 'versions-upload', args: args.slice(2) };
  }
  return { type: 'passthrough', args };
}

export function wranglerCommandNeedsWorkerd(args) {
  if (args[0] === 'types') {
    return !args.includes('--check') && !args.includes('--help') && !args.includes('-h');
  }
  return args[0] === 'dev' || args[0] === 'preview';
}

function canRunWorkerd() {
  const result = spawnSync(workerdBin, ['--version'], {
    stdio: 'ignore',
    timeout: 5000,
  });
  return result.status === 0 && !result.error;
}

export function buildWranglerEnv(env = process.env, { commandArgs = [], workerdRuns } = {}) {
  const next = {
    ...env,
    // 1. Wrangler's update check starts an HTTP request at banner time and gives up
    //    waiting after 100ms without destroying the socket. Behind a proxy/firewall
    //    that stalls registry.npmjs.org, that socket keeps Node alive after the
    //    command has already finished (e.g. `wrangler types --check` hangs at the
    //    "Types ... are up to date" line). Hiding the banner skips the check.
    WRANGLER_HIDE_BANNER: env.WRANGLER_HIDE_BANNER ?? 'true',
    // 2. Telemetry upload has the same "wait on network after success" behaviour
    //    for sparrow.cloudflare.com. Disable it so lint/build never depend on egress.
    WRANGLER_SEND_METRICS: env.WRANGLER_SEND_METRICS ?? 'false',
  };
  // 3. On musl/Alpine hosts the glibc-linked workerd binary cannot start, and
  //    Miniflare deadlocks waiting on its stdin instead of reporting the spawn
  //    failure. Point it at a shim that exits immediately with a clear message so
  //    runtime type generation fails fast (cached runtime types still work).
  if (
    workerdRuns === false &&
    !env.MINIFLARE_WORKERD_PATH &&
    wranglerCommandNeedsWorkerd(commandArgs)
  ) {
    next.MINIFLARE_WORKERD_PATH = workerdUnavailable;
  }
  return next;
}

function run() {
  const command = resolveWrapperCommand(process.argv.slice(2));
  const needsWorkerd =
    command.type === 'passthrough' &&
    !process.env.MINIFLARE_WORKERD_PATH &&
    wranglerCommandNeedsWorkerd(command.args);
  const env = buildWranglerEnv(process.env, {
    commandArgs: command.type === 'passthrough' ? command.args : [],
    workerdRuns: needsWorkerd ? canRunWorkerd() : undefined,
  });
  const child = command.type === 'managed-deploy'
    ? spawnSync(process.execPath, [managedDeploy, ...command.args], {
      cwd: root,
      env: { ...env, CF_MONITOR_DEPLOY_COMMAND: command.mode },
      stdio: 'inherit',
    })
    : spawnSync(process.execPath, [realWrangler, ...command.args], {
      cwd: process.cwd(),
      env,
      stdio: 'inherit',
    });
  process.exit(child.status ?? 1);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  run();
}
