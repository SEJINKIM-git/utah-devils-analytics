/**
 * 추세 신호. 최근 몇 경기와 그 이전 같은 시즌 경기를 비교해, 차이가 기준 이상일 때만 "상승세/하락세"라고 한다.
 *
 * 지키는 것
 *  - 미래 정보를 쓰지 않는다: asOf(기준일)보다 뒤의 경기, 날짜를 모르는 경기는 쓰지 않는다.
 *  - 경기별 기록만 쓴다: 시즌 최종 합산에서 나온 보정 행(isSeasonRemainderRow)은 어느 경기인지 모르므로 뺀다.
 *    (history()가 경기별 행만 돌려준다. 테스트로 확인한다.)
 *  - 표본이 모자라면 신호를 내지 않는다.
 *  - 모든 결과에 근거(지표 코드, 값, 표본, 기준)를 붙인다.
 *
 * 기준값은 lib/signals/config.json. "상승세"는 좋아지는 쪽이다 (ERA는 낮아질 때).
 */
import {
  type BattingTotals, type MetricKind, type MetricTotals, type PitchingTotals,
  EMPTY_BATTING, EMPTY_PITCHING, computeMetric, displayMetric, requireMetric,
} from "@/lib/metrics";
import type { MetricPlayer, MetricQuery } from "@/lib/metrics/query";
import { type TrendCode, SIGNAL_CONFIG, TREND_CODES } from "@/lib/signals/config";
import { type ConfidenceGrade, confidenceGrade, sampleOf } from "@/lib/signals/confidence";

export type TrendStatus =
  /** 비교할 수 있다 (direction이 flat이면 기준 미만) */
  | "ok"
  /** 경기별 기록이 minGames 경기 미만 */
  | "few-games"
  /** 최근 경기의 표본(타석·아웃)이 모자람 */
  | "small-sample"
  /** 최근 경기 이전의 기록이 없음 */
  | "no-baseline";

export type TrendSide = {
  value: number | null;
  display: string;
  /** 타자: 타석, 투수: 아웃 수 */
  sample: number;
  games: number;
  from: string | null;
  to: string | null;
};

export type TrendResult = {
  code: TrendCode;
  kind: MetricKind;
  season: string;
  asOf: string;
  window: number;
  status: TrendStatus;
  /** up = 좋아짐(상승세), down = 나빠짐(하락세), flat = 기준 미만 */
  direction: "up" | "down" | "flat" | null;
  /** 최근 window 경기 */
  recent: TrendSide | null;
  /** 그 이전 같은 시즌 경기 */
  baseline: TrendSide | null;
  /** 최근 값 − 이전 값 */
  delta: number | null;
  /** 이 차이 이상이어야 신호 */
  threshold: number;
  /** 최근 표본이 이 값 이상이어야 신호 */
  minSample: number;
  /** 최근 표본의 신뢰도 등급 */
  grade: ConfidenceGrade | null;
  /** asOf까지의 경기별 기록 수 */
  games: number;
};

export type TrendOptions = { asOf: string; season?: string; window?: number };

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function assertAsOf(asOf: string): string {
  if (!DATE_RE.test(asOf)) throw new Error(`asOf는 YYYY-MM-DD 날짜여야 합니다: ${asOf}`);
  return asOf;
}

function sumTotals(kind: MetricKind, items: MetricTotals[]): MetricTotals {
  const out: Record<string, number> = { ...(kind === "batting" ? EMPTY_BATTING : EMPTY_PITCHING) };
  for (const item of items) {
    for (const [key, value] of Object.entries(item)) out[key] = (out[key] ?? 0) + (Number(value) || 0);
  }
  return out as unknown as BattingTotals | PitchingTotals;
}

/** asOf까지의 경기별 기록 (오래된 순). 날짜를 모르는 경기는 asOf 이전인지 알 수 없어 뺀다. */
export function gamesUpTo(query: MetricQuery, player: number | string, code: string, season: string, asOf: string) {
  assertAsOf(asOf);
  return query
    .history({ player }, code, { by: "game", from: season, to: asOf })
    .filter((item) => item.season === season && item.totals !== null && item.date !== null && item.date.slice(0, 10) <= asOf);
}

