/**
 * 팀 평균 쪽으로 당겨 본 값 (설명 시트에서는 "평균 회귀"라고 부른다).
 *
 *   보정값 = (선수 성공 수 + k × 팀 비율) ÷ (선수 표본 + k)
 *
 *   OBP: 성공 = 안타 + 볼넷 + 사구, 표본 = 출루율 분모(행마다 정해 더한 값)
 *   AVG: 성공 = 안타, 표본 = 타수
 *   ERA: 성공 = 자책, 표본 = 아웃 수 → 아웃당 자책을 구한 뒤 ERA(자책 × 5 ÷ 이닝)로 바꾼다
 *
 * 표본이 적으면 팀 평균에 가깝고, 표본이 커질수록 원래 값에 가까워진다.
 * 원래 값을 대체하지 않는다. 순위·합계에는 쓰지 않고 시그널 센터와 지표 설명 시트에서만 옆에 보여 준다.
 */
import { type BattingTotals, type MetricTotals, type PitchingTotals, METRIC_BASE_INNINGS, formatMetric } from "@/lib/metrics";
import { type ShrinkCode, SHRINK_CODES, SIGNAL_CONFIG } from "@/lib/signals/config";
import { outsOf } from "@/lib/signals/confidence";

export type Shrunk = {
  code: ShrinkCode;
  /** 보정값 (ERA는 ERA 단위) */
  value: number;
  display: string;
  /** 팀 값 (같은 단위) */
  teamValue: number;
  teamDisplay: string;
  /** 선수 표본 (출루율 분모 / 타수 / 아웃 수) */
  sample: number;
  k: number;
};

export const isShrinkCode = (code: string): code is ShrinkCode => (SHRINK_CODES as string[]).includes(code);

/** 지표별 (성공 수, 표본). ERA는 (자책, 아웃 수). */
export function shrinkParts(code: ShrinkCode, totals: MetricTotals): { success: number; sample: number } {
  if (code === "ERA") {
    const t = totals as PitchingTotals;
    return { success: t.er, sample: outsOf(t) };
  }
  const t = totals as BattingTotals;
  if (code === "AVG") return { success: t.hits, sample: t.ab };
  return { success: t.hits + t.bb + t.hbp, sample: t.obp_den };
}

/** (성공 + k × 팀 비율) ÷ (표본 + k). 팀 표본이 0이면 팀 비율이 없으므로 null. */
export function shrinkRate(success: number, sample: number, teamSuccess: number, teamSample: number, k: number): number | null {
  if (!(teamSample > 0) || !(k > 0) || sample < 0) return null;
  const teamRate = teamSuccess / teamSample;
  return (success + k * teamRate) / (sample + k);
}

const outsPerEraUnit = () => METRIC_BASE_INNINGS * 3; // 아웃당 자책 × 15 = ERA (5이닝 기준)
const toMetricUnit = (code: ShrinkCode, rate: number) => (code === "ERA" ? rate * outsPerEraUnit() : rate);

/**
 * 숫자만으로 계산하는 형태 (콘솔의 Python 구현과 계약 테스트로 맞춘다).
 * 선수 수가 minPlayers 미만이거나 팀 표본이 0이면 null.
 */
export function shrinkValue(code: ShrinkCode, success: number, sample: number, teamSuccess: number, teamSample: number, teamPlayers: number): number | null {
  if (teamPlayers < SIGNAL_CONFIG.shrinkage.minPlayers) return null;
  const rate = shrinkRate(success, sample, teamSuccess, teamSample, SIGNAL_CONFIG.shrinkage[code].k);
  return rate === null ? null : toMetricUnit(code, rate);
}

/**
 * @param totals      선수의 시즌 합계 (기록이 없으면 null → 보정하지 않는다)
 * @param teamTotals  같은 시즌 팀 전체 합계
 * @param teamPlayers 그 시즌에 해당 기록(타격/투구)이 있는 선수 수. minPlayers 미만이면 보정하지 않는다.
 */
export function shrink(code: ShrinkCode, totals: MetricTotals | null, teamTotals: MetricTotals | null, teamPlayers: number): Shrunk | null {
  if (!totals || !teamTotals) return null;
  const mine = shrinkParts(code, totals);
  const team = shrinkParts(code, teamTotals);
  const value = shrinkValue(code, mine.success, mine.sample, team.success, team.sample, teamPlayers);
  if (value === null) return null;
  const teamValue = toMetricUnit(code, team.success / team.sample);
  return { code, value, display: formatMetric(code, value), teamValue, teamDisplay: formatMetric(code, teamValue), sample: mine.sample, k: SIGNAL_CONFIG.shrinkage[code].k };
}

/** 설명 시트용 문장 */
export function shrinkNote(code: ShrinkCode, lang: "ko" | "en") {
  const { k } = SIGNAL_CONFIG.shrinkage[code];
  const unit = code === "ERA" ? (lang === "ko" ? `아웃 ${k}개` : `${k} outs`) : code === "AVG" ? (lang === "ko" ? `${k}타수` : `${k} at-bats`) : lang === "ko" ? `${k}타석` : `${k} plate appearances`;
  return lang === "ko"
    ? `표본이 적어 팀 평균 쪽으로 당겨 본 값입니다. 팀 평균 기록 ${unit}을 더해 계산합니다. 순위나 합계에는 쓰지 않습니다.`
    : `Pulled toward the team average because the sample is small (adds ${unit} of team-average play). Not used for rankings or totals.`;
}
