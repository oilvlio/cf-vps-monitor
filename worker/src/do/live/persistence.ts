import * as db from '../../db/queries';
import {
  buildAdminSettings,
  isRecordPersistenceEnabled as normalizeRecordPersistenceEnabled,
  PING_RAW_RETENTION_DEFAULT_HOURS,
  PING_RAW_RETENTION_MAX_HOURS,
  RAW_RETENTION_MIN_HOURS,
} from '../../settings/schema';
import { bestEffortRecordHealthEvent, errorDetail, type StoredHealthComponent } from '../../utils/observability';
import { normalizeMonitorReport, toMonitorRecord } from '../../utils/monitor-report';
import { validatePingResults } from '../../utils/ping-result';
import { isRecordPersistDue } from '../../utils/record-persist';
import {
  collectTrafficSamples,
  estimateTrafficDelta,
  localDateKey,
  nextTrafficBase,
  normalizeResetDay,
  parseTrafficSample,
  selectDueSamples,
  TRAFFIC_APPLY_MIN_GAP_MS,
  trafficPeriodStart,
  type TrafficSample,
} from '../../utils/traffic-samples';
import {
  ReportLifecycle,
  JsonObject,
  isObjectPayload,
  reportTimestamp,
} from './shared';

interface PendingClientPersist {
  client: string;
  records: db.MonitorRecord[];
  recordTimesMs: number[];
  pingRounds: db.PersistClientReportPingRound[];
  trafficSamples: db.TrafficSamplePayload[];
  trafficFrom: string | null;
  trafficTo: string | null;
}
const RECORD_PERSIST_INTERVAL_MS = 120_000;
const MIN_RECORD_PERSIST_INTERVAL_MS = 60_000;
const MAX_RECORD_PERSIST_INTERVAL_MS = 3_600_000;
const RECORD_SETTING_CACHE_MS = 10 * 60_000;

// 批量落库失败后的指数退避，避免数据库故障时持续打满连接。
const RECORD_PERSIST_BACKOFF_BASE_MS = 5_000;
const RECORD_PERSIST_BACKOFF_MAX_MS = 5 * 60_000;

// DO 在内存中缓存多节点待落库数据，按窗口合并为单次批量 RPC，失败时在有上限的内存队列中退避重试。
const PERSIST_BATCH_COALESCE_MS = 10_000;
const PERSIST_BATCH_MAX_CLIENTS = 50;
const PERSIST_BATCH_MAX_RECORDS_PER_CLIENT = 60;
const PERSIST_BATCH_MAX_PING_ROUNDS_PER_CLIENT = 120;
const PERSIST_BATCH_MAX_TRAFFIC_SAMPLES_PER_CLIENT = 200;

// 按用户配置的原始 Ping 保留期留一整天安全余量，避免接收超出保留边界的迟到样本。
const DEFAULT_PING_OBSERVED_MAX_AGE_MS = (PING_RAW_RETENTION_DEFAULT_HOURS - 24) * 60 * 60 * 1000;

interface PingPersistenceResult {
  taskId: number;
  value: number;
  intervalSec?: number;
  /** Agent 记录的探测开始时间。 */
  observedAtMs: number;
}

interface PendingTrafficWrite {
  samples: TrafficSample[];
  periodStart: string;
  dateKey: string;
}

export interface PersistenceDeps {
  storage: DurableObjectStorage;
  getQueryDatabase(): db.QueryDatabase | null;
  runBackground(component: StoredHealthComponent, promise: Promise<unknown>): void;
  assertReportCurrent(lifecycle: ReportLifecycle): void;
  removalVersion(clientId: string): number;
  getPingTasks(now: number): Promise<db.PingTask[]>;
  /** 读取设置后会回调 applyStoredSettings。 */
  refreshDoSettings(now: number, forceRefresh: boolean): Promise<void>;
  scheduleExpiryAlarm(now: number): Promise<void>;
  trafficResetDayFor(clientId: string): Promise<number | undefined>;
}

