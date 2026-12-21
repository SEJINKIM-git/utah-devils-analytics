/**
 * 타순 규칙 되돌아보기: 미래 정보를 쓰지 않는지, 자리 차이 계산, 빈 상태. 가상 기록만 쓴다.
 */
import { describe, expect, it } from "vitest";
import { batRow, game, gameDate } from "../fixtures/signals/dataset";
import { SIGNAL_CONFIG } from "@/lib/signals/config";
import { LINEUP_CAVEAT, LINEUP_SIZE, dayBefore, lineupReview, lineupRuleLines } from "@/lib/signals/lineupReview";
import { shrinkValue } from "@/lib/signals/shrinkage";

const players = Array.from({ length: 10 }, (_, index) => ({ id: index + 1, number: index + 1, name: `선수${index + 1}` }));
/** 경기 n: 선수 1~9가 기록지 순서대로. hits(선수 id, 경기) 로 안타 수를 정한다 (4타수) */
const gameRows = (n: number, hits: (playerId: number) => number, order = [1, 2, 3, 4, 5, 6, 7, 8, 9]) =>
  order.map((playerId) => batRow(playerId, "2026", 100 + n, { ab: 4, hits: hits(playerId) }));
const scored = (n: number, us: number, them: number) => game(n, { score_us: us, score_them: them, result: us > them ? "W" : "L" });

// 경기 1·2: 번호가 클수록 잘 친다 → 3번째 경기의 규칙 타순은 9,8,7,…,1
const rising = (playerId: number) => (playerId >= 7 ? 3 : playerId >= 4 ? 2 : 1);
const base = () => [...gameRows(1, rising), ...gameRows(2, rising), ...gameRows(3, () => 1)];
const games3 = [scored(1, 5, 3), scored(2, 2, 6), scored(3, 7, 7)];
const run = (batting: ReturnType<typeof batRow>[], games = games3, extra: Partial<Parameters<typeof lineupReview>[0]> = {}, asOf = gameDate(28)) =>
  lineupReview({ players, games, batting, ...extra }, "2026", { asOf });
const of = (review: ReturnType<typeof lineupReview>, n: number) => review.games.find((item) => item.gameId === String(100 + n))!;

