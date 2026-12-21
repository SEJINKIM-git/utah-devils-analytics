/**
 * 시그널 화면 문구. 숫자는 모두 lib/signals/config.json 에서 온다 (컴포넌트에 숫자를 직접 적지 않는다).
 * 쉬운 말을 먼저 쓴다.
 */
import { metricShortName, requireMetric } from "@/lib/metrics";
import { formatIP } from "@/lib/statFormatting";
import { SIGNAL_CONFIG, TREND_CODES } from "@/lib/signals/config";
import { gradeLabel, sampleLabel } from "@/lib/signals/confidence";
import type { TrendResult } from "@/lib/signals/trend";

export type SignalLang = "ko" | "en";

const digitsOf = (code: string) => requireMetric(code).digits;
export const signed = (code: string, value: number) => `${value > 0 ? "+" : value < 0 ? "−" : "±"}${Math.abs(value).toFixed(digitsOf(code))}`;
const plain = (code: string, value: number) => value.toFixed(digitsOf(code));

export function directionLabel(direction: "up" | "down", lang: SignalLang) {
  if (lang === "ko") return direction === "up" ? "상승세" : "하락세";
  return direction === "up" ? "Trending up" : "Trending down";
}

/** "최근 3경기 0.520 (14타석) · 그 전 0.380 (31타석) · 차이 +0.140 (기준 ±0.080)" */
export function trendEvidence(item: TrendResult, lang: SignalLang): string {
  if (!item.recent) return "";
  const recent = `${item.recent.display} (${sampleLabel(item.kind, item.recent.sample, lang)})`;
  const parts = [lang === "ko" ? `최근 ${item.recent.games}경기 ${recent}` : `Last ${item.recent.games} games ${recent}`];
  if (item.baseline) {
    const before = `${item.baseline.display} (${sampleLabel(item.kind, item.baseline.sample, lang)})`;
    parts.push(lang === "ko" ? `그 전 ${item.baseline.games}경기 ${before}` : `${item.baseline.games} games before ${before}`);
  }
  if (item.delta !== null) {
    parts.push(lang === "ko"
      ? `차이 ${signed(item.code, item.delta)} (기준 ±${plain(item.code, item.threshold)})`
      : `Change ${signed(item.code, item.delta)} (threshold ±${plain(item.code, item.threshold)})`);
  }
  return parts.join(" · ");
}

/** 신호가 없는 이유 */
export function trendReason(item: TrendResult, lang: SignalLang): string {
  const min = sampleLabel(item.kind, item.minSample, lang);
  switch (item.status) {
    case "few-games":
      return lang === "ko"
        ? `경기별 기록이 부족합니다 (${item.games}경기 · ${SIGNAL_CONFIG.trend.minGames}경기부터 계산)`
        : `Not enough game-by-game records (${item.games} games · needs ${SIGNAL_CONFIG.trend.minGames})`;
    case "small-sample":
      return lang === "ko"
        ? `최근 ${item.window}경기 표본이 적어 신호를 내지 않습니다 (${sampleLabel(item.kind, item.recent?.sample ?? 0, lang)} · ${min}부터)`
        : `Recent sample too small for a signal (${sampleLabel(item.kind, item.recent?.sample ?? 0, lang)} · needs ${min})`;
    case "no-baseline":
      return lang === "ko" ? `최근 ${item.window}경기 이전의 기록이 없어 비교할 수 없습니다` : `No earlier games this season to compare with`;
    default:
      return lang === "ko" ? "차이가 기준보다 작습니다" : "Change is below the threshold";
  }
}

export function trendGradeText(item: TrendResult, lang: SignalLang) {
  return item.grade ? gradeLabel(item.grade, lang) : "";
}

