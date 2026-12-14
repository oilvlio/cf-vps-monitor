// 延迟档位色：与 LuminaPlus 同一套离散阶梯，一眼分得出 53ms 和 91ms。
export function latencyHeatColor(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return 'var(--lp-text-3)';
  if (ms <= 60) return 'var(--lp-lat-excellent)';
  if (ms <= 100) return 'var(--lp-lat-good)';
  if (ms <= 160) return 'var(--lp-lat-moderate)';
  if (ms <= 200) return 'var(--lp-lat-elevated)';
  return 'var(--lp-lat-critical)';
}

export function lossHeatColor(percent: number | null | undefined): string {
  if (percent == null || !Number.isFinite(percent) || percent < 0) return 'var(--lp-text-3)';
  if (percent <= 0) return 'var(--lp-lat-excellent)';
  if (percent <= 1) return 'var(--lp-lat-good)';
  if (percent <= 3) return 'var(--lp-lat-moderate)';
  if (percent <= 10) return 'var(--lp-lat-elevated)';
  return 'var(--lp-lat-critical)';
}

/** 延迟 Y 轴：固定 5 个等距整数刻度（含两端），domain 取刻度首尾。 */
export function buildPingYAxis(domain: [number, number]): { domain: [number, number]; ticks: number[] } {
  const lo = Math.max(0, Math.floor(domain[0]));
  const rawHi = Math.max(lo + 4, Math.ceil(domain[1]));
  const step = Math.max(1, Math.ceil((rawHi - lo) / 4));
  const ticks = [0, 1, 2, 3, 4].map((i) => lo + step * i);
  return { domain: [ticks[0], ticks[4]], ticks };
}