/** 批量落库与流量合计。两者共用待写队列和流量状态，所以放在同一个模块。 */
export class PersistenceBuffer {
  private recordPersistenceEnabled: boolean = true;
  recordPersistIntervalMs: number = RECORD_PERSIST_INTERVAL_MS;
  private pingObservedMaxAgeMs: number = DEFAULT_PING_OBSERVED_MAX_AGE_MS;
  private recordPersistenceCheckedAt: number = 0;
  private recordLastPersistAt: Map<string, number> = new Map();
  private recordPersistAllLoaded = false;
  private pendingPersist = new Map<string, PendingClientPersist>();
  private recordQueuedAt = new Map<string, number>();
  private pendingPersistNextFlushAt = 0;
  private batchPersistFailures = 0;
  private persistBatchFlushInFlight: Promise<void> | null = null;
  // 流量统计：每个节点最近一次由数据库返回的当前周期合计（用来覆盖 report 的 net_total_*），
  // 以及对数据库故障告警的节流时间戳。仅内存：DO 重启后第一份 report 会立刻重新取一次。
  private trafficTotals = new Map<string, {
    up: number;
    down: number;
    /** 这份合计对应的周期起始日；null 表示还没有从数据库取到过。 */
    periodStart: string | null;
    /** 最近一次成功交给数据库的样本时间（毫秒）。 */
    lastAppliedTs?: number;
    /** 与 up/down 同时更新的基线样本：up/down 对应「数据库已记到这个样本为止」的合计。 */
    base?: TrafficSample;
    inFlight: boolean;
  }>();
  private trafficErrorAt = new Map<string, number>();

  constructor(private deps: PersistenceDeps) {}

  /** 全局策略里的空闲上报间隔变化时，同步历史记录的落库间隔。 */
  applyIdleInterval(idleIntervalSec: number): void {
    this.recordPersistIntervalMs = Math.min(
      Math.max(idleIntervalSec * 1000, MIN_RECORD_PERSIST_INTERVAL_MS),
      MAX_RECORD_PERSIST_INTERVAL_MS,
    );
  }

  isSettingsFresh(now: number): boolean {
    return now - this.recordPersistenceCheckedAt < RECORD_SETTING_CACHE_MS;
  }

  /** 下一次批量落库的时间；没有待写数据时返回 0。 */
  nextFlushAt(): number {
    return this.pendingPersist.size > 0 ? this.pendingPersistNextFlushAt : 0;
  }

  isFlushDue(now: number): boolean {
    return this.pendingPersist.size > 0 && (this.pendingPersistNextFlushAt === 0 || now >= this.pendingPersistNextFlushAt);
  }

  /** 节点被删除时丢弃它的内存状态。之后需调用 saveLastPersistedAt 落盘。 */
  forget(clientId: string): void {
    this.trafficTotals.delete(clientId);
    this.trafficErrorAt.delete(clientId);
    this.recordLastPersistAt.delete(clientId);
    this.recordQueuedAt.delete(clientId);
    this.pendingPersist.delete(clientId);
  }

  async saveLastPersistedAt(): Promise<void> {
    if (this.recordPersistAllLoaded) {
      await this.deps.storage.put('record:persist:all', Object.fromEntries(this.recordLastPersistAt));
    }
  }

