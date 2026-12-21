import { describe, expect, it } from "vitest";
import { isMissingSeasonColumn } from "@/lib/teamReports";

describe("팀 리포트 마이그레이션 감지", () => {
  it("season 컬럼이 없을 때의 오류를 알아본다", () => {
    expect(isMissingSeasonColumn({ code: "42703", message: 'column ai_reports.season does not exist' })).toBe(true);
    expect(isMissingSeasonColumn({ code: "PGRST204", message: "Could not find the 'season' column" })).toBe(true);
    expect(isMissingSeasonColumn({ code: "23505", message: "duplicate key" })).toBe(false);
    expect(isMissingSeasonColumn(null)).toBe(false);
  });
});
