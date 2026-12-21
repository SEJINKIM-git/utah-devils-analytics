/**
 * 추세 신호: 표본 부족, 보정 행 제외, 기준일 이후 경기 무시, 기준 경계값, 빈 시즌.
 * 가상 기록만 쓴다 (tests/fixtures/signals/dataset.ts).
 */
import { describe, expect, it } from "vitest";
import { batRow, battingGames, dataset, game, gameDate, gamesUpToN, pitchingGames } from "../fixtures/signals/dataset";
import { createMetricQuery } from "@/lib/metrics/query";
import { SIGNAL_CONFIG } from "@/lib/signals/config";
import { noGameRecordsText, trendEvidence, trendReason, trendRuleLines } from "@/lib/signals/text";
import { seasonTrends, trend } from "@/lib/signals/trend";

const T = SIGNAL_CONFIG.trend;
const flat = { ab: 4, hits: 1 }; // .250

describe("추세: 신호가 나는 조건", () => {
  // 이전 4경기 .250 (4/16), 최근 3경기
  const make = (recent: Array<{ ab: number; hits: number }>) =>
    createMetricQuery(dataset({ games: gamesUpToN(7), batting: battingGames(1, [flat, flat, flat, flat, ...recent]) }));

  it("차이가 기준 이상이면 상승세, 근거가 모두 붙는다", () => {
    const result = trend(make([{ ab: 4, hits: 2 }, { ab: 4, hits: 2 }, { ab: 4, hits: 2 }]), 1, "AVG", { asOf: gameDate(7) });
    expect(result).toMatchObject({ status: "ok", direction: "up", code: "AVG", window: T.window, threshold: T.delta.AVG, minSample: T.minRecentPa, games: 7 });
    expect(result.recent).toMatchObject({ display: "0.500", sample: 12, games: 3, from: gameDate(5), to: gameDate(7) });
    expect(result.baseline).toMatchObject({ display: "0.250", sample: 16, games: 4 });
    expect(result.delta).toBeCloseTo(0.25, 9);
    expect(result.grade).toBe("medium");
    expect(trendEvidence(result, "ko")).toBe("최근 3경기 0.500 (12타석) · 그 전 4경기 0.250 (16타석) · 차이 +0.250 (기준 ±0.080)");
  });

  it("나빠지면 하락세", () => {
    const result = trend(make([{ ab: 4, hits: 0 }, { ab: 4, hits: 0 }, { ab: 4, hits: 0 }]), 1, "AVG", { asOf: gameDate(7) });
    expect(result).toMatchObject({ status: "ok", direction: "down" });
    expect(result.delta).toBeCloseTo(-0.25, 9);
  });

  it("경계값: 차이가 정확히 기준이면 신호, 바로 아래면 신호 없음", () => {
    // 이전 10/40 = .250
    const before = [{ ab: 10, hits: 3 }, { ab: 10, hits: 2 }, { ab: 10, hits: 3 }, { ab: 10, hits: 2 }];
    const at = (hits: number) =>
      trend(createMetricQuery(dataset({ games: gamesUpToN(7), batting: battingGames(1, [...before, { ab: 40, hits: 13 }, { ab: 30, hits: 10 }, { ab: 30, hits }]) })), 1, "AVG", { asOf: gameDate(7) });
    expect(at(10)).toMatchObject({ status: "ok", direction: "up" }); // 33/100 = .330 → +.080
    expect(at(10).delta).toBeCloseTo(T.delta.AVG, 9);
    expect(at(9)).toMatchObject({ status: "ok", direction: "flat" }); // 32/100 = .320 → +.070
    expect(trendReason(at(9), "ko")).toBe("차이가 기준보다 작습니다");
  });

  it("출루율도 같은 기준", () => {
    const query = createMetricQuery(dataset({
      games: gamesUpToN(6),
      batting: battingGames(1, [flat, flat, flat, { ab: 3, hits: 1, bb: 2 }, { ab: 3, hits: 2, bb: 1 }, { ab: 3, hits: 1, bb: 2 }]),
    }));
    const result = trend(query, 1, "OBP", { asOf: gameDate(6) });
    expect(result).toMatchObject({ status: "ok", direction: "up" });
    expect(result.recent).toMatchObject({ display: "0.643", sample: 14 }); // (4안타+5볼넷) ÷ (9타수+5볼넷)
    expect(result.baseline).toMatchObject({ display: "0.250", sample: 12 });
  });

  it("ERA는 낮아지면 상승세, 높아지면 하락세 (기준 ±1.50)", () => {
    const pitch = (recentEr: number) =>
      trend(createMetricQuery(dataset({
        games: gamesUpToN(6),
        pitching: pitchingGames(2, [{ ip: 5, er: 3 }, { ip: 5, er: 3 }, { ip: 5, er: 3 }, { ip: 3, er: recentEr }, { ip: 3, er: 0 }, { ip: 4, er: 0 }]),
      })), 2, "ERA", { asOf: gameDate(6) });
    // 이전 15이닝 9자책 = 3.00
    expect(pitch(0)).toMatchObject({ status: "ok", direction: "up", minSample: T.minRecentOuts });
    expect(pitch(0).recent).toMatchObject({ display: "0.00", sample: 30 });
    expect(pitch(9)).toMatchObject({ status: "ok", direction: "down" }); // 9자책/10이닝 = 4.50 → +1.50 (경계)
    expect(pitch(9).delta).toBeCloseTo(T.delta.ERA, 9);
    expect(pitch(8)).toMatchObject({ status: "ok", direction: "flat" }); // 4.00 → +1.00
  });
});

