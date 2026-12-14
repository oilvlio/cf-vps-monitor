/**
 * LiveDataContext - 实时数据上下文
 * 统一使用第三方主题协议：/api/ws（实时帧）+ /api/nodes（HTTP 初始加载/断线兜底）
 */
import React, { createContext, useContext, useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  DEFAULT_LIVE_POLL_CONFIG,
  getLivePollDelay,
  getLiveWsReconnectDelay,
  isLiveWsCircuitOpen,
  LIVE_POLL_SETTINGS_UPDATED_EVENT,
  LIVE_WS_HIDDEN_CLOSE_MS,
  normalizeLivePollConfig,
  shouldPollLiveData,
  shouldReconnectLiveWebSocket,
  type LivePollConfig,
} from './livePolling';
import { fetchPublicSettings, normalizePublicSettings, setCachedPublicSettings } from '../utils/publicSettings';
import { subscribePublicDataUpdated } from '../utils/publicDataEvents';
import { normalizeMonitorNodesSnapshot } from '../utils/monitorNodes';
import type { ClientInfo } from '../types';
import { useAuth } from './AuthContext';

export interface LiveRecord {
  cpu: number;
  // null = GPU 不可用或未上报。
  gpu?: number | null;
  ram: number;
  ram_total: number;
  swap: number;
  swap_total: number;
  disk: number | null;
  disk_total: number | null;
  net_in: number;
  net_out: number;
  net_total_up: number;
  net_total_down: number;
  // null = 本机负载不可取信（容器内 /proc/loadavg 透传宿主机），不是 0。
  load: number | null;
  // load5/load15 与 load 同语义，null 或缺失均视为不可用。
  load5: number | null;
  load15: number | null;
  // null = 主机温度未采集或不可用；0 和负值仍是有效摄氏温度。
  temp: number | null;
  uptime: number | null;
  process_count: number;
  connections: number;
  connections_udp: number;
  message?: string;
  lastReportTime?: number;
}

export type LastKnownRecord = Partial<LiveRecord> & {
  uuid: string;
  name: string;
  lastReportTime: number;
  sort_order?: number;
};

export interface LiveDataResponse {
  online: string[];
  clients: Array<{ uuid: string; name: string; lastReportTime: number; region?: string; sort_order?: number } & Partial<LiveRecord>>;
  data: Record<string, LiveRecord>;
  last_known?: Record<string, LastKnownRecord>;
  count: number;
  timestamp: number;
  metadata_version?: string;
}

const LIVE_WS_INITIAL_SNAPSHOT_TIMEOUT_MS = 4_000;
const EMPTY_REDEEMED_SEQ: Record<string, number> = {};