/** 추세 규칙 설명 (기준값 그대로) */
export function trendRuleLines(lang: SignalLang): string[] {
  const t = SIGNAL_CONFIG.trend;
  const outs = formatIP(t.minRecentOuts / 3);
  const deltas = TREND_CODES.map((code) => `${metricShortName(code, lang)} ±${plain(code, t.delta[code])}`).join(", ");
  return lang === "ko"
    ? [
        `최근 ${t.window}경기와 그 이전 같은 시즌 경기를 비교합니다.`,
        `차이가 기준 이상일 때만 상승세·하락세로 표시합니다: ${deltas}.`,
        `최근 ${t.window}경기가 ${t.minRecentPa}타석(투수는 ${outs}이닝) 미만이면 신호를 내지 않습니다.`,
        `경기별 기록이 ${t.minGames}경기 미만인 선수는 계산하지 않습니다.`,
        `상승세는 좋아지는 쪽입니다 (평균자책점은 낮아질 때).`,
        `기준일 이후의 경기는 쓰지 않습니다. 참고용이며 다음 경기를 예측하지 않습니다.`,
      ]
    : [
        `Compares the last ${t.window} games with earlier games in the same season.`,
        `Shown only when the change reaches the threshold: ${deltas}.`,
        `No signal when the last ${t.window} games hold fewer than ${t.minRecentPa} PA (${outs} IP for pitchers).`,
        `Players with fewer than ${t.minGames} game-by-game records are not calculated.`,
        `"Up" means getting better (a falling ERA).`,
        `Games after the as-of date are not used. For reference only — this does not predict the next game.`,
      ];
}

export function alertRuleLines(lang: SignalLang): string[] {
  const a = SIGNAL_CONFIG.alerts;
  return lang === "ko"
    ? [
        `투구 부담: 한 경기 투구 수 ${a.pitchLoad.pitches}개 이상(확인 필요) 또는 본인 평소의 ${a.pitchLoad.ratioToOwnAverage}배 이상(참고). 투구 수가 기록된 경기만 봅니다.`,
        `제구 급변: 한 경기 볼넷+사구 ${a.controlSwing.walksPlusHbp}개 이상이고 본인 평소의 ${a.controlSwing.ratioToOwnAverage}배 이상.`,
        `평소 = 그 경기보다 앞선 ${a.minPriorGames}경기 이상의 평균. 최근 ${a.recentGames}경기만 살핍니다.`,
        `데이터 이상: 이닝 표기, 타수 > 타석, 안타 > 타수, 타자 득점 합 ≠ 경기 점수, 중복 선수 레코드.`,
        `경고는 확인을 돕는 표시입니다. 기록을 자동으로 고치지 않습니다.`,
      ]
    : [
        `Pitch load: ${a.pitchLoad.pitches}+ pitches in a game (needs a check) or ${a.pitchLoad.ratioToOwnAverage}× the pitcher's usual (for reference). Only games with a pitch count.`,
        `Control swing: ${a.controlSwing.walksPlusHbp}+ walks and HBP in a game and ${a.controlSwing.ratioToOwnAverage}× the pitcher's usual.`,
        `Usual = mean of at least ${a.minPriorGames} earlier games. Only the last ${a.recentGames} games are checked.`,
        `Data issues: innings notation, AB > PA, H > AB, batters' runs ≠ game score, duplicate player records.`,
        `Alerts are prompts to check. Nothing is corrected automatically.`,
      ];
}

/** 경기별 기록이 없는 시즌의 빈 상태 문구 */
export function noGameRecordsText(season: string, lang: SignalLang) {
  return lang === "ko"
    ? `${season} 시즌은 경기별 기록이 없어 추세를 계산할 수 없습니다. 경기 기록지를 올리면 표시됩니다.`
    : `The ${season} season has no game-by-game records, so trends cannot be calculated. They appear once game sheets are uploaded.`;
}

export function noTrendSignalText(season: string, games: number, lang: SignalLang) {
  return lang === "ko"
    ? `${season} 시즌 경기별 기록 ${games}경기를 살폈지만 기준을 넘는 변화가 없습니다.`
    : `Checked ${games} games with records in ${season}; no change reaches the threshold.`;
}

export function noAlertText(season: string, lang: SignalLang) {
  return lang === "ko" ? `${season} 시즌에 확인할 경고가 없습니다.` : `No alerts for the ${season} season.`;
}

export function noPitchDataText(season: string, lang: SignalLang) {
  return lang === "ko"
    ? `${season} 시즌은 경기별 투구 기록이 없어 투구 부담·제구 급변을 살필 수 없습니다. 데이터 이상만 점검했습니다.`
    : `The ${season} season has no game-by-game pitching records, so pitch load and control swings cannot be checked. Only data issues were checked.`;
}

export const severityLabel = (severity: "check" | "info", lang: SignalLang) =>
  lang === "ko" ? (severity === "check" ? "확인 필요" : "참고") : severity === "check" ? "Needs a check" : "For reference";
