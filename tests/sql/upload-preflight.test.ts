/**
 * 웹 업로드 사전 점검: 실제 API 핸들러(app/api/upload)를 운영 스키마 복제본(PGlite)에 돌린다.
 *  - 미리보기는 DB를 바꾸지 않는다
 *  - 미리보기 수치 = 실제 저장 뒤 DB에서 바뀐 행 수
 *  - 경기별 기록이 지워질 때는 확인 값 없이는 저장되지 않는다
 *  - 저장하면 console_audit_log에 전후 값이 남고, 기록에 실패해도 업로드는 끝난다
 * 선수 이름은 모두 가명이다.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import * as XLSX from "xlsx";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type SeasonRowCounts, type StatRowRef, type UploadPreview, classifyRows } from "@/lib/upload/ledger";
import { createPgliteSupabase, resetPgliteSupabaseCache } from "../helpers/pgliteSupabase";

let db: PGlite;

vi.mock("@supabase/supabase-js", () => ({ createClient: () => createPgliteSupabase(() => db) }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));

process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
process.env.SUPABASE_SERVICE_KEY = "test";
process.env.ADMIN_SESSION_SECRET = "test-secret";

const root = path.resolve(__dirname, "../..");
const sql = (file: string) => readFileSync(path.join(root, file), "utf8");

type Snapshot = { batting: StatRowRef[]; pitching: StatRowRef[]; players: number; games: number; audit: number };

async function snapshot(): Promise<Snapshot> {
  const rows = async (table: string) =>
    (await db.query<StatRowRef>(`select id, player_id, season, game_id from ${table} order by id`)).rows;
  const count = async (table: string) => Number((await db.query<{ n: number }>(`select count(*) n from ${table}`)).rows[0].n);
  return {
    batting: await rows("batting_stats"),
    pitching: await rows("pitching_stats"),
    players: await count("players"),
    games: await count("games"),
    audit: await count("console_audit_log").catch(() => -1),
  };
}

/** 저장 전후 스냅샷에서 실제로 추가·교체·삭제된 행 수를 시즌별로 센다 (미리보기와 같은 정의) */
function actualCounts(before: StatRowRef[], after: StatRowRef[]): SeasonRowCounts[] {
  const beforeIds = new Set(before.map((r) => r.id));
  const afterIds = new Set(after.map((r) => r.id));
  const classified = classifyRows(
    before.filter((r) => !afterIds.has(r.id)),
    after.filter((r) => !beforeIds.has(r.id))
  );
  const bySeason = new Map<string, SeasonRowCounts>();
  const at = (season: string | null) => {
    const key = season ?? "";
    if (!bySeason.has(key)) bySeason.set(key, { season: key, added: 0, replaced: 0, deleted: 0, deletedGameRows: 0 });
    return bySeason.get(key)!;
  };
  classified.added.forEach((r) => (at(r.season).added += 1));
  classified.replaced.forEach((r) => (at(r.season).replaced += 1));
  classified.deleted.forEach((r) => {
    at(r.season).deleted += 1;
    if (r.game_id !== null) at(r.season).deletedGameRows += 1;
  });
  return Array.from(bySeason.values()).sort((a, b) => a.season.localeCompare(b.season));
}

function workbookFile(name: string, sheets: Record<string, unknown[][]>) {
  const workbook = XLSX.utils.book_new();
  for (const [sheetName, rows] of Object.entries(sheets)) {
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), sheetName);
  }
  const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }) as Buffer;
  return new File([new Uint8Array(buffer)], name);
}

const BAT_HEADER = ["배번", "이름", "타석", "타수", "득점", "안타", "2루타", "3루타", "홈런", "타점", "볼넷", "사구", "삼진", "도루"];
const PIT_HEADER = ["배번", "이름", "승", "패", "세", "홀", "이닝", "피안타", "실점", "자책", "4사구", "사구", "삼진", "피홈런"];
const bat = (number: number, name: string, pa: number, ab: number, hits: number, bb = 0) =>
  [number, name, pa, ab, 1, hits, 0, 0, 0, 1, bb, 0, 1, 0];
