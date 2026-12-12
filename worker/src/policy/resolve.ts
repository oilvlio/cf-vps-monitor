import type { AgentPolicyRow, AlertRule, AlertScope, PingTask, PingTaskClientTimeout, PolicyScope } from '../db/types.ts';
import { agentPingTasksForClient } from '../utils/agent-ping-policy.ts';
import {
  POLICY_DEFAULTS,
  POLICY_KEYS,
  POLICY_SCHEMA,
  normalizePolicyValue,
  type PolicyKey,
  type PolicyValues,
  type PublicIpProbeMode,
} from './schema.ts';

export type PolicySource = 'default' | PolicyScope;

export interface ResolvedPolicy {
  effective: PolicyValues;
  sources: Record<PolicyKey, PolicySource>;
  forcedPublicIpProbe: boolean;
  effectiveProbeMode: PublicIpProbeMode;
  version: string;
}

export function doesAlertScopeMatchClient(
  scope: AlertScope | null | undefined,
  clientUuid: string,
  clientGroup: string,
): boolean {
  if (!scope || scope.mode === 'all') return true;
  const ids = Array.isArray(scope.ids) ? scope.ids : [];
  if (scope.mode === 'servers') return ids.includes(clientUuid);
  if (scope.mode === 'groups') {
    const normalizedGroup = clientGroup.trim();
    return Boolean(normalizedGroup) && ids.includes(normalizedGroup);
  }
  return false;
}

export function isIpChangeForcedForClient(
  alertRules: AlertRule[],
  clientUuid: string,
  clientGroup: string,
): boolean {
  return alertRules.some(
    rule => rule.enabled && rule.kind === 'ip_change' && doesAlertScopeMatchClient(rule.scope, clientUuid, clientGroup),
  );
}

export async function computePolicyVersion(
  effective: PolicyValues,
  effectiveProbeMode: PublicIpProbeMode,
  tasks: PingTask[],
): Promise<string> {
  const digestInput = JSON.stringify({
    report: {
      activeIntervalSec: effective['report.activeIntervalSec'],
      idleIntervalSec: effective['report.idleIntervalSec'],
    },
    ping: {
      intervalSec: effective['ping.intervalSec'],
    },
    publicIp: {
      probe: effectiveProbeMode,
      okTtlSec: effective['publicIp.okTtlSec'],
      retryTtlSec: effective['publicIp.retryTtlSec'],
      v4Urls: effective['publicIp.v4Urls'],
      v6Urls: effective['publicIp.v6Urls'],
    },
    runtime: {
      reconnectSec: effective['runtime.reconnectSec'],
      logLevel: effective['runtime.logLevel'],
    },
    tasks: tasks.map(task => ({
      id: task.id,
      name: task.name,
      type: task.type,
      target: task.target,
      interval_sec: task.interval_sec,
      timeout_ms: task.timeout_ms,
      all_clients: task.all_clients,
      clients: [...task.clients].sort(),
    })),
  });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(digestInput));
  return Array.from(new Uint8Array(digest))
    .slice(0, 8)
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');
}

export async function resolvePolicy(options: {
  policies: AgentPolicyRow[];
  clientUuid?: string;
  clientGroup?: string;
  pingTasks?: PingTask[];
  pingTimeouts?: PingTaskClientTimeout[];
  alertRules?: AlertRule[];
}): Promise<ResolvedPolicy & { pingTasks: PingTask[] }> {
  const effective: PolicyValues = {
    ...POLICY_DEFAULTS,
    'publicIp.v4Urls': [...POLICY_DEFAULTS['publicIp.v4Urls']],
    'publicIp.v6Urls': [...POLICY_DEFAULTS['publicIp.v6Urls']],
  };
  const sources = Object.fromEntries(POLICY_KEYS.map(key => [key, 'default'])) as Record<PolicyKey, PolicySource>;

  const globalRow = options.policies.find(row => row.scope === 'global' && row.scope_id === '');
  const groupName = options.clientGroup?.trim() ?? '';
  const serverRow = options.clientUuid
    ? options.policies.find(row => row.scope === 'server' && row.scope_id === options.clientUuid)
    : undefined;

  const layers: Array<{ source: PolicyScope; patch: Record<string, unknown> | undefined }> = [
    { source: 'global', patch: globalRow?.patch },
    { source: 'server', patch: serverRow?.patch },
  ];

  for (const layer of layers) {
    if (!layer.patch || typeof layer.patch !== 'object') continue;
    for (const key of POLICY_KEYS) {
      if (!(key in layer.patch)) continue;
      if (layer.source !== 'global' && POLICY_SCHEMA[key].globalOnly) continue;
      const raw = layer.patch[key];
      if (raw === null || raw === undefined) continue;
      const normalized = normalizePolicyValue(key, raw);
      if (normalized.ok) {
        (effective as unknown as Record<string, unknown>)[key] = normalized.value;
        sources[key] = layer.source;
      }
    }
  }

  const forcedPublicIpProbe = Boolean(
    options.clientUuid
    && options.alertRules
    && effective['publicIp.probe'] === 'auto'
    && isIpChangeForcedForClient(options.alertRules, options.clientUuid, groupName),
  );
  const effectiveProbeMode: PublicIpProbeMode = forcedPublicIpProbe ? 'on' : effective['publicIp.probe'];

  const pingIntervalSec = effective['ping.intervalSec'];
  const pingTasks = options.clientUuid && options.pingTasks
    ? agentPingTasksForClient(options.pingTasks, options.pingTimeouts ?? [], options.clientUuid, pingIntervalSec)
    : [];

  const version = await computePolicyVersion(effective, effectiveProbeMode, pingTasks);

  return {
    effective,
    sources,
    forcedPublicIpProbe,
    effectiveProbeMode,
    version,
    pingTasks,
  };
}

export function buildAgentPolicyWirePayload(options: {
  resolved: ResolvedPolicy & { pingTasks: PingTask[] };
  mode: 'active' | 'idle';
  reportNow: boolean;
}) {
  const { resolved, mode, reportNow } = options;
  const activeIntervalSec = resolved.effective['report.activeIntervalSec'];
  const idleIntervalSec = resolved.effective['report.idleIntervalSec'];
  const reportIntervalSec = mode === 'active' ? activeIntervalSec : idleIntervalSec;
  const pingIntervalSec = resolved.effective['ping.intervalSec'];

  return {
    type: 'policy' as const,
    mode,
    sample_interval_sec: activeIntervalSec,
    report_interval_sec: reportIntervalSec,
    ping_interval_sec: pingIntervalSec,
    ping_policy_version: resolved.version,
    policy_version: resolved.version,
    ping_tasks: resolved.pingTasks,
    report_now: reportNow,
    policy_ttl_sec: resolved.effective['viewer.holdSec'],
    idle_policy_ttl_sec: idleIntervalSec,
    public_ip_probe: resolved.effectiveProbeMode !== 'off',
    public_ip: {
      probe: resolved.effectiveProbeMode,
      ok_ttl_sec: resolved.effective['publicIp.okTtlSec'],
      retry_ttl_sec: resolved.effective['publicIp.retryTtlSec'],
      v4_urls: resolved.effective['publicIp.v4Urls'],
      v6_urls: resolved.effective['publicIp.v6Urls'],
    },
    runtime: {
      reconnect_sec: resolved.effective['runtime.reconnectSec'],
      log_level: resolved.effective['runtime.logLevel'],
    },
  };
}
