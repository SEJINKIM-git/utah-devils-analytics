/**
 * 표본 신뢰도. 비율 지표(타율·출루율·ERA …)가 몇 타석, 몇 아웃에서 나온 값인지로 등급을 정한다.
 * 타자는 타석 수, 투수는 아웃 수(이닝 × 3)가 표본이다. 기준값은 lib/signals/config.json.
 */
import { type BattingTotals, type MetricKind, type MetricTotals, type PitchingTotals, getMetric } from "@/lib/metrics";
import { formatIP } from "@/lib/statFormatting";
import { SIGNAL_CONFIG } from "@/lib/signals/config";

export type ConfidenceGrade = "low" | "medium" | "high";
export type Confidence = {
  kind: MetricKind;
  /** 타자: 타석, 투수: 아웃 수 */
  sample: number;
  grade: ConfidenceGrade;
};

export function confidenceGrade(kind: MetricKind, sample: number): ConfidenceGrade {
  const bounds = kind === "batting" ? SIGNAL_CONFIG.confidence.battingPa : SIGNAL_CONFIG.confidence.pitchingOuts;
  const size = Number.isFinite(sample) ? sample : 0;
  if (size >= bounds.high) return "high";
  if (size >= bounds.medium) return "medium";
  return "low";
}

export const outsOf = (totals: PitchingTotals) => Math.round(totals.innings * 3);

export function sampleOf(kind: MetricKind, totals: MetricTotals): number {
  return kind === "batting" ? (totals as BattingTotals).pa : outsOf(totals as PitchingTotals);
}

/** 비율 지표에만 신뢰도가 있다 (횟수·이닝은 표본 자체다). 기록이 없으면 null. */
export function confidenceFor(code: string, totals: MetricTotals | null): Confidence | null {
  const metric = getMetric(code);
  if (!metric || metric.type !== "rate" || !totals) return null;
  const sample = sampleOf(metric.kind, totals);
  return { kind: metric.kind, sample, grade: confidenceGrade(metric.kind, sample) };
}

const GRADE_LABEL = {
  ko: { low: "표본 적음", medium: "표본 보통", high: "표본 충분" },
  en: { low: "small sample", medium: "fair sample", high: "solid sample" },
} as const;

export function gradeLabel(grade: ConfidenceGrade, lang: "ko" | "en") {
  return GRADE_LABEL[lang][grade];
}

/** "17타석", "4.1이닝" */
export function sampleLabel(kind: MetricKind, sample: number, lang: "ko" | "en") {
  if (kind === "batting") return lang === "ko" ? `${sample}타석` : `${sample} PA`;
  const innings = formatIP(sample / 3);
  return lang === "ko" ? `${innings}이닝` : `${innings} IP`;
}

/** "17타석 · 표본 보통" (색이 아니라 글자로 구분한다) */
export function confidenceLabel(confidence: Confidence, lang: "ko" | "en") {
  return `${sampleLabel(confidence.kind, confidence.sample, lang)} · ${gradeLabel(confidence.grade, lang)}`;
}

/** 설명 시트용: 등급 기준을 config 값 그대로 문장으로 */
export function gradeRuleText(kind: MetricKind, lang: "ko" | "en") {
  if (kind === "batting") {
    const { medium, high } = SIGNAL_CONFIG.confidence.battingPa;
    return lang === "ko"
      ? `타석 ${medium} 미만은 표본 적음, ${medium}~${high - 1}은 보통, ${high} 이상은 충분으로 봅니다.`
      : `Under ${medium} plate appearances is a small sample, ${medium}–${high - 1} fair, ${high}+ solid.`;
  }
  const { medium, high } = SIGNAL_CONFIG.confidence.pitchingOuts;
  const ip = (outs: number) => formatIP(outs / 3);
  return lang === "ko"
    ? `${ip(medium)}이닝 미만은 표본 적음, ${ip(high)}이닝 미만은 보통, 그 이상은 충분으로 봅니다.`
    : `Under ${ip(medium)} innings is a small sample, under ${ip(high)} fair, more is solid.`;
}
