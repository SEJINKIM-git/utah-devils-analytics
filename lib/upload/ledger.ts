/**
 * 웹 업로드 변경 장부.
 *
 * 업로드 코드는 저장할 때와 미리보기할 때 같은 경로를 지나가고, 지우거나 넣는 행을 모두 여기에 적는다.
 * 미리보기는 장부만 채우고 DB에는 쓰지 않는다. 그래서 미리보기 수치와 실제 저장 결과가 같은 코드에서 나온다.
 * 저장할 때는 같은 장부가 변경 기록(console_audit_log)의 전후 값이 된다.
 */

/** 저장 요청이 경기별 기록 삭제 확인 없이 왔을 때의 응답 코드 */
export const GAME_ROW_DELETION_CODE = "CONFIRM_GAME_ROW_DELETION";

export type StatTable = "batting_stats" | "pitching_stats";
export const STAT_TABLES: StatTable[] = ["batting_stats", "pitching_stats"];

export type StatRowRef = {
  id?: number;
  player_id: number | null;
  season: string | null;
  game_id: number | null;
  [column: string]: unknown;
};

export type LedgerPlayer = { id: number; number: number | null; name: string; is_pitcher?: boolean | null };
export type LedgerGame = { id: number; date: string; opponent: string; season: string };

export type UploadLedger = {
  deleted: Record<StatTable, StatRowRef[]>;
  inserted: Record<StatTable, StatRowRef[]>;
  newPlayers: LedgerPlayer[];
  updatedPlayers: { before: LedgerPlayer; after: LedgerPlayer }[];
  newGames: LedgerGame[];
  updatedGames: { before: Record<string, unknown>; after: Record<string, unknown> }[];
  /** 파일의 (배번, 이름)이 같은 배번의 기존 선수와 이름이 다르다 */
  numberConflicts: { number: number; name: string; existing: LedgerPlayer[] }[];
  /** 같은 이름의 선수 레코드가 이미 있다 (다른 배번이거나, 같은 배번으로 중복 등록) */
  sameNames: { number: number | null; name: string; existing: LedgerPlayer[] }[];
};

export function createLedger(): UploadLedger {
  return {
    deleted: { batting_stats: [], pitching_stats: [] },
    inserted: { batting_stats: [], pitching_stats: [] },
    newPlayers: [],
    updatedPlayers: [],
    newGames: [],
    updatedGames: [],
    numberConflicts: [],
    sameNames: [],
  };
}

export type SeasonRowCounts = {
  season: string;
  /** 새로 생기는 행 (같은 선수·경기의 기존 행이 없음) */
  added: number;
  /** 같은 선수·같은 경기(또는 같은 시즌 합계)의 기존 행을 새 값으로 바꿈 */
  replaced: number;
  /** 지워지고 다시 채워지지 않는 행 */
  deleted: number;
  /** deleted 중 경기별 행(game_id 있음) */
  deletedGameRows: number;
};

export type UploadPreview = {
  seasons: string[];
  batting: SeasonRowCounts[];
  pitching: SeasonRowCounts[];
  /** 다시 채워지지 않고 사라지는 경기별 기록. rows > 0 이면 저장 전에 사용자가 직접 확인해야 한다. */
  gameRowsDeleted: { rows: number; players: number; batting: number; pitching: number };
  newPlayers: { number: number | null; name: string }[];
  numberConflicts: { number: number; name: string; existingNames: string[] }[];
  sameNames: { number: number | null; name: string; existing: string[] }[];
  /** 파일에 없어서 그 시즌 기록이 사라지는 선수 */
  playersLosingRecords: { playerId: number; number: number | null; name: string; season: string; batting: number; pitching: number }[];
  newGames: { date: string; opponent: string; season: string }[];
  totals: { added: number; replaced: number; deleted: number };
};

const rowKey = (row: StatRowRef) => `${row.player_id ?? "?"}|${row.season ?? ""}|${row.game_id ?? "season"}`;