describe("타순 규칙 되돌아보기", () => {
  it("경기 전날까지의 기록으로 보정 출루율이 높은 순서로 줄 세운다", () => {
    const third = of(run(base()), 3);
    expect(third).toMatchObject({ status: "ok", usedThrough: gameDate(2), priorGames: 2, priorPlayers: 9, actualSource: "record-order", scoreUs: 7, scoreThem: 7 });
    expect(third.actual.map((slot) => slot.playerId)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    // 같은 값이면 실제 순서를 지킨다: 7,8,9 (0.750) → 4,5,6 (0.500) → 1,2,3 (0.250)
    expect(third.rule.map((slot) => slot.playerId)).toEqual([7, 8, 9, 4, 5, 6, 1, 2, 3]);
    expect(third.rule.map((slot) => slot.slot)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(third.differentSlots).toBe(6); // 4·5·6번 자리는 그대로
    // 값은 shrinkage.ts 의 보정값 그대로: 선수 7 = 6출루/8, 팀 = 36/72
    expect(third.rule[0].shrunk).toBeCloseTo(shrinkValue("OBP", 6, 8, 36, 72, 9)!, 12);
    expect(third.rule[0]).toMatchObject({ sample: 8, shrunkDisplay: "0.571" });
  });

  it("미래 정보를 쓰지 않는다: 그 경기와 그 뒤 경기의 기록을 바꿔도 규칙 타순이 같다", () => {
    const before = of(run(base()), 3);
    // 3번째 경기 당일 기록과 그 뒤 경기를 정반대로 바꾼다 (번호가 작을수록 4안타)
    const flipped = [...gameRows(1, rising), ...gameRows(2, rising), ...gameRows(3, (id) => (id <= 3 ? 4 : 0)), ...gameRows(4, (id) => (id <= 3 ? 4 : 0))];
    const after = of(run(flipped, [...games3, scored(4, 1, 0)]), 3);
    expect(after.rule).toEqual(before.rule);
    expect(after.differentSlots).toBe(before.differentSlots);
    // 반대로 4번째 경기는 3번째 경기 기록을 쓴다 → 순서가 달라진다
    expect(of(run(flipped, [...games3, scored(4, 1, 0)]), 4).rule.map((slot) => slot.playerId)).not.toEqual(before.rule.map((slot) => slot.playerId));
  });

  it("미래 정보를 쓰지 않는다: 그 경기 이전 기록만 남긴 데이터와 결과가 같다", () => {
    const all = [...base(), ...gameRows(4, (id) => id % 4), ...gameRows(5, (id) => (id * 3) % 5)];
    const games = [...games3, scored(4, 3, 2), scored(5, 0, 9)];
    const full = run(all, games);
    for (const n of [2, 3, 4, 5]) {
      const cut = run(all.filter((row) => Number(row.game_id) <= 100 + n), games.slice(0, n));
      // 이전 경기만 남기고, 그 경기 당일 기록은 순서만 쓰도록 값을 지워도 같다
      const blank = run(all.filter((row) => Number(row.game_id) <= 100 + n).map((row) => (Number(row.game_id) === 100 + n ? { ...row, hits: 0, bb: 0, hbp: 0 } : row)), games.slice(0, n));
      expect(of(cut, n).rule, `경기 ${n}`).toEqual(of(full, n).rule);
      expect(of(blank, n).rule, `경기 ${n} (당일 값 지움)`).toEqual(of(full, n).rule);
    }
  });

  it("같은 날 다른 경기, 날짜 없는 경기, 시즌 요약 행은 쓰지 않는다", () => {
    const before = of(run(base()), 3);
    const sameDay = game(9, { date: gameDate(3) });
    const undated = game(8, { date: null });
    const extra = [
      ...gameRows(9, (id) => (id <= 3 ? 4 : 0)), // 같은 날 더블헤더
      ...gameRows(8, (id) => (id <= 3 ? 4 : 0)), // 날짜 없음
      ...[1, 2, 3].map((id) => batRow(id, "2026", null, { ab: 100, hits: 90 })), // 시즌 요약 (언제 기록인지 모름)
    ];
    expect(of(run([...base(), ...extra], [...games3, sameDay, undated]), 3).rule).toEqual(before.rule);
  });

  it("기준일 이후 경기는 목록에 없다", () => {
    expect(run(base(), games3, {}, gameDate(2)).games.map((item) => item.gameId)).toEqual(["102", "101"]);
  });

  it("첫 경기처럼 이전 기록이 없으면 규칙 타순을 만들지 않는다", () => {
    const review = run(base());
    expect(of(review, 1)).toMatchObject({ status: "no-prior-records", rule: [], differentSlots: null, priorGames: 0 });
    expect(of(review, 2)).toMatchObject({ status: "ok", priorGames: 1 });
  });

  it(`이전 기록이 있는 선수가 ${SIGNAL_CONFIG.shrinkage.minPlayers}명 미만이면 만들지 않는다`, () => {
    const batting = [...gameRows(1, () => 2, [1, 2]), ...gameRows(2, () => 1)];
    expect(of(run(batting, games3.slice(0, 2)), 2)).toMatchObject({ status: "no-prior-records", priorPlayers: 2 });
  });

  it("저장된 타순이 있으면 그것을 실제 타순으로 쓴다 (9명까지)", () => {
    const order = [9, 8, 7, 6, 5, 4, 3, 2, 1, 10];
    const third = of(run(base(), games3, { lineups: [{ game_id: 103, batting_order: order.map((player_id) => ({ player_id })) }] }), 3);
    expect(third.actualSource).toBe("saved");
    expect(third.actual).toHaveLength(LINEUP_SIZE);
    expect(third.actual.map((slot) => slot.playerId)).toEqual(order.slice(0, 9));
    expect(third.rule.map((slot) => slot.playerId)).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1]);
    expect(third.differentSlots).toBe(0);
  });

  it("타격 기록이 없는 경기는 타순이 없다고 표시한다", () => {
    expect(of(run(base(), [...games3, scored(4, 1, 2)]), 4)).toMatchObject({ status: "no-lineup", scoreUs: 1 });
  });

  it("경기별 기록이 없는 시즌은 빈 목록", () => {
    expect(lineupReview({ players, games: [], batting: [batRow(1, "2025", null, { ab: 40, hits: 12 })] }, "2025", { asOf: "2025-12-31" }).games).toEqual([]);
  });

  it("문구: 고정 안내와 규칙 설명, 금지어 없음", () => {
    expect(LINEUP_CAVEAT.ko).toBe("경기 수가 적어 규칙의 효과를 판단할 수 없습니다. 참고용입니다.");
    const text = [...lineupRuleLines("ko"), ...lineupRuleLines("en")].join(" ");
    expect(text).toContain(`${SIGNAL_CONFIG.shrinkage.OBP.k} × 팀 출루율`);
    for (const word of ["검증됨", "효과 입증", "최적", "승리 확률", "optimal", "win probability", "proven"]) expect(text).not.toContain(word);
    expect(dayBefore("2026-03-01")).toBe("2026-02-28");
  });
});
