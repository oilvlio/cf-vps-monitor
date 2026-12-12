import { ClientInfo, LiveDataMap } from '../types';
import { resolveFlagCode } from '../components/Flag';
import { getNodeStatus } from './nodeMetrics';

export type OfflinePosition = 'first' | 'keep' | 'last';
export type NodeStatusFilter = 'all' | 'online' | 'offline';
export type AdminSortKey =
  | 'manual'
  | 'name'
  | 'status'
  | 'cpu'
  | 'memory'
  | 'disk'
  | 'network'
  | 'traffic';

export interface NodeStatsSummary {
  onlineCount: number;
  totalCount: number;
  regionCount: number;
  totalUp: number;
  totalDown: number;
  totalSpeedUp: number;
  totalSpeedDown: number;
}

export interface MonitorFilterOptions {
  searchTerm?: string;
  selectedGroup?: string;
  statusFilter?: NodeStatusFilter;
  offlinePosition?: OfflinePosition;
}

export interface AdminFilterOptions extends MonitorFilterOptions {
  sortKey?: AdminSortKey;
  sortDir?: 'asc' | 'desc';
}


export function getNodeStatsSummary(
  clients: ClientInfo[],
  liveData: LiveDataMap,
): NodeStatsSummary {
  let totalUp = 0;
  let totalDown = 0;
  let totalSpeedUp = 0;
  let totalSpeedDown = 0;

  const onlineCount = clients.filter((client) =>
    liveData.online.includes(client.uuid),
  ).length;

  const regionSet = new Set(
    clients
      .filter((client) => liveData.online.includes(client.uuid) && client.region)
      .map((client) => resolveFlagCode(client.region))
      .filter((code) => code !== 'UN'),
  );

  for (const client of clients) {
    if (!liveData.online.includes(client.uuid)) continue;

    const record = liveData.data[client.uuid];
    if (!record) continue;

    totalUp += record.net_total_up || 0;
    totalDown += record.net_total_down || 0;
    totalSpeedUp += record.net_out || 0;
    totalSpeedDown += record.net_in || 0;
  }

  return {
    onlineCount,
    totalCount: clients.length,
    regionCount: regionSet.size,
    totalUp,
    totalDown,
    totalSpeedUp,
    totalSpeedDown,
  };
}

export function getNodeGroups(clients: ClientInfo[]): string[] {
  return Array.from(
    new Set(clients.map((client) => client.group?.trim()).filter(Boolean)),
  ).sort((a, b) => a.localeCompare(b));
}

export function filterMonitorNodes(
  clients: ClientInfo[],
  liveData: LiveDataMap,
  options: MonitorFilterOptions = {},
): ClientInfo[] {
  const {
    searchTerm = '',
    selectedGroup = 'all',
    statusFilter = 'all',
    offlinePosition = 'keep',
  } = options;

  const term = searchTerm.trim().toLowerCase();

  const filtered = clients.filter((client) => {
    const status = getNodeStatus(client.uuid, liveData);
    const isOnline = status === 'online';

    if (selectedGroup !== 'all' && client.group !== selectedGroup) {
      return false;
    }

    if (statusFilter === 'online' && !isOnline) {
      return false;
    }

    if (statusFilter === 'offline' && status !== 'offline') {
      return false;
    }

    if (!term) return true;

    return [
      client.name,
      client.os,
      client.region,
      client.group,
      client.tags,
      client.public_remark || '',
    ]
      .join('\n')
      .toLowerCase()
      .includes(term);
  });

  return applyOfflinePosition(filtered, liveData, offlinePosition);
}

function applyOfflinePosition(
  clients: ClientInfo[],
  liveData: LiveDataMap,
  offlinePosition: OfflinePosition,
): ClientInfo[] {
  if (offlinePosition === 'keep' || liveData.statusReady === false) return [...clients];

  return [...clients].sort((a, b) => {
    const aOnline = liveData.online.includes(a.uuid);
    const bOnline = liveData.online.includes(b.uuid);

    if (aOnline === bOnline) {
      return 0;
    }

    if (offlinePosition === 'first') {
      return aOnline ? 1 : -1;
    }

    return aOnline ? -1 : 1;
  });
}