type Classified = { added: StatRowRef[]; replaced: StatRowRef[]; deleted: StatRowRef[] };

/**
 * 지운 행과 넣은 행을 (선수, 시즌, 경기)로 짝지어 추가·교체·삭제로 나눈다.
 * 같은 키의 행이 여러 개면(과거 이중 행) 개수만큼만 교체로 센다.
 */
export function classifyRows(deleted: StatRowRef[], inserted: StatRowRef[]): Classified {
  const remaining = new Map<string, number>();
  for (const row of inserted) remaining.set(rowKey(row), (remaining.get(rowKey(row)) ?? 0) + 1);

  const result: Classified = { added: [], replaced: [], deleted: [] };
  for (const row of deleted) {
    const left = remaining.get(rowKey(row)) ?? 0;
    if (left > 0) {
      remaining.set(rowKey(row), left - 1);
      result.replaced.push(row);
    } else {
      result.deleted.push(row);
    }
  }
  // 교체로 소진되지 않은 삽입 행이 추가다
  const consumed = new Map<string, number>();
  for (const row of result.replaced) consumed.set(rowKey(row), (consumed.get(rowKey(row)) ?? 0) + 1);
  for (const row of inserted) {
    const used = consumed.get(rowKey(row)) ?? 0;
    if (used > 0) consumed.set(rowKey(row), used - 1);
    else result.added.push(row);
  }
  return result;
}

function countBySeason(classified: Classified): SeasonRowCounts[] {
  const bySeason = new Map<string, SeasonRowCounts>();
  const at = (season: string | null) => {
    const key = season ?? "";
    if (!bySeason.has(key)) bySeason.set(key, { season: key, added: 0, replaced: 0, deleted: 0, deletedGameRows: 0 });
    return bySeason.get(key)!;
  };
  for (const row of classified.added) at(row.season).added += 1;
  for (const row of classified.replaced) at(row.season).replaced += 1;
  for (const row of classified.deleted) {
    at(row.season).deleted += 1;
    if (row.game_id !== null && row.game_id !== undefined) at(row.season).deletedGameRows += 1;
  }
  return Array.from(bySeason.values()).sort((a, b) => a.season.localeCompare(b.season));
}

const playerLabel = (p: LedgerPlayer) => `#${p.number ?? "?"} ${p.name}`;

/**
 * 장부 → 화면에 보여 줄 요약.
 * @param players 지워지는 행의 선수 이름을 붙이기 위한 선수 목록 (id → 배번·이름)
 */
