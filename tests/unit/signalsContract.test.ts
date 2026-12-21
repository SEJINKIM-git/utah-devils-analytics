/**
 * 시그널 계약: 신뢰도 등급과 보정값이 콘솔(Python, console/tests/test_signals_contract.py)과 같다.
 * 사례 파일: tests/fixtures/contracts/signal-cases.json
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EMPTY_BATTING, EMPTY_PITCHING } from "@/lib/metrics";
import { SIGNAL_CONFIG } from "@/lib/signals/config";
import { confidenceFor, confidenceGrade, confidenceLabel, gradeRuleText } from "@/lib/signals/confidence";
import { shrink, shrinkValue } from "@/lib/signals/shrinkage";
import { duplicateExtraRecords, isValidIpNotation } from "@/lib/signals/alerts";

const cases = JSON.parse(readFileSync(path.resolve(__dirname, "../fixtures/contracts/signal-cases.json"), "utf8"));

describe("계약: 표본 신뢰도 등급", () => {
  for (const c of cases.confidence) {
    it(c.label, () => expect(confidenceGrade(c.kind, c.sample)).toBe(c.grade));
  }
});

describe("계약: 팀 평균 쪽으로 보정한 값", () => {
  for (const c of cases.shrinkage) {
    it(c.label, () => {
      const got = shrinkValue(c.code, c.success, c.sample, c.team_success, c.team_sample, c.team_players);
      if (c.value === null) return expect(got).toBeNull();
      expect(got).toBeCloseTo(c.value, 9);
      if (c.raw !== undefined) expect(Math.abs(got! - c.raw)).toBeLessThan(c.within);
    });
  }
});

describe("신뢰도 표시", () => {
  const batting = (pa: number) => ({ ...EMPTY_BATTING, pa, ab: pa, obp_den: pa });
  it("비율 지표에만 붙는다", () => {
    expect(confidenceFor("OBP", batting(17))).toEqual({ kind: "batting", sample: 17, grade: "medium" });
    expect(confidenceFor("H", batting(17))).toBeNull();
    expect(confidenceFor("OBP", null)).toBeNull();
  });
  it("투수는 아웃 수로 등급을 정하고 이닝으로 보여 준다", () => {
    const c = confidenceFor("ERA", { ...EMPTY_PITCHING, innings: 4 + 1 / 3 })!;
    expect(c).toEqual({ kind: "pitching", sample: 13, grade: "low" });
    expect(confidenceLabel(c, "ko")).toBe("4.1이닝 · 표본 적음");
  });
  it("색이 아니라 글자로 구분한다", () => {
    expect(confidenceLabel(confidenceFor("AVG", batting(17))!, "ko")).toBe("17타석 · 표본 보통");
    expect(confidenceLabel(confidenceFor("AVG", batting(9))!, "en")).toBe("9 PA · small sample");
  });
  it("등급 설명은 config 값을 그대로 쓴다", () => {
    const { medium, high } = SIGNAL_CONFIG.confidence.battingPa;
    expect(gradeRuleText("batting", "ko")).toContain(`타석 ${medium} 미만`);
    expect(gradeRuleText("batting", "ko")).toContain(`${high} 이상`);
    expect(gradeRuleText("pitching", "ko")).toContain("5이닝 미만");
  });
});

describe("보정값 (합계에서 계산)", () => {
  const team = { ...EMPTY_BATTING, pa: 400, ab: 350, hits: 100, bb: 45, hbp: 5, obp_den: 400 };
  const me = { ...EMPTY_BATTING, pa: 17, ab: 14, hits: 5, bb: 3, hbp: 0, obp_den: 17 };
  it("출루율 분모는 행마다 정해 더한 obp_den을 쓴다", () => {
    const s = shrink("OBP", me, team, 12)!;
    expect(s.value).toBeCloseTo((8 + 20 * 0.375) / 37, 12);
    expect(s.display).toBe("0.419");
    expect(s.teamDisplay).toBe("0.375");
    expect(s.sample).toBe(17);
  });
  it("원래 합계를 바꾸지 않는다", () => {
    const before = JSON.stringify(me);
    shrink("AVG", me, team, 12);
    expect(JSON.stringify(me)).toBe(before);
  });
  it("기록이 없거나 선수가 3명 미만이면 null", () => {
    expect(shrink("OBP", null, team, 12)).toBeNull();
    expect(shrink("OBP", me, team, SIGNAL_CONFIG.shrinkage.minPlayers - 1)).toBeNull();
  });
  it("ERA: 아웃당 자책을 보정한 뒤 5이닝 기준 ERA로 바꾼다", () => {
    const s = shrink("ERA", { ...EMPTY_PITCHING, innings: 3, er: 2 }, { ...EMPTY_PITCHING, innings: 100, er: 40 }, 5)!;
    expect(s.value).toBeCloseTo((6 / 39) * 15, 12);
    expect(s.teamDisplay).toBe("2.00");
  });
});

describe("계약: 데이터 이상 규칙 (콘솔 데이터 점검과 같은 판정)", () => {
  for (const c of cases.ip_notation) {
    it(`이닝 표기 ${c.label}`, () => expect(isValidIpNotation(c.ip)).toBe(c.valid));
  }
  for (const c of cases.duplicate_players) {
    it(`중복 선수 ${c.label}`, () => expect(duplicateExtraRecords(c.players)).toBe(c.extra));
  }
});