const pit = (number: number, name: string, ip: number, er: number) => [number, name, 1, 0, 0, 0, ip, 3, er, er, 2, 0, 4, 0];

/** 시즌 합계만 있는 파일 */
function seasonTotalsFile(batting: unknown[][], pitching: unknown[][]) {
  return workbookFile("2026 시즌 누적.xlsx", { "2026": [BAT_HEADER, ...batting, [], PIT_HEADER, ...pitching] });
}

/** 시즌 합계 시트 + 날짜가 든 다른 시트: 경기별 기록까지 지우는 경로로 들어간다 (2026-12-14 사고와 같은 결과) */
function seasonTotalsWithDatedSheetFile(batting: unknown[][]) {
  return workbookFile("2026 시즌 누적.xlsx", {
    "2026": [BAT_HEADER, ...batting],
    메모: [["날짜", "상대팀", "이름", "비고"], ["2026-09-26", "가람", "가선수", "연습"]],
  });
}

async function post(file: File, fields: Record<string, string> = {}, cookie?: string) {
  const { POST } = await import("@/app/api/upload/route");
  const { NextRequest } = await import("next/server");
  const form = new FormData();
  form.append("file", file);
  form.append("season", "2026");
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  const request = new NextRequest("http://localhost/api/upload", {
    method: "POST",
    body: form,
    headers: cookie ? { cookie } : undefined,
  });
  const response = await POST(request);
  return { status: response.status, body: (await response.json()) as Record<string, unknown> & { preview?: UploadPreview; changes?: UploadPreview } };
}

async function adminCookie() {
  const { ADMIN_COOKIE, createSessionToken } = await import("@/lib/adminSession");
  return `${ADMIN_COOKIE}=${await createSessionToken("manager@example.com", "admin")}`;
}

async function seed() {
  await db.exec(`
    truncate console_audit_log;
    delete from batting_stats; delete from pitching_stats; delete from roster_uploads; delete from games; delete from players;
    insert into players (id, number, name, is_pitcher) values
      (1, 1, '가선수', false), (2, 2, '나선수', false), (3, 3, '다선수', false),
      (4, 11, '카선수', true), (5, 7, '옛선수', false);
    select setval(pg_get_serial_sequence('players', 'id'), 100);
    insert into games (id, date, opponent, season, result, score_us, score_them) values
      (27, '2026-09-26', '가람', '2026', 'W', 5, 3), (28, '2026-10-03', '나래', '2026', 'L', 2, 6);
    select setval(pg_get_serial_sequence('games', 'id'), 100);

    -- 2026 시즌 합계 행 (가·나·다 타자, 카 투수)
    insert into batting_stats (player_id, season, game_id, pa, ab, hits, bb, so) values
      (1, '2026', null, 10, 8, 3, 2, 1), (2, '2026', null, 9, 8, 2, 1, 2), (3, '2026', null, 4, 4, 1, 0, 1);
    insert into pitching_stats (player_id, season, game_id, ip, er, so, bb, ha) values (4, '2026', null, 6.0, 2, 5, 2, 4);

    -- 2026 경기별 행 (두 경기)
    insert into batting_stats (player_id, season, game_id, pa, ab, hits, bb, so) values
      (1, '2026', 27, 4, 3, 1, 1, 0), (2, '2026', 27, 4, 4, 1, 0, 1),
      (1, '2026', 28, 4, 3, 1, 1, 1), (2, '2026', 28, 3, 3, 0, 0, 1), (3, '2026', 28, 4, 4, 1, 0, 1);
    insert into pitching_stats (player_id, season, game_id, ip, er, so, bb, ha) values
      (4, '2026', 27, 3.0, 1, 3, 1, 2), (4, '2026', 28, 3.0, 1, 2, 1, 2);

    -- 다른 시즌: 어떤 업로드에서도 건드리면 안 된다
    insert into batting_stats (player_id, season, game_id, pa, ab, hits, bb, so) values (5, '2025', null, 20, 18, 6, 2, 3);
  `);
}

