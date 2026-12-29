import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { Flex, Text, Button, DropdownMenu } from '@radix-ui/themes';
import {
  ChevronLeft, ChevronDown, Check, RefreshCw, Eye,
  Cpu, MemoryStick, HardDrive, Network, Cable, Activity,
} from 'lucide-react';
import Loading from '../components/Loading';
import { useIsMobile } from '../hooks/useIsMobile';
import Flag from '../components/Flag';
import PingYAxisTick from '../components/PingYAxisTick';
import { useLiveData } from '../contexts/LiveDataContext';
import { useAuth } from '../contexts/AuthContext';
import { publicFetch } from '../utils/api';
import { fetchPublicSettings } from '../utils/publicSettings';
import { subscribePublicDataUpdated } from '../utils/publicDataEvents';
import {
  normalizeMonitorMetricsRecords,
  type PublicMonitorRecord,
} from '../utils/publicHistory';
import type { ClientInfo, LiveDataMap } from '../types';
import { formatLastReport, formatLoadTriple, formatMetricBytes, formatMetricSpeed, formatMetricUptime, getNodeDisplayRecord, getNodeLastReportTime, getNodeStatus, resourceTotal } from '../utils/nodeMetrics';
import { formatCpuSpec } from '../utils/cpuFormat';
import { filterMonitorNodes } from '../utils/monitorView';
import {
  Line, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, Area, ComposedChart
} from 'recharts';
import {
  buildPingChartRows,
  fetchPingTaskWindow,
  formatPingLossRate,
  formatPingMsDetail,
  getPingSeriesWithRecords,
  getPingTaskSummary,
  getPingTimeDomain,
  getPingYAxisDomain,
  type PingTaskSeries,
  type PingTaskStats,
} from '../utils/pingChart';
import { buildMonitorChartData, getMonitorChartRenderData } from '../utils/monitorChartData';
import { buildPingYAxis, latencyHeatColor, lossHeatColor } from '../utils/pingChartView';
import { readFreshCache, writeCache, type HistoryCache } from '../utils/historyCache';
import { metricNumber } from '../utils/nodeMetrics';
import { parseTrafficLimitType, formatTrafficLimitLabel } from '../utils/traffic';
import { chartTooltipProps } from '../utils/chartTooltip';

