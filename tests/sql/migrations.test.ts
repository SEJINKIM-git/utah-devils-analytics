/**
 * sql/001~006을 운영 스키마 복제본(PGlite = WASM Postgres)에 실제로 적용해 검증한다.
 * 운영 DB에서 발견된 문제(이중 행, 이닝 표기 오류, 학기 시즌 값, 열린 RLS)를 그대로 심어 두고 시작한다.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
const sql = (file: string) => readFileSync(path.join(root, file), "utf8");

/** 004 파일에서 주석 처리된 2단계 블록만 꺼낸다 */
function cleanupFixBlock() {
  const text = sql("sql/004_data_cleanup_REVIEW.sql");
  const match = text.match(/\/\*\s*([\s\S]*?)\*\//);
  if (!match) throw new Error("004 수정 블록을 찾지 못함");
  return match[1];
}

function cleanupPreviewBlock() {
  return sql("sql/004_data_cleanup_REVIEW.sql").split("/*")[0];
}

let db: PGlite;

async function asRole<T>(role: string, fn: () => Promise<T>): Promise<T> {
  await db.exec(`set role ${role}`);
  try {
    return await fn();
  } finally {
    // 실패로 트랜잭션이 깨졌으면 reset role도 거부되므로 롤백부터
    await db.exec("reset role").catch(async () => {
      await db.exec("rollback");
      await db.exec("reset role");
    });
  }
}

/** 트랜잭션 안에서 실행하고 항상 되돌린다 */
async function inRollback(fn: () => Promise<void>) {
  await db.exec("begin");
  try {
    await fn();
  } finally {
    await db.exec("rollback").catch(() => undefined);
  }
}

const count = async (q: string) => Number((await db.query<{ n: number }>(q)).rows[0].n);

async function seed() {
  await db.exec(`
    insert into players (id, number, name, is_pitcher) values
      (1, 52, '선수B', false),   -- 2022 #52 선수A 기록이 붙어 있는 레코드
      (2, 2, '투수C', true),
      (3, 11, '투수D', true),
      (4, 35, '투수E', true);

    insert into games (id, date, opponent, season) values
      (27, '2026-09-26', '선학', '2026'),
      (28, '2026-10-03', '사회인', '2026'),
      (29, '2026-10-24', '선학', '2026'),        -- 기록 업로드 전, 상황만 기록된 경기
      (40, '2025-09-26', '곤지암', 'Fall'),     -- 학기가 시즌 칸에 들어간 경기
      (41, '2025-03-14', '곤지암', 'Spring');

    -- 2022 시즌 요약 (경기별 행 없음) → 정리 대상 아님
    insert into batting_stats (player_id, season, game_id, pa, ab, hits, bb, so) values (1, '2022', null, 31, 25, 13, 6, 3);
    insert into pitching_stats (player_id, season, game_id, ip, er, so, bb, ha) values (3, '2023', null, 13.2, 7, 10, 5, 9);

    -- 2026: 경기별 행 + 같은 값의 요약 행 (이중 집계)
    insert into pitching_stats (player_id, season, game_id, ip, er, so, bb, ha) values
      (2, '2026', 27, 1.0, 0, 3, 0, 1),
      (2, '2026', 28, 3.3, 2, 3, 1, 2),        -- 소수 표기 3⅓
      (2, '2026', null, 1.0, 0, 3, 0, 1),
      (2, '2026', null, 3.3, 2, 3, 1, 2),
      (4, '2026', 28, 1.7, 3, 1, 2, 2);        -- 소수 표기 1⅔
    insert into batting_stats (player_id, season, game_id, pa, ab, hits, bb, so) values
      (2, '2026', 27, 4, 3, 2, 1, 0),
      (2, '2026', null, 4, 3, 2, 1, 0);

    -- 학기 시즌 값 + 0으로만 채워진 행
    insert into batting_stats (player_id, season, pa, ab, hits, bb, so) values (3, 'Spring', 0, 0, 0, 0, 0);
    insert into pitching_stats (player_id, season, ip, er, so, bb) values (3, 'Spring', 0, 0, 0, 0);

    -- Career 행의 불가능한 이닝 (표기끼리 더한 값) → 그대로 둔다
    insert into pitching_stats (player_id, season, ip, er, so, bb) values (4, 'Career', 85.4, 30, 70, 40);

    -- 상황 기록 (games에 ON DELETE CASCADE)
    insert into situations (game_id, season, inning, inning_half, base_state, out_count, score_us, score_them)
      values (29, '2026', 6, 'top', 1, 0, 3, 3);

    -- id를 직접 넣었으므로 시퀀스를 그 뒤로 옮긴다
    select setval(pg_get_serial_sequence('players', 'id'), 100);
    select setval(pg_get_serial_sequence('games', 'id'), 100);
  `);
}

beforeAll(async () => {
  db = new PGlite();
  await db.exec(sql("tests/sql/replica.sql"));
  await seed();
});

describe("적용 전 상태 (운영과 동일한 취약점 재현)", () => {
  it("anon이 (기록 업로드 전) 경기를 지우면 상황 기록까지 함께 사라진다", async () => {
    await inRollback(async () => {
      const deleted = await asRole("anon", () => db.query("delete from games where id = 29"));
      expect(deleted.affectedRows).toBe(1);
      expect(await count("select count(*) n from situations")).toBe(0);
    });
    expect(await count("select count(*) n from situations")).toBe(1);
  });

  it("anon이 조건 없는 delete로 선수 기록 전체를 지울 수 있다", async () => {
    await inRollback(async () => {
      const deleted = await asRole("anon", () => db.query("delete from batting_stats"));
      expect(deleted.affectedRows).toBeGreaterThan(0);
    });
  });

  it("enum에 없는 판단 유형(infield_in)은 저장이 실패한다", async () => {
    await expect(
      db.query(`insert into game_decisions (situation_id, season, decision_type, decision_summary)
                select id, '2026', 'infield_in', 'test' from situations limit 1`)
    ).rejects.toThrow();
  });

  it("players에는 position 칸이 없다 — 이전 선수 등록 코드는 이 때문에 항상 실패했고, 지금 코드의 payload는 성공한다", async () => {
    // 실패하는 문장은 트랜잭션 밖에서 (안에서 실패하면 트랜잭션이 깨진다)
    await expect(
      db.query("insert into players (number, name, is_pitcher, position) values (77, '테스트', false, 'P')")
    ).rejects.toThrow(/position/);
    await inRollback(async () => {
      // app/api/players/route.ts · app/api/upload/route.ts가 보내는 그대로
      const ins = await db.query<{ id: number }>("insert into players (number, name, is_pitcher) values (77, '테스트', false) returning id");
      expect(ins.rows[0].id).toBeGreaterThan(0);
    });
  });
});

describe("001 감사 로그 · 시즌 교체 함수 · ai_reports.season", () => {
  beforeAll(async () => {
    await db.exec(sql("sql/001_audit_log_and_report_season.sql"));
  });

  it("ai_reports에 season 컬럼이 생긴다", async () => {
    await db.query("insert into ai_reports (report_type, season, summary) values ('team', '2026', 'x')");
    expect(await count("select count(*) n from ai_reports where season = '2026'")).toBe(1);
  });

  it("시즌 요약 행만 교체하고 경기별 행·다른 시즌은 건드리지 않으며 감사 로그를 남긴다", async () => {
    await inRollback(async () => {
    const res = await db.query<{ r: Record<string, number> }>(`select console_replace_season(
      '2022',
      '[{"player_id":1,"pa":31,"ab":25,"runs":11,"hits":13,"doubles":0,"triples":0,"hr":0,"rbi":5,"bb":6,"hbp":0,"so":3,"sb":14}]'::jsonb,
      '[]'::jsonb, 'tester@example.com', '2022.xlsx') r`);
    expect(res.rows[0].r).toMatchObject({ batting: 1, pitching: 0, before_batting: 1, before_pitching: 0 });
    expect(await count("select count(*) n from batting_stats where season = '2022' and runs = 11")).toBe(1);
    expect(await count("select count(*) n from batting_stats where season = '2026' and game_id is not null")).toBe(1);
    expect(await count("select count(*) n from console_audit_log where actor = 'tester@example.com'")).toBe(2);
    });
  });

  it("중간에 실패하면 전체가 롤백되어 기존 기록이 남는다", async () => {
    await expect(
      db.query(`select console_replace_season('2022',
        '[{"player_id":9999,"pa":1,"ab":1,"runs":0,"hits":0,"doubles":0,"triples":0,"hr":0,"rbi":0,"bb":0,"hbp":0,"so":0,"sb":0}]'::jsonb,
        '[]'::jsonb, 't', 'bad.xlsx')`)
    ).rejects.toThrow(); // 없는 선수 → FK 오류
    expect(await count("select count(*) n from batting_stats where season = '2022' and pa = 31")).toBe(1);
  });

  it("배번·이름만 준 행은 같은 트랜잭션에서 선수를 만들고(타자·투수 블록에 같이 나와도 1명), games·situations는 건드리지 않는다", async () => {
    await inRollback(async () => {
      const gamesBefore = await count("select count(*) n from games");
      const stat = '"pa":4,"ab":3,"runs":1,"hits":2,"doubles":0,"triples":0,"hr":0,"rbi":1,"bb":1,"hbp":0,"so":0,"sb":0';
      const pit = '"w":1,"l":0,"sv":0,"hld":0,"ip":5,"ha":3,"runs_allowed":1,"er":1,"bb":2,"hbp":0,"so":6,"hr_allowed":0';
      const res = await db.query<{ r: Record<string, number> }>(`select console_replace_season('2024',
        '[{"number":99,"name":"새선수","is_pitcher":false,${stat}}, {"player_id":2,"set_pitcher":true,${stat}}]'::jsonb,
        '[{"number":99,"name":"새선수","is_pitcher":true,${pit}}]'::jsonb, 'ops@test', '2024.xlsx') r`);
      expect(res.rows[0].r).toMatchObject({ batting: 2, pitching: 1, new_players: 1 });
      const created = (await db.query<{ id: number; is_pitcher: boolean }>("select id, is_pitcher from players where number = 99 and name = '새선수'")).rows;
      expect(created).toHaveLength(1);
      expect(await count(`select count(*) n from batting_stats where season = '2024' and player_id = ${created[0].id}`)).toBe(1);
      expect(await count(`select count(*) n from pitching_stats where season = '2024' and player_id = ${created[0].id}`)).toBe(1);
      // 기존 선수(투수C)는 이름·배번 그대로
      expect((await db.query<{ name: string; number: number }>("select name, number from players where id = 2")).rows[0]).toEqual({ name: "투수C", number: 2 });
      expect(await count("select count(*) n from console_audit_log where action = 'insert' and table_name = 'players' and actor = 'ops@test'")).toBe(1);
      expect(await count("select count(*) n from games")).toBe(gamesBefore);
      expect(await count("select count(*) n from situations")).toBe(1);
    });
  });

  it("이름만 준 행(배번 없는 기록지)에서 선수가 새로 생기면 임시 배번 900번대를 받는다", async () => {
    await inRollback(async () => {
      const stat = '"pa":1,"ab":1,"runs":0,"hits":0,"doubles":0,"triples":0,"hr":0,"rbi":0,"bb":0,"hbp":0,"so":1,"sb":0';
      await db.query(`select console_replace_season('2024', '[{"name":"신인A",${stat}},{"name":"신인B",${stat}}]'::jsonb, '[]'::jsonb, 't', 'x')`);
      const nums = (await db.query<{ number: number }>("select number from players where name in ('신인A','신인B') order by number")).rows.map((r) => r.number);
      expect(nums).toEqual([900, 901]);
    });
  });

  it("연도가 아닌 시즌 값은 거부한다", async () => {
    await expect(db.query("select console_replace_season('Spring', '[]', '[]', 't', 'x')")).rejects.toThrow(/20XX/);
  });

  it("anon은 시즌 교체 함수를 호출할 수 없다", async () => {
    await expect(asRole("anon", () => db.query("select console_replace_season('2022', '[]', '[]', 't', 'x')"))).rejects.toThrow(
      /permission denied/
    );
  });
});

describe("002 판단 유형", () => {
  beforeAll(async () => {
    await db.exec(sql("sql/002_decision_types.sql"));
  });

  it("infield_in, no_doubles를 저장할 수 있다", async () => {
    for (const t of ["infield_in", "no_doubles"]) {
      await db.query(`insert into game_decisions (situation_id, season, decision_type, decision_summary)
                      select id, '2026', '${t}', 'test' from situations limit 1`);
    }
    expect(await count("select count(*) n from game_decisions")).toBe(2);
  });
});

describe("003 RLS 강화", () => {
  beforeAll(async () => {
    await db.exec(sql("sql/003_rls_hardening.sql"));
  });

  it("anon은 경기를 지우거나 고칠 수 없다 (상황 기록 보존)", async () => {
    const del = await asRole("anon", () => db.query("delete from games where id = 29"));
    expect(del.affectedRows).toBe(0);
    const upd = await asRole("anon", () => db.query("update games set opponent = 'x' where id = 29"));
    expect(upd.affectedRows).toBe(0);
    expect(await count("select count(*) n from situations")).toBe(1);
  });

  it("anon은 기록·선수·명단·라인업을 지우거나 추가할 수 없다", async () => {
    for (const table of ["batting_stats", "pitching_stats", "players", "roster_uploads", "lineups"]) {
      const del = await asRole("anon", () => db.query(`delete from ${table}`));
      expect(del.affectedRows, table).toBe(0);
    }
    await expect(asRole("anon", () => db.query("insert into players (number, name) values (1, 'x')"))).rejects.toThrow(
      /row-level security/
    );
  });

  it("공개 읽기(경기·상황)는 유지된다", async () => {
    expect(await asRole("anon", () => count("select count(*) n from games"))).toBe(5);
    expect(await asRole("anon", () => count("select count(*) n from situations"))).toBe(1);
  });

  it("서버(service_role)는 계속 쓰고 지울 수 있다", async () => {
    await inRollback(async () => {
      const ins = await asRole("service_role", () => db.query("insert into players (number, name) values (77, '테스트') returning id"));
      expect(ins.rows.length).toBe(1);
      const del = await asRole("service_role", () => db.query("delete from players where number = 77"));
      expect(del.affectedRows).toBe(1);
    });
  });
});

describe("004 데이터 정리", () => {
  it("미리보기 쿼리가 대상을 정확히 찾는다", async () => {
    const results = await db.exec(cleanupPreviewBlock());
    const rowsOf = (i: number) => results[i].rows as Record<string, unknown>[];
    expect(rowsOf(0)).toHaveLength(2); // (A) Fall/Spring 경기
    expect(rowsOf(1)).toHaveLength(2); // (B) batting/pitching 'Spring'
    expect(rowsOf(2).map((r) => Number(r["현재"])).sort()).toEqual([1.7, 3.3, 3.3]); // (C) Career 85.4 제외
    expect(rowsOf(3).map((r) => Number(r.count)).reduce((a, b) => a + b, 0)).toBe(3); // (D) 요약 행 3개
  });

  it("수정 블록이 문제만 고치고 정상 기록은 보존한다", async () => {
    await db.exec(cleanupFixBlock());

    const games = (await db.query<{ id: number; season: string }>("select id, season from games where id in (40, 41) order by id")).rows;
    expect(games).toEqual([{ id: 40, season: "2025" }, { id: 41, season: "2025" }]);

    expect(await count("select count(*) n from batting_stats where season = 'Spring'")).toBe(0);
    expect(await count("select count(*) n from pitching_stats where season = 'Spring'")).toBe(0);

    const ips = (await db.query<{ ip: string }>("select ip::text from pitching_stats where season = '2026' order by game_id, ip")).rows.map((r) => Number(r.ip));
    expect(ips).toEqual([1, 1.2, 3.1]); // 1.0, 1.7→1.2, 3.3→3.1 / 요약 행 삭제
    expect(await count("select count(*) n from pitching_stats where season = 'Career' and ip = 85.4")).toBe(1);

    expect(await count("select count(*) n from batting_stats where season = '2026' and game_id is null")).toBe(0);
    expect(await count("select count(*) n from batting_stats where season = '2026' and game_id is not null")).toBe(1);
    expect(await count("select count(*) n from batting_stats where season = '2022'")).toBe(1);
    expect(await count("select count(*) n from pitching_stats where season = '2023' and ip = 13.2")).toBe(1);
    expect(await count("select count(*) n from situations")).toBe(1);
  });

  it("다시 실행해도 결과가 같다 (멱등)", async () => {
    const before = (await db.query("select id, ip from pitching_stats order by id")).rows;
    await db.exec(cleanupFixBlock());
    expect((await db.query("select id, ip from pitching_stats order by id")).rows).toEqual(before);
  });
});

describe("005 경기 기록지 v3.0", () => {
  const game = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({ date: "2026-10-24", opponent: "선학", is_home: false, location: "테스트구장", score_us: 4, score_them: 2, result: "W", ...extra });
  const bat = (overrides: Record<string, number> = {}) =>
    JSON.stringify([{ player_id: 1, pa: 5, ab: 3, runs: 1, hits: 3, doubles: 1, triples: 0, hr: 0, rbi: 2, bb: 1, hbp: 0, so: 0, sb: 1, sf: 1, sh: 0, ci: 0, ...overrides }]);
  const pit = JSON.stringify([{ player_id: 2, w: 1, l: 0, sv: 0, hld: 0, ip: 4, ha: 3, runs_allowed: 2, er: 1, bb: 2, hbp: 1, so: 5, hr_allowed: 1, pitches: 60 }]);

  beforeAll(async () => {
    await db.exec(sql("sql/005_game_sheet_v3.sql"));
  });

  it("희생플라이·희생번트·포수방해·투구수 칸이 생기고, 기존 행은 NULL(구분 정보 없음)이다", async () => {
    expect(await count("select count(*) n from batting_stats where sf is null and sh is null and ci is null")).toBe(
      await count("select count(*) n from batting_stats")
    );
    expect(await count("select count(*) n from pitching_stats where pitches is null")).toBe(
      await count("select count(*) n from pitching_stats")
    );
  });

  it("기존 경기(상황 기록 있음)에 기록을 넣고 경기 정보를 갱신하며, 상황 기록은 보존한다", async () => {
    const r = (await db.query<{ r: Record<string, unknown> }>(
      `select console_replace_game('2026', '${game()}'::jsonb, '${bat()}'::jsonb, '${pit}'::jsonb, 'ops@test', '10_24 VS 선학 경기 기록.xlsx') r`
    )).rows[0].r;
    expect(r).toMatchObject({ game_id: 29, created: false, batting: 1, pitching: 1 });
    const g = (await db.query<Record<string, unknown>>("select is_home, location, score_us, score_them, result from games where id = 29")).rows[0];
    expect(g).toEqual({ is_home: false, location: "테스트구장", score_us: 4, score_them: 2, result: "W" });
    expect(await count("select count(*) n from batting_stats where game_id = 29 and sf = 1 and sh = 0 and ci = 0")).toBe(1);
    expect(await count("select count(*) n from pitching_stats where game_id = 29 and pitches = 60")).toBe(1);
    expect(await count("select count(*) n from situations where game_id = 29")).toBe(1);
    expect(await count("select count(*) n from console_audit_log where action = 'replace_game'")).toBe(3);
  });

  it("같은 경기를 다시 올리면 교체된다 (멱등, 중복 행 없음)", async () => {
    await db.query(`select console_replace_game('2026', '${game()}'::jsonb, '${bat({ hits: 2 })}'::jsonb, '${pit}'::jsonb, 'ops@test', 'v2')`);
    expect(await count("select count(*) n from batting_stats where game_id = 29")).toBe(1);
    expect(await count("select count(*) n from batting_stats where game_id = 29 and hits = 2")).toBe(1);
    expect(await count("select count(*) n from games where date = '2026-10-24' and opponent = '선학'")).toBe(1);
  });

  it("새 경기는 만들어진다", async () => {
    const r = (await db.query<{ r: Record<string, unknown> }>(
      `select console_replace_game('2026', '${game({ date: "2026-10-31", opponent: "새상대" })}'::jsonb, '${bat()}'::jsonb, '[]'::jsonb, 't', 'x') r`
    )).rows[0].r;
    expect(r).toMatchObject({ created: true, batting: 1, pitching: 0 });
  });

  it("경기 날짜와 시즌이 다르면 거부한다 (파일명·시즌 실수 방지)", async () => {
    await expect(
      db.query(`select console_replace_game('2025', '${game()}'::jsonb, '[]'::jsonb, '[]'::jsonb, 't', 'x')`)
    ).rejects.toThrow(/시즌/);
  });

  it("중간에 실패하면 이전 기록이 그대로 남는다", async () => {
    await expect(
      db.query(`select console_replace_game('2026', '${game()}'::jsonb, '${bat()}'::jsonb,
        '[{"player_id":9999,"w":0,"l":0,"sv":0,"hld":0,"ip":1,"ha":0,"runs_allowed":0,"er":0,"bb":0,"hbp":0,"so":0,"hr_allowed":0,"pitches":5}]'::jsonb, 't', 'bad')`)
    ).rejects.toThrow();
    expect(await count("select count(*) n from batting_stats where game_id = 29 and hits = 2")).toBe(1);
  });

  it("anon은 호출할 수 없다", async () => {
    await expect(
      asRole("anon", () => db.query(`select console_replace_game('2026', '${game()}'::jsonb, '[]', '[]', 't', 'x')`))
    ).rejects.toThrow(/permission denied/);
  });

  it("이름만 있는 신규 선수는 같은 트랜잭션에서 임시 배번으로 만들어지고, 타자·투수 양쪽에 나와도 1명이다", async () => {
    const newBat = bat().replace('"player_id":1,', '"name":"신인투수","is_pitcher":true,');
    const newPit = pit.replace('"player_id":2,', '"name":"신인투수","is_pitcher":true,');
    const r = (await db.query<{ r: Record<string, unknown> }>(
      `select console_replace_game('2026', '${game({ date: "2026-11-07", opponent: "신규상대" })}'::jsonb,
        '${newBat}'::jsonb, '${newPit}'::jsonb, 'ops@test', 'new.xlsx') r`
    )).rows[0].r;
    expect(r).toMatchObject({ created: true, batting: 1, pitching: 1, new_players: 1 });
    const rows = (await db.query<{ id: number; number: number; is_pitcher: boolean }>("select id, number, is_pitcher from players where name = '신인투수'")).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].number).toBeGreaterThanOrEqual(900);
    expect(rows[0].is_pitcher).toBe(true);
    expect(await count(`select count(*) n from pitching_stats where player_id = ${rows[0].id} and pitches = 60`)).toBe(1);
  });
});