beforeAll(async () => {
  db = new PGlite();
  await db.exec(sql("tests/sql/replica.sql"));
  for (const file of ["001_audit_log_and_report_season", "002_decision_types", "003_rls_hardening", "005_game_sheet_v3", "006_console_writes"]) {
    await db.exec(sql(`sql/${file}.sql`));
  }
});

beforeEach(async () => {
  resetPgliteSupabaseCache(db);
  await seed();
});

describe("시즌 합계 파일", () => {
  // 가선수: 값 변경(교체), 나선수: 파일에 없음(삭제), 다선수: 교체, 새선수: 추가. 투수 카선수: 교체
  const file = () =>
    seasonTotalsFile(
      [bat(1, "가선수", 14, 11, 5, 3), bat(3, "다선수", 8, 8, 2), bat(21, "새선수", 3, 3, 1), bat(2, "다른이름", 2, 2, 0)],
      [pit(11, "카선수", 9.1, 3)]
    );

  it("미리보기는 DB를 바꾸지 않고, 추가·교체·삭제와 선수 변화를 알려 준다", async () => {
    const before = await snapshot();
    const { status, body } = await post(file(), { mode: "preview" });
    expect(status).toBe(200);
    expect(await snapshot()).toEqual(before);

    const preview = body.preview!;
    expect(preview.batting).toEqual([{ season: "2026", added: 2, replaced: 2, deleted: 1, deletedGameRows: 0 }]);
    expect(preview.pitching).toEqual([{ season: "2026", added: 0, replaced: 1, deleted: 0, deletedGameRows: 0 }]);
    expect(preview.gameRowsDeleted.rows).toBe(0);
    expect(preview.newPlayers).toEqual([{ number: 21, name: "새선수" }, { number: 2, name: "다른이름" }]);
    // #2는 이미 나선수의 배번이다
    expect(preview.numberConflicts).toEqual([{ number: 2, name: "다른이름", existingNames: ["나선수"] }]);
    // 나선수는 파일에 없어서 2026 시즌 합계 기록이 사라진다 (경기별 기록은 남는다)
    expect(preview.playersLosingRecords).toEqual([
      { playerId: 2, number: 2, name: "나선수", season: "2026", batting: 1, pitching: 0 },
    ]);
  });

  it("미리보기 수치가 실제 저장 결과와 같고, 변경 기록이 남는다", async () => {
    const { body: previewBody } = await post(file(), { mode: "preview" });
    const before = await snapshot();
    const { status, body } = await post(file(), {}, await adminCookie());
    const after = await snapshot();

    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.auditWarning).toBeUndefined();

    const preview = previewBody.preview!;
    expect(actualCounts(before.batting, after.batting)).toEqual(preview.batting);
    expect(actualCounts(before.pitching, after.pitching)).toEqual(preview.pitching);
    expect(after.players - before.players).toBe(preview.newPlayers.length);
    expect(body.changes).toEqual(preview);

    // 경기별 행과 다른 시즌은 그대로
    expect(after.batting.filter((r) => r.game_id !== null)).toEqual(before.batting.filter((r) => r.game_id !== null));
    expect(after.batting.filter((r) => r.season === "2025")).toEqual(before.batting.filter((r) => r.season === "2025"));

    const audit = (
      await db.query<{ actor: string; action: string; table_name: string; before: StatRowRef[] | null; after: unknown; note: string }>(
        "select actor, action, table_name, before, after, note from console_audit_log order by id"
      )
    ).rows;
    expect(audit.map((a) => `${a.action}/${a.table_name}`)).toEqual([
      "insert/players", "insert/players", "replace_season/batting_stats", "replace_season/pitching_stats",
    ]);
    expect(new Set(audit.map((a) => a.actor))).toEqual(new Set(["manager@example.com"]));
    expect(audit[2].note).toBe("2026 ← 2026 시즌 누적.xlsx (웹 업로드)");
    // before에는 지워진 행 전체가 들어 있어 되돌릴 수 있다
    const beforeRows = audit[2].before!;
    expect(beforeRows).toHaveLength(3);
    expect(beforeRows.find((r) => r.player_id === 2)).toMatchObject({ season: "2026", game_id: null, pa: 9, ab: 8, hits: 2 });
    expect(audit[2].after as unknown[]).toHaveLength(4);
  });

  it("변경 기록을 남기지 못해도 업로드는 끝나고 경고를 돌려준다", async () => {
    await db.exec("alter table console_audit_log rename to console_audit_log_off");
    try {
      const { status, body } = await post(file());
      expect(status).toBe(200);
      expect(body.success).toBe(true);
      expect(String(body.auditWarning)).toContain("변경 기록을 남기지 못했습니다");
      const saved = await db.query<{ pa: number }>("select pa from batting_stats where player_id = 1 and season = '2026' and game_id is null");
      expect(saved.rows).toEqual([{ pa: 14 }]);
    } finally {
      await db.exec("alter table console_audit_log_off rename to console_audit_log");
    }
  });
});