export function summarizeLedger(ledger: UploadLedger, players: Map<number, LedgerPlayer>): UploadPreview {
  const bat = classifyRows(ledger.deleted.batting_stats, ledger.inserted.batting_stats);
  const pit = classifyRows(ledger.deleted.pitching_stats, ledger.inserted.pitching_stats);
  const batting = countBySeason(bat);
  const pitching = countBySeason(pit);

  const isGameRow = (row: StatRowRef) => row.game_id !== null && row.game_id !== undefined;
  const batGame = bat.deleted.filter(isGameRow);
  const pitGame = pit.deleted.filter(isGameRow);
  const gamePlayers = new Set([...batGame, ...pitGame].map((row) => row.player_id));

  // 파일에 없어서 기록이 사라지는 선수: 그 시즌에 지워지는 행은 있는데 새로 들어가는 행이 하나도 없다
  const insertedKeys = new Set(
    [...ledger.inserted.batting_stats, ...ledger.inserted.pitching_stats].map((row) => `${row.player_id}|${row.season ?? ""}`)
  );
  const losing = new Map<string, UploadPreview["playersLosingRecords"][number]>();
  const noteLoss = (row: StatRowRef, table: "batting" | "pitching") => {
    if (row.player_id === null || row.player_id === undefined) return;
    const key = `${row.player_id}|${row.season ?? ""}`;
    if (insertedKeys.has(key)) return;
    if (!losing.has(key)) {
      const player = players.get(row.player_id);
      losing.set(key, {
        playerId: row.player_id,
        number: player?.number ?? null,
        name: player?.name ?? `id ${row.player_id}`,
        season: row.season ?? "",
        batting: 0,
        pitching: 0,
      });
    }
    losing.get(key)![table] += 1;
  };
  bat.deleted.forEach((row) => noteLoss(row, "batting"));
  pit.deleted.forEach((row) => noteLoss(row, "pitching"));

  const dedupe = <T,>(items: T[], key: (item: T) => string) => {
    const seen = new Set<string>();
    return items.filter((item) => (seen.has(key(item)) ? false : (seen.add(key(item)), true)));
  };

  const seasons = Array.from(new Set([...batting, ...pitching].map((c) => c.season).filter(Boolean))).sort();
  const sum = (key: "added" | "replaced" | "deleted") => [...batting, ...pitching].reduce((total, c) => total + c[key], 0);

  return {
    seasons,
    batting,
    pitching,
    gameRowsDeleted: {
      rows: batGame.length + pitGame.length,
      players: gamePlayers.size,
      batting: batGame.length,
      pitching: pitGame.length,
    },
    newPlayers: ledger.newPlayers.map((p) => ({ number: p.number, name: p.name })),
    numberConflicts: dedupe(ledger.numberConflicts, (c) => `${c.number}|${c.name}`).map((c) => ({
      number: c.number,
      name: c.name,
      existingNames: Array.from(new Set(c.existing.map((p) => p.name))),
    })),
    sameNames: dedupe(ledger.sameNames, (c) => `${c.number ?? ""}|${c.name}`).map((c) => ({
      number: c.number,
      name: c.name,
      existing: c.existing.map(playerLabel),
    })),
    playersLosingRecords: Array.from(losing.values()).sort(
      (a, b) => a.season.localeCompare(b.season) || (a.number ?? 0) - (b.number ?? 0)
    ),
    newGames: ledger.newGames.map((g) => ({ date: g.date, opponent: g.opponent, season: g.season })),
    totals: { added: sum("added"), replaced: sum("replaced"), deleted: sum("deleted") },
  };
}

export type AuditEntry = {
  actor: string;
  action: string;
  table_name: string;
  before: unknown;
  after: unknown;
  note: string;
};

/**
 * 장부 → console_audit_log 행. 형식은 운영 콘솔(sql/001·006)의 기록과 같다:
 *  - 기록 표: 표마다 한 줄, before = 지운 행 배열, after = 넣은 행 배열
 *  - 선수·경기: 건마다 한 줄, before/after = 그 행
 */
export function ledgerToAuditEntries(
  ledger: UploadLedger,
  options: { actor: string; action: string; note: string }
): AuditEntry[] {
  const { actor, action, note } = options;
  const entries: AuditEntry[] = [];
  for (const player of ledger.newPlayers) {
    entries.push({ actor, action: "insert", table_name: "players", before: null, after: player, note });
  }
  for (const change of ledger.updatedPlayers) {
    entries.push({ actor, action: "update", table_name: "players", before: change.before, after: change.after, note });
  }
  for (const game of ledger.newGames) {
    entries.push({ actor, action: "insert", table_name: "games", before: null, after: game, note });
  }
  for (const change of ledger.updatedGames) {
    entries.push({ actor, action: "update", table_name: "games", before: change.before, after: change.after, note });
  }
  for (const table of STAT_TABLES) {
    if (ledger.deleted[table].length === 0 && ledger.inserted[table].length === 0) continue;
    entries.push({ actor, action, table_name: table, before: ledger.deleted[table], after: ledger.inserted[table], note });
  }
  return entries;
}

export function ledgerHasChanges(ledger: UploadLedger) {
  return (
    STAT_TABLES.some((t) => ledger.deleted[t].length > 0 || ledger.inserted[t].length > 0) ||
    ledger.newPlayers.length > 0 ||
    ledger.updatedPlayers.length > 0 ||
    ledger.newGames.length > 0 ||
    ledger.updatedGames.length > 0
  );
}
