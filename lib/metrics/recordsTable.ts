/**
 * /records 표의 줄. 값은 모두 조회 함수(rank)에서 오고, 여기서는 표에 맞게 늘어놓기만 한다.
 *
 * 줄 순서는 기존 화면과 같게 둔다.
 *  - 타자: OPS 높은 순. OPS가 없는 선수("---")는 0으로 본다.
 *  - 투수: ERA 낮은 순. ERA가 없거나 0.00인 투수는 맨 뒤(기존 화면이 `parseFloat(era) || 99`로 정렬해 왔다).
 *  - 동률은 집계에 들어온 순서.
 */
import { displayMetric, type BattingTotals, type PitchingTotals } from "@/lib/metrics";
import type { MetricPlayer, MetricQuery } from "@/lib/metrics/query";
import { type Confidence, confidenceGrade } from "@/lib/signals/confidence";

export type RecordsBattingRow = BattingTotals & {
  seq: number;
  player: MetricPlayer;
  player_id: number;
  avg: string;
  obp: string;
  ops: string;
  opsNum: number;
};

export type RecordsPitchingRow = Omit<PitchingTotals, "innings"> & {
  seq: number;
  player: MetricPlayer;
  /** 야구식 표기 ("46.2") */
  ip: string;
  /** 아웃 수 (표본 신뢰도용) */
  outs: number;
  era: string;
  whip: string;
  eraNum: number;
};

export function buildRecordsTables(query: MetricQuery, season: string) {
  const batting: RecordsBattingRow[] = query
    .rank("OPS", season)
    .entries.map((entry) => {
      const totals = entry.totals as BattingTotals;
      return {
        ...totals,
        seq: entry.seq,
        player: entry.player,
        player_id: entry.player.id,
        avg: displayMetric("AVG", totals),
        obp: displayMetric("OBP", totals),
        ops: entry.display,
        opsNum: parseFloat(entry.display) || 0,
      };
    })
    .sort((a, b) => b.opsNum - a.opsNum || a.seq - b.seq);

  const pitching: RecordsPitchingRow[] = query
    .rank("ERA", season)
    .entries.map((entry) => {
      const { innings, ...totals } = entry.totals as PitchingTotals;
      return {
        ...totals,
        seq: entry.seq,
        player: entry.player,
        ip: displayMetric("IP", entry.totals as PitchingTotals),
        outs: Math.round(innings * 3),
        era: entry.display,
        whip: displayMetric("WHIP", entry.totals as PitchingTotals),
        eraNum: parseFloat(entry.display) || 99,
      };
    })
    .sort((a, b) => a.eraNum - b.eraNum || a.seq - b.seq);

  return { batting, pitching };
}

// ── 순위 번호와 표본 신뢰도 ──────────────────────────────────────────────────

export type RankedRow<T> = T & {
  /** 순위 번호. 표본이 적은 선수는 순위를 매기지 않는다 (null) */
  rankNo: number | null;
  confidence: Confidence;
};

/**
 * 표의 줄에 순위 번호를 붙이고, 표본이 적은 선수(신뢰도 "낮음")는 번호 없이 아래쪽에 따로 묶는다.
 * 값과 묶음 안의 줄 순서는 그대로다. 같은 값으로 보이면 같은 순위다.
 * @returns rows: 순위 있는 줄 → 표본 적은 줄 순서, lowStart: 표본 적은 줄이 시작하는 위치 (없으면 rows.length)
 */
export function withRankAndConfidence<T>(
  rows: T[],
  kind: "batting" | "pitching",
  sampleOfRow: (row: T) => number,
  shownValue: (row: T) => string
): { rows: Array<RankedRow<T>>; lowStart: number } {
  const tagged = rows.map((row) => {
    const sample = sampleOfRow(row);
    return { ...row, rankNo: null as number | null, confidence: { kind, sample, grade: confidenceGrade(kind, sample) } };
  });
  const ranked = tagged.filter((row) => row.confidence.grade !== "low");
  const low = tagged.filter((row) => row.confidence.grade === "low");
  ranked.forEach((row, index) => {
    row.rankNo = index > 0 && shownValue(row) === shownValue(ranked[index - 1]) ? ranked[index - 1].rankNo : index + 1;
  });
  return { rows: [...ranked, ...low], lowStart: ranked.length };
}
