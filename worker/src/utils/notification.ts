import type { AlertKind, AlertRuleInput, AlertScope } from '../db/types.ts';
import { DEFAULT_OFFLINE_AFTER_SEC, MIN_OFFLINE_AFTER_SEC, MAX_OFFLINE_AFTER_SEC } from './offline-notification.ts';

const ALERT_KINDS = new Set<AlertKind>(['offline', 'expiry', 'load', 'ip_change']);
const LOAD_METRICS = new Set(['cpu', 'ram', 'load', 'disk', 'temp']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function numberField(value: unknown): number {
  return typeof value === 'number' ? value : Number(value);
}

function integerField(value: unknown): number {
  return Math.floor(numberField(value));
}

function validateAlertScope(
  rawScope: unknown,
  allowedClientIds?: Set<string>,
): { ok: true; scope: AlertScope } | { ok: false; errors: string[] } {
  if (!isPlainObject(rawScope)) {
    return { ok: false, errors: ['scope 必须是对象'] };
  }
  const mode = stringField(rawScope.mode || 'all');
  if (mode !== 'all' && mode !== 'groups' && mode !== 'servers') {
    return { ok: false, errors: ['scope.mode 必须是 all、groups 或 servers'] };
  }
  const rawIds = Array.isArray(rawScope.ids) ? rawScope.ids : [];
  const ids = [...new Set(
    rawIds
      .filter((id): id is string => typeof id === 'string')
      .map(id => id.trim())
      .filter(Boolean),
  )];
  if (mode === 'all') {
    return { ok: true, scope: { mode: 'all', ids: [] } };
  }
  if (ids.length === 0) {
    return { ok: false, errors: [mode === 'groups' ? '请选择至少一个分组' : '请选择至少一个节点'] };
  }
  if (ids.length > 200) {
    return { ok: false, errors: ['作用范围数量不能超过 200'] };
  }
  if (mode === 'servers' && allowedClientIds && ids.some(id => !allowedClientIds.has(id))) {
    return { ok: false, errors: ['作用范围包含不存在的节点'] };
  }
  return { ok: true, scope: { mode, ids } };
}

function validateAlertParams(
  kind: AlertKind,
  rawParams: unknown,
): { ok: true; params: Record<string, unknown> } | { ok: false; errors: string[] } {
  const paramsObj = isPlainObject(rawParams) ? rawParams : {};
  const errors: string[] = [];

  if (kind === 'offline') {
    const rawAfter = paramsObj.offline_after_sec;
    const afterSec = rawAfter === undefined ? DEFAULT_OFFLINE_AFTER_SEC
      : typeof rawAfter === 'number' || typeof rawAfter === 'string' ? Number(rawAfter) : NaN;
    if (!Number.isInteger(afterSec) || afterSec < MIN_OFFLINE_AFTER_SEC || afterSec > MAX_OFFLINE_AFTER_SEC) {
      errors.push(`离线多久后通知必须是 ${MIN_OFFLINE_AFTER_SEC} 到 ${MAX_OFFLINE_AFTER_SEC} 秒之间的整数`);
    }
    const notifyNeverReported = paramsObj.notify_never_reported === undefined
      ? true
      : Boolean(paramsObj.notify_never_reported);
    if (errors.length > 0) return { ok: false, errors };
    return {
      ok: true,
      params: {
        offline_after_sec: afterSec,
        notify_never_reported: notifyNeverReported,
      },
    };
  }

  if (kind === 'expiry') {
    const advanceDays = integerField(paramsObj.advance_days ?? 7);
    if (!Number.isInteger(advanceDays) || advanceDays < 1 || advanceDays > 365) {
      errors.push('advance_days 必须是 1 到 365 天之间的整数');
    }
    if (errors.length > 0) return { ok: false, errors };
    return { ok: true, params: { advance_days: advanceDays } };
  }

  if (kind === 'load') {
    const metric = stringField(paramsObj.metric || 'cpu');
    if (!LOAD_METRICS.has(metric)) {
      errors.push('metric 必须是 cpu、ram、load、disk 或 temp');
    }
    const threshold = numberField(paramsObj.threshold ?? 80);
    const maxThreshold = ['cpu', 'ram', 'disk'].includes(metric) ? 100 : 100000;
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > maxThreshold) {
      errors.push(`threshold 必须是 0 到 ${maxThreshold} 之间的数字`);
    }
    const ratio = numberField(paramsObj.ratio ?? 0.8);
    if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
      errors.push('ratio 必须是 0 到 1 之间的数字');
    }
    const intervalMin = integerField(paramsObj.interval_min ?? 15);
    if (!Number.isInteger(intervalMin) || intervalMin < 1 || intervalMin > 10080) {
      errors.push('interval_min 必须是 1 到 10080 分钟之间的整数');
    }
    if (errors.length > 0) return { ok: false, errors };
    return {
      ok: true,
      params: {
        metric,
        threshold,
        ratio,
        interval_min: intervalMin,
      },
    };
  }

  // ip_change
  return { ok: true, params: {} };
}

export function validateAlertRuleInput(
  input: unknown,
  options: { isUpdate?: boolean; existingKind?: AlertKind; allowedClientIds?: Set<string> } = {},
): { ok: true; rule: AlertRuleInput } | { ok: false; errors: string[] } {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['告警规则必须是对象'] };
  }

  const errors: string[] = [];
  const kindRaw = stringField(input.kind || options.existingKind || '');
  if (!options.isUpdate && !ALERT_KINDS.has(kindRaw as AlertKind)) {
    errors.push('kind 必须是 offline、expiry、load 或 ip_change');
  }
  const effectiveKind = options.isUpdate ? options.existingKind : kindRaw as AlertKind;

  const out: AlertRuleInput = {};
  if (!options.isUpdate && effectiveKind) {
    out.kind = effectiveKind;
  }

  if (!options.isUpdate || 'name' in input) {
    const name = stringField(input.name).slice(0, 128);
    if (!name) errors.push('规则名称不能为空');
    else out.name = name;
  }

  if (!options.isUpdate || 'enabled' in input) {
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
      errors.push('enabled 必须是布尔值');
    } else {
      out.enabled = input.enabled === undefined ? true : Boolean(input.enabled);
    }
  }

  if (!options.isUpdate || 'scope' in input) {
    const scopeRes = validateAlertScope(input.scope ?? { mode: 'all', ids: [] }, options.allowedClientIds);
    if (!scopeRes.ok) errors.push(...scopeRes.errors);
    else out.scope = scopeRes.scope;
  }

  if (effectiveKind && ALERT_KINDS.has(effectiveKind) && (!options.isUpdate || 'params' in input)) {
    const paramsRes = validateAlertParams(effectiveKind, input.params ?? {});
    if (!paramsRes.ok) errors.push(...paramsRes.errors);
    else out.params = paramsRes.params;
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, rule: out };
}