export function buildLiveWebSocketUrl(origin: string, pathname = '/api/ws'): string {
  const url = new URL(pathname, origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Failed to load live data';
}

interface LiveDataContextType {
  liveData: LiveDataResponse | null;
  snapshotReady: boolean;
  clientMetadata: ClientInfo[] | undefined;
  setClientMetadata: React.Dispatch<React.SetStateAction<ClientInfo[] | undefined>>;
  enrollmentRedeemedSeq: Record<string, number>;
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

const LiveDataContext = createContext<LiveDataContextType>({
  liveData: null,
  snapshotReady: false,
  clientMetadata: undefined,
  setClientMetadata: () => {},
  enrollmentRedeemedSeq: EMPTY_REDEEMED_SEQ,
  loading: true,
  error: null,
  refresh: () => {},
});

export function useLiveData() {
  return useContext(LiveDataContext);
}

interface LiveDataProviderProps {
  children: React.ReactNode;
  enabled?: boolean;
  viewer?: boolean;
}

export function LiveDataProvider({ children, enabled = true, viewer = true }: LiveDataProviderProps) {
  const { authLoading, user } = useAuth();
  const scopeOwner = useMemo(() => ({}), [authLoading, enabled, viewer, user?.uuid]);
  const activeOwnerRef = useRef<object>(scopeOwner);
  activeOwnerRef.current = scopeOwner;

  const [liveData, setLiveData] = useState<LiveDataResponse | null>(null);
  const [clientMetadataState, setClientMetadataState] = useState<{ owner: object; clients: ClientInfo[] | undefined }>({
    owner: scopeOwner,
    clients: undefined,
  });
  const setClientMetadata = useCallback<LiveDataContextType['setClientMetadata']>((update) => {
    setClientMetadataState((current) => {
      if (activeOwnerRef.current !== scopeOwner) return current;
      const previous = current.owner === scopeOwner ? current.clients : undefined;
      return { owner: scopeOwner, clients: typeof update === 'function' ? update(previous) : update };
    });
  }, [scopeOwner]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const initialSnapshotTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hiddenCloseTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const wsOpenRef = useRef(false);
  const wsFailStreakRef = useRef(0);
  const hasSnapshotRef = useRef(false);
  const pollConfigRef = useRef<LivePollConfig>(DEFAULT_LIVE_POLL_CONFIG);
  const activeSinceRef = useRef<number | null>(enabled && viewer ? Date.now() : null);

  useEffect(() => {
    hasSnapshotRef.current = false;
    setLiveData(null);
    setClientMetadataState({ owner: scopeOwner, clients: undefined });
    setError(null);
  }, [scopeOwner]);

  const applyNodesPayload = useCallback((payload: unknown, owner: object): boolean => {
    if (activeOwnerRef.current !== owner) return false;
    const normalized = normalizeMonitorNodesSnapshot(payload);
    if (!normalized) return false;
    hasSnapshotRef.current = true;
    setLiveData(normalized.live);
    setClientMetadataState({ owner, clients: normalized.clients });
    setLoading(false);
    setError(null);
    return true;
  }, []);

  const fetchLiveData = useCallback(async (cacheMode: RequestCache = 'no-store') => {
    if (authLoading || !enabled) {
      setLoading(false);
      return;
    }
    const owner = scopeOwner;
    try {
      const res = await fetch('/api/nodes', { cache: cacheMode });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = await res.json();
      if (!applyNodesPayload(payload, owner)) {
        throw new Error('Invalid /api/nodes response');
      }
    } catch (err) {
      if (activeOwnerRef.current !== owner) return;
      setError(getErrorMessage(err));
      setLoading(false);
    }
  }, [applyNodesPayload, authLoading, enabled, scopeOwner]);

  // 加载公开轮询配置，并监听后台实时数据更新事件
  useEffect(() => {
    if (authLoading || !enabled) return;
    let cancelled = false;
    const applySettings = (raw: unknown) => {
      const normalized = normalizePublicSettings(raw);
      if (normalized) setCachedPublicSettings(normalized);
      pollConfigRef.current = normalizeLivePollConfig(normalized);
    };

    const loadSettings = () => {
      fetchPublicSettings()
        .then((settings) => {
          if (!cancelled) applySettings(settings);
        })
        .catch(() => {
          if (!cancelled) pollConfigRef.current = DEFAULT_LIVE_POLL_CONFIG;
        });
    };

    const handleSettingsUpdated = (event: Event) => {
      if (cancelled) return;
      const detail = event instanceof CustomEvent ? event.detail : null;
      if (detail && typeof detail === 'object') {
        applySettings(detail);
      } else {
        loadSettings();
      }
    };

    loadSettings();
    window.addEventListener(LIVE_POLL_SETTINGS_UPDATED_EVENT, handleSettingsUpdated);
    const unsubscribePublicData = subscribePublicDataUpdated(() => {
      void fetchLiveData('reload');
    });

    return () => {
      cancelled = true;
      window.removeEventListener(LIVE_POLL_SETTINGS_UPDATED_EVENT, handleSettingsUpdated);
      unsubscribePublicData();
    };
  }, [authLoading, enabled, fetchLiveData]);

  // WebSocket 主通道（/api/ws）
  useEffect(() => {
    if (authLoading) {
      setLoading(true);
      return;
    }
    if (!enabled || !viewer) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    let connectionRequest = 0;
    let renewTimer: ReturnType<typeof setTimeout> | null = null;
    const owner = scopeOwner;

    const stopRenewing = () => {
      if (renewTimer !== null) clearTimeout(renewTimer);
      renewTimer = null;
    };
    const renewViewer = () => {
      stopRenewing();
      const ws = wsRef.current;
      if (cancelled || document.hidden || !ws || ws.readyState !== WebSocket.OPEN) return;
      try { ws.send(JSON.stringify({ type: 'viewer_renew' })); } catch { return; }
      renewTimer = setTimeout(renewViewer, 30_000);
    };

    const clearReconnectTimeout = () => {
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
        reconnectTimeoutRef.current = null;
      }
    };

    const clearInitialSnapshotTimeout = () => {
      if (initialSnapshotTimeoutRef.current) {
        clearTimeout(initialSnapshotTimeoutRef.current);
        initialSnapshotTimeoutRef.current = null;
      }
    };

    const scheduleReconnect = () => {
      clearReconnectTimeout();
      if (cancelled) return;
      if (!shouldReconnectLiveWebSocket({
        expired: isLiveWsCircuitOpen(wsFailStreakRef.current),
        hidden: document.hidden,
      })) return;
      reconnectTimeoutRef.current = setTimeout(
        () => {
          if (cancelled || document.hidden) return;
          connect();
        },
        getLiveWsReconnectDelay(wsFailStreakRef.current - 1),
      );
    };

    const connect = () => {
      if (cancelled || document.hidden || typeof WebSocket === 'undefined') return;
      const connection = ++connectionRequest;
      if (activeOwnerRef.current !== owner || connectionRequest !== connection) return;

      const ws = new WebSocket(buildLiveWebSocketUrl(window.location.origin, '/api/ws'));
      wsRef.current = ws;
      const isCurrentSocket = () => !cancelled && activeOwnerRef.current === owner && wsRef.current === ws;

      ws.addEventListener('open', () => {
        if (!isCurrentSocket()) return;
        renewViewer();
        wsOpenRef.current = true;
        wsFailStreakRef.current = 0;
        if (hasSnapshotRef.current) setError(null);
        clearInitialSnapshotTimeout();
        initialSnapshotTimeoutRef.current = setTimeout(() => {
          if (!cancelled && wsRef.current === ws && !hasSnapshotRef.current) {
            void fetchLiveData();
          }
        }, LIVE_WS_INITIAL_SNAPSHOT_TIMEOUT_MS);
      });

      ws.addEventListener('message', (event) => {
        if (!isCurrentSocket()) return;
        if (typeof event.data !== 'string') return;
        try {
          const message = JSON.parse(event.data);
          if (applyNodesPayload(message, owner)) {
            clearInitialSnapshotTimeout();
          }
        } catch {
          // Ignore malformed frame and let HTTP fallback repair state.
        }
      });

      ws.addEventListener('error', () => {
        if (isCurrentSocket()) {
          clearInitialSnapshotTimeout();
          setError('Live WebSocket unavailable');
          void fetchLiveData();
        }
      });

      ws.addEventListener('close', () => {
        if (!isCurrentSocket()) return;
        stopRenewing();
        wsRef.current = null;
        wsOpenRef.current = false;
        if (cancelled) return;
        clearInitialSnapshotTimeout();
        wsFailStreakRef.current += 1;
        if (!document.hidden) void fetchLiveData();
        scheduleReconnect();
      });
    };

    const clearHiddenCloseTimeout = () => {
      if (hiddenCloseTimeoutRef.current) {
        clearTimeout(hiddenCloseTimeoutRef.current);
        hiddenCloseTimeoutRef.current = null;
      }
    };

    const scheduleHiddenClose = () => {
      if (!document.hidden || hiddenCloseTimeoutRef.current) return;
      hiddenCloseTimeoutRef.current = setTimeout(() => {
        hiddenCloseTimeoutRef.current = null;
        if (cancelled || !document.hidden) return;
        connectionRequest += 1;
        const ws = wsRef.current;
        wsRef.current = null;
        wsOpenRef.current = false;
        clearReconnectTimeout();
        clearInitialSnapshotTimeout();
        if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
          try {
            ws.close();
          } catch {
            // Closing an already-closed socket is harmless.
          }
        }
      }, LIVE_WS_HIDDEN_CLOSE_MS);
    };

    const handleWsVisibility = () => {
      if (cancelled) return;
      if (document.hidden) {
        stopRenewing();
        scheduleHiddenClose();
        return;
      }
      clearHiddenCloseTimeout();
      renewViewer();
      wsFailStreakRef.current = 0;
      if (!wsRef.current) {
        clearReconnectTimeout();
        connect();
      }
    };

    document.addEventListener('visibilitychange', handleWsVisibility);
    window.addEventListener('focus', handleWsVisibility);
    connect();
    scheduleHiddenClose();

    return () => {
      cancelled = true;
      stopRenewing();
      document.removeEventListener('visibilitychange', handleWsVisibility);
      window.removeEventListener('focus', handleWsVisibility);
      clearReconnectTimeout();
      clearInitialSnapshotTimeout();
      clearHiddenCloseTimeout();
      wsOpenRef.current = false;
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        ws.close();
      }
    };
  }, [applyNodesPayload, authLoading, enabled, fetchLiveData, scopeOwner, viewer]);

  // HTTP 轮询兜底
  useEffect(() => {
    let cancelled = false;
    let polling = false;
    let lastScheduledDelay = 0;
    let lastScheduleWasIdle = false;

    const clearPollTimeout = () => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
    };

    if (authLoading) {
      setLoading(true);
      return () => {
        cancelled = true;
        clearPollTimeout();
      };
    }

    if (!enabled) {
      setLoading(false);
      return () => {
        cancelled = true;
        clearPollTimeout();
      };
    }

    if (!viewer) {
      const scheduleSnapshotPoll = () => {
        clearPollTimeout();
        if (cancelled) return;
        timeoutRef.current = setTimeout(
          () => { void pollSnapshot(); },
          DEFAULT_LIVE_POLL_CONFIG.idleIntervalMs,
        );
      };

      const pollSnapshot = async () => {
        if (polling || cancelled) return;
        polling = true;
        try {
          await fetchLiveData();
        } finally {
          polling = false;
          scheduleSnapshotPoll();
        }
      };

      const handleVisibility = () => {
        clearPollTimeout();
        void pollSnapshot();
      };

      document.addEventListener('visibilitychange', handleVisibility);
      void pollSnapshot();

      return () => {
        cancelled = true;
        clearPollTimeout();
        document.removeEventListener('visibilitychange', handleVisibility);
      };
    }

    const scheduleNextPoll = () => {
      clearPollTimeout();
      if (cancelled) return;
      if (!shouldPollLiveData({ hidden: document.hidden, wsOpen: wsOpenRef.current })) {
        lastScheduledDelay = 0;
        lastScheduleWasIdle = true;
        return;
      }
      const now = Date.now();
      if (activeSinceRef.current === null) {
        activeSinceRef.current = now;
      }
      const config = pollConfigRef.current;
      if (wsOpenRef.current) {
        lastScheduledDelay = config.idleIntervalMs;
        lastScheduleWasIdle = true;
        timeoutRef.current = setTimeout(() => { void poll(); }, lastScheduledDelay);
        return;
      }
      lastScheduledDelay = getLivePollDelay({
        hidden: document.hidden,
        activeSince: activeSinceRef.current,
        now,
        config,
      });
      lastScheduleWasIdle = wsOpenRef.current ||
        (activeSinceRef.current !== null && now - activeSinceRef.current >= config.activeMaxDurationMs);
      timeoutRef.current = setTimeout(() => { void poll(); }, lastScheduledDelay);
    };

    const poll = async () => {
      if (polling || cancelled) return;
      if (wsOpenRef.current) {
        scheduleNextPoll();
        return;
      }
      if (!shouldPollLiveData({ hidden: document.hidden, wsOpen: wsOpenRef.current })) return;
      polling = true;
      try {
        await fetchLiveData();
      } finally {
        polling = false;
        scheduleNextPoll();
      }
    };

    const handleVisibility = () => {
      refreshVisibleData();
      clearPollTimeout();
      scheduleNextPoll();
    };

    const refreshVisibleData = () => {
      if (cancelled || document.hidden || wsOpenRef.current) return;
      activeSinceRef.current = Date.now();
      void fetchLiveData();
    };

    const handleUserActivity = () => {
      if (cancelled) return;
      activeSinceRef.current = Date.now();
      if (lastScheduleWasIdle) {
        clearPollTimeout();
        void poll();
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', refreshVisibleData);
    window.addEventListener('pointerdown', handleUserActivity);
    window.addEventListener('keydown', handleUserActivity);
    window.addEventListener('scroll', handleUserActivity, { passive: true });
    void poll();

    return () => {
      cancelled = true;
      clearPollTimeout();
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', refreshVisibleData);
      window.removeEventListener('pointerdown', handleUserActivity);
      window.removeEventListener('keydown', handleUserActivity);
      window.removeEventListener('scroll', handleUserActivity);
    };
  }, [authLoading, enabled, fetchLiveData, viewer]);

  const clientMetadata = clientMetadataState.owner === scopeOwner ? clientMetadataState.clients : undefined;
  const snapshotReady = clientMetadata !== undefined && liveData !== null;

  return (
    <LiveDataContext.Provider
      value={{
        liveData,
        snapshotReady,
        clientMetadata,
        setClientMetadata,
        enrollmentRedeemedSeq: EMPTY_REDEEMED_SEQ,
        loading,
        error,
        refresh: () => { void fetchLiveData('reload'); },
      }}
    >
      {children}
    </LiveDataContext.Provider>
  );
}
