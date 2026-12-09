/**
 * /api/nodes 的数据装配：公开节点快照 + LIVE_DATA 实时条目 + 累计流量，
 * 产出 monitor 契约的 node 列表。路由只负责限流、缓存与响应头。
 *
 * 依赖全部注入（不接收 Hono Context，也不反向 import routes/public）：
 * 快照与会话校验由调用方（monitor-compat）接好线，单测可直接给假实现。
 */
import type { Context } from 'hono';
import type { Bindings, Variables } from '../../index';
import * as db from '../../db/queries';
import type { MonitorTrafficTotals } from '../../db/types';
import type { PublicClient } from '../../utils/public-client';
import { liveEntryFor, liveNumber, loadLiveSnapshot } from '../../services/read/live';
import { sortPublicClients } from '../../services/read/nodes';
import { ReadUnavailableError } from '../../services/read/failure';
import {
  buildMonitorNode,
  monitorNaturalMonthWindow,
  monitorTrafficWithTotals,
  type MonitorNode,
} from '../contract';

export type MonitorContext = Context<{ Bindings: Bindings; Variables: Variables }>;

export type Timed<T> = { ms: number; value: T };

export async function timed<T>(work: () => Promise<T>): Promise<Timed<T>> {
  const startedAt = performance.now();
  const value = await work();
  return { ms: performance.now() - startedAt, value };
}

/** loadNodes 需要的 Worker 绑定：只有 LIVE_DATA。 */
export type LoadNodesEnv = { LIVE_DATA: Bindings['LIVE_DATA'] };

export type LoadNodesResult = {
  admin: boolean;
  clients: readonly PublicClient[];
  nodes: MonitorNode[];
  totals: Record<string, MonitorTrafficTotals>;
  totalsCacheHit: boolean;
  timings: { snapshot: number; live: number; admin: number; totals: number };
};

/**
 * loadNodes 的依赖。snapshot / adminSession 在 routes/monitor-compat 里接到
 * getPublicClientsSnapshot 与 hasAdminSession；单测注入假实现即可，无需伪造
 * Hono Context。
 */
export type LoadNodesDeps = {
  database: db.QueryDatabase;
  env: LoadNodesEnv;
  /** /api/nodes 请求的 origin（hub 契约里 me.site 的口径）。 */
  siteUrl: string;
  /** 公开节点快照（带 overlay 与可见性处理）；管理员会话时 includeHidden 为 true。 */
  snapshot: (includeHidden: boolean) => Promise<{ clients: readonly PublicClient[] }>;
  /** 当前请求是否管理员会话。 */
  adminSession: () => Promise<boolean>;
};

export async function loadNodes(deps: LoadNodesDeps): Promise<LoadNodesResult> {
  // 管理员身份要先于快照与实时数据确定：它决定是否包含隐藏节点。匿名请求没有会话
  // cookie，这一步不碰库；管理员请求多一次（带缓存的）会话校验。
  const adminResult = await timed(() => deps.adminSession());
  const admin = adminResult.value;
  const [snapshotResult, liveResult] = await Promise.all([
    timed(() => deps.snapshot(admin)),
    timed(() => loadLiveSnapshot(deps.env, admin).catch((err) => {
      console.error(`[nodes] loadLiveSnapshot failed: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
      throw err;
    })),
  ]);
  const snapshot = snapshotResult.value;
  const live = liveResult.value;

  const onlineSet = new Set(live.online);
  const nowMs = Date.now();
  // day_* / total_* 与自然月流量并行批量取；失败必须报错，不能发布虚假的零流量。
  const uuids = snapshot.clients.map(client => client.uuid);
  const monthWindow = monitorNaturalMonthWindow(nowMs);
  const totalsLookup: db.TrafficTotalsLookup = {};
  const [totalsResult, monthResult] = await Promise.all([
    timed(() => db.getTrafficTotals(
      deps.database,
      uuids,
      totalsLookup,
    ).catch((err) => {
      console.error(`[nodes] getTrafficTotals failed: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
      throw new ReadUnavailableError();
    })),
    timed(() => db.getTrafficMonth(
      deps.database,
      uuids,
      monthWindow.start,
      monthWindow.end,
    ).catch((err) => {
      console.error(`[nodes] getTrafficMonth failed: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
      throw new ReadUnavailableError();
    })),
  ]);
  const totals = totalsResult.value;
  const monthTotals = monthResult.value;
  const origin = deps.siteUrl;
  const nodes = sortPublicClients(snapshot.clients).map((client: PublicClient) => {
    const entry = liveEntryFor(live, client.uuid);
    const monthEntry = monthTotals[client.uuid];
    return buildMonitorNode({
      client,
      live: entry,
      online: onlineSet.has(client.uuid),
      lastReportMs: liveNumber(entry, 'lastReportTime'),
      traffic: monitorTrafficWithTotals(entry, totals[client.uuid]),
      naturalMonth: {
        rx: monthEntry?.rx ?? 0,
        tx: monthEntry?.tx ?? 0,
        start: monthWindow.start,
      },
      nowMs,
      siteUrl: origin,
    });
  });

  return {
    admin,
    clients: snapshot.clients,
    nodes,
    totals,
    totalsCacheHit: totalsLookup.cached ?? false,
    timings: {
      snapshot: snapshotResult.ms,
      live: liveResult.ms,
      admin: adminResult.ms,
      totals: totalsResult.ms,
    },
  };
}