export function trend(query: MetricQuery, player: number | string, code: TrendCode, options: TrendOptions): TrendResult {
  const asOf = assertAsOf(options.asOf);
  const season = options.season ?? asOf.slice(0, 4);
  const window = options.window ?? SIGNAL_CONFIG.trend.window;
  const metric = requireMetric(code);
  const kind = metric.kind;
  const threshold = SIGNAL_CONFIG.trend.delta[code];
  const minSample = kind === "batting" ? SIGNAL_CONFIG.trend.minRecentPa : SIGNAL_CONFIG.trend.minRecentOuts;

  const games = gamesUpTo(query, player, code, season, asOf);
  const base = { code, kind, season, asOf, window, threshold, minSample, games: games.length };
  const none = { direction: null, recent: null, baseline: null, delta: null, grade: null } as const;
  if (games.length < SIGNAL_CONFIG.trend.minGames) return { ...base, ...none, status: "few-games" };

  const side = (items: typeof games): TrendSide => {
    const totals = sumTotals(kind, items.map((item) => item.totals as MetricTotals));
    return {
      value: computeMetric(code, totals),
      display: displayMetric(code, totals),
      sample: sampleOf(kind, totals),
      games: items.length,
      from: items[0]?.date ?? null,
      to: items[items.length - 1]?.date ?? null,
    };
  };
  const recent = side(games.slice(-window));
  const earlier = games.slice(0, -window);
  const baseline = earlier.length > 0 ? side(earlier) : null;
  const grade = confidenceGrade(kind, recent.sample);

  if (recent.sample < minSample || recent.value === null) {
    return { ...base, status: "small-sample", direction: null, recent, baseline, delta: null, grade };
  }
  if (!baseline || baseline.value === null || baseline.sample <= 0) {
    return { ...base, status: "no-baseline", direction: null, recent, baseline, delta: null, grade };
  }

  const delta = recent.value - baseline.value;
  // 부동소수 오차로 기준과 "같은" 차이가 빠지지 않게 아주 작은 여유를 둔다
  const reaches = Math.abs(delta) >= threshold - 1e-9;
  const better = metric.higherIsBetter === false ? delta < 0 : delta > 0;
  return { ...base, status: "ok", direction: reaches ? (better ? "up" : "down") : "flat", recent, baseline, delta, grade };
}

export type PlayerTrend = TrendResult & { player: MetricPlayer };

export type SeasonTrends = {
  season: string;
  asOf: string;
  /** asOf까지 경기별 기록이 있는 경기 수 (타격 또는 투구) */
  gamesWithRecords: number;
  /** 상승세 (차이가 큰 순, 선수마다 하나, 최대 maxPerDirection) */
  rising: PlayerTrend[];
  falling: PlayerTrend[];
  /** 선수·지표별 전체 결과 (신호가 없는 이유 포함) */
  all: PlayerTrend[];
};

/** 한 시즌의 모든 선수·지표 추세. 순위표(rank)에 나오는 선수를 대상으로 한다. */
export function seasonTrends(query: MetricQuery, season: string, options: { asOf: string; window?: number }): SeasonTrends {
  const asOf = assertAsOf(options.asOf);
  const all: PlayerTrend[] = [];
  const gameKeys = new Set<string>();
  for (const code of TREND_CODES) {
    for (const entry of query.rank(code, season).entries) {
      const result = trend(query, entry.player.id, code, { asOf, season, window: options.window });
      if (result.games === 0) continue;
      all.push({ ...result, player: entry.player });
    }
    for (const item of query.history({ team: true }, code, { by: "game", from: season, to: asOf })) {
      if (item.season === season && item.date !== null && item.date.slice(0, 10) <= asOf) gameKeys.add(item.key);
    }
  }
  const strength = (item: PlayerTrend) => Math.abs(item.delta ?? 0) / item.threshold;
  const pick = (direction: "up" | "down") => {
    const best = new Map<number, PlayerTrend>();
    for (const item of all) {
      if (item.status !== "ok" || item.direction !== direction) continue;
      const prev = best.get(item.player.id);
      if (!prev || strength(item) > strength(prev)) best.set(item.player.id, item);
    }
    return [...best.values()].sort((a, b) => strength(b) - strength(a)).slice(0, SIGNAL_CONFIG.trend.maxPerDirection);
  };
  return { season, asOf, gamesWithRecords: gameKeys.size, rising: pick("up"), falling: pick("down"), all };
}
