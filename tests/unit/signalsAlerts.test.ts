/**
 * 경고: 규칙별 경계값, 근거, 기준일 이후 경기 무시. 가상 기록만 쓴다.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PLAYERS, batRow, game, gameDate, gamesUpToN, pitRow, pitchingGames } from "../fixtures/signals/dataset";
import { SIGNAL_CONFIG } from "@/lib/signals/config";
import { type AlertInput, DATA_RULES, buildAlerts, countAlerts, dataRule, duplicateExtraRecords, isValidIpNotation } from "@/lib/signals/alerts";
import { alertRuleLines } from "@/lib/signals/text";

const A = SIGNAL_CONFIG.alerts;
const input = (parts: Partial<AlertInput>): AlertInput => ({ players: PLAYERS, batting: [], pitching: [], games: gamesUpToN(6), ...parts });
const run = (parts: Partial<AlertInput>, asOf = gameDate(28)) => buildAlerts(input(parts), "2026", { asOf });
const rules = (parts: Partial<AlertInput>, asOf?: string) => run(parts, asOf).map((alert) => `${alert.rule}:${alert.severity}`);
const usual = { ip: 5, pitches: 40, bb: 1 };

describe("투구 부담", () => {
  it(`경계값: ${A.pitchLoad.pitches - 1}개는 경고 없음, ${A.pitchLoad.pitches}개는 확인 필요`, () => {
    expect(rules({ pitching: pitchingGames(2, [{ ip: 5, pitches: A.pitchLoad.pitches - 1 }]) })).toEqual([]);
    const alerts = run({ pitching: pitchingGames(2, [{ ip: 5, pitches: A.pitchLoad.pitches }]) });
    expect(alerts.map((alert) => `${alert.rule}:${alert.severity}`)).toEqual(["pitch-load:check"]);
    expect(alerts[0]).toMatchObject({ target: { playerId: 2, name: "나선수", gameId: "101", date: gameDate(1) }, href: "/players/2?season=2026" });
    expect(alerts[0].evidence[0]).toMatchObject({ code: "PITCHES", value: A.pitchLoad.pitches, baseline: null, sample: 0 });
    expect(alerts[0].evidence[0].threshold.ko).toContain(`${A.pitchLoad.pitches}개 이상`);
  });

  it("본인 평소의 1.5배: 정확히 1.5배면 참고, 바로 아래면 없음", () => {
    // 평소 40개 (이전 2경기) → 60개가 경계
    expect(rules({ pitching: pitchingGames(2, [usual, usual, { ip: 5, pitches: 59 }]) })).toEqual([]);
    const alerts = run({ pitching: pitchingGames(2, [usual, usual, { ip: 5, pitches: 60 }]) });
    expect(alerts.map((alert) => `${alert.rule}:${alert.severity}`)).toEqual(["pitch-load:info"]);
    expect(alerts[0].evidence[0]).toMatchObject({ value: 60, baseline: 40, sample: 2 });
    expect(alerts[0].detail.ko).toContain("평소 40개 (이전 2경기)");
  });

  it(`평소는 이전 ${A.minPriorGames}경기 이상이 있어야 구한다`, () => {
    expect(rules({ pitching: pitchingGames(2, [usual, { ip: 5, pitches: 70 }]) })).toEqual([]);
  });

  it("투구 수가 기록되지 않은 경기는 보지 않고, 평소에도 넣지 않는다", () => {
    expect(rules({ pitching: pitchingGames(2, [{ ip: 9 }, { ip: 9, pitches: null }]) })).toEqual([]);
    // 투구 수가 있는 이전 경기는 1개뿐 → 평소 값 없음
    expect(rules({ pitching: pitchingGames(2, [usual, { ip: 5 }, { ip: 5, pitches: 70 }]) })).toEqual([]);
  });

  it(`최근 ${A.recentGames}경기만 살핀다`, () => {
    const lines = [{ ip: 5, pitches: 95 }, usual, usual, usual];
    expect(rules({ pitching: pitchingGames(2, lines) })).toEqual([]); // 95개 경기는 4경기 전
    expect(rules({ pitching: pitchingGames(2, lines.slice(0, 3)) })).toEqual(["pitch-load:check"]);
  });
});

describe("제구 급변", () => {
  const walks = (count: number, hbp = 0) => ({ ip: 4, bb: count, hbp });
  it(`경계값: 볼넷+사구 ${A.controlSwing.walksPlusHbp - 1}개는 없음, ${A.controlSwing.walksPlusHbp}개이고 평소의 2배면 확인 필요`, () => {
    // 평소 2개
    expect(rules({ pitching: pitchingGames(2, [walks(2), walks(2), walks(A.controlSwing.walksPlusHbp - 1)]) })).toEqual([]);
    const alerts = run({ pitching: pitchingGames(2, [walks(2), walks(2), walks(3, 1)]) });
    expect(alerts.map((alert) => `${alert.rule}:${alert.severity}`)).toEqual(["control-swing:check"]);
    expect(alerts[0].evidence[0]).toMatchObject({ code: "BB+HBP", value: 4, baseline: 2, sample: 2 });
  });

  it("4개 이상이어도 평소의 2배가 안 되면 없음", () => {
    expect(rules({ pitching: pitchingGames(2, [walks(2), walks(3), walks(4)]) })).toEqual([]); // 평소 2.5 → 5개부터
    expect(rules({ pitching: pitchingGames(2, [walks(2), walks(3), walks(5)]) })).toEqual(["control-swing:check"]);
  });

  it("이전 경기가 모자라면 평소를 알 수 없어 경고하지 않는다", () => {
    expect(rules({ pitching: pitchingGames(2, [walks(1), walks(6)]) })).toEqual([]);
  });
});

describe("기준일 이후 경기는 쓰지 않는다", () => {
  const lines = [usual, usual, usual, { ip: 5, pitches: 120, bb: 7 }];
  it("기준일 뒤의 경기는 경고하지 않고, 기준일을 옮기면 나온다", () => {
    expect(rules({ pitching: pitchingGames(2, lines) }, gameDate(3))).toEqual([]);
    expect(rules({ pitching: pitchingGames(2, lines) }, gameDate(4))).toEqual(["pitch-load:check", "control-swing:check"]);
  });
  it("평소 값에 그 경기 뒤의 기록이 섞이지 않는다", () => {
    // 3번째 경기 60개: 앞의 두 경기 평균 40 → 1.5배. 뒤에 100개 경기가 있어도 3번째 경기의 평소는 40 그대로
    const alerts = run({ pitching: pitchingGames(2, [usual, usual, { ip: 5, pitches: 60 }, { ip: 5, pitches: 100 }]) });
    expect(alerts.find((alert) => alert.target.gameId === "103")?.evidence[0]).toMatchObject({ value: 60, baseline: 40, sample: 2 });
  });
  it("날짜가 없는 경기의 기록은 쓰지 않는다", () => {
    expect(rules({ games: [game(1, { date: null })], pitching: [pitRow(2, "2026", 101, { ip: 5, pitches: 130 })] })).toEqual([]);
  });
  it("다른 시즌 기록은 보지 않는다", () => {
    expect(rules({ pitching: [pitRow(2, "2025", null, { ip: 13.5 })] })).toEqual([]);
  });
});

describe("데이터 이상", () => {
  it("이닝 표기: .0 .1 .2 만 맞다", () => {
    for (const ip of [0, 5, 4.1, 46.2, "3.2", null]) expect(isValidIpNotation(ip), String(ip)).toBe(true);
    for (const ip of [2.3, 13.5, 85.4, 1.25, -1]) expect(isValidIpNotation(ip), String(ip)).toBe(false);
    const alerts = run({ pitching: [pitRow(2, "2026", 101, { ip: 2.3 }), pitRow(4, "2026", 101, { ip: 2.2 })] });
    expect(alerts.map((alert) => alert.rule)).toEqual(["ip-notation"]);
    expect(alerts[0]).toMatchObject({ severity: "check", target: { playerId: 2 } });
    expect(alerts[0].evidence[0]).toMatchObject({ code: "IP", value: "2.3" });
  });

  it("타수 > 타석, 안타 > 타수 (같으면 정상)", () => {
    expect(rules({ batting: [batRow(1, "2026", 101, { pa: 4, ab: 4, hits: 4 })] })).toEqual([]);
    expect(rules({ batting: [batRow(1, "2026", 101, { pa: 3, ab: 4, hits: 1 })] })).toEqual(["ab-over-pa:check"]);
    expect(rules({ batting: [batRow(1, "2026", 101, { pa: 4, ab: 3, hits: 4 })] })).toEqual(["hits-over-ab:check"]);
    // 시즌 요약 행도 점검한다
    expect(rules({ batting: [batRow(1, "2026", null, { pa: 10, ab: 12, hits: 13 })] })).toEqual(["ab-over-pa:check", "hits-over-ab:check"]);
  });

  it("타자 득점 합 ≠ 경기 점수 (점수가 적힌 경기만)", () => {
    const batting = [batRow(1, "2026", 101, { ab: 4, hits: 2, runs: 2 }), batRow(3, "2026", 101, { ab: 4, hits: 1, runs: 1 })];
    expect(rules({ games: [game(1, { score_us: 3 })], batting })).toEqual([]);
    expect(rules({ games: [game(1)], batting })).toEqual([]); // 점수 없음 → 비교하지 않는다
    const alerts = run({ games: [game(1, { score_us: 5 })], batting });
    expect(alerts.map((alert) => alert.rule)).toEqual(["runs-mismatch"]);
    expect(alerts[0].evidence[0]).toMatchObject({ code: "R", value: 3, baseline: 5, sample: 2 });
    expect(alerts[0].detail.ko).toContain("타자 득점 합 3 ≠ 경기 점수 5");
  });

  it("같은 (배번, 이름) 선수 레코드가 둘이면 참고로 알린다", () => {
    const players = [...PLAYERS, { id: 11, number: 7, name: "가 선수", is_pitcher: false }];
    expect(duplicateExtraRecords(players)).toBe(1);
    const alerts = run({ players });
    expect(alerts.map((alert) => `${alert.rule}:${alert.severity}`)).toEqual(["duplicate-player:info"]);
    expect(alerts[0].target.playerId).toBe(11); // 가장 최근 레코드
    expect(alerts[0].detail.ko).toContain("id 1, 11");
  });

  it("검수 상태가 주어지면 '검수 완료'가 아닌 경기를 알린다 (지금 DB에는 상태가 없다)", () => {
    expect(rules({})).toEqual([]);
    expect(rules({ reviewStatus: new Map([["101", "검수 완료"], ["102", "확인 필요"]]) })).toEqual(["unreviewed-game:info"]);
  });

  it("확인 필요가 참고보다 먼저 나오고, 종류별로 센다", () => {
    const alerts = run({
      players: [...PLAYERS, { id: 11, number: 7, name: "가선수", is_pitcher: false }],
      pitching: [...pitchingGames(2, [usual, usual, { ip: 5, pitches: 60 }]), pitRow(4, "2026", 103, { ip: 1.4, pitches: 90 })],
    });
    expect(alerts.map((alert) => alert.severity)).toEqual(["check", "check", "info", "info"]);
    expect(countAlerts(alerts)).toMatchObject({ total: 4, check: 2, info: 2, byRule: { "pitch-load": 2, "ip-notation": 1, "duplicate-player": 1 } });
  });
});

describe("규칙 목록과 문구", () => {
  it("데이터 이상 규칙은 dataRules.json 한 곳에 있고 콘솔과 함께 쓰는 규칙이 표시돼 있다", () => {
    const cases = JSON.parse(readFileSync(path.resolve(__dirname, "../fixtures/contracts/signal-cases.json"), "utf8"));
    expect(DATA_RULES.filter((rule) => rule.shared).map((rule) => rule.id).sort()).toEqual([...cases.data_rules_shared].sort());
    expect(dataRule("ip-notation").ko).toBe("이닝 표기 오류(소수점 아래 3 이상)");
    expect(() => dataRule("없는 규칙")).toThrow();
  });
  it("경고 설명은 config 값을 그대로 보여 준다", () => {
    const text = alertRuleLines("ko").join(" ");
    for (const value of [`${A.pitchLoad.pitches}개`, `${A.pitchLoad.ratioToOwnAverage}배`, `${A.controlSwing.walksPlusHbp}개`, `${A.controlSwing.ratioToOwnAverage}배`, `${A.minPriorGames}경기`, `최근 ${A.recentGames}경기`]) expect(text).toContain(value);
  });
});