const formatSpeed = (bytes: number): string => {
  if (!bytes || bytes === 0) return '0 B/s';
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(i >= 2 ? 1 : 0)} ${units[i]}`;
};

function formatIpSupport(supported?: boolean, sourceValue?: string) {
  return supported || Boolean(sourceValue) ? '支持' : '不支持';
}

type ViewTab = 'load' | 'ping';

interface HistoryRange {
  hours: number;
  label: string;
  points: number;
}

const MONITOR_HISTORY_MAX_HOURS = 720;
const DEFAULT_ROLLUP_PRESERVE_HOURS = 360;
const BASE_HISTORY_RANGES: HistoryRange[] = [
  { hours: 4, label: '4 小时', points: 360 },
  { hours: 12, label: '12 小时', points: 720 },
  { hours: 24, label: '1 天', points: 720 },
  { hours: 72, label: '3 天', points: 1000 },
  { hours: 168, label: '7 天', points: 400 },
];

function formatHistoryRangeLabel(hours: number): string {
  if (hours >= 24 && hours % 24 === 0) return `${hours / 24} 天`;
  if (hours > 24) return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
  return `${hours} 小时`;
}

function historyRangePoints(hours: number): number {
  return BASE_HISTORY_RANGES.find((range) => range.hours === hours)?.points ?? 1500;
}

const pingChartMargin = { top: 14, right: 20, bottom: 4, left: 4 };
const miniChartMargin = { top: 8, right: 10, bottom: 0, left: 0 };
// 窄屏（<720）由 useChartHeights 回落到更矮的高度。
const miniChartHeight = 200;
const pingChartHeight = 400;
const lpYAxisBase = { fontSize: 11, tickCount: 4, tickLine: false, axisLine: false, tickMargin: 4 } as const;
const lpYAxis = { ...lpYAxisBase, width: 44 };
const lpYAxisWide = { ...lpYAxisBase, width: 62 };


function historyQuery(params: Record<string, string | number | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') query.set(key, String(value));
  }
  return query.toString();
}
export default function Instance() {
  const { id } = useParams<{ id: string }>();
  const isValidNumericId = Boolean(id && /^\d+$/.test(id) && Number.isSafeInteger(Number(id)) && Number(id) > 0);
  const navigate = useNavigate();
  const isMobile = useIsMobile(720);
  const { authLoading, isAuthenticated } = useAuth();
  const [records, setRecords] = useState<PublicMonitorRecord[]>([]);
  const [recordsLoading, setRecordsLoading] = useState(true);
  const [recordsError, setRecordsError] = useState<string | null>(null);
  const recordsRequestRef = useRef(0);
  // 已加载好的历史数据按 (节点，时间档，鉴权态，刷新档) 缓存：来回切换直接复用已有数据，
  // 点「刷新」（档位 +1）会发新请求；缓存 5 分钟后失效，下次切回时自动重新拉取。
  const recordsCacheRef = useRef<HistoryCache<{ records: PublicMonitorRecord[]; endTs: number }>>(new Map());
  const [viewTab, setViewTab] = useState<ViewTab>('load');
  const [timeRange, setTimeRange] = useState(4);
  const [maxHistoryHours, setMaxHistoryHours] = useState(DEFAULT_ROLLUP_PRESERVE_HOURS);
  const [recordsRangeEnd, setRecordsRangeEnd] = useState(() => Date.now());
  const [pingSeries, setPingSeries] = useState<PingTaskSeries[]>([]);
  // 任务卡片的统计由服务端对整个窗口的原始样本计算；取不到时卡片退回用前端的点估算。
  const [pingStats, setPingStats] = useState<Record<string, PingTaskStats>>({});
  const [pingLoading, setPingLoading] = useState(false);
  const [pingError, setPingError] = useState<string | null>(null);
  const [shouldLoadPing, setShouldLoadPing] = useState(false);
  // 选中的测速点：空 = 全部显示；点图例选中谁就只显示谁（与参考主题一致），再点一次取消选中。
  const [selectedPingKeys, setSelectedPingKeys] = useState<string[]>([]);
  // 断点连线默认关闭：关闭时缺口直接断开（如实显示没有数据），勾选后跨过所有空缺连成完整曲线。
  const [pingConnectGaps, setPingConnectGaps] = useState(false);
  const [pingRefresh, setPingRefresh] = useState(0);
  // 手动刷新档位：切换时间档/页签时命中缓存直接展示，只有点刷新才会真正重新请求。
  const [recordsRefresh, setRecordsRefresh] = useState(0);
  const pingCacheRef = useRef<HistoryCache<{ series: PingTaskSeries[]; stats: Record<string, PingTaskStats> }>>(new Map());
  const pingSectionRef = useRef<HTMLDivElement | null>(null);
  const { liveData, snapshotReady, clientMetadata, error: liveError } = useLiveData();
  const clients = useMemo(() => clientMetadata ?? [], [clientMetadata]);
  const client = useMemo(
    () => (id && isValidNumericId ? clients.find((c) => c.uuid === id) || null : null),
    [clients, id, isValidNumericId],
  );
  const clientLoading = clientMetadata === undefined && !liveError && isValidNumericId;
  const error = !isValidNumericId
    ? '服务器不存在'
    : clientMetadata !== undefined && !client
      ? '服务器不存在'
      : clientMetadata === undefined && liveError
        ? '加载失败'
        : null;
  const liveView: LiveDataMap = useMemo(() => ({ online: liveData?.online || [], data: liveData?.data || {},
    clients: liveData?.clients || [], last_known: liveData?.last_known || {}, statusReady: snapshotReady }), [liveData, snapshotReady]);
  const liveRecord = id && isValidNumericId ? getNodeDisplayRecord(id, liveView) : undefined;
  const nodeStatus = id && isValidNumericId ? getNodeStatus(id, liveView) : 'unknown';
  const onlineSet = useMemo(() => new Set(liveData?.online || []), [liveData?.online]);
  const groupedClients = useMemo(() => {
    const sorted = filterMonitorNodes(clients, liveView, { offlinePosition: 'last' });

    const groups = new Map<string, ClientInfo[]>();
    sorted.forEach((node) => {
      const groupName = node.group?.trim() || '未分组';
      if (!groups.has(groupName)) groups.set(groupName, []);
      groups.get(groupName)!.push(node);
    });

    return Array.from(groups.entries())
      .sort(([a], [b]) => {
        if (a === '未分组') return 1;
        if (b === '未分组') return -1;
        return a.localeCompare(b);
      })
      .map(([group, nodes]) => ({ group, nodes }));
  }, [clients, liveView]);

  // Load history records
  const loadRecords = useCallback(async (rangeHours: number, signal?: AbortSignal) => {
    if (!id || !isValidNumericId || authLoading) return;
    const requestId = ++recordsRequestRef.current;
    // 不清空 records：切换时间范围时页头的数值保持不动，只有图表区显示加载态。
    setRecordsLoading(true);
    setRecordsError(null);
    const endTs = Date.now();
    const hours = rangeHours;
    const points = historyRangePoints(rangeHours);
    setRecordsRangeEnd(endTs);

    try {
      const payload = await publicFetch(`/nodes/${id}/metrics?${historyQuery({ hours, points, series: 'metrics' })}`, { signal });
      if (!payload || typeof payload !== 'object' || !Array.isArray((payload as { metrics?: unknown }).metrics)) {
        throw new Error('历史记录响应格式无效');
      }
      const data = normalizeMonitorMetricsRecords(payload);
      if (!signal?.aborted && requestId === recordsRequestRef.current) {
        setRecords(data);
        // 返回成功结果给调用方（命中缓存的 effect 层用 endTs 记账）。
        return { records: data, endTs };
      }
    } catch {
      if (!signal?.aborted && requestId === recordsRequestRef.current) {
        setRecords([]);
        setRecordsError('加载监控历史失败，请重试');
      }
    } finally {
      if (!signal?.aborted && requestId === recordsRequestRef.current) setRecordsLoading(false);
    }
    return undefined;
  }, [id, isValidNumericId, authLoading, isAuthenticated]);

  // 换节点时旧节点的历史不能留着当页头数值用，缓存也一并作废。
  useEffect(() => {
    setRecords([]);
    setRecordsLoading(true);
    recordsCacheRef.current.clear();
    pingCacheRef.current.clear();
  }, [id]);

  useEffect(() => {
    let cancelled = false;
    const loadHistoryLimit = () => {
      fetchPublicSettings()
        .then((settings) => {
          if (cancelled) return;
          const rollupHours = Number.parseInt(settings.rollup_preserve_time, 10);
          if (Number.isFinite(rollupHours)) {
            setMaxHistoryHours(Math.min(MONITOR_HISTORY_MAX_HOURS, Math.max(168, rollupHours)));
          }
        })
        .catch(() => undefined);
    };
    loadHistoryLimit();
    const unsubscribe = subscribePublicDataUpdated(loadHistoryLimit);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const historyRanges = useMemo<HistoryRange[]>(() => {
    const maxHours = Math.min(MONITOR_HISTORY_MAX_HOURS, Math.max(168, maxHistoryHours));
    const ranges = BASE_HISTORY_RANGES.filter((range) => range.hours <= maxHours);
    if (!ranges.some((range) => range.hours === maxHours)) {
      ranges.push({
        hours: maxHours,
        label: formatHistoryRangeLabel(maxHours),
        points: historyRangePoints(maxHours),
      });
    }
    return ranges;
  }, [maxHistoryHours]);
  const activeRange = historyRanges.find((range) => range.hours === timeRange)
    ?? historyRanges[historyRanges.length - 1]
    ?? BASE_HISTORY_RANGES[0];

  useEffect(() => {
    if (!historyRanges.some((range) => range.hours === timeRange)) {
      setTimeRange(historyRanges[historyRanges.length - 1].hours);
    }
  }, [historyRanges, timeRange]);

  useEffect(() => {
    // 只有「负载」页可见时才拉监控历史：停在 Ping 页不发 /nodes/:id/metrics。
    if (viewTab !== 'load' || !isValidNumericId) return;
    const key = [id ?? '', timeRange, authLoading, isAuthenticated, `刷${recordsRefresh}`].join('|');
    const cached = readFreshCache(recordsCacheRef.current, key);
    if (cached) {
      // 来回切换直接复用已有数据；点「刷新」按钮（recordsRefresh +1）才重新拉取。
      setRecords(cached.records);
      setRecordsRangeEnd(cached.endTs);
      setRecordsError(null);
      setRecordsLoading(false);
      return;
    }
    const controller = new AbortController();
    void loadRecords(timeRange, controller.signal).then((loaded) => {
      if (loaded && !controller.signal.aborted) {
        writeCache(recordsCacheRef.current, key, { records: loaded.records, endTs: loaded.endTs });
      }
    });
    return () => {
      controller.abort();
      recordsRequestRef.current += 1;
    };
  }, [loadRecords, timeRange, viewTab, id, isValidNumericId, authLoading, isAuthenticated, recordsRefresh]);

  useEffect(() => {
    setShouldLoadPing(false);
    setPingSeries([]);
    setPingStats({});
    setSelectedPingKeys([]);
    setPingError(null);
    setPingLoading(false);
  }, [id]);

  useEffect(() => {
    if (shouldLoadPing || viewTab !== 'ping') return;
    const target = pingSectionRef.current;
    if (!target || typeof IntersectionObserver === 'undefined') {
      setShouldLoadPing(true);
      return;
    }

    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      setShouldLoadPing(true);
      observer.disconnect();
    }, { rootMargin: '240px 0px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [shouldLoadPing, id, viewTab]);

  // Load ping tasks and records only when the Ping card is near the viewport.
  useEffect(() => {
    if (!id || !isValidNumericId || authLoading || !shouldLoadPing) return;
    const cacheKey = [id, timeRange, authLoading, isAuthenticated, `刷${pingRefresh}`].join('|');
    const cached = readFreshCache(pingCacheRef.current, cacheKey);
    if (cached) {
      setPingSeries(cached.series);
      setPingStats(cached.stats);
      setPingError(null);
      setPingLoading(false);
      return;
    }
    const controller = new AbortController();
    setPingSeries([]);
    setPingStats({});
    setPingError(null);
    setPingLoading(true);

    fetchPingTaskWindow(id, {
      points: 1440,
      maxTasks: 8,
      hours: timeRange,
      signal: controller.signal,
    })
      .then(({ series, stats }) => {
        if (!controller.signal.aborted) {
          writeCache(pingCacheRef.current, cacheKey, { series, stats });
          setPingSeries(series);
          setPingStats(stats);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setPingError('加载 Ping 数据失败');
          setPingSeries([]);
          setPingStats({});
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setPingLoading(false);
      });

    return () => controller.abort();
  }, [shouldLoadPing, timeRange, id, isValidNumericId, authLoading, isAuthenticated, pingRefresh]);

  const handleTimeRangeChange = (hours: number) => {
    setTimeRange(hours);
    setRecordsLoading(true);
  };

  // 这些派生数据是纯函数且要遍历全部 ping 点，放在提前 return 之前并 memo，
  // 避免 hover/轮询等无关重渲染时反复重算。
  const pingSeriesWithRecords = useMemo(() => getPingSeriesWithRecords(pingSeries), [pingSeries]);
  const visiblePingSeries = useMemo(() => {
    if (selectedPingKeys.length === 0) return pingSeriesWithRecords;
    const selected = new Set(selectedPingKeys);
    return pingSeriesWithRecords.filter((item) => selected.has(item.task.key));
  }, [pingSeriesWithRecords, selectedPingKeys]);
  const pingChartRows = useMemo(() => buildPingChartRows(visiblePingSeries), [visiblePingSeries]);
  const pingYAxis = useMemo(() => buildPingYAxis(getPingYAxisDomain(visiblePingSeries)), [visiblePingSeries]);
  const pingXAxisDomain = useMemo(
    () => getPingTimeDomain(visiblePingSeries, timeRange),
    [visiblePingSeries, timeRange],
  );
  const recordsWithTotals = useMemo(
    () => records.map((record) => ({
      ...record,
      ram_total: record.ram_total > 0 ? record.ram_total : (client?.mem_total || 0),
      disk_total: record.disk_total && record.disk_total > 0 ? record.disk_total : (client?.disk_total || null),
    })),
    [records, client?.mem_total, client?.disk_total],
  );

  // 只有拿不到节点信息时才整页加载；历史数据在图表区自己显示加载态。
  if (clientLoading || (client && client.uuid !== id)) return <Loading />;
  if (error || !client) return <Text color="red" align="center" style={{ padding: 40 }}>{error || '未找到'}</Text>;

  const latestHistory = records.length > 0 ? records[records.length - 1] : null;
  const latest = liveRecord;
  const latestRecordTime = liveRecord ? getNodeLastReportTime(id || '', liveView)
    : latestHistory ? Date.parse(latestHistory.time) : undefined;

  const chartTimeFormatter = (value: unknown) => {
    const dateInput = typeof value === 'string' || typeof value === 'number' || value instanceof Date ? value : '';
    const date = new Date(dateInput);
    if (Number.isNaN(date.getTime())) return '';
    return timeRange !== 4
      ? date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      : date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  };

  const chartData = buildMonitorChartData(recordsWithTotals);
  const chartRenderData = getMonitorChartRenderData(chartData, timeRange * 3600000, recordsRangeEnd);
  const monitorXAxisDomain = [recordsRangeEnd - timeRange * 3600000, recordsRangeEnd] as [number, number];
  const lastPoint = chartData.length > 0 ? chartData[chartData.length - 1] : null;
  const hasDiskData = chartData.some((point) => point.disk !== null);

  const togglePingTask = (taskKey: string) => {
    setSelectedPingKeys((current) => (
      current.includes(taskKey) ? current.filter((key) => key !== taskKey) : [...current, taskKey]
    ));
  };

  // 节点基础信息：按系统 / 资源 / 网络分组横排。
  const infoIpValue = `IPv4 ${formatIpSupport(client.has_ipv4, client.ipv4)} / IPv6 ${formatIpSupport(client.has_ipv6, client.ipv6)}`;
  const normalizedRemark = client.public_remark?.trim();

  const memTotal = resourceTotal(latest?.ram_total, client.mem_total);
  const swapTotal = latest?.swap_total ?? client.swap_total;
  const memUsedText = liveRecord && memTotal ? `${formatMetricBytes(liveRecord.ram)} / ${formatMetricBytes(memTotal)}` : formatMetricBytes(memTotal);
  const swapUsedText = liveRecord && swapTotal ? `${formatMetricBytes(liveRecord.swap)} / ${formatMetricBytes(swapTotal)}` : formatMetricBytes(swapTotal);
  const loadText = liveRecord ? formatLoadTriple(liveRecord.load, liveRecord.load5, liveRecord.load15) : '—';

  // 实时网络 / 累计流量 / 配额进度（口径与首页 NodeCard 一致）。
  const rtIn = metricNumber(liveRecord?.net_in ?? lastPoint?.net_in);
  const rtOut = metricNumber(liveRecord?.net_out ?? lastPoint?.net_out);
  const totalUp = metricNumber(liveRecord?.net_total_up);
  const totalDown = metricNumber(liveRecord?.net_total_down);
  const trafficLimit = client.traffic_limit > 0 ? client.traffic_limit : 0;
  const trafficUsed = (() => {
    if (!trafficLimit || totalUp === null || totalDown === null) return null;
    switch (parseTrafficLimitType(client.traffic_limit_type)) {
      case 'max': return Math.max(totalUp, totalDown);
      case 'min': return Math.min(totalUp, totalDown);
      case 'up': return totalUp;
      case 'down': return totalDown;
      default: return totalUp + totalDown;
    }
  })();
  const trafficFraction = trafficLimit && trafficUsed !== null ? Math.min(1, trafficUsed / trafficLimit) : 0;
  const lastUpdateText = latestRecordTime ? formatLastReport(latestRecordTime) : '—';

  const miniH = isMobile ? 170 : miniChartHeight;
  const pingH = isMobile ? 300 : pingChartHeight;

  const miniXAxis = (
    <XAxis
      dataKey="time"
      type="number"
      domain={monitorXAxisDomain}
      tickFormatter={chartTimeFormatter}
      fontSize={11}
      minTickGap={56}
      tickLine={false}
      axisLine={false}
    />
  );
  const miniGrid = <CartesianGrid strokeDasharray="3 3" opacity={0.22} />;
  const pct = (value: unknown) => `${Number(value).toFixed(1)}%`;
  const pctTick = (value: unknown) => `${Number(value).toFixed(0)}%`;

  const statusLabel = nodeStatus === 'online' ? `在线 · 已运行 ${formatMetricUptime(latest?.uptime)}` : nodeStatus === 'offline' ? '离线' : '确认中';

  return (
    <div className="lp-inst-page">
      <div className="lp-inst-inner">
        <button type="button" className="lp-back" onClick={() => navigate('/')}>
          <ChevronLeft size={14} /> 返回
        </button>

        {/* 概览：名称 + 节点切换 + 状态；下面横排 系统 / 资源 / 网络 三组 */}
        <section className="lp-panel">
          <header className="lp-panel-head">
            <div className="lp-panel-headings">
              <div className="lp-panel-title-row">
                <Flag region={client.region} size={20} />
                <h2 className="lp-panel-title">{client.name}</h2>
                <LpNodeSwitcher groups={groupedClients} activeUuid={id || ''} onlineSet={onlineSet} statusReady={snapshotReady} onSelect={(next) => navigate(`/instance/${next}`)} />
                <span className="lp-pill" data-status={nodeStatus}>
                  <Activity size={12} aria-hidden /> {statusLabel}
                </span>
                {client.group && <span className="lp-pill is-muted">{client.group}</span>}
              </div>
              {nodeStatus === 'offline' && (
                <p className="lp-panel-desc">最后上报 {formatLastReport(latestRecordTime)} · 上报时已运行 {formatMetricUptime(latest?.uptime)}</p>
              )}
            </div>
          </header>

          <div className="lp-info-groups">
            <div className="lp-info-group">
              <div className="lp-info-group-title">系统</div>
              <LpInfoRow label="CPU" value={formatCpuSpec(client.cpu_name, client.cpu_cores)} />
              <LpInfoRow label="架构" value={client.arch || '-'} />
              <LpInfoRow label="虚拟化" value={client.virtualization || '-'} />
              <LpInfoRow label="操作系统" value={client.os || '-'} />
              <LpInfoRow label="内核" value={client.kernel_version || '-'} />
              <LpInfoRow label="GPU" value={client.gpu_name || '-'} />
            </div>

            <div className="lp-info-group">
              <div className="lp-info-group-title">资源</div>
              <LpInfoRow label="内存" value={memUsedText} />
              <LpInfoRow label="交换空间" value={swapTotal ? swapUsedText : '无'} />
              <LpInfoRow label="磁盘" value={formatMetricBytes(resourceTotal(latest?.disk_total, client.disk_total))} />
              <LpInfoRow label="负载" value={loadText} />
              <LpInfoRow label="运行时长" value={formatMetricUptime(latest?.uptime)} />
              <LpInfoRow label="Agent" value={client.version || '-'} />
            </div>

            <div className="lp-info-group">
              <div className="lp-info-group-title">网络</div>
              <LpInfoRow label="实时网络" value={rtIn === null && rtOut === null ? '—' : `↓ ${formatMetricSpeed(rtIn)} · ↑ ${formatMetricSpeed(rtOut)}`} />
              <LpInfoRow label="最近更新" value={lastUpdateText} />
              <LpInfoRow label="IP 支持" value={infoIpValue} />
              <LpInfoRow label="地区" value={client.region || '-'} />
              {normalizedRemark && <LpInfoRow label="备注" value={normalizedRemark} />}
              <div className="lp-info-item is-stack">
                <span className="lp-info-label">累计流量</span>
                <span className="lp-info-value">
                  {totalUp === null || totalDown === null ? '—' : `↑ ${formatMetricBytes(totalUp)} · ↓ ${formatMetricBytes(totalDown)}`}
                </span>
                {trafficLimit > 0 && (
                  <>
                    <div className="lp-progress" aria-hidden><span style={{ width: `${trafficFraction * 100}%` }} /></div>
                    <span className="lp-info-note">
                      {trafficUsed === null ? '—' : formatMetricBytes(trafficUsed)} / {formatTrafficLimitLabel(client.traffic_limit, client.traffic_limit_type)}
                    </span>
                  </>
                )}
              </div>
            </div>
          </div>
        </section>

        {/* 负载 | Ping 切换 + 时间档位 */}
        <div className="lp-controls">
          <div className="lp-seg" role="group" aria-label="图表类型">
          <button type="button" data-active={viewTab === 'load'} aria-pressed={viewTab === 'load'} onClick={() => setViewTab('load')}>负载</button>
          <button type="button" data-active={viewTab === 'ping'} aria-pressed={viewTab === 'ping'} onClick={() => setViewTab('ping')}>Ping</button>
          </div>
          <div className="lp-seg is-scroll" role="group" aria-label="时间范围">
            {historyRanges.map((range) => (
              <button key={range.hours} type="button" data-active={activeRange.hours === range.hours} aria-pressed={activeRange.hours === range.hours} onClick={() => handleTimeRangeChange(range.hours)}>
                {range.label}
              </button>
            ))}
          </div>
        </div>

        {viewTab === 'load' ? (
          <section className="lp-panel lp-chart-panel">
            <header className="lp-panel-head is-center">
              <h2 className="lp-panel-title">负载图表</h2>
              <div className="lp-head-meta">
                <span className="lp-meta-chip">覆盖 <strong>{activeRange.label}</strong></span>
                <span className="lp-meta-chip">采样 <strong>{recordsLoading ? '…' : records.length}</strong> 个点</span>
                <button type="button" className="lp-tool-btn" onClick={() => setRecordsRefresh((v) => v + 1)} disabled={recordsLoading} aria-busy={recordsLoading}>
                  <RefreshCw size={14} aria-hidden /> {recordsLoading ? '刷新中' : '刷新'}
                </button>
              </div>
            </header>

            {recordsError && <Flex align="center" gap="2" mb="3"><Text color="red" role="alert">{recordsError}</Text><Button size="1" variant="soft" onClick={() => setRecordsRefresh((v) => v + 1)}>重试</Button></Flex>}

            <div className="lp-chart-grid" data-count={6}>
              <LpMetricCard loading={recordsLoading} height={miniH} icon={<Cpu size={14} />} accent="var(--lp-cpu)" title="CPU" value={lastPoint ? pct(lastPoint.cpu) : '—'} sub="使用率">
                <LpAreaChart id="cpu" data={chartRenderData} height={miniH} margin={miniChartMargin} grid={miniGrid} xAxis={miniXAxis}
                  yProps={{ ...lpYAxis, domain: [0, 100], tickFormatter: pctTick }} labelFormatter={chartTimeFormatter}
                  series={[{ key: 'cpu', name: 'CPU', color: 'var(--lp-cpu)', maxKey: 'cpu_max', format: pct }]} />
              </LpMetricCard>

              <LpMetricCard loading={recordsLoading} height={miniH} icon={<MemoryStick size={14} />} accent="var(--lp-mem)" title="内存" value={lastPoint ? pct(lastPoint.ram) : '—'} sub={liveRecord && memTotal ? memUsedText : undefined}>
                <LpAreaChart id="mem" data={chartRenderData} height={miniH} margin={miniChartMargin} grid={miniGrid} xAxis={miniXAxis}
                  yProps={{ ...lpYAxis, domain: [0, 100], tickFormatter: pctTick }} labelFormatter={chartTimeFormatter}
                  series={[{ key: 'ram', name: '内存', color: 'var(--lp-mem)', format: pct }]} />
              </LpMetricCard>

              <LpMetricCard loading={recordsLoading} height={miniH}
                icon={<HardDrive size={14} />} accent="var(--lp-disk)" title="磁盘"
                value={lastPoint?.disk !== null && lastPoint?.disk !== undefined ? pct(lastPoint.disk) : '—'}
                sub="已用空间"
              >
                {!recordsLoading && !recordsError && !hasDiskData ? (
                  <Flex align="center" justify="center" style={{ height: miniH }}><Text role="status" color="gray">磁盘使用量数据不可用</Text></Flex>
                ) : (
                  <LpAreaChart id="disk" data={chartRenderData} height={miniH} margin={miniChartMargin} grid={miniGrid} xAxis={miniXAxis}
                    yProps={{ ...lpYAxis, domain: [0, 100], tickFormatter: pctTick }} labelFormatter={chartTimeFormatter}
                    series={[{ key: 'disk', name: '磁盘', color: 'var(--lp-disk)', dots: true, format: pct }]} />
                )}
              </LpMetricCard>

              <LpMetricCard loading={recordsLoading} height={miniH} icon={<Network size={14} />} accent="var(--lp-net)" title="网络"
                value={lastPoint ? `↓ ${formatSpeed(lastPoint.net_in)} · ↑ ${formatSpeed(lastPoint.net_out)}` : '—'}
                sub="实时速率">
                <LpAreaChart id="net" data={chartRenderData} height={miniH} margin={miniChartMargin} grid={miniGrid} xAxis={miniXAxis}
                  yProps={{ ...lpYAxisWide, tickFormatter: (value: unknown) => formatSpeed(Number(value)) }} labelFormatter={chartTimeFormatter}
                  series={[
                    { key: 'net_in', name: '下载', color: 'var(--lp-net)', format: (v) => formatSpeed(Number(v)) },
                    { key: 'net_out', name: '上传', color: 'var(--lp-net-up)', format: (v) => formatSpeed(Number(v)) },
                  ]} />
              </LpMetricCard>

              <LpMetricCard loading={recordsLoading} height={miniH} icon={<Cable size={14} />} accent="var(--lp-conn)" title="连接数"
                value={lastPoint ? `TCP ${Number(lastPoint.connections).toFixed(0)} / UDP ${Number(lastPoint.connections_udp).toFixed(0)}` : '—'} sub="连接">
                <LpAreaChart id="conn" data={chartRenderData} height={miniH} margin={miniChartMargin} grid={miniGrid} xAxis={miniXAxis}
                  yProps={{ ...lpYAxis, domain: ['auto', 'auto'], allowDecimals: false }} labelFormatter={chartTimeFormatter}
                  series={[
                    { key: 'connections', name: 'TCP', color: 'var(--lp-conn)', format: (v) => Number(v).toFixed(0) },
                    { key: 'connections_udp', name: 'UDP', color: 'var(--lp-conn-udp)', format: (v) => Number(v).toFixed(0) },
                  ]} />
              </LpMetricCard>

              <LpMetricCard loading={recordsLoading} height={miniH} icon={<Activity size={14} />} accent="var(--lp-proc)" title="进程"
                value={lastPoint ? Number(lastPoint.process_count).toFixed(0) : '—'} sub={loadText !== '—' ? `负载 ${loadText}` : undefined}>
                <LpAreaChart id="proc" data={chartRenderData} height={miniH} margin={miniChartMargin} grid={miniGrid} xAxis={miniXAxis}
                  yProps={{ ...lpYAxis, domain: ['auto', 'auto'], allowDecimals: false }} labelFormatter={chartTimeFormatter}
                  series={[{ key: 'process_count', name: '进程数', color: 'var(--lp-proc)', format: (v) => Number(v).toFixed(0) }]} />
              </LpMetricCard>

            </div>
          </section>
        ) : (
          <div ref={pingSectionRef}>
            <section className="lp-panel lp-chart-panel lp-ping-panel">
              <header className="lp-panel-head is-center">
                <div className="lp-panel-headings">
                  <h2 className="lp-panel-title">Ping 图表</h2>
                  <p className="lp-panel-desc">
                    覆盖 {activeRange.label}
                    {pingSeries.length > 0 && ` · ${pingSeriesWithRecords.length} / ${pingSeries.length} 个任务有记录`}
                    {timeRange > 12 && ' · 每点取该时段中位数'}
                  </p>
                </div>
                <div className="lp-head-meta">
                  <LpSwitch label="断点连线" title="关闭：缺口直接断开，如实显示哪里没有数据；开启：缺口一律用实线连成完整曲线（更好看，但看不出掉线中断）" active={pingConnectGaps} onToggle={() => setPingConnectGaps((v) => !v)} />
                  {selectedPingKeys.length > 0 && (
                    <button type="button" className="lp-tool-btn" onClick={() => setSelectedPingKeys([])}>
                      <Eye size={14} aria-hidden /> 显示全部
                    </button>
                  )}
                  <button type="button" className="lp-tool-btn" onClick={() => setPingRefresh((v) => v + 1)} disabled={pingLoading} aria-busy={pingLoading}>
                    <RefreshCw size={14} aria-hidden /> {pingLoading ? '刷新中' : '刷新'}
                  </button>
                </div>
              </header>

              {pingLoading || !shouldLoadPing ? (
                <LpChartLoading height={pingH + 52} />
              ) : pingError ? (
                <p className="lp-empty" role="alert">{pingError}</p>
              ) : pingSeries.length === 0 ? (
                <p className="lp-empty">暂无 Ping 任务</p>
              ) : pingSeriesWithRecords.length === 0 ? (
                <p className="lp-empty">暂无该节点的 Ping 记录</p>
              ) : (
                <>
                  <div className="lp-ping-tasks" data-filtered={selectedPingKeys.length > 0}>
                    {pingSeriesWithRecords.map((item) => {
                      const selected = selectedPingKeys.includes(item.task.key);
                      const filtered = selectedPingKeys.length > 0;
                      const stats = getPingTaskSummary(item.records, pingStats[String(item.task.id)]);
                      return (
                        <button
                          key={item.task.key}
                          type="button"
                          className="lp-ping-task"
                          data-selected={selected}
                          data-dim={filtered && !selected}
                          aria-pressed={selected}
                          onClick={() => togglePingTask(item.task.key)}
                          style={{ borderColor: !filtered || selected ? item.task.color : undefined }}
                          title={`${item.task.type} ${item.task.target}\n点击只显示这一条，可多选`}
                        >
                          <span className="lp-pt-head">
                            <span className="lp-pt-dot" style={{ background: item.task.color }} aria-hidden />
                            <span className="lp-pt-name" style={{ color: item.task.color }}>{item.task.label}</span>
                            <span className="lp-pt-primary" style={{ color: latencyHeatColor(stats.latest) }}>
                              {stats.latest === null ? '—' : `${stats.latest.toFixed(1)} ms`}
                            </span>
                          </span>
                          <span className="lp-pt-stats">
                            <span>均值 {stats.avg !== null ? `${stats.avg.toFixed(1)} ms` : '—'}</span>
                            <span>最小 {stats.min !== null ? `${Math.round(stats.min)} ms` : '—'}</span>
                            <span>最大 {stats.max !== null ? `${Math.round(stats.max)} ms` : '—'}</span>
                            <span style={{ color: lossHeatColor(stats.loss) }}>丢包 {formatPingLossRate(stats.loss)}</span>
                          </span>
                          <span className="lp-pt-meta">
                            <span>P50 {stats.p50 === null ? '-' : formatPingMsDetail(stats.p50)}</span>
                            <span>P75 {stats.p75 === null ? '-' : formatPingMsDetail(stats.p75)}</span>
                            <span title="延迟标准差：越小说明越稳定">抖动 {stats.jitter === null ? '-' : formatPingMsDetail(stats.jitter)}</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  <div className="lp-ping-chart">
                    <ResponsiveContainer width="100%" height={pingH}>
                      <ComposedChart data={pingChartRows} margin={pingChartMargin}>
                        <CartesianGrid strokeDasharray="3 3" opacity={0.22} />
                        <XAxis
                          dataKey="time"
                          type="number"
                          domain={pingXAxisDomain}
                          tickFormatter={chartTimeFormatter}
                          fontSize={11}
                          minTickGap={48}
                          tickLine={false}
                          axisLine={false}
                        />
                        <YAxis
                          {...lpYAxisBase}
                          width={56}
                          domain={pingYAxis.domain}
                          ticks={pingYAxis.ticks}
                          interval={0}
                          allowDecimals={false}
                          tick={<PingYAxisTick />}
                        />
                        <Tooltip
                          {...chartTooltipProps}
                          labelFormatter={chartTimeFormatter}
                          itemSorter={(item) => Number(item.value ?? 0)}
                          formatter={(value, name) => [formatPingMsDetail(Number(value)), name]}
                        />
                        {visiblePingSeries.map((item) => {
                          const { key, color, label } = item.task;
                          return (
                            <Line
                              key={key}
                              type="monotone"
                              dataKey={key}
                              name={label}
                              stroke={color}
                              strokeWidth={2}
                              dot={false}
                              activeDot={{ r: 3.5, fill: color, stroke: 'var(--lp-surface)', strokeWidth: 1 }}
                              // 缺口直接断开，如实显示没有数据；勾选「断点连线」后跨过所有空缺。
                              connectNulls={pingConnectGaps}
                              isAnimationActive={false}
                            />
                          );
                        })}
                      </ComposedChart>
                    </ResponsiveContainer>
                  </div>
                </>
              )}
            </section>
          </div>
        )}
      </div>
    </div>
  );
}

function LpInfoRow({ label, value }: { label: string; value: React.ReactNode }) {
  const title = typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
  return (
    <div className="lp-info-item">
      <span className="lp-info-label">{label}</span>
      <span className="lp-info-value" title={title}>{value || '-'}</span>
    </div>
  );
}

function LpSwitch({ label, title, active, disabled, onToggle }: { label: string; title?: string; active: boolean; disabled?: boolean; onToggle: () => void }) {
  return (
    <button type="button" className="lp-tool-btn lp-switch" data-active={active && !disabled} aria-pressed={active} disabled={disabled} title={title} onClick={onToggle}>
      <span>{label}</span>
      <span className="lp-switch-track" aria-hidden><span className="lp-switch-thumb" /></span>
      <span className="lp-switch-state">{active ? '开启' : '关闭'}</span>
    </button>
  );
}

function LpChartLoading({ height, text = '加载中…' }: { height: number; text?: string }) {
  return (
    <div className="lp-chart-loading" style={{ height }} role="status" aria-busy="true">
      <span className="lp-spinner" aria-hidden />
      <span>{text}</span>
    </div>
  );
}

function LpMetricCard({ icon, accent, title, value, sub, note, loading, height, children }: {
  icon: React.ReactNode; accent: string; title: string; value: string; sub?: string; note?: string;
  /** 只让图表区显示加载态，标题和数值保持不动 */
  loading?: boolean; height?: number; children: React.ReactNode;
}) {
  return (
    <section className="lp-mc" aria-label={title} style={{ ['--lp-accent' as string]: accent }}>
      <header className="lp-mc-head">
        <span className="lp-mc-title">{icon}{title}</span>
        <span className="lp-mc-values">
          <span className="lp-mc-value" title={value}>{value}</span>
          {sub && <span className="lp-mc-sub" title={sub}>{sub}</span>}
        </span>
      </header>
      {note && <p className="lp-mc-note">{note}</p>}
      <div className="lp-mc-body">{loading ? <LpChartLoading height={height ?? 200} /> : children}</div>
    </section>
  );
}

type LpSeriesSpec = {
  key: string;
  name: string;
  color: string;
  /** Monitor 响应提供的桶内 CPU 峰值。 */
  maxKey?: string;
  dots?: boolean;
  fill?: boolean;
  format: (value: unknown) => string;
};

function LpAreaChart({ id, data, height, margin, grid, xAxis, yProps, labelFormatter, series }: {
  id: string;
  data: object[];
  height: number;
  margin: { top: number; right: number; bottom: number; left: number };
  grid: React.ReactElement;
  xAxis: React.ReactElement;
  yProps: React.ComponentProps<typeof YAxis>;
  labelFormatter: (value: unknown) => string;
  series: LpSeriesSpec[];
}) {
  const byName = new Map(series.map((item) => [item.name, item]));
  return (
    <ResponsiveContainer width="100%" height={height}>
      <ComposedChart data={data} margin={margin}>
        <defs>
          {series.map((item) => (
            <linearGradient key={item.key} id={`lp-fill-${id}-${item.key}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" style={{ stopColor: item.color, stopOpacity: 0.34 }} />
              <stop offset="100%" style={{ stopColor: item.color, stopOpacity: 0.02 }} />
            </linearGradient>
          ))}
        </defs>
        {grid}
        {xAxis}
        <YAxis {...yProps} />
        <Tooltip
          {...chartTooltipProps}
          labelFormatter={labelFormatter}
          formatter={(value: number, name) => [byName.get(String(name))?.format(value) ?? String(value), name]}
        />
        {series.filter((item) => item.maxKey).map((item) => (
          <Line key={`${item.key}-max`} type="monotone" dataKey={item.maxKey} stroke={item.color} strokeOpacity={0.28} dot={false} strokeWidth={1} isAnimationActive={false} legendType="none" tooltipType="none" />
        ))}
        {series.map((item) => (
          <Area
            key={item.key}
            type="monotone"
            dataKey={item.key}
            name={item.name}
            stroke={item.color}
            strokeWidth={1.8}
            fill={item.fill === false ? 'none' : `url(#lp-fill-${id}-${item.key})`}
            dot={item.dots ? { r: 2 } : false}
            activeDot={{ r: 3.5 }}
            connectNulls={false}
            isAnimationActive={false}
          />
        ))}
      </ComposedChart>
    </ResponsiveContainer>
  );
}