describe("추세: 신호를 내지 않는 경우", () => {
  it("최근 표본이 6타석 미만이면 신호 없음 (5타석 / 6타석 경계)", () => {
    const at = (lastAb: number) =>
      trend(createMetricQuery(dataset({
        games: gamesUpToN(7),
        batting: battingGames(1, [flat, flat, flat, flat, { ab: 2, hits: 2 }, { ab: 2, hits: 2 }, { ab: lastAb, hits: lastAb }]),
      })), 1, "AVG", { asOf: gameDate(7) });
    expect(at(1)).toMatchObject({ status: "small-sample", direction: null, delta: null });
    expect(at(1).recent?.sample).toBe(T.minRecentPa - 1);
    expect(trendReason(at(1), "ko")).toContain("표본이 적어 신호를 내지 않습니다");
    expect(at(2)).toMatchObject({ status: "ok", direction: "up" });
    expect(at(2).recent?.sample).toBe(T.minRecentPa);
  });

  it("투수는 최근 9아웃 미만이면 신호 없음", () => {
    const at = (lastIp: number) =>
      trend(createMetricQuery(dataset({
        games: gamesUpToN(6),
        pitching: pitchingGames(2, [{ ip: 5, er: 5 }, { ip: 5, er: 5 }, { ip: 5, er: 5 }, { ip: 1, er: 0 }, { ip: 1, er: 0 }, { ip: lastIp, er: 0 }]),
      })), 2, "ERA", { asOf: gameDate(6) });
    expect(at(0.2)).toMatchObject({ status: "small-sample" }); // 8아웃
    expect(at(1)).toMatchObject({ status: "ok", direction: "up" }); // 9아웃
  });

  it("경기별 기록이 3경기 미만이면 '경기별 기록이 부족합니다'", () => {
    const query = createMetricQuery(dataset({ games: gamesUpToN(2), batting: battingGames(1, [{ ab: 5, hits: 5 }, { ab: 5, hits: 0 }]) }));
    const result = trend(query, 1, "AVG", { asOf: gameDate(2) });
    expect(result).toMatchObject({ status: "few-games", games: 2, recent: null, direction: null });
    expect(trendReason(result, "ko")).toContain("경기별 기록이 부족합니다");
  });

  it("딱 3경기면 비교할 이전 기록이 없다", () => {
    const query = createMetricQuery(dataset({ games: gamesUpToN(3), batting: battingGames(1, [flat, flat, flat]) }));
    expect(trend(query, 1, "AVG", { asOf: gameDate(3) })).toMatchObject({ status: "no-baseline", direction: null, baseline: null });
  });
});