describe("경기별 기록이 지워지는 업로드", () => {
  const file = () => seasonTotalsWithDatedSheetFile([bat(1, "가선수", 14, 11, 5, 3), bat(2, "나선수", 12, 11, 3), bat(3, "다선수", 8, 8, 2)]);

  it("미리보기가 지워질 경기별 행 수와 선수 수를 알려 준다", async () => {
    const { body } = await post(file(), { mode: "preview" });
    expect(body.preview!.gameRowsDeleted).toEqual({ rows: 7, players: 4, batting: 5, pitching: 2 });
    expect(body.preview!.batting).toEqual([{ season: "2026", added: 0, replaced: 3, deleted: 5, deletedGameRows: 5 }]);
    expect(body.preview!.pitching).toEqual([{ season: "2026", added: 0, replaced: 0, deleted: 3, deletedGameRows: 2 }]);
    expect(body.preview!.playersLosingRecords).toEqual([
      { playerId: 4, number: 11, name: "카선수", season: "2026", batting: 0, pitching: 3 },
    ]);
  });

  it.each([
    ["확인 값 없음", {}],
    ["행 수가 다른 확인 값", { confirmGameRowDeletion: "6" }],
  ])("%s: 저장하지 않고 409를 돌려준다", async (_label, fields) => {
    const before = await snapshot();
    const { status, body } = await post(file(), fields);
    expect(status).toBe(409);
    expect(body.code).toBe("CONFIRM_GAME_ROW_DELETION");
    expect(body.preview!.gameRowsDeleted.rows).toBe(7);
    expect(await snapshot()).toEqual(before);
  });

  it("행 수를 정확히 확인하면 저장하고, 지워진 경기별 행이 변경 기록에 남는다", async () => {
    const { body: previewBody } = await post(file(), { mode: "preview" });
    const before = await snapshot();
    const { status, body } = await post(file(), { confirmGameRowDeletion: "7" });
    const after = await snapshot();

    expect(status).toBe(200);
    expect(actualCounts(before.batting, after.batting)).toEqual(previewBody.preview!.batting);
    expect(actualCounts(before.pitching, after.pitching)).toEqual(previewBody.preview!.pitching);
    expect(body.changes).toEqual(previewBody.preview);

    const logged = await db.query<{ n: number }>(
      "select count(*) n from console_audit_log a, jsonb_array_elements(a.before) row where a.table_name in ('batting_stats','pitching_stats') and row->>'game_id' is not null"
    );
    expect(Number(logged.rows[0].n)).toBe(7);
    expect(after.audit).toBe(before.audit + 2);
  });
});

