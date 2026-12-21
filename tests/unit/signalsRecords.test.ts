/**
 * /records 순위표의 순위 번호·표본 묶음, 그리고 시즌 신호(신뢰도 + 보정값).
 * 가상 기록(tests/fixtures/metrics/dataset.ts)을 쓴다. 기존 숫자가 그대로인지도 여기서 확인한다.
 */
import { describe, expect, it } from "vitest";
import { metricsFixture } from "../fixtures/metrics/dataset";
import { createMetricQuery } from "@/lib/metrics/query";
import { buildRecordsTables, withRankAndConfidence } from "@/lib/metrics/recordsTable";
import { metricSignal } from "@/lib/signals/season";

const query = createMetricQuery(metricsFixture);
const seasons = query.seasons();

describe("순위표: 순위 번호와 표본 적은 선수 묶음", () => {
  it.each(seasons)("%s: 값은 그대로이고 줄만 다시 묶는다", (season) => {
    const tables = buildRecordsTables(query, season);
    const bat = withRankAndConfidence(tables.batting, "batting", (r) => r.pa, (r) => r.ops);
    const pit = withRankAndConfidence(tables.pitching, "pitching", (r) => r.outs, (r) => r.era);

    // 숫자 동일성: 묶기 전후로 모든 선수의 모든 값이 같다
    const strip = <T extends object>(rows: T[]) =>
      rows.map((row) => { const { rankNo, confidence, ...rest } = row as T & { rankNo?: unknown; confidence?: unknown }; void rankNo; void confidence; return rest; });
    const byPlayer = <T extends { player: { id: number } }>(rows: T[]) => [...rows].sort((a, b) => a.player.id - b.player.id);
    expect(byPlayer(strip(bat.rows) as typeof tables.batting)).toEqual(byPlayer(tables.batting));
    expect(byPlayer(strip(pit.rows) as typeof tables.pitching)).toEqual(byPlayer(tables.pitching));

    for (const { rows, lowStart } of [bat, pit] as Array<{ rows: Array<{ rankNo: number | null; confidence: { grade: string } }>; lowStart: number }>) {
      rows.forEach((row, index) => {
        if (index < lowStart) {
          expect(row.confidence.grade).not.toBe("low");
          expect(row.rankNo).not.toBeNull();
        } else {
          expect(row.confidence.grade).toBe("low");
          expect(row.rankNo).toBeNull();
        }
      });
      // 순위 있는 줄은 기존 순서(OPS 높은 순 / ERA 낮은 순) 그대로
      const ranks = rows.slice(0, lowStart).map((row) => row.rankNo!);
      expect([...ranks].sort((a, b) => a - b)).toEqual(ranks);
    }
    // 묶음 안의 순서는 기존 표 순서를 따른다
    const order = (rows: Array<{ player: { id: number } }>) => rows.map((r) => r.player.id);
    expect(order(bat.rows.slice(0, bat.lowStart))).toEqual(order(tables.batting.filter((r) => r.pa >= 10)));
    expect(order(bat.rows.slice(bat.lowStart))).toEqual(order(tables.batting.filter((r) => r.pa < 10)));
  });

  it("같은 값으로 보이면 같은 순위", () => {
    const rows = [{ v: "0.900", pa: 30 }, { v: "0.900", pa: 20 }, { v: "0.800", pa: 12 }, { v: "1.500", pa: 3 }];
    const result = withRankAndConfidence(rows, "batting", (r) => r.pa, (r) => r.v);
    expect(result.rows.map((r) => r.rankNo)).toEqual([1, 1, 3, null]);
    expect(result.lowStart).toBe(3);
  });
});

describe("시즌 신호", () => {
  const season = seasons[seasons.length - 1];
  const batters = query.rank("OBP", season).entries;

  it("선수: 신뢰도와 보정값이 함께 나오고, 원래 값(point)은 그대로다", () => {
    const entry = batters[0];
    const before = query.point({ player: entry.player.id }, "OBP", season);
    const signal = metricSignal(query, { player: entry.player.id }, "OBP", season);
    expect(query.point({ player: entry.player.id }, "OBP", season)).toEqual(before);
    expect(signal.confidence?.sample).toBe((entry.totals as { pa: number }).pa);
    if (batters.length >= 3) {
      const team = query.point({ team: true }, "OBP", season).value!;
      const lo = Math.min(before.value!, team) - 1e-12;
      const hi = Math.max(before.value!, team) + 1e-12;
      // 보정값은 원래 값과 팀 값 사이에 있다
      expect(signal.shrunk!.value).toBeGreaterThanOrEqual(lo);
      expect(signal.shrunk!.value).toBeLessThanOrEqual(hi);
    } else {
      expect(signal.shrunk).toBeNull();
    }
  });

  it("팀과 보정 대상이 아닌 지표는 보정값이 없다", () => {
    expect(metricSignal(query, { team: true }, "OBP", season).shrunk).toBeNull();
    expect(metricSignal(query, { player: batters[0].player.id }, "OPS", season).shrunk).toBeNull();
    expect(metricSignal(query, { player: batters[0].player.id }, "H", season).confidence).toBeNull();
  });

  it("기록이 없는 시즌은 신호도 없다", () => {
    expect(metricSignal(query, { player: batters[0].player.id }, "OBP", "1999")).toEqual({ confidence: null, shrunk: null });
  });
});
