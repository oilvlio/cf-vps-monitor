export type LiveSnapshot = {
  online: string[];
  clients?: Record<string, unknown>[];
  data?: Record<string, unknown>;
  last_known?: Record<string, unknown>;
  count: number;
  timestamp?: number;
};

export type ClientReportResult = {
  persisted: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function readJsonObject(response: Response): Promise<Record<string, unknown> | null> {
  const value = await response.json().catch(() => null);
  return isRecord(value) ? value : null;
}

export async function readLiveSnapshot(response: Response): Promise<LiveSnapshot | null> {
  if (!response.ok) return null;
  const value = await readJsonObject(response);
  if (
    !value ||
    !Array.isArray(value.online) ||
    !value.online.every(item => typeof item === 'string') ||
    typeof value.count !== 'number' ||
    !Number.isFinite(value.count) ||
    value.count < 0
  ) return null;

  const snapshot: LiveSnapshot = {
    online: value.online,
    count: Math.floor(value.count),
  };
  if (Array.isArray(value.clients)) {
    snapshot.clients = value.clients.filter(isRecord);
  }
  if (isRecord(value.data)) {
    snapshot.data = value.data;
  }
  if (isRecord(value.last_known)) {
    snapshot.last_known = value.last_known;
  }
  if (typeof value.timestamp === 'number' && Number.isFinite(value.timestamp)) {
    snapshot.timestamp = value.timestamp;
  }
  return snapshot;
}

export async function readClientReportResult(response: Response): Promise<ClientReportResult | null> {
  const value = await readJsonObject(response);
  if (!value || typeof value.persisted !== 'boolean') return null;
  return { persisted: value.persisted };
}

