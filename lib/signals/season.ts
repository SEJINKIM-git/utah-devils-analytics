/**
 * 한 선수·한 지표의 시즌 신호: 표본 신뢰도와 팀 평균 쪽으로 보정한 값.
 * 값은 모두 조회 함수(lib/metrics/query.ts)의 합계에서 나온다. 원래 값은 건드리지 않는다.
 */
import { requireMetric } from "@/lib/metrics";
import type { MetricQuery, MetricTarget, QueryOptions } from "@/lib/metrics/query";
import { type Confidence, confidenceFor } from "@/lib/signals/confidence";
import { type Shrunk, isShrinkCode, shrink } from "@/lib/signals/shrinkage";

export type MetricSignal = { confidence: Confidence | null; shrunk: Shrunk | null };

export function metricSignal(query: MetricQuery, target: MetricTarget, code: string, season: string, options: QueryOptions = {}): MetricSignal {
  const metric = requireMetric(code);
  const totals = query.totals(target, metric.kind, season, options);
  const confidence = confidenceFor(metric.code, totals);
  if ("team" in target || !isShrinkCode(metric.code)) return { confidence, shrunk: null };
  const teamTotals = query.totals({ team: true }, metric.kind, season, options);
  const teamPlayers = query.rank(metric.code, season, options).entries.length;
  return { confidence, shrunk: shrink(metric.code, totals, teamTotals, teamPlayers) };
}