describe("추세: 미래 정보와 보정 행", () => {
  const lines = [flat, flat, flat, flat, { ab: 4, hits: 2 }, { ab: 4, hits: 2 }, { ab: 4, hits: 2 }];

  it("기준일 이후의 경기는 무시한다", () => {
    const base = trend(createMetricQuery(dataset({ games: gamesUpToN(7), batting: battingGames(1, lines) })), 1, "AVG", { asOf: gameDate(7) });
    // 뒤에 4타수 무안타 경기 3개를 더해도 기준일이 같으면 결과가 같다
    const later = [...lines, { ab: 4, hits: 0 }, { ab: 4, hits: 0 }, { ab: 4, hits: 0 }];
    const query = createMetricQuery(dataset({ games: gamesUpToN(10), batting: battingGames(1, later) }));
    expect(trend(query, 1, "AVG", { asOf: gameDate(7) })).toEqual(base);
    // 기준일을 옮기면 그때는 쓴다
    expect(trend(query, 1, "AVG", { asOf: gameDate(10) })).toMatchObject({ direction: "down", games: 10 });
    // 경기 전날 기준이면 그 경기는 들어가지 않는다
    expect(trend(query, 1, "AVG", { asOf: gameDate(6) }).games).toBe(6);
  });

  it("날짜를 모르는 경기는 쓰지 않는다 (기준일 이전인지 알 수 없다)", () => {
    const games = [...gamesUpToN(7), game(8, { date: null })];
    const query = createMetricQuery(dataset({ games, batting: battingGames(1, [...lines, { ab: 10, hits: 0 }]) }));
    expect(trend(query, 1, "AVG", { asOf: gameDate(28) }).games).toBe(7);
  });

  it("asOf가 날짜가 아니면 계산하지 않는다", () => {
    const query = createMetricQuery(dataset({ games: gamesUpToN(7), batting: battingGames(1, lines) }));
    expect(() => trend(query, 1, "AVG", { asOf: "2026" })).toThrow();
    expect(() => trend(query, 1, "AVG", { asOf: "" })).toThrow();
  });

  it("시즌 최종 합산에서 생긴 보정 행은 추세에 넣지 않는다", () => {
    const games = battingGames(1, lines);
    const base = trend(createMetricQuery(dataset({ games: gamesUpToN(7), batting: games })), 1, "AVG", { asOf: gameDate(7) });
    // 경기별 합(28타수 10안타)보다 큰 시즌 요약 행 → 차이만큼 보정 행이 생긴다
    const withSummary = createMetricQuery(dataset({ games: gamesUpToN(7), batting: [...games, batRow(1, "2026", null, { ab: 60, hits: 30 })] }));
    expect((withSummary.point({ player: 1 }, "AB", "2026").totals as { ab: number }).ab).toBe(60); // 시즌 값에는 보정 행이 들어간다
    expect(trend(withSummary, 1, "AVG", { asOf: gameDate(7) })).toEqual(base); // 추세는 경기별 기록만
  });
});

describe("시즌 추세 묶음", () => {
  it("경기별 기록이 없는 시즌: 신호가 없고 빈 상태 문구를 낸다", () => {
    const query = createMetricQuery(dataset({ batting: [batRow(1, "2025", null, { ab: 40, hits: 14 }), batRow(3, "2025", null, { ab: 30, hits: 6 })] }));
    const result = seasonTrends(query, "2025", { asOf: "2025-12-31" });
    expect(result).toMatchObject({ gamesWithRecords: 0, rising: [], falling: [], all: [] });
    expect(noGameRecordsText("2025", "ko")).toBe("2025 시즌은 경기별 기록이 없어 추세를 계산할 수 없습니다. 경기 기록지를 올리면 표시됩니다.");
  });

  it("선수마다 가장 큰 변화 하나, 방향별 최대 5명", () => {
    const players = Array.from({ length: 8 }, (_, index) => ({ id: index + 1, number: index + 1, name: `선수${index + 1}`, is_pitcher: false }));
    const batting = players.flatMap((player) =>
      battingGames(player.id, [flat, flat, flat, flat, { ab: 4, hits: 2 }, { ab: 4, hits: 2 }, { ab: 4, hits: player.id <= 6 ? 4 : 0 }]));
    const result = seasonTrends(createMetricQuery(dataset({ players, games: gamesUpToN(7), batting })), "2026", { asOf: gameDate(7) });
    expect(result.gamesWithRecords).toBe(7);
    expect(result.rising).toHaveLength(T.maxPerDirection);
    expect(new Set(result.rising.map((item) => item.player.id)).size).toBe(T.maxPerDirection);
    expect(result.rising.every((item) => item.direction === "up" && item.status === "ok")).toBe(true);
    // 전체 결과에는 OBP·AVG가 모두 있다 (근거 포함)
    expect(result.all.filter((item) => item.player.id === 1).map((item) => item.code).sort()).toEqual(["AVG", "OBP"]);
  });

  it("규칙 설명은 config 값을 그대로 보여 준다", () => {
    const text = trendRuleLines("ko").join(" ");
    for (const value of [`최근 ${T.window}경기`, `${T.minRecentPa}타석`, "±0.080", "±1.50", `${T.minGames}경기 미만`]) expect(text).toContain(value);
  });
});