describe("경기 기록지 (v3.0)", () => {
  const file = () =>
    new File([new Uint8Array(readFileSync(path.join(root, "tests/fixtures/game-v3/recalculated.xlsx")))], "10_17 VS 테스트팀 경기 기록.xlsx");

  it("새 경기: 미리보기 = 저장 결과, 다시 올리면 전부 교체이고 삭제 확인이 필요 없다", async () => {
    const first = await post(file(), { mode: "preview" });
    expect(first.body.preview!.newGames).toEqual([{ date: "2026-10-17", opponent: "테스트팀", season: "2026" }]);
    expect(first.body.preview!.batting).toEqual([{ season: "2026", added: 10, replaced: 0, deleted: 0, deletedGameRows: 0 }]);

    const before = await snapshot();
    const saved = await post(file());
    const after = await snapshot();
    expect(saved.status).toBe(200);
    expect(actualCounts(before.batting, after.batting)).toEqual(first.body.preview!.batting);
    expect(actualCounts(before.pitching, after.pitching)).toEqual(first.body.preview!.pitching);
    expect(after.players - before.players).toBe(first.body.preview!.newPlayers.length);
    expect(after.games - before.games).toBe(1);
    // 경기 기록지가 시즌 합계 행이나 '합계'라는 선수를 만들지 않는다 (이전에는 시트를 한 번 더 읽어 만들었다)
    expect(after.batting.filter((r) => r.game_id === null).length).toBe(before.batting.filter((r) => r.game_id === null).length);
    expect((await db.query("select 1 from players where name = '합계'")).rows).toEqual([]);

    const again = await post(file(), { mode: "preview" });
    expect(again.body.preview!.batting).toEqual([{ season: "2026", added: 0, replaced: 10, deleted: 0, deletedGameRows: 0 }]);
    expect(again.body.preview!.pitching).toEqual([{ season: "2026", added: 0, replaced: 3, deleted: 0, deletedGameRows: 0 }]);
    expect(again.body.preview!.gameRowsDeleted.rows).toBe(0);
    expect(again.body.preview!.newPlayers).toEqual([]);

    const resaved = await post(file());
    expect(resaved.status).toBe(200);
    expect(resaved.body.changes).toEqual(again.body.preview);
    const actions = await db.query<{ action: string }>("select distinct action from console_audit_log where table_name = 'batting_stats'");
    expect(actions.rows).toEqual([{ action: "replace_game" }]);
  });

  it("같은 경기에 다른 선수의 기록이 있었다면 그 행은 삭제로 세고 확인을 요구한다", async () => {
    await post(file());
    const game = await db.query<{ id: number }>("select id from games where opponent = '테스트팀'");
    await db.exec(`insert into batting_stats (player_id, season, game_id, pa, ab, hits) values (5, '2026', ${game.rows[0].id}, 3, 3, 1)`);

    const preview = await post(file(), { mode: "preview" });
    expect(preview.body.preview!.gameRowsDeleted).toEqual({ rows: 1, players: 1, batting: 1, pitching: 0 });
    expect(preview.body.preview!.playersLosingRecords).toEqual([
      { playerId: 5, number: 7, name: "옛선수", season: "2026", batting: 1, pitching: 0 },
    ]);
    expect((await post(file())).status).toBe(409);
    expect((await post(file(), { confirmGameRowDeletion: "1" })).status).toBe(200);
  });
});

describe("그 밖의 응답", () => {
  it("로스터 파일 미리보기: 새 선수와 빈 시즌 행만 추가되고 삭제는 없다", async () => {
    const roster = workbookFile("2026 Fall 로스터.xlsx", { Sheet1: [["배번", "이름"], [1, "가선수"], [30, "신입선수"]] });
    const before = await snapshot();
    const { status, body } = await post(roster, { mode: "preview" });
    expect(status).toBe(200);
    expect(await snapshot()).toEqual(before);
    expect(body.preview!.newPlayers).toEqual([{ number: 30, name: "신입선수" }]);
    expect(body.preview!.totals.deleted).toBe(0);
    expect(body.preview!.batting).toEqual([{ season: "2026", added: 1, replaced: 0, deleted: 0, deletedGameRows: 0 }]);

    const saved = await post(roster);
    expect(saved.status).toBe(200);
    expect(saved.body.changes).toEqual(body.preview);
  });

  it("읽을 수 없는 파일은 미리보기에서도 오류를 돌려주고 아무것도 바꾸지 않는다", async () => {
    const before = await snapshot();
    const { status, body } = await post(workbookFile("메모.xlsx", { Sheet1: [["아무", "내용"], ["없음", "없음"]] }), { mode: "preview" });
    expect(status).toBe(400);
    expect(body.error).toBeTruthy();
    expect(await snapshot()).toEqual(before);
  });
});