function LpNodeSwitcher({ groups, activeUuid, onlineSet, statusReady, onSelect }: {
  groups: Array<{ group: string; nodes: ClientInfo[] }>;
  activeUuid: string;
  onlineSet: Set<string>;
  statusReady: boolean;
  onSelect: (uuid: string) => void;
}) {
  if (groups.length === 0) return null;
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger>
        <button type="button" className="lp-switch-trigger" aria-label="切换节点" title="切换节点">
          <ChevronDown size={14} aria-hidden />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Content size="1" align="start" className="lp-switch-menu">
        {groups.map((group) => (
          <div key={group.group}>
            <DropdownMenu.Label>{group.group} ({group.nodes.length})</DropdownMenu.Label>
            {group.nodes.map((node) => {
              const online = onlineSet.has(node.uuid);
              return (
                <DropdownMenu.Item key={node.uuid} onSelect={() => onSelect(node.uuid)}>
                  <span className={`lp-switch-dot${online ? ' is-online' : statusReady ? ' is-offline' : ''}`} aria-hidden />
                  <Flag region={node.region} size={14} />
                  <span className="lp-switch-name">{node.name}</span>
                  {node.uuid === activeUuid && <Check size={13} aria-hidden />}
                </DropdownMenu.Item>
              );
            })}
          </div>
        ))}
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  );
}
