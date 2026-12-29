import type { PolicyScope } from '../db/types.ts';

export type PublicIpProbeMode = 'auto' | 'on' | 'off';
export type AgentLogLevel = 'debug' | 'info' | 'warn' | 'error';

export type PolicyKey =
  | 'report.activeIntervalSec'
  | 'report.idleIntervalSec'
  | 'ping.intervalSec'
  | 'publicIp.probe'
  | 'publicIp.okTtlSec'
  | 'publicIp.retryTtlSec'
  | 'publicIp.v4Urls'
  | 'publicIp.v6Urls'
  | 'runtime.reconnectSec'
  | 'runtime.logLevel'
  | 'geoip.enabled'
  | 'geoip.url'
  | 'viewer.holdSec';

export interface PolicyValues {
  'report.activeIntervalSec': number;
  'report.idleIntervalSec': number;
  'ping.intervalSec': number;
  'publicIp.probe': PublicIpProbeMode;
  'publicIp.okTtlSec': number;
  'publicIp.retryTtlSec': number;
  'publicIp.v4Urls': string[];
  'publicIp.v6Urls': string[];
  'runtime.reconnectSec': number;
  'runtime.logLevel': AgentLogLevel;
  'geoip.enabled': boolean;
  'geoip.url': string;
  'viewer.holdSec': number;
}

export interface PolicyFieldSpec {
  type: 'integer' | 'number' | 'enum' | 'string_list' | 'boolean' | 'url_template';
  defaultValue: PolicyValues[PolicyKey];
  min?: number;
  max?: number;
  step?: number;
  values?: readonly string[];
  globalOnly?: boolean;
  maxItems?: number;
  maxLength?: number;
}

export const POLICY_DEFAULTS: PolicyValues = {
  'report.activeIntervalSec': 3,
  'report.idleIntervalSec': 120,
  'ping.intervalSec': 120,
  'publicIp.probe': 'auto',
  'publicIp.okTtlSec': 300,
  'publicIp.retryTtlSec': 30,
  'publicIp.v4Urls': ['https://api.ipify.org', 'https://ipv4.icanhazip.com'],
  'publicIp.v6Urls': ['https://api6.ipify.org', 'https://ipv6.icanhazip.com'],
  'runtime.reconnectSec': 5,
  'runtime.logLevel': 'info',
  'geoip.enabled': true,
  'geoip.url': 'https://get.geojs.io/v1/ip/geo/{ip}.json',
  'viewer.holdSec': 120,
};

export const POLICY_SCHEMA: Record<PolicyKey, PolicyFieldSpec> = {
  'report.activeIntervalSec': { type: 'number', defaultValue: POLICY_DEFAULTS['report.activeIntervalSec'], min: 1, max: 300, step: 0.5, globalOnly: true },
  'report.idleIntervalSec': { type: 'integer', defaultValue: POLICY_DEFAULTS['report.idleIntervalSec'], min: 60, max: 3600 },
  'ping.intervalSec': { type: 'integer', defaultValue: POLICY_DEFAULTS['ping.intervalSec'], min: 60, max: 3600 },
  'publicIp.probe': { type: 'enum', defaultValue: POLICY_DEFAULTS['publicIp.probe'], values: ['auto', 'on', 'off'] },
  'publicIp.okTtlSec': { type: 'integer', defaultValue: POLICY_DEFAULTS['publicIp.okTtlSec'], min: 60, max: 86400, globalOnly: true },
  'publicIp.retryTtlSec': { type: 'integer', defaultValue: POLICY_DEFAULTS['publicIp.retryTtlSec'], min: 5, max: 3600, globalOnly: true },
  'publicIp.v4Urls': { type: 'string_list', defaultValue: POLICY_DEFAULTS['publicIp.v4Urls'], maxItems: 8, maxLength: 512 },
  'publicIp.v6Urls': { type: 'string_list', defaultValue: POLICY_DEFAULTS['publicIp.v6Urls'], maxItems: 8, maxLength: 512 },
  'runtime.reconnectSec': { type: 'integer', defaultValue: POLICY_DEFAULTS['runtime.reconnectSec'], min: 1, max: 300, globalOnly: true },
  'runtime.logLevel': { type: 'enum', defaultValue: POLICY_DEFAULTS['runtime.logLevel'], values: ['debug', 'info', 'warn', 'error'], globalOnly: true },
  'geoip.enabled': { type: 'boolean', defaultValue: POLICY_DEFAULTS['geoip.enabled'], globalOnly: true },
  'geoip.url': { type: 'url_template', defaultValue: POLICY_DEFAULTS['geoip.url'], globalOnly: true, maxLength: 512 },
  'viewer.holdSec': { type: 'integer', defaultValue: POLICY_DEFAULTS['viewer.holdSec'], min: 10, max: 120, globalOnly: true },
};

export const POLICY_KEYS = Object.keys(POLICY_SCHEMA) as PolicyKey[];
const POLICY_KEY_SET = new Set<string>(POLICY_KEYS);

export function isPolicyKey(key: string): key is PolicyKey {
  return POLICY_KEY_SET.has(key);
}

function isHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export function normalizePolicyValue(
  key: PolicyKey,
  value: unknown,
): { ok: true; value: PolicyValues[PolicyKey] } | { ok: false; error: string } {
  const spec = POLICY_SCHEMA[key];
  switch (spec.type) {
    case 'integer':
    case 'number': {
      const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value.trim()) : NaN;
      if (spec.type === 'integer' && !Number.isInteger(n)) return { ok: false, error: `${key} 必须是整数` };
      if (!Number.isFinite(n)) return { ok: false, error: `${key} 必须是数字` };
      if (spec.min !== undefined && n < spec.min) return { ok: false, error: `${key} 不能小于 ${spec.min}` };
      if (spec.max !== undefined && n > spec.max) return { ok: false, error: `${key} 不能大于 ${spec.max}` };
      if (spec.step !== undefined && !Number.isInteger((n - (spec.min ?? 0)) / spec.step)) {
        return { ok: false, error: `${key} 必须按 ${spec.step} 步进` };
      }
      return { ok: true, value: n as PolicyValues[PolicyKey] };
    }
    case 'enum': {
      const text = typeof value === 'string' ? value.trim() : '';
      if (!spec.values?.includes(text)) {
        return { ok: false, error: `${key} 取值无效` };
      }
      return { ok: true, value: text as PolicyValues[PolicyKey] };
    }
    case 'boolean': {
      if (typeof value === 'boolean') return { ok: true, value: value as PolicyValues[PolicyKey] };
      if (typeof value === 'string') {
        const lower = value.trim().toLowerCase();
        if (lower === 'true' || lower === '1') return { ok: true, value: true as PolicyValues[PolicyKey] };
        if (lower === 'false' || lower === '0') return { ok: true, value: false as PolicyValues[PolicyKey] };
      }
      return { ok: false, error: `${key} 必须是布尔值` };
    }
    case 'url_template': {
      if (typeof value !== 'string') return { ok: false, error: `${key} 必须是字符串` };
      const trimmed = value.trim();
      if (!trimmed) return { ok: true, value: '' as PolicyValues[PolicyKey] };
      if (spec.maxLength !== undefined && trimmed.length > spec.maxLength) {
        return { ok: false, error: `${key} 超过最大长度 ${spec.maxLength}` };
      }
      if (!isHttpUrl(trimmed.replace(/\{ip\}/g, '1.1.1.1'))) {
        return { ok: false, error: `${key} 不是合法的 HTTP(S) URL 模板` };
      }
      return { ok: true, value: trimmed as PolicyValues[PolicyKey] };
    }
    case 'string_list': {
      const rawList = Array.isArray(value)
        ? value
        : typeof value === 'string'
          ? value.split(/[\n,]/).map(item => item.trim()).filter(Boolean)
          : null;
      if (!rawList) return { ok: false, error: `${key} 必须是 URL 列表` };
      const cleaned: string[] = [];
      for (const item of rawList) {
        if (typeof item !== 'string') return { ok: false, error: `${key} 列表项必须是字符串` };
        const trimmed = item.trim();
        if (!trimmed) continue;
        if (spec.maxLength !== undefined && trimmed.length > spec.maxLength) {
          return { ok: false, error: `${key} URL 超过最大长度 ${spec.maxLength}` };
        }
        if (!isHttpUrl(trimmed)) {
          return { ok: false, error: `${key} 包含无效 URL: ${trimmed}` };
        }
        if (!cleaned.includes(trimmed)) cleaned.push(trimmed);
      }
      if (spec.maxItems !== undefined && cleaned.length > spec.maxItems) {
        return { ok: false, error: `${key} 最多允许 ${spec.maxItems} 个 URL` };
      }
      return { ok: true, value: cleaned as PolicyValues[PolicyKey] };
    }
  }
}

export function reportIntervalMs(seconds: number): number {
  return seconds * 1000;
}

export function validatePolicyPatch(
  input: unknown,
  scope: PolicyScope,
  existingPatch: Record<string, unknown> = {},
): { ok: true; patch: Record<string, unknown> } | { ok: false; errors: string[] } {
  if (input === null) {
    return { ok: true, patch: {} };
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['策略配置必须是对象或 null'] };
  }

  const nextPatch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(existingPatch)) {
    if (isPolicyKey(k) && v !== null && v !== undefined) {
      if (scope !== 'global' && POLICY_SCHEMA[k].globalOnly) continue;
      nextPatch[k] = v;
    }
  }

  const errors: string[] = [];
  for (const [key, rawValue] of Object.entries(input as Record<string, unknown>)) {
    if (!isPolicyKey(key)) {
      errors.push(`未知策略项: ${key}`);
      continue;
    }
    if (scope !== 'global' && POLICY_SCHEMA[key].globalOnly) {
      errors.push(`${key} 仅允许在 global 层配置`);
      continue;
    }
    if (rawValue === null || rawValue === undefined) {
      delete nextPatch[key];
      continue;
    }
    const normalized = normalizePolicyValue(key, rawValue);
    if (!normalized.ok) {
      errors.push(normalized.error);
      continue;
    }
    nextPatch[key] = normalized.value;
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, patch: nextPatch };
}