  // 流量统计：Agent 只上报各网卡的累计读数（traffic_sample），不保存任何本地状态。
  // 这里按落库批次节奏（跟随 report.idleIntervalSec）把样本交给主库 D1，由它换算增量、累加到 Agent 本地日期的日桶，
  // 并返回当前计费周期 [重置日, 今天] 的合计；用这个合计覆盖 report 的 net_total_up/down，
  // 下游（实时推送、records 落库、公开接口）看到的就是合成好的月度流量。
  //   * 两次落库之间，合计 = 数据库上次返回的合计 + 本份样本相对上次落库样本的增量（只在内存里估算，规则与 SQL 一致），
  //     所以月度总量随每份 report 刷新；写库节奏不变；
  //   * 落库失败只丢这一次样本（读数是累计的，下一次差值会把空档补上），report 本身照常接收。
  async applyTraffic(
    clientId: string,
    reports: JsonObject[],
    nowMs: number,
    deferBackgroundWrite = false,
  ): Promise<{ reports: JsonObject[]; periodStart: string | null; pendingTraffic?: PendingTrafficWrite }> {
    const database = this.deps.getQueryDatabase();

    const samples = database ? collectTrafficSamples(reports, report => reportTimestamp(report, nowMs)) : [];
    let state = this.trafficTotals.get(clientId);
    let pendingTraffic: PendingTrafficWrite | undefined;
    if (database && samples.length > 0) {
      const latest = samples[samples.length - 1];
      const resetDay = normalizeResetDay(await this.deps.trafficResetDayFor(clientId));
      const dateKey = localDateKey(latest.ts, latest.utc_offset);
      const periodStart = trafficPeriodStart(resetDay, dateKey);
      if (!state) {
        state = { up: 0, down: 0, periodStart: null, inFlight: false };
        this.trafficTotals.set(clientId, state);
      }
      const current = state;
      const bufferedTrafficTs = this.maxBufferedTrafficTs(clientId);
      const lastKnownTs = bufferedTrafficTs !== undefined && (current.lastAppliedTs === undefined || bufferedTrafficTs > current.lastAppliedTs)
        ? bufferedTrafficTs
        : current.lastAppliedTs;
      const due = selectDueSamples(samples, lastKnownTs, TRAFFIC_APPLY_MIN_GAP_MS);
      // 重置日被修改 / 跨过周期边界：即使没有到期的样本也要立刻刷新合计（空样本只读不写）。
      const periodChanged = current.periodStart !== periodStart;
      if (!current.inFlight && (due.length > 0 || periodChanged)) {
        if (deferBackgroundWrite) {
          // 冷启动 / 跨周期时内存里没有合计：先做一次只读查询（空样本不写库），
          // 避免这份 report 以 0 推给页面。写库仍走下面的合并批次。
          if (periodChanged) {
            try {
              const totals = await db.applyTrafficSamples(database, clientId, [], periodStart, dateKey);
              current.up = totals.up;
              current.down = totals.down;
              current.periodStart = periodStart;
              current.base = undefined;
            } catch (error) {
              this.noteTrafficError(database, clientId, error);
            }
          }
          const alreadyQueuedPeriod = this.pendingPersist.get(clientId)?.trafficFrom === periodStart;
          if (due.length > 0 || !alreadyQueuedPeriod) {
            pendingTraffic = { samples: due, periodStart, dateKey };
          }
        } else {
          current.inFlight = true;
          const task = db.applyTrafficSamples(database, clientId, due, periodStart, dateKey)
            .then(totals => {
              current.up = totals.up;
              current.down = totals.down;
              current.periodStart = periodStart;
              if (due.length > 0) {
                current.lastAppliedTs = due[due.length - 1].ts;
                current.base = nextTrafficBase(current.base, due[due.length - 1]);
              }
            })
            .catch(error => this.noteTrafficError(database, clientId, error))
            .finally(() => { current.inFlight = false; });
          // 还没有可用合计（首次 / 周期变了）时等结果，让这份 report 就带上正确的数字；否则放到后台，不拖慢上报。
          if (periodChanged) await task;
          else this.deps.runBackground('do_record_persistence', task);
        }
      }
    }

    const totals = this.trafficTotals.get(clientId);
    const prepared = reports.map(report => {
      const {
        traffic_sample: sample,
        traffic_period_start: _untrustedPeriodStart,
        ...rest
      } = report;
      if (sample !== undefined && totals && totals.periodStart !== null) {
        // 落库仍是约 2 分钟一次，但展示不必跟着停：合计 = 数据库已记的合计 + 本份样本相对基线的未入库增量。
        // 这样流量少、实时网速在动时，累计流量也随每份 report 一起走；落库后由数据库的精确值接管。
        const pending = this.pendingTraffic(totals, sample, report, nowMs);
        return {
          ...rest,
          net_total_up: totals.up + pending.up,
          net_total_down: totals.down + pending.down,
          traffic_period_start: totals.periodStart,
        };
      }
      return rest;
    });
    // Only the report whose totals we synthesized may carry their period label.
    const finalPeriod = prepared[prepared.length - 1]?.traffic_period_start;
    return {
      reports: prepared,
      periodStart: typeof finalPeriod === 'string' ? finalPeriod : null,
      pendingTraffic,
    };
  }