describe("006 콘솔 쓰기 함수 (변경 + 감사 로그가 한 트랜잭션)", () => {
  beforeAll(async () => {
    await db.exec(sql("sql/006_console_writes.sql"));
  });

  it("셀 수정: 허용된 칸만 바꾸고 전/후 값을 감사 로그에 남긴다", async () => {
    const row = (await db.query<{ id: number }>("select id from pitching_stats where season = '2023' and ip = 13.2")).rows[0];
    const n = (await db.query<{ n: number }>(
      `select console_update_rows('pitching_stats',
        '[{"id":${row.id},"after":{"ip":13.1,"er":6,"player_id":999},"note":"기록지 재확인"}]'::jsonb, 'ops@test') n`
    )).rows[0].n;
    expect(Number(n)).toBe(1);
    const after = (await db.query<{ ip: string; er: number; player_id: number }>(`select ip::text, er, player_id from pitching_stats where id = ${row.id}`)).rows[0];
    expect(after).toEqual({ ip: "13.1", er: 6, player_id: 3 }); // player_id는 허용 칸이 아니라 무시
    const log = (await db.query<{ before: Record<string, unknown>; after: Record<string, unknown>; note: string }>(
      "select before, after, note from console_audit_log where action = 'update' order by id desc limit 1"
    )).rows[0];
    expect(log.before).toEqual({ id: row.id, ip: 13.2, er: 7 });
    expect(log.after).toEqual({ id: row.id, ip: 13.1, er: 6 });
    expect(log.note).toBe("기록지 재확인");
  });

  it("허용되지 않은 테이블·없는 행은 거부한다", async () => {
    await expect(db.query(`select console_update_rows('games', '[{"id":27,"after":{"opponent":"x"}}]'::jsonb, 't')`)).rejects.toThrow(/수정할 수 없는/);
    await expect(db.query(`select console_update_rows('players', '[{"id":9999,"after":{"name":"x"}}]'::jsonb, 't')`)).rejects.toThrow(/행이 없습니다/);
  });

  it("상황 기록: LI 계산 → situations + game_decisions + 감사 로그", async () => {
    const before = await count("select count(*) n from game_decisions");
    const r = (await db.query<{ r: Record<string, unknown> }>(
      `select console_log_situation(
        '{"game_id":27,"season":"2026","inning":6,"inning_half":"top","base_state":1,"out_count":0,"score_us":3,"score_them":3,"batter_id":1,"pitcher_id":null,"context_note":"테스트"}'::jsonb,
        '{"decision_type":"bunt","decision_summary":"번트","rationale":"1점 승부","retrospective_eval":"pending"}'::jsonb, 'ops@test') r`
    )).rows[0].r;
    expect(r.situation_id).toBeTruthy();
    expect(r.decision_id).toBeTruthy();
    expect(Number(r.li)).toBe(1);
    expect(await count("select count(*) n from game_decisions")).toBe(before + 1);
    expect(await count("select count(*) n from situations where game_id = 27 and logged_by = 'ops@test' and leverage_index = 1.0")).toBe(1);
    expect(await count("select count(*) n from console_audit_log where action = 'insert' and table_name = 'situations'")).toBe(1);
  });

  it("AI 리포트 저장: 시즌과 함께 저장하고 감사 로그를 남긴다", async () => {
    const id = (await db.query<{ id: number }>(
      `select console_save_ai_report('{"report_type":"team","season":"2026","summary":"요약","strengths":"{}","improvements":"{}","training_plan":"x"}'::jsonb, 'ops@test') id`
    )).rows[0].id;
    expect(await count(`select count(*) n from ai_reports where id = ${id} and season = '2026' and report_type = 'team'`)).toBe(1);
    expect(await count("select count(*) n from console_audit_log where action = 'insert' and table_name = 'ai_reports'")).toBe(1);
    await expect(db.query(`select console_save_ai_report('{"summary":"x"}'::jsonb, 't')`)).rejects.toThrow(/report_type/);
  });

  it("anon은 세 함수 모두 호출할 수 없다", async () => {
    for (const call of [
      "select console_update_rows('players', '[]'::jsonb, 't')",
      "select console_log_situation('{}'::jsonb, null, 't')",
      "select console_save_ai_report('{\"report_type\":\"team\"}'::jsonb, 't')",
    ]) {
      await expect(asRole("anon", () => db.query(call)), call).rejects.toThrow(/permission denied/);
    }
  });
});

