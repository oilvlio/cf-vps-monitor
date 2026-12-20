import type { LastKnownRecord, LiveDataResponse, LiveRecord } from '../contexts/LiveDataContext';
import type { ClientInfo } from '../types';

export function monitorNumericId(uuid: string): number {
  let h1 = 2166136261 >>> 0;
  let h2 = 0x9e3779b9 >>> 0;
  for (let index = 0; index < uuid.length; index++) {
    const code = uuid.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ (code + index), 2246822519) >>> 0;
  }
  const value = (h1 & 0x1fffff) * 4294967296 + h2;
  return value > 0 ? value : 1;
}

const BILLING_CYCLE_DAYS: Record<string, number> = {
  monthly: 30,
  quarterly: 90,
  semiannual: 180,
  yearly: 365,
  biennial: 730,
  triennial: 1095,
  onetime: -1,
  free: 0,
};

export function billingCycleToDays(cycle: unknown): number {
  if (typeof cycle === 'number' && Number.isFinite(cycle)) return cycle;
  if (typeof cycle !== 'string') return 0;
  const normalized = cycle.trim().toLowerCase();
  if (!normalized) return 0;
  if (normalized in BILLING_CYCLE_DAYS) return BILLING_CYCLE_DAYS[normalized];
  const monthsMatch = /^(\d+)m$/.exec(normalized);
  if (monthsMatch) return Number(monthsMatch[1]) * 30;
  const numeric = Number(normalized);
  return Number.isFinite(numeric) ? numeric : 0;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function num(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function nullableNum(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export interface NormalizedMonitorNodesSnapshot {
  clients: ClientInfo[];
  live: LiveDataResponse;
}

export function normalizeMonitorNodesSnapshot(payload: unknown): NormalizedMonitorNodesSnapshot | null {
  const root = asRecord(payload);
  if (!root || !Array.isArray(root.nodes)) return null;

  const clients: ClientInfo[] = [];
  const online: string[] = [];
  const liveClients: LiveDataResponse['clients'] = [];
  const data: Record<string, LiveRecord> = {};
  const lastKnown: Record<string, LastKnownRecord> = {};

  for (const rawNode of root.nodes) {
    const node = asRecord(rawNode);
    if (!node) continue;
    const numericId = num(node.id, 0);
    if (!Number.isSafeInteger(numericId) || numericId <= 0) continue;
    const id = String(numericId);
    const name = str(node.name, id);
    const region = str(node.country);
    const sortOrder = num(node.sort, 0);
    const memTotal = num(node.mem_total, 0);
    const swapTotal = num(node.swap_total, 0);
    const diskTotal = num(node.disk_total, 0);

    clients.push({
      uuid: id,
      name,
      cpu_name: str(node.cpu_name),
      cpu_cores: num(node.cpu_cores, 0),
      os: str(node.os),
      arch: str(node.arch),
      region,
      mem_total: memTotal,
      swap_total: swapTotal,
      disk_total: diskTotal,
      group: str(node.group),
      tags: '',
      price: num(node.price, 0),
      billing_cycle: billingCycleToDays(node.billing_cycle),
      auto_renewal: false,
      currency: str(node.currency, '$') || '$',
      expired_at: typeof node.expires_at === 'string' && node.expires_at ? node.expires_at : null,
      traffic_limit: num(node.traffic_limit, 0),
      traffic_limit_type: str(node.traffic_mode, 'sum') || 'sum',
      traffic_reset_day: num(node.traffic_reset_day, 1),
      sort_order: sortOrder,
      gpu_name: '',
      version: str(node.agent_version),
      public_remark: str(node.public_remark),
      virtualization: str(node.virt),
      kernel_version: str(node.kernel),
    });

    const lastSeenSec = num(node.last_seen, 0);
    const lastReportTime = lastSeenSec > 0 ? lastSeenSec * 1000 : 0;
    const metrics = asRecord(node.metrics);
    const loadArray = Array.isArray(metrics?.load) ? metrics.load : null;
    const liveRecord: LiveRecord = {
      cpu: num(metrics?.cpu, 0),
      ram: num(metrics?.mem_used, 0),
      ram_total: num(metrics?.mem_total, memTotal),
      swap: num(metrics?.swap_used, 0),
      swap_total: num(metrics?.swap_total, swapTotal),
      disk: metrics ? nullableNum(metrics.disk_used) : 0,
      disk_total: num(metrics?.disk_total, diskTotal),
      net_in: num(metrics?.net_rx, 0),
      net_out: num(metrics?.net_tx, 0),
      net_total_up: num(metrics?.month_tx, num(node.month_tx, 0)),
      net_total_down: num(metrics?.month_rx, num(node.month_rx, 0)),
      load: loadArray ? nullableNum(loadArray[0]) : null,
      load5: loadArray ? nullableNum(loadArray[1]) : null,
      load15: loadArray ? nullableNum(loadArray[2]) : null,
      temp: null,
      uptime: metrics ? nullableNum(metrics.uptime) : null,
      process_count: num(metrics?.procs, 0),
      connections: num(metrics?.tcp, 0),
      connections_udp: num(metrics?.udp, 0),
      ...(lastReportTime > 0 ? { lastReportTime } : {}),
    };

    if (node.online === true) {
      online.push(id);
      data[id] = liveRecord;
      liveClients.push({
        uuid: id,
        name,
        lastReportTime,
        region,
        sort_order: sortOrder,
        ...liveRecord,
      });
    } else if (lastReportTime > 0) {
      lastKnown[id] = {
        uuid: id,
        name,
        lastReportTime,
        sort_order: sortOrder,
        ...liveRecord,
      };
    }
  }

  return {
    clients,
    live: {
      online,
      clients: liveClients,
      data,
      last_known: lastKnown,
      count: online.length,
      timestamp: Date.now(),
    },
  };
}