  private pendingTraffic(
    totals: { periodStart: string | null; base?: TrafficSample },
    rawSample: unknown,
    report: JsonObject,
    nowMs: number,
  ): { up: number; down: number } {
    const base = totals.base;
    if (!base || totals.periodStart === null) return { up: 0, down: 0 };
    // 基线还停在上一个计费周期（刚跨周期、只读刷新过）：此时的差值有一部分属于旧周期，不能加进新周期的合计。
    if (localDateKey(base.ts, base.utc_offset) < totals.periodStart) return { up: 0, down: 0 };
    const sample = parseTrafficSample(rawSample, reportTimestamp(report, nowMs));
    return sample ? estimateTrafficDelta(base, sample) : { up: 0, down: 0 };
  }

  private noteTrafficError(database: db.QueryDatabase, clientId: string, error: unknown): void {
    const key = clientId;
    const now = Date.now();
    if (now - (this.trafficErrorAt.get(key) ?? 0) < 10 * 60_000) return;
    this.trafficErrorAt.set(key, now);
    this.deps.runBackground('do_record_persistence', bestEffortRecordHealthEvent(
      database,
      'do_record_persistence',
      'error',
      `traffic apply failed for ${clientId}: ${errorDetail(error)}`,
      { auditAction: 'traffic_error' },
    ));
  }

  private maxBufferedTrafficTs(clientId: string): number | undefined {
    const entry = this.pendingPersist.get(clientId);
    if (!entry || entry.trafficSamples.length === 0) return undefined;
    return entry.trafficSamples[entry.trafficSamples.length - 1].ts;
  }