describe("007 상황 테이블 정리", () => {
  const exists = async (name: string) => (await db.query<{ r: string | null }>(`select to_regclass('public.${name}')::text r`)).rows[0].r !== null;
  const kept = ["players", "games", "batting_stats", "pitching_stats", "lineups", "ai_reports", "console_audit_log", "roster_uploads"];

  it("행이 남아 있으면 아무것도 지우지 않고 멈춘다", async () => {
    expect(await count("select count(*) n from situations")).toBeGreaterThan(0);
    await expect(db.exec(sql("sql/007_drop_situations.sql"))).rejects.toThrow(/행이 있습니다/);
    await db.exec("rollback").catch(() => {});
    for (const table of ["situations", "game_decisions"]) expect(await exists(table), table).toBe(true);
  });

  it("비어 있으면 상황 테이블·뷰·함수·enum만 지우고 나머지는 그대로다", async () => {
    const before: Record<string, number> = {};
    for (const table of kept) before[table] = await count(`select count(*) n from ${table}`);
    await db.exec("delete from game_decisions; delete from situations;");
    await db.exec(sql("sql/007_drop_situations.sql"));

    for (const name of ["situations", "game_decisions", "situation_options", "v_situation_decisions", "v_decision_stats"]) {
      expect(await exists(name), name).toBe(false);
    }
    expect(await count("select count(*) n from pg_proc where proname in ('console_log_situation', 'find_similar_cases', 'calculate_leverage')")).toBe(0);
    expect(await count("select count(*) n from pg_type where typname in ('decision_type', 'decision_outcome', 'retrospective_eval', 'leverage_class', 'side_type')")).toBe(0);
    for (const table of kept) expect(await count(`select count(*) n from ${table}`), table).toBe(before[table]);
    // 남은 콘솔 함수는 그대로 동작한다
    expect(await count("select count(*) n from pg_proc where proname in ('console_replace_season', 'console_replace_game', 'console_update_rows', 'console_save_ai_report')")).toBe(4);
  });

  it("두 번 실행해도 오류가 없다", async () => {
    await db.exec(sql("sql/007_drop_situations.sql"));
  });
});