  private async ensureRecordPersistMapLoaded(): Promise<void> {
    if (this.recordPersistAllLoaded) return;
    const stored = await this.deps.storage.get<Record<string, number>>('record:persist:all');
    if (stored && typeof stored === 'object') {
      for (const [id, ts] of Object.entries(stored)) {
        if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
          this.recordLastPersistAt.set(id, ts);
        }
      }
    }
    this.recordPersistAllLoaded = true;
  }

  private async lastPersistedAt(clientId: string): Promise<number> {
    await this.ensureRecordPersistMapLoaded();
    const lastPersist = this.recordLastPersistAt.get(clientId) ?? 0;
    return Math.max(lastPersist, this.recordQueuedAt.get(clientId) || 0);
  }

  private async markPersistSuccessBatch(updates: Array<[string, number]>): Promise<void> {
    await this.ensureRecordPersistMapLoaded();
    let changed = false;
    for (const [clientId, now] of updates) {
      const previous = this.recordLastPersistAt.get(clientId) || 0;
      if (now <= previous) continue;
      this.recordLastPersistAt.set(clientId, now);
      if ((this.recordQueuedAt.get(clientId) || 0) <= now) {
        this.recordQueuedAt.delete(clientId);
      }
      changed = true;
    }
    if (changed) {
      await this.deps.storage.put('record:persist:all', Object.fromEntries(this.recordLastPersistAt));
    }
  }

  applyStoredSettings(rawSettings: Record<string, string>, checkedAt: number): void {
    const settings = buildAdminSettings(rawSettings);
    this.recordPersistenceEnabled = normalizeRecordPersistenceEnabled(settings);
    const pingRetentionHours = Number(settings.ping_record_preserve_time);
    const boundedPingRetentionHours = Number.isFinite(pingRetentionHours)
      ? Math.min(Math.max(Math.floor(pingRetentionHours), RAW_RETENTION_MIN_HOURS), PING_RAW_RETENTION_MAX_HOURS)
      : PING_RAW_RETENTION_DEFAULT_HOURS;
    this.pingObservedMaxAgeMs = (boundedPingRetentionHours - 24) * 60 * 60 * 1000;
    this.recordPersistenceCheckedAt = checkedAt;
  }

  private async isRecordPersistenceEnabled(now: number, forceRefresh = false): Promise<boolean> {
    const database = this.deps.getQueryDatabase();
    if (!database) return false;
    if (!forceRefresh && now - this.recordPersistenceCheckedAt < RECORD_SETTING_CACHE_MS) {
      return this.recordPersistenceEnabled;
    }

    try {
      await this.deps.refreshDoSettings(now, forceRefresh);
    } catch (error) {
      console.error('[live-data] record settings lookup failed:', errorDetail(error));
      await bestEffortRecordHealthEvent(
        database,
        'do_record_persistence',
        'error',
        `record persistence settings lookup failed: ${errorDetail(error)}`,
        { auditAction: 'do_record_persistence_error' },
      );
      this.recordPersistenceCheckedAt = now;
    }

    return this.recordPersistenceEnabled;
  }

  private mergePingRounds(
    existing: db.PersistClientReportPingRound[],
    incoming: db.PersistClientReportPingRound[],
  ): db.PersistClientReportPingRound[] {
    if (incoming.length === 0) return existing;
    const byTime = new Map<string, Map<number, db.PingSnapshotInput>>();
    for (const round of existing) {
      let byTask = byTime.get(round.time);
      if (!byTask) {
        byTask = new Map();
        byTime.set(round.time, byTask);
      }
      for (const item of round.results) {
        byTask.set(item.taskId, item);
      }
    }
    for (const round of incoming) {
      let byTask = byTime.get(round.time);
      if (!byTask) {
        byTask = new Map();
        byTime.set(round.time, byTask);
      }
      for (const item of round.results) {
        byTask.set(item.taskId, item);
      }
    }
    const merged: db.PersistClientReportPingRound[] = [];
    for (const [time, byTask] of byTime) {
      merged.push({ time, results: [...byTask.values()] });
    }
    merged.sort((a, b) => a.time.localeCompare(b.time));
    return merged.length > PERSIST_BATCH_MAX_PING_ROUNDS_PER_CLIENT
      ? merged.slice(-PERSIST_BATCH_MAX_PING_ROUNDS_PER_CLIENT)
      : merged;
  }

  private mergeTrafficSamples(
    existing: db.TrafficSamplePayload[],
    incoming: db.TrafficSamplePayload[],
  ): db.TrafficSamplePayload[] {
    if (incoming.length === 0) return existing;
    const byTs = new Map<number, db.TrafficSamplePayload>();
    for (const sample of existing) byTs.set(sample.ts, sample);
    for (const sample of incoming) byTs.set(sample.ts, sample);
    const merged = [...byTs.values()].sort((a, b) => a.ts - b.ts);
    return merged.length > PERSIST_BATCH_MAX_TRAFFIC_SAMPLES_PER_CLIENT
      ? merged.slice(-PERSIST_BATCH_MAX_TRAFFIC_SAMPLES_PER_CLIENT)
      : merged;
  }

  async enqueueClientPersistence(
    clientId: string,
    reportsToPersist: Array<{ report: JsonObject; reportTime: number }>,
    pingReports: Array<{ report: JsonObject; reportTime: number }>,
    pendingTraffic: PendingTrafficWrite | undefined,
    nowMs: number,
    lifecycle?: ReportLifecycle,
  ): Promise<boolean> {
    const database = this.deps.getQueryDatabase();
    if (!database) return false;
    if (lifecycle) this.deps.assertReportCurrent(lifecycle);

    const hasPingCandidates = pingReports.some(({ report }) => this.pingResultsFromReport(report).length > 0);
    const persistenceEnabled = (reportsToPersist.length > 0 || hasPingCandidates)
      ? await this.isRecordPersistenceEnabled(nowMs)
      : false;

    const newRecords: db.MonitorRecord[] = [];
    const newRecordTimes: number[] = [];
    if (persistenceEnabled && reportsToPersist.length > 0) {
      let lastPersist = await this.lastPersistedAt(clientId);
      for (const item of reportsToPersist) {
        if (
          !item.report ||
          item.report.type === 'ping' ||
          item.report.type === 'pong' ||
          item.report.type === 'ping_result'
        ) {
          continue;
        }
        if (!isRecordPersistDue(item.reportTime - lastPersist, this.recordPersistIntervalMs)) {
          continue;
        }
        const normalizedReport = normalizeMonitorReport(item.report);
        newRecords.push(toMonitorRecord(clientId, new Date(item.reportTime).toISOString(), normalizedReport));
        newRecordTimes.push(item.reportTime);
        lastPersist = item.reportTime;
      }
    }

    const newPingRounds: db.PersistClientReportPingRound[] = [];
    if (persistenceEnabled && hasPingCandidates) {
      if (lifecycle) this.deps.assertReportCurrent(lifecycle);
      const tasks = await this.deps.getPingTasks(nowMs);
      const rounds = new Map<number, Map<number, PingPersistenceResult>>();
      for (const { report, reportTime } of pingReports) {
        const rawResults = this.pingResultsFromReport(report);
        if (rawResults.length === 0) continue;
        const validated = validatePingResults({ results: rawResults }, tasks, clientId);
        if (!validated.ok) continue;
        const accepted = this.normalizePingObservedAt(validated.results, reportTime);
        if (accepted.length === 0) continue;
        for (const result of accepted) {
          const roundTime = result.observedAtMs;
          let byTask = rounds.get(roundTime);
          if (!byTask) {
            byTask = new Map();
            rounds.set(roundTime, byTask);
          }
          byTask.set(result.taskId, result);
        }
      }
      for (const [roundTime, byTask] of rounds) {
        newPingRounds.push({
          time: new Date(roundTime).toISOString(),
          results: [...byTask.values()],
        });
      }
    }

    if (newRecords.length === 0 && newPingRounds.length === 0 && !pendingTraffic) {
      return false;
    }

    if (lifecycle) this.deps.assertReportCurrent(lifecycle);

    const existing = this.pendingPersist.get(clientId) || {
      client: clientId,
      records: [],
      recordTimesMs: [],
      pingRounds: [],
      trafficSamples: [],
      trafficFrom: null,
      trafficTo: null,
    };

    if (newRecords.length > 0) {
      const combinedRecords = [...existing.records, ...newRecords];
      const combinedTimes = [...existing.recordTimesMs, ...newRecordTimes];
      if (combinedRecords.length > PERSIST_BATCH_MAX_RECORDS_PER_CLIENT) {
        existing.records = combinedRecords.slice(-PERSIST_BATCH_MAX_RECORDS_PER_CLIENT);
        existing.recordTimesMs = combinedTimes.slice(-PERSIST_BATCH_MAX_RECORDS_PER_CLIENT);
      } else {
        existing.records = combinedRecords;
        existing.recordTimesMs = combinedTimes;
      }
      this.recordQueuedAt.set(clientId, Math.max(...existing.recordTimesMs));
    }

    if (newPingRounds.length > 0) {
      existing.pingRounds = this.mergePingRounds(existing.pingRounds, newPingRounds);
    }

    if (pendingTraffic) {
      existing.trafficSamples = this.mergeTrafficSamples(existing.trafficSamples, pendingTraffic.samples);
      existing.trafficFrom = pendingTraffic.periodStart;
      existing.trafficTo = pendingTraffic.dateKey;
    }

    this.pendingPersist.set(clientId, existing);

    if (this.pendingPersistNextFlushAt === 0) {
      this.pendingPersistNextFlushAt = nowMs + PERSIST_BATCH_COALESCE_MS;
    }
    if (this.pendingPersist.size >= PERSIST_BATCH_MAX_CLIENTS) {
      this.deps.runBackground('do_record_persistence', this.flush());
    } else {
      await this.deps.scheduleExpiryAlarm(nowMs);
    }
    return true;
  }

  private consumeSentPendingItems(
    clientId: string,
    sent: {
      records: db.MonitorRecord[];
      recordTimesMs: number[];
      pingRounds: db.PersistClientReportPingRound[];
      trafficSamples: db.TrafficSamplePayload[];
      trafficFrom: string | null;
      trafficTo: string | null;
    },
  ): PendingClientPersist | null {
    const current = this.pendingPersist.get(clientId);
    if (!current) return null;

    if (sent.recordTimesMs.length > 0 && current.recordTimesMs.length > 0) {
      const maxSentRecordTime = Math.max(...sent.recordTimesMs);
      const nextRecords: db.MonitorRecord[] = [];
      const nextTimes: number[] = [];
      for (let i = 0; i < current.recordTimesMs.length; i += 1) {
        if (current.recordTimesMs[i] > maxSentRecordTime) {
          nextRecords.push(current.records[i]);
          nextTimes.push(current.recordTimesMs[i]);
        }
      }
      current.records = nextRecords;
      current.recordTimesMs = nextTimes;
    }

    if (sent.pingRounds.length > 0 && current.pingRounds.length > 0) {
      const sentKeys = new Map<string, Set<number>>();
      for (const round of sent.pingRounds) {
        let taskSet = sentKeys.get(round.time);
        if (!taskSet) {
          taskSet = new Set();
          sentKeys.set(round.time, taskSet);
        }
        for (const res of round.results) taskSet.add(res.taskId);
      }
      const remainingRounds: db.PersistClientReportPingRound[] = [];
      for (const round of current.pingRounds) {
        const taskSet = sentKeys.get(round.time);
        if (!taskSet) {
          remainingRounds.push(round);
          continue;
        }
        const remainingResults = round.results.filter(item => !taskSet.has(item.taskId));
        if (remainingResults.length > 0) {
          remainingRounds.push({ time: round.time, results: remainingResults });
        }
      }
      current.pingRounds = remainingRounds;
    }

    if (sent.trafficSamples.length > 0 && current.trafficSamples.length > 0) {
      const maxSentTs = sent.trafficSamples[sent.trafficSamples.length - 1].ts;
      current.trafficSamples = current.trafficSamples.filter(sample => sample.ts > maxSentTs);
      if (current.trafficSamples.length === 0) {
        current.trafficFrom = null;
        current.trafficTo = null;
      }
    } else if (
      sent.trafficSamples.length === 0 &&
      sent.trafficFrom &&
      sent.trafficTo &&
      current.trafficSamples.length === 0 &&
      current.trafficFrom === sent.trafficFrom &&
      current.trafficTo === sent.trafficTo
    ) {
      current.trafficFrom = null;
      current.trafficTo = null;
    }

    const hasPendingTraffic = current.trafficSamples.length > 0 || Boolean(current.trafficFrom && current.trafficTo);
    if (current.records.length === 0 && current.pingRounds.length === 0 && !hasPendingTraffic) {
      this.pendingPersist.delete(clientId);
      return null;
    }
    return current;
  }

  async flush(): Promise<void> {
    if (this.persistBatchFlushInFlight) {
      return this.persistBatchFlushInFlight;
    }
    const task = (async () => {
      const database = this.deps.getQueryDatabase();
      if (!database || this.pendingPersist.size === 0) {
        if (this.pendingPersist.size === 0) this.pendingPersistNextFlushAt = 0;
        return;
      }

      const batchEntries: Array<{
        client: string;
        removalVersion: number;
        records: db.MonitorRecord[];
        recordTimesMs: number[];
        pingRounds: db.PersistClientReportPingRound[];
        trafficSamples: db.TrafficSamplePayload[];
        trafficFrom: string | null;
        trafficTo: string | null;
      }> = [];

      for (const entry of this.pendingPersist.values()) {
        if (batchEntries.length >= PERSIST_BATCH_MAX_CLIENTS) break;
        const hasTraffic = entry.trafficSamples.length > 0 || Boolean(entry.trafficFrom && entry.trafficTo);
        if (entry.records.length === 0 && entry.pingRounds.length === 0 && !hasTraffic) {
          continue;
        }
        batchEntries.push({
          client: entry.client,
          removalVersion: this.deps.removalVersion(entry.client),
          records: [...entry.records],
          recordTimesMs: [...entry.recordTimesMs],
          pingRounds: entry.pingRounds.map(round => ({ time: round.time, results: [...round.results] })),
          trafficSamples: [...entry.trafficSamples],
          trafficFrom: entry.trafficFrom,
          trafficTo: entry.trafficTo,
        });
      }

      if (batchEntries.length === 0) {
        this.pendingPersist.clear();
        this.pendingPersistNextFlushAt = 0;
        return;
      }

      const rpcInputs: db.PersistClientReportInput[] = batchEntries.map(entry => ({
        client: entry.client,
        record: entry.records.length === 1 ? entry.records[0] : null,
        records: entry.records.length > 1 ? entry.records : undefined,
        pingRounds: entry.pingRounds,
        trafficSamples: entry.trafficSamples,
        trafficFrom: entry.trafficFrom,
        trafficTo: entry.trafficTo,
      }));

      try {
        const results = await db.persistClientReportsBatch(database, rpcInputs);
        this.batchPersistFailures = 0;
        const resultByClient = new Map(results.map(item => [item.client, item]));
        const persistSuccessUpdates: Array<[string, number]> = [];

        for (const entry of batchEntries) {
          const result = resultByClient.get(entry.client);
          if (!result) continue;
          if (this.deps.removalVersion(entry.client) !== entry.removalVersion) {
            this.pendingPersist.delete(entry.client);
            continue;
          }

          this.consumeSentPendingItems(entry.client, entry);

          if (entry.recordTimesMs.length > 0 && result.record_persisted) {
            persistSuccessUpdates.push([entry.client, Math.max(...entry.recordTimesMs)]);
          }
          if ((entry.trafficSamples.length > 0 || (entry.trafficFrom && entry.trafficTo)) && result.traffic) {
            const trafficState = this.trafficTotals.get(entry.client);
            if (trafficState) {
              trafficState.up = result.traffic.up;
              trafficState.down = result.traffic.down;
              if (entry.trafficFrom) trafficState.periodStart = entry.trafficFrom;
              if (entry.trafficSamples.length > 0) {
                const lastSample = entry.trafficSamples[entry.trafficSamples.length - 1];
                trafficState.lastAppliedTs = lastSample.ts;
                trafficState.base = nextTrafficBase(trafficState.base, lastSample);
              }
            }
          }
        }
        if (persistSuccessUpdates.length > 0) {
          await this.markPersistSuccessBatch(persistSuccessUpdates);
        }

        const now = Date.now();
        if (this.pendingPersist.size > 0) {
          this.pendingPersistNextFlushAt = this.pendingPersist.size >= PERSIST_BATCH_MAX_CLIENTS
            ? now + 1000
            : now + PERSIST_BATCH_COALESCE_MS;
        } else {
          this.pendingPersistNextFlushAt = 0;
        }
        await this.deps.scheduleExpiryAlarm(now);
      } catch (error) {
        this.batchPersistFailures += 1;
        const backoffMs = Math.min(
          RECORD_PERSIST_BACKOFF_BASE_MS * (2 ** Math.min(this.batchPersistFailures - 1, 6)),
          RECORD_PERSIST_BACKOFF_MAX_MS,
        );
        const retryAt = Date.now() + backoffMs;
        this.pendingPersistNextFlushAt = retryAt;
        console.error('[live-data] batch persistence failed:', batchEntries.length, errorDetail(error));

        const hasRecords = batchEntries.some(entry => entry.records.length > 0);
        const hasPings = batchEntries.some(entry => entry.pingRounds.length > 0);
        const hasTraffic = batchEntries.some(entry => entry.trafficSamples.length > 0);
        if (hasTraffic) {
          for (const entry of batchEntries) {
            if (entry.trafficSamples.length > 0) {
              this.noteTrafficError(database, entry.client, error);
            }
          }
        }
        if (hasRecords) {
          await bestEffortRecordHealthEvent(
            database,
            'do_record_persistence',
            'error',
            `batch persist failed for ${batchEntries.length} client(s): ${errorDetail(error)}`,
            { auditAction: 'do_record_persistence_error' },
          );
        }
        if (hasPings) {
          await bestEffortRecordHealthEvent(
            database,
            'ping_persistence',
            'error',
            `ping batch persist failed for ${batchEntries.length} client(s): ${errorDetail(error)}`,
            { auditAction: 'ping_persistence_error' },
          );
        }
        await this.deps.scheduleExpiryAlarm(Date.now());
      }
    })().finally(() => {
      if (this.persistBatchFlushInFlight === task) {
        this.persistBatchFlushInFlight = null;
      }
    });
    this.persistBatchFlushInFlight = task;
    return task;
  }

  /**
   * 批量上报的结果按探测时间归档，超出保留期的丢弃，晚于报告时间的钳到报告时间。
   */
  private normalizePingObservedAt(results: PingPersistenceResult[], nowMs: number): PingPersistenceResult[] {
    const oldestMs = nowMs - this.pingObservedMaxAgeMs;
    const normalized: PingPersistenceResult[] = [];
    for (const result of results) {
      if (result.observedAtMs < oldestMs) continue;
      normalized.push({ ...result, observedAtMs: Math.min(result.observedAtMs, nowMs) });
    }
    return normalized;
  }

  private pingResultsFromReport(report: JsonObject): unknown[] {
    if (Array.isArray(report.ping_results)) return report.ping_results;
    const ping = report.ping;
    if (isObjectPayload(ping) && Array.isArray(ping.results)) return ping.results;
    return [];
  }
}
