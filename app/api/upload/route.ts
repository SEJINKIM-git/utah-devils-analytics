export const runtime = "nodejs";

import { AsyncLocalStorage } from "node:async_hooks";
import { revalidatePath } from "next/cache";
import { createClient } from "@supabase/supabase-js";
import { NextRequest, NextResponse } from "next/server";
import mammoth from "mammoth";
import * as XLSX from "xlsx";
import {
  isOfficialLiveGameWorkbook,
} from "@/lib/officialGameWorkbook";
import { parseGameLines } from "@/lib/parseDocxGameRecord";
import { inferRosterSnapshotSeasons } from "@/lib/rosterSnapshot";
import { extractRosterPlayersFromWorkbook, readUploadedWorkbook } from "@/lib/rosterWorkbook";
import { sanitizeImportedPlayerName } from "@/lib/playerNameValidation";
import { type PlayerCandidate, describeAmbiguousPlayers, resolvePlayerMatch } from "@/lib/playerMatching";
import { normalizeInningsForStorage } from "@/lib/statFormulas";
import { parseGameWorkbook } from "@/lib/gameSheet";
import { ACTIVE_SEASON_COOKIE, getLatestSeason, isSeasonValue } from "@/lib/season";
import { ensureSeasonActivated } from "@/lib/seasonVisibility";
import { extractGameMetaFromFilename, extractSeasonFromFilename } from "@/lib/gameFileMeta";
import {
  type SeasonTerm,
  TERM_STAT_PREFIX,
  buildTermStatFilename,
  detectTermFromText,
  normalizeTerm,
  parseTermSheetName,
} from "@/lib/seasonTerms";
import { parseTermSummaryRows } from "@/lib/termSummarySheet";
import { ADMIN_COOKIE, verifySessionToken } from "@/lib/adminSession";
import {
  type LedgerPlayer,
  type StatRowRef,
  type StatTable,
  type UploadLedger,
  type UploadPreview,
  GAME_ROW_DELETION_CODE,
  createLedger,
  ledgerHasChanges,
  ledgerToAuditEntries,
  summarizeLedger,
} from "@/lib/upload/ledger";
import {
  COLUMN_ALIASES,
  type SpreadsheetRow,
  detectPlayerStatKind,
  extractSeasonFromSheetName,
  findColumnIndex,
  findHeaderRowIndex,
  getStructuredSheetNames,
  hasColumn,
  matchesAlias,
  normalizeSpreadsheetDateValue,
  rowHasAnyColumn,
  SHEET_ALIASES,
} from "@/lib/spreadsheetImport";

const client = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
);

/**
 * 한 번의 업로드 실행 상태. 미리보기(dryRun)와 저장이 같은 코드를 지나가고,
 * 지우거나 넣는 행은 모두 ledger에 적힌다. 미리보기에서는 DB에 쓰지 않는다.
 */
type UploadRun = {
  dryRun: boolean;
  ledger: UploadLedger;
  /** 변경 기록의 action (콘솔과 같은 이름): replace_season | replace_game | insert */
  action: string;
  /** 미리보기에서 "만들었다고 친" 선수·경기에 붙이는 임시 id (음수) */
  nextTempId: number;
  tempPlayers: PlayerCandidate[];
  /** 미리보기에서 "바꿨다고 친" 선수 정보 (같은 선수를 두 번 세지 않게) */
  playerOverrides: Map<number, Partial<PlayerCandidate>>;
  syntheticNumberCursor: number | null;
};

const uploadRun = new AsyncLocalStorage<UploadRun>();

function run(): UploadRun {
  const store = uploadRun.getStore();
  if (!store) throw new Error("업로드 실행 상태가 없습니다.");
  return store;
}

const WRITE_METHODS = new Set(["insert", "update", "delete", "upsert"]);

/**
 * 업로드 코드가 쓰는 DB 클라이언트. 미리보기 중에는 읽기만 통과시키고 쓰기는 예외로 막는다
 * (아래 쓰기 함수들이 dryRun을 확인하지만, 빠뜨린 곳이 있어도 DB가 바뀌지 않게 하는 안전장치).
 */
const supabase = {
  from(table: string) {
    const builder = client.from(table);
    if (!uploadRun.getStore()?.dryRun) return builder;
    return new Proxy(builder, {
      get(target, prop) {
        if (typeof prop === "string" && WRITE_METHODS.has(prop)) {
          return () => {
            throw new Error(`미리보기 중에는 저장할 수 없습니다 (${table}.${prop})`);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  },
};

const TARGET_SEASON = "2026";

type Row = SpreadsheetRow;

type RosterPlayer = {
  number: number;
  name: string;
  position?: string;
  is_pitcher?: boolean;
};

type ConflictPlayer = RosterPlayer & {
  existingId: string;
  existingName: string;
  existingNumber: number;
};

type PlayerRecord = {
  id: number;
  name: string;
  number: number;
  is_pitcher?: boolean | null;
};

type UploadResults = {
  players: number;
  updated: number;
  games: number;
  batting: number;
  pitching: number;
  skipped_batting: number;
  skipped_pitching: number;
  seasons: string[];
  warnings?: string[];
};

function normalizeSeason(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function uniqueSeasons(values: Array<string | number | null | undefined>) {
  return Array.from(
    new Set(
      values
        .map((value) => normalizeSeason(value))
        .filter((value): value is string => Boolean(value))
    )
  );
}

function normalizeDateValue(value: unknown, fallbackSeason = TARGET_SEASON): string | null {
  return normalizeSpreadsheetDateValue(value, fallbackSeason);
}

type StatFilter = { seasons?: string[]; seasonSummaryOnly?: boolean; gameId?: number };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function applyStatFilter<T extends { in: any; is: any; eq: any }>(query: T, filter: StatFilter): T {
  let q = query;
  if (filter.seasons) q = q.in("season", filter.seasons);
  if (filter.seasonSummaryOnly) q = q.is("game_id", null);
  if (filter.gameId !== undefined) q = q.eq("game_id", filter.gameId);
  return q;
}

/** 조건에 맞는 기록 행을 장부에 "삭제"로 적고, 저장 모드일 때만 실제로 지운다. */
async function deleteStatRows(table: StatTable, filter: StatFilter) {
  const state = run();
  const rows: StatRowRef[] = [];
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await applyStatFilter(client.from(table).select("*"), filter)
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`${table} 조회 실패: ${error.message}`);
    rows.push(...((data ?? []) as StatRowRef[]));
    if (!data || data.length < pageSize) break;
  }
  const known = new Set(state.ledger.deleted[table].map((row) => row.id));
  state.ledger.deleted[table].push(...rows.filter((row) => !known.has(row.id)));
  if (state.dryRun || rows.length === 0) return;

  const { error } = await applyStatFilter(client.from(table).delete(), filter);
  if (error) throw new Error(`${table} 삭제 실패: ${error.message}`);
}

/** sql/005 적용 전에는 새 칸(sf·sh·ci·pitches)이 없으므로 빼고 다시 저장한다 */
function isMissingColumnError(error: { code?: string; message?: string } | null) {
  if (!error) return false;
  return error.code === "42703" || error.code === "PGRST204" || /column .* does not exist|Could not find the '.*' column/i.test(error.message ?? "");
}

/** 기록 행을 장부에 "추가"로 적고, 저장 모드일 때만 실제로 넣는다. */
async function insertStatRow(
  table: StatTable,
  row: Record<string, unknown>,
  optional: string[] = [],
  results?: UploadResults
) {
  const state = run();
  const ref = { game_id: null, season: null, player_id: null, ...row } as StatRowRef;
  if (state.dryRun) {
    state.ledger.inserted[table].push(ref);
    return;
  }

  const { error } = await client.from(table).insert(row);
  if (error) {
    if (optional.length === 0 || !isMissingColumnError(error)) throw new Error(`${table} 저장 실패: ${error.message}`);
    const fallback = Object.fromEntries(Object.entries(row).filter(([k]) => !optional.includes(k)));
    const retry = await client.from(table).insert(fallback);
    if (retry.error) throw new Error(`${table} 저장 실패: ${retry.error.message}`);
    if (results) {
      const note = "DB에 희생플라이·희생번트·포수방해·투구수 칸이 아직 없어 이 값들은 저장하지 않았습니다 (sql/005 적용 필요).";
      results.warnings = results.warnings ?? [];
      if (!results.warnings.includes(note)) results.warnings.push(note);
    }
  }
  state.ledger.inserted[table].push(ref);
}

/** 새 선수 등록. 미리보기에서는 임시 id(음수)의 선수를 돌려준다. */
async function createPlayer(fields: { number: number; name: string; is_pitcher: boolean }): Promise<PlayerRecord | null> {
  const state = run();
  if (state.dryRun) {
    const temp = { id: state.nextTempId--, ...fields };
    state.tempPlayers.push(temp);
    state.ledger.newPlayers.push(temp);
    return temp;
  }
  const { data: created } = await client.from("players").insert(fields).select("id,name,number,is_pitcher").single();
  if (created) state.ledger.newPlayers.push(created as LedgerPlayer);
  return (created as PlayerRecord | null) || null;
}

/** 같은 배번의 다른 이름, 같은 이름의 다른 레코드를 장부에 적는다 (미리보기 안내용). */
function noteIdentity(candidates: PlayerCandidate[], number: number | null, name: string, matchedId: number | null) {
  const { ledger } = run();
  const sameNumberOtherName = candidates.filter((c) => number !== null && (c.number ?? 0) === number && c.name !== name && c.id > 0);
  if (matchedId === null && number !== null && sameNumberOtherName.length > 0) {
    ledger.numberConflicts.push({ number, name, existing: sameNumberOtherName });
  }
  const sameNameOthers = candidates.filter((c) => c.name === name && c.id !== matchedId && c.id > 0);
  if (sameNameOthers.length > 0) ledger.sameNames.push({ number, name, existing: sameNameOthers });
}

function isStatSheet(sheet: XLSX.WorkSheet): boolean {
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" }) as Row[];
  return rows.slice(0, 8).some((row) =>
    rowHasAnyColumn(row, [
      COLUMN_ALIASES.date,
      COLUMN_ALIASES.opponent,
      COLUMN_ALIASES.pa,
      COLUMN_ALIASES.ab,
      COLUMN_ALIASES.ip,
      COLUMN_ALIASES.w,
    ])
  );
}

function hasPlayerIdentityColumns(row: Row) {
  return hasColumn(row, COLUMN_ALIASES.number) && hasColumn(row, COLUMN_ALIASES.name);
}

function isSeasonTotalSheet(sheet: XLSX.WorkSheet): boolean {
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" }) as Row[];

  return detectHeaderRows(rows).battingHeaderRow >= 0 || detectHeaderRows(rows).pitchingHeaderRow >= 0;
}

function describeDetailedBlockSheet(sheet: XLSX.WorkSheet) {
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" }) as Row[];

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const firstCell = String(row?.[0] ?? "").trim();
    if (!/^\d+\.\s*.+$/.test(firstCell)) continue;

    for (let headerIndex = index + 1; headerIndex < Math.min(rows.length, index + 4); headerIndex += 1) {
      const headerRow = rows[headerIndex] ?? [];
      if (!hasColumn(headerRow, COLUMN_ALIASES.date) || !hasColumn(headerRow, COLUMN_ALIASES.opponent)) continue;

      const kind = detectPlayerStatKind("", headerRow);
      if (kind) {
        return { isMatch: true, kind };
      }
    }
  }

  return { isMatch: false, kind: null as "batting" | "pitching" | null };
}

function isDetailedBlockSheet(sheet: XLSX.WorkSheet): boolean {
  return describeDetailedBlockSheet(sheet).isMatch;
}

function collectStructuredStatSeasons(workbook: XLSX.WorkBook): string[] {
  const seasons = new Set<string>();
  const structuredSheets = getStructuredSheetNames(workbook);

  for (const sheetName of Object.values(structuredSheets)) {
    if (!sheetName) continue;
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) continue;

    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" }) as Row[];
    const headerRowIndex = findHeaderRowIndex(rows, [COLUMN_ALIASES.season], 8);
    if (headerRowIndex === -1) continue;

    const seasonCol = findColumnIndex(rows[headerRowIndex], COLUMN_ALIASES.season);
    if (seasonCol === -1) continue;

    for (let rowIndex = headerRowIndex + 1; rowIndex < rows.length; rowIndex += 1) {
      const season = normalizeSeason(rows[rowIndex]?.[seasonCol]);
      if (season) seasons.add(season);
    }
  }

  return Array.from(seasons);
}

function collectFlexibleStatSeasons(
  workbook: XLSX.WorkBook,
  fileName: string,
  fallbackSeason: string
): string[] {
  const structured = collectStructuredStatSeasons(workbook);
  if (structured.length > 0) return structured;

  if (isOfficialLiveGameWorkbook(workbook)) {
    return [extractSeasonFromFilename(fileName, fallbackSeason)];
  }

  const seasons = new Set<string>();
  const yearSheets = workbook.SheetNames.filter((sheetName) =>
    Boolean(extractSeasonFromSheetName(sheetName))
  );

  if (yearSheets.length > 0) {
    yearSheets.forEach((sheetName) => {
      const season = extractSeasonFromSheetName(sheetName);
      if (season) seasons.add(season);
    });
    return Array.from(seasons);
  }

  for (const sheetName of workbook.SheetNames) {
    const season = extractSeasonFromSheetName(sheetName);
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) continue;

    if ((isSeasonTotalSheet(sheet) || isDetailedBlockSheet(sheet)) && season) {
      seasons.add(season);
    }
  }

  if (seasons.size === 0) {
    const fromFileName = extractSeasonFromFilename(fileName, fallbackSeason);
    if (fromFileName) seasons.add(fromFileName);
  }

  return Array.from(seasons);
}

function getSeasonTotalTargets(workbook: XLSX.WorkBook, fileName: string, fallbackSeason: string) {
  const targets: { sheetName: string; season: string }[] = [];
  // "2024 Fall" 같은 학기 시트는 연도 시트("2024")에 이미 합산돼 있으므로 시즌 합계 대상에서 제외
  const yearSheets = workbook.SheetNames.filter((sheetName) => {
    const sheet = workbook.Sheets[sheetName];
    return Boolean(
      sheet &&
      extractSeasonFromSheetName(sheetName) &&
      !parseTermSheetName(sheetName) &&
      isSeasonTotalSheet(sheet)
    );
  });

  if (yearSheets.length > 0) {
    return yearSheets
      .map((sheetName) => ({ sheetName, season: extractSeasonFromSheetName(sheetName) }))
      .filter((target): target is { sheetName: string; season: string } => Boolean(target.season));
  }

  const defaultSeason = extractSeasonFromFilename(fileName, fallbackSeason);

  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet || !isSeasonTotalSheet(sheet)) continue;

    targets.push({
      sheetName,
      season: extractSeasonFromSheetName(sheetName) || defaultSeason,
    });
  }

  return targets;
}

function getDetailedBlockTargets(workbook: XLSX.WorkBook, fileName: string, fallbackSeason: string) {
  const defaultSeason = extractSeasonFromFilename(fileName, fallbackSeason);

  return workbook.SheetNames
    .flatMap((sheetName) => {
      const sheet = workbook.Sheets[sheetName];
      if (!sheet) return [];

      const descriptor = describeDetailedBlockSheet(sheet);
      if (!descriptor.isMatch || !descriptor.kind) return [];

      return [{
        sheetName,
        season: extractSeasonFromSheetName(sheetName) || defaultSeason,
        kind: descriptor.kind,
      }];
    });
}

/** 파일에 날짜가 있는 경기별 기록 행이 들어 있는지 (있으면 그 파일이 경기별 기록까지 다시 채운다) */
function workbookHasDatedStatRows(workbook: XLSX.WorkBook) {
  return workbook.SheetNames.some((sheetName) => {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) return false;
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" }) as Row[];
    return rows.slice(0, 30).some((row) => hasColumn(row, COLUMN_ALIASES.date) && hasColumn(row, COLUMN_ALIASES.name));
  });
}

async function clearSeasonSnapshot(seasons: string[], options: { includeGameRows: boolean }) {
  if (seasons.length === 0) return;

  // 시즌 누적 파일이 공식 기록이므로 해당 시즌의 요약 행(game_id 없음)은 교체한다.
  // 경기별 행(game_id 있음)은 파일이 경기별 기록을 직접 담고 있을 때만 지운다.
  // (이전: 항상 전부 삭제 → 합산만 있는 파일을 올리면 경기 기록지로 넣은 경기별 기록과
  //  파일에 없는 선수의 기록까지 사라졌다)
  // games는 지우지 않는다: situations/game_decisions가 games에 ON DELETE CASCADE로 묶여 있어
  // 경기를 지우면 상황 기록·판단 로그가 함께 사라진다. 경기 행은 이후 업로드에서 그대로 재사용된다.
  for (const table of ["batting_stats", "pitching_stats"] as const) {
    await deleteStatRows(table, { seasons, seasonSummaryOnly: !options.includeGameRows });
  }
  if (run().dryRun) return;
  for (const season of seasons) {
    await supabase.from("roster_uploads").delete().like("filename", `${TERM_STAT_PREFIX} ${season} %`);
  }
}

// 학기 요약 시트("25 Spring", "25 Fall" …)를 학기별 로스터 + 기록 스냅샷으로 저장 (같은 시즌·학기는 최신 파일로 교체)
async function saveTermSnapshots(workbook: XLSX.WorkBook, fileName: string, fallbackSeason: string) {
  const defaultSeason = extractSeasonFromFilename(fileName, fallbackSeason);
  const saved: string[] = [];

  for (const sheetName of workbook.SheetNames) {
    const target = parseTermSheetName(sheetName, defaultSeason);
    const sheet = workbook.Sheets[sheetName];
    if (!target || !sheet) continue;

    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" }) as Row[];
    const parsed = parseTermSummaryRows(rows);
    if (parsed.players.length === 0) continue;

    if (run().dryRun) {
      saved.push(`${target.season} ${target.term}`);
      continue;
    }

    const filename = buildTermStatFilename(target.season, target.term, fileName);
    await supabase
      .from("roster_uploads")
      .delete()
      .like("filename", `${TERM_STAT_PREFIX} ${target.season} ${target.term} ::%`);
    const { error } = await supabase.from("roster_uploads").insert({
      filename,
      player_count: parsed.players.length,
      added_count: 0,
      updated_count: 0,
      source: "file",
      players_snapshot: JSON.stringify({
        kind: "season-term",
        season: target.season,
        seasons: [target.season],
        term: target.term,
        sourceFile: fileName,
        ...parsed,
      }),
      uploaded_at: new Date().toISOString(),
    });
    if (!error) saved.push(`${target.season} ${target.term}`);
  }

  return saved;
}

function revalidateConnectedViews() {
  if (run().dryRun) return;
  ["/", "/lineup", "/schedule", "/compare", "/team-analysis", "/game-review", "/upload"].forEach((path) =>
    revalidatePath(path)
  );
  revalidatePath("/", "layout");
}

function withActiveSeasonCookie(response: NextResponse, season: string) {
  response.cookies.set(ACTIVE_SEASON_COOKIE, season, {
    path: "/",
    sameSite: "lax",
    maxAge: 60 * 60 * 24 * 365,
  });
  return response;
}

async function activateEligibleSeasons(seasons: string[], fileName: string, results: UploadResults) {
  if (results.games === 0 && results.batting === 0 && results.pitching === 0) return [];
  if (run().dryRun) return [];

  const activated: string[] = [];
  for (const season of seasons) {
    if (await ensureSeasonActivated(supabase, season, fileName)) {
      activated.push(season);
    }
  }
  return activated;
}

async function activateUploadedSeasons(seasons: string[], fileName: string) {
  if (run().dryRun) return [];
  const activated: string[] = [];
  for (const season of seasons) {
    if (await ensureSeasonActivated(supabase, season, fileName)) {
      activated.push(season);
    }
  }
  return activated;
}

async function saveUploadRecord(
  filename: string,
  players: { number: number; name: string }[],
  addedCount: number,
  updatedCount: number,
  source: "file" | "manual",
  seasons: string[] = [TARGET_SEASON],
  term: SeasonTerm | null = null
) {
  if (run().dryRun) return;
  try {
    const snapshotSeasons = uniqueSeasons(seasons);
    await supabase.from("roster_uploads").insert({
      filename,
      player_count: players.length,
      added_count: addedCount,
      updated_count: updatedCount,
      source,
      players_snapshot: JSON.stringify({
        seasons: snapshotSeasons,
        ...(term ? { term } : {}),
        players,
      }),
      uploaded_at: new Date().toISOString(),
    });
  } catch (error) {
    console.warn("roster_uploads 기록 저장 실패:", error);
  }
}

async function detectConflicts(rosterPlayers: RosterPlayer[]): Promise<ConflictPlayer[]> {
  const { data: existing } = await supabase.from("players").select("id,name,number");
  if (!existing) return [];

  const conflicts: ConflictPlayer[] = [];
  for (const player of rosterPlayers) {
    // 이름·배번이 모두 같은 기존 선수는 복귀 선수일 뿐 충돌이 아님
    if (existing.some((entry) => entry.number === player.number && entry.name === player.name)) continue;

    const byNumber = existing.find((entry) => entry.number === player.number);
    const byName = existing.find((entry) => entry.name === player.name);
    const match = byName || byNumber;
    if (!match) continue;

    conflicts.push({
      ...player,
      existingId: match.id,
      existingName: match.name,
      existingNumber: match.number,
    });
  }

  return conflicts;
}

async function getNextSyntheticPlayerNumber() {
  const state = run();
  if (state.syntheticNumberCursor !== null) {
    const next = state.syntheticNumberCursor + 1;
    state.syntheticNumberCursor = next;
    return next;
  }

  const { data } = await supabase
    .from("players")
    .select("number")
    .gte("number", 900)
    .order("number", { ascending: false })
    .limit(1);

  const next: number = (data?.[0]?.number ?? 899) + 1;
  state.syntheticNumberCursor = next;
  return next;
}

async function findPlayerCandidates(playerNumber: number | null, name: string): Promise<PlayerCandidate[]> {
  const queries = [
    supabase.from("players").select("id,name,number,is_pitcher").eq("name", name).limit(20),
  ];
  if (playerNumber && playerNumber > 0) {
    queries.push(supabase.from("players").select("id,name,number,is_pitcher").eq("number", playerNumber).limit(50));
  }
  const results = await Promise.all(queries);
  const byId = new Map<number, PlayerCandidate>();
  const state = run();
  for (const { data } of results) {
    for (const row of (data ?? []) as PlayerCandidate[]) {
      byId.set(row.id, { ...row, ...(state.playerOverrides.get(row.id) ?? {}) });
    }
  }
  // 미리보기에서 "만들었다고 친" 선수도 같은 파일의 뒤 행에서 찾을 수 있어야 한다
  for (const temp of state.tempPlayers) {
    if (temp.name === name || (playerNumber && playerNumber > 0 && temp.number === playerNumber)) byId.set(temp.id, temp);
  }
  return Array.from(byId.values());
}

async function upsertPlayer(
  playerNumber: number | null,
  rawName: string,
  isPitcher: boolean,
  results?: UploadResults
) {
  const name = sanitizeImportedPlayerName(rawName);
  if (!name) {
    console.warn("유효하지 않은 선수명을 건너뜁니다:", rawName);
    return null;
  }

  const normalizedNumber = playerNumber && playerNumber > 0 ? playerNumber : null;
  const candidates = await findPlayerCandidates(normalizedNumber, name);
  const match = resolvePlayerMatch(candidates, normalizedNumber, name, isPitcher);
  noteIdentity(candidates, normalizedNumber, name, match.action === "use" ? match.player.id : null);

  if (match.action === "ambiguous") {
    // 배번 없는 기록지에서 동명이인 → 어느 선수인지 정할 수 없으므로 저장하지 않는다
    throw new Error(describeAmbiguousPlayers(name, match.candidates));
  }

  if (match.action === "create") {
    const insertNumber = normalizedNumber ?? await getNextSyntheticPlayerNumber();
    const created = await createPlayer({ number: insertNumber, name, is_pitcher: isPitcher });
    if (created && results) results.players += 1;
    return created;
  }

  // 기존 선수의 이름·배번은 바꾸지 않는다 (투수 여부만 보강)
  let player = match.player as PlayerRecord;
  if (Object.keys(match.updates).length > 0) {
    const state = run();
    const after = { ...player, ...match.updates } as PlayerRecord;
    if (state.dryRun) {
      // 임시 선수는 아직 없는 선수이므로 "변경"으로 세지 않는다
      const temp = state.tempPlayers.find((p) => p.id === player.id);
      if (temp) Object.assign(temp, match.updates);
      else state.playerOverrides.set(player.id, match.updates);
    } else {
      await supabase.from("players").update(match.updates).eq("id", player.id);
    }
    if (player.id > 0) state.ledger.updatedPlayers.push({ before: { ...player }, after: { ...after } });
    if (results) results.updated += 1;
    player = after;
  }

  return player;
}

async function initializeRosterSeasons(
  rosterPlayers: RosterPlayer[],
  overwrite: boolean,
  seasons: string[]
) {
  const { data: existingPlayers } = await supabase.from("players").select("id,name,number,is_pitcher").order("id", { ascending: false });
  const targetSeasons = uniqueSeasons(seasons);
  const results = {
    players: 0,
    updated: 0,
    batting: 0,
    pitching: 0,
    skipped_batting: 0,
    skipped_pitching: 0,
  };

  for (const rosterPlayer of rosterPlayers) {
    let playerId: number | null = null;

    // (배번, 이름) 일치할 때만 기존 선수. 배번만 같은 다른 이름은 새 선수로 등록하고
    // 기존 선수의 이름·배번은 바꾸지 않는다 — 덮어쓰기 옵션이어도 과거 기록이 새 선수에게 넘어가지 않게.
    // (overwrite는 기존 동작 호환을 위해 인자로만 남김)
    void overwrite;
    const match = resolvePlayerMatch(
      (existingPlayers || []) as PlayerCandidate[],
      rosterPlayer.number,
      rosterPlayer.name,
      Boolean(rosterPlayer.is_pitcher)
    );

    noteIdentity(
      (existingPlayers || []) as PlayerCandidate[],
      rosterPlayer.number,
      rosterPlayer.name,
      match.action === "use" ? match.player.id : null
    );

    if (match.action === "use") {
      playerId = match.player.id;
    } else {
      const created = await createPlayer({
        number: rosterPlayer.number,
        name: rosterPlayer.name,
        is_pitcher: rosterPlayer.is_pitcher ?? false,
      });

      if (created) {
        playerId = created.id;
        results.players++;
      }
    }

    if (!playerId) continue;

    for (const season of targetSeasons) {
      const { data: existingBatting } = await supabase
        .from("batting_stats")
        .select("id")
        .eq("player_id", playerId)
        .eq("season", season)
        .limit(1);

      if (!existingBatting || existingBatting.length === 0) {
        await insertStatRow("batting_stats", {
          player_id: playerId,
          season,
          pa: 0,
          ab: 0,
          runs: 0,
          hits: 0,
          doubles: 0,
          triples: 0,
          hr: 0,
          rbi: 0,
          bb: 0,
          hbp: 0,
          so: 0,
          sb: 0,
        });
        results.batting++;
      } else {
        results.skipped_batting++;
      }

      const { data: existingPitching } = await supabase
        .from("pitching_stats")
        .select("id")
        .eq("player_id", playerId)
        .eq("season", season)
        .limit(1);

      if (!existingPitching || existingPitching.length === 0) {
        await insertStatRow("pitching_stats", {
          player_id: playerId,
          season,
          w: 0,
          l: 0,
          sv: 0,
          hld: 0,
          ip: 0,
          ha: 0,
          runs_allowed: 0,
          er: 0,
          bb: 0,
          hbp: 0,
          so: 0,
          hr_allowed: 0,
        });
        results.pitching++;
      } else {
        results.skipped_pitching++;
      }
    }
  }

  return results;
}

function detectHeaderRows(rows: Row[]) {
  const battingHeaderRow = rows.findIndex(
    (row) => hasPlayerIdentityColumns(row) && rowHasAnyColumn(row, [COLUMN_ALIASES.pa, COLUMN_ALIASES.ab, COLUMN_ALIASES.hits])
  );
  const pitchingHeaderRow = rows.findIndex(
    (row) => hasPlayerIdentityColumns(row) && rowHasAnyColumn(row, [COLUMN_ALIASES.w, COLUMN_ALIASES.ip, COLUMN_ALIASES.er])
  );

  return {
    battingHeaderRow,
    pitchingHeaderRow,
  };
}

function detectColumns(headerRow: Row) {
  return {
    season: findColumnIndex(headerRow, COLUMN_ALIASES.season),
    date: findColumnIndex(headerRow, COLUMN_ALIASES.date),
    opponent: findColumnIndex(headerRow, COLUMN_ALIASES.opponent),
    number: findColumnIndex(headerRow, COLUMN_ALIASES.number),
    name: findColumnIndex(headerRow, COLUMN_ALIASES.name),
    pa: findColumnIndex(headerRow, COLUMN_ALIASES.pa),
    ab: findColumnIndex(headerRow, COLUMN_ALIASES.ab),
    runs: findColumnIndex(headerRow, COLUMN_ALIASES.runs),
    hits: findColumnIndex(headerRow, COLUMN_ALIASES.hits),
    doubles: findColumnIndex(headerRow, COLUMN_ALIASES.doubles),
    triples: findColumnIndex(headerRow, COLUMN_ALIASES.triples),
    hr: findColumnIndex(headerRow, COLUMN_ALIASES.hr),
    rbi: findColumnIndex(headerRow, COLUMN_ALIASES.rbi),
    battingBb: findColumnIndex(headerRow, COLUMN_ALIASES.battingBb),
    pitchingBb: findColumnIndex(headerRow, COLUMN_ALIASES.pitchingBb),
    hbp: findColumnIndex(headerRow, COLUMN_ALIASES.hbp),
    so: findColumnIndex(headerRow, COLUMN_ALIASES.so),
    sb: findColumnIndex(headerRow, COLUMN_ALIASES.sb),
    w: findColumnIndex(headerRow, COLUMN_ALIASES.w),
    l: findColumnIndex(headerRow, COLUMN_ALIASES.l),
    sv: findColumnIndex(headerRow, COLUMN_ALIASES.sv),
    hld: findColumnIndex(headerRow, COLUMN_ALIASES.hld),
    ip: findColumnIndex(headerRow, COLUMN_ALIASES.ip),
    ha: findColumnIndex(headerRow, COLUMN_ALIASES.ha),
    runsAllowed: findColumnIndex(headerRow, COLUMN_ALIASES.runsAllowed),
    er: findColumnIndex(headerRow, COLUMN_ALIASES.er),
    hrAllowed: findColumnIndex(headerRow, COLUMN_ALIASES.hrAllowed),
  };
}

async function processSeasonTotalSheet(
  sheet: XLSX.WorkSheet,
  season: string,
  results: UploadResults
) {
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" }) as Row[];
  const { battingHeaderRow, pitchingHeaderRow } = detectHeaderRows(rows);

  if (battingHeaderRow >= 0) {
    const cols = detectColumns(rows[battingHeaderRow]);
    const endRow = pitchingHeaderRow >= 0 ? pitchingHeaderRow : rows.length;

    for (let index = battingHeaderRow + 1; index < endRow; index += 1) {
      const row = rows[index];
      const playerNumber = Number(row[cols.number]);
      const name = String(row[cols.name] ?? "").trim();

      if (!playerNumber || !name || name === "통산") continue;

      const player = await upsertPlayer(playerNumber, name, false, results);
      if (!player) continue;

      await insertStatRow("batting_stats", {
        player_id: player.id,
        season,
        pa: Number(row[cols.pa]) || 0,
        ab: Number(row[cols.ab]) || 0,
        runs: Number(row[cols.runs]) || 0,
        hits: Number(row[cols.hits]) || 0,
        doubles: Number(row[cols.doubles]) || 0,
        triples: Number(row[cols.triples]) || 0,
        hr: Number(row[cols.hr]) || 0,
        rbi: Number(row[cols.rbi]) || 0,
        bb: Number(row[cols.battingBb]) || 0,
        hbp: Number(row[cols.hbp]) || 0,
        so: Number(row[cols.so]) || 0,
        sb: Number(row[cols.sb]) || 0,
      });
      results.batting += 1;
    }
  }

  if (pitchingHeaderRow >= 0) {
    const cols = detectColumns(rows[pitchingHeaderRow]);

    for (let index = pitchingHeaderRow + 1; index < rows.length; index += 1) {
      const row = rows[index];
      const playerNumber = Number(row[cols.number]);
      const name = String(row[cols.name] ?? "").trim();

      if (!playerNumber || !name || name === "통산") continue;

      const player = await upsertPlayer(playerNumber, name, true, results);
      if (!player) continue;

      await insertStatRow("pitching_stats", {
        player_id: player.id,
        season,
        w: Number(row[cols.w]) || 0,
        l: Number(row[cols.l]) || 0,
        sv: Number(row[cols.sv]) || 0,
        hld: Number(row[cols.hld]) || 0,
        ip: normalizeInningsForStorage(row[cols.ip] as number | string),
        ha: Number(row[cols.ha]) || 0,
        runs_allowed: Number(row[cols.runsAllowed]) || 0,
        er: Number(row[cols.er]) || 0,
        bb: Number(row[cols.pitchingBb]) || 0,
        hbp: Number(row[cols.hbp]) || 0,
        so: Number(row[cols.so]) || 0,
        hr_allowed: Number(row[cols.hrAllowed]) || 0,
      });
      results.pitching += 1;
    }
  }
}

async function getOrCreateGameId(
  date: string,
  opponent: string,
  season: string,
  cache: Map<string, number>,
  results: UploadResults
) {
  const key = `${season}|${date}|${opponent}`;
  if (cache.has(key)) return cache.get(key) ?? null;

  const { data: existing } = await supabase
    .from("games")
    .select("id")
    .eq("season", season)
    .eq("date", date)
    .eq("opponent", opponent)
    .maybeSingle();

  if (existing) {
    cache.set(key, existing.id);
    return existing.id;
  }

  const state = run();
  if (state.dryRun) {
    const tempId = state.nextTempId--;
    cache.set(key, tempId);
    state.ledger.newGames.push({ id: tempId, season, date, opponent });
    results.games += 1;
    return tempId;
  }

  const { data: created } = await supabase
    .from("games")
    .insert({ season, date, opponent })
    .select("id")
    .single();

  if (created) {
    cache.set(key, created.id);
    state.ledger.newGames.push({ id: created.id, season, date, opponent });
    results.games += 1;
    return created.id;
  }

  return null;
}

async function clearGameSnapshot(gameId: number | null) {
  if (!gameId || gameId < 0) return; // 음수 = 미리보기의 임시 경기 (지울 기존 행이 없다)
  await deleteStatRows("batting_stats", { gameId });
  await deleteStatRows("pitching_stats", { gameId });
}

async function upsertGameMetadata(
  gameId: number | null,
  patch: {
    result?: "W" | "L" | "D" | null;
    score_us?: number | null;
    score_them?: number | null;
    notes?: string | null;
    is_home?: boolean;
    location?: string;
  }
) {
  if (!gameId) return;
  const updates = Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined)
  );
  if (Object.keys(updates).length === 0) return;
  const state = run();
  if (gameId < 0) return; // 미리보기의 임시 경기
  const { data: before } = await client.from("games").select("*").eq("id", gameId).maybeSingle();
  if (before) {
    const changed = Object.entries(updates).filter(([key, value]) => (before as Record<string, unknown>)[key] !== value);
    if (changed.length > 0) {
      state.ledger.updatedGames.push({
        before: { id: gameId, ...Object.fromEntries(changed.map(([key]) => [key, (before as Record<string, unknown>)[key]])) },
        after: { id: gameId, ...Object.fromEntries(changed) },
      });
    }
  }
  if (state.dryRun) return;
  await supabase.from("games").update(updates).eq("id", gameId);
}

/** 현장 경기 기록지 (v3.0 및 이전 형식). 저장한 시즌을 돌려준다. */
async function processLiveGameWorkbook(
  workbook: XLSX.WorkBook,
  fileName: string,
  fallbackSeason: string,
  results: UploadResults
): Promise<string> {
  const parsed = parseGameWorkbook(workbook, fileName, fallbackSeason);
  const { info } = parsed;
  results.warnings = [...(results.warnings ?? []), ...parsed.warnings];
  if (!info.date || !info.opponent || !info.season) {
    throw new Error("경기 날짜와 상대팀을 찾지 못했습니다. 경기 정보 시트를 채우거나 파일명을 '9_26 VS 선학 경기 기록.xlsx' 형식으로 저장하세요.");
  }

  // 배번 열이 있으면 (배번, 이름), 없으면 이름으로만 찾는다. 후자의 동명이인은 쓰기 전에 중단한다.
  const ambiguous: string[] = [];
  const numberlessNames = new Set([...parsed.batting, ...parsed.pitching]
    .filter((row) => row.number === null)
    .map((row) => sanitizeImportedPlayerName(row.name)).filter(Boolean));
  for (const name of numberlessNames) {
    const match = resolvePlayerMatch(await findPlayerCandidates(null, name), null, name, false);
    if (match.action === "ambiguous") ambiguous.push(describeAmbiguousPlayers(name, match.candidates));
  }
  if (ambiguous.length > 0) {
    throw new Error(`동명이인 때문에 저장하지 않았습니다.\n${ambiguous.join("\n")}`);
  }

  const gameCache = new Map<string, number>();
  const gameId = await getOrCreateGameId(info.date, info.opponent, info.season, gameCache, results);

  await clearGameSnapshot(gameId);

  for (const row of parsed.batting) {
    const player = await upsertPlayer(row.number, row.name, row.position === "P", results);
    if (!player || !gameId) continue;

    await insertStatRow("batting_stats", {
      player_id: player.id,
      game_id: gameId,
      season: info.season,
      pa: row.pa,
      ab: row.ab,
      runs: row.runs,
      hits: row.hits,
      doubles: row.doubles,
      triples: row.triples,
      hr: row.hr,
      rbi: row.rbi,
      bb: row.bb,
      hbp: row.hbp,
      so: row.so,
      sb: row.sb,
      sf: row.sf,
      sh: row.sh,
      ci: row.ci,
    }, ["sf", "sh", "ci"], results);
    results.batting += 1;
  }

  for (const row of parsed.pitching) {
    const player = await upsertPlayer(row.number, row.name, true, results);
    if (!player || !gameId) continue;

    await insertStatRow("pitching_stats", {
      player_id: player.id,
      game_id: gameId,
      season: info.season,
      w: row.w,
      l: row.l,
      sv: row.sv,
      hld: row.hld,
      ip: normalizeInningsForStorage(row.ip),
      ha: row.ha,
      runs_allowed: row.runs_allowed,
      er: row.er,
      bb: row.bb,
      hbp: row.hbp,
      so: row.so,
      hr_allowed: row.hr_allowed,
      pitches: row.pitches,
    }, ["pitches"], results);
    results.pitching += 1;
  }

  // 공식 점수는 경기 정보 시트 값, 없으면 기록 합계
  const scoreUs = info.scoreUs ?? parsed.batting.reduce((sum, row) => sum + row.runs, 0);
  const scoreThem = info.scoreThem ?? parsed.pitching.reduce((sum, row) => sum + row.runs_allowed, 0);
  const result =
    scoreUs > scoreThem ? "W" : scoreUs < scoreThem ? "L" : (scoreUs === 0 && scoreThem === 0 ? null : "D");

  await upsertGameMetadata(gameId, {
    score_us: scoreUs,
    score_them: scoreThem,
    result,
    notes: parsed.highlights.length > 0 ? parsed.highlights.join(" | ") : null,
    is_home: info.isHome ?? undefined,
    location: info.location ?? undefined,
  });

  return info.season;
}

async function processLiveGameDocxFile(
  file: File,
  fileName: string,
  fallbackSeason: string,
  results: UploadResults
) {
  const meta = extractGameMetaFromFilename(fileName, fallbackSeason);
  if (!meta.date || !meta.opponent) {
    throw new Error("현장 경기 Word 파일은 파일명에 날짜와 상대팀이 포함되어야 합니다. 예: Sep 29 VS 사회인.docx");
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  const { value } = await mammoth.extractRawText({ buffer });
  const lines = value.split("\n").filter((line) => line.trim().length > 0);
  const parsed = parseGameLines(lines);

  const gameCache = new Map<string, number>();
  const gameId = await getOrCreateGameId(meta.date, meta.opponent, meta.season, gameCache, results);
  await clearGameSnapshot(gameId);

  for (const row of parsed.battingStats) {
    const player = await upsertPlayer(null, row.name, false, results);
    if (!player || !gameId) continue;

    const ab = Number(row.atBats) || 0;
    const bb = Number(row.walks) || 0;
    const hbp = Number(row.hbp) || 0;

    await insertStatRow("batting_stats", {
      player_id: player.id,
      game_id: gameId,
      season: meta.season,
      pa: ab + bb + hbp,
      ab,
      runs: Number(row.runs) || 0,
      hits: Number(row.hits) || 0,
      doubles: Number(row.doubles) || 0,
      triples: Number(row.triples) || 0,
      hr: Number(row.homeRuns) || 0,
      rbi: Number(row.rbi) || 0,
      bb,
      hbp,
      so: Number(row.strikeouts) || 0,
      sb: 0,
    });
    results.batting += 1;
  }

  for (const row of parsed.pitchingStats) {
    const player = await upsertPlayer(null, row.name, true, results);
    if (!player || !gameId) continue;

    await insertStatRow("pitching_stats", {
      player_id: player.id,
      game_id: gameId,
      season: meta.season,
      w: 0,
      l: 0,
      sv: 0,
      hld: 0,
      ip: normalizeInningsForStorage(row.innings),
      ha: Number(row.hits) || 0,
      runs_allowed: Number(row.runs) || 0,
      er: Number(row.earnedRuns) || Number(row.runs) || 0,
      bb: Number(row.walks) || 0,
      hbp: 0,
      so: Number(row.strikeouts) || 0,
      hr_allowed: 0,
    });
    results.pitching += 1;
  }

  const scoreUs = parsed.gameInfo.score_us || 0;
  const scoreThem = parsed.gameInfo.score_them || 0;
  const result = parsed.gameInfo.result && ["W", "L", "D"].includes(parsed.gameInfo.result)
    ? (parsed.gameInfo.result as "W" | "L" | "D")
    : scoreUs > scoreThem
      ? "W"
      : scoreUs < scoreThem
        ? "L"
        : (scoreUs === 0 && scoreThem === 0 ? null : "D");

  await upsertGameMetadata(gameId, {
    score_us: scoreUs,
    score_them: scoreThem,
    result,
    notes: value.trim() ? value.trim().slice(0, 4000) : null,
  });
}

async function processStructuredWorkbook(
  workbook: XLSX.WorkBook,
  defaultSeason: string,
  results: UploadResults
) {
  const gameCache = new Map<string, number>();
  const structuredSheets = getStructuredSheetNames(workbook);

  if (structuredSheets.games) {
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[structuredSheets.games], { header: 1, defval: "" }) as Row[];
    const headerRowIndex = findHeaderRowIndex(rows, [COLUMN_ALIASES.date, COLUMN_ALIASES.opponent], 10);

    if (headerRowIndex >= 0) {
      const cols = detectColumns(rows[headerRowIndex]);
      for (let index = headerRowIndex + 1; index < rows.length; index += 1) {
        const row = rows[index];
        const season = normalizeSeason(cols.season !== -1 ? row[cols.season] : null) || defaultSeason;
        const date = cols.date !== -1 ? normalizeDateValue(row[cols.date], season) : null;
        const opponent = String((cols.opponent !== -1 ? row[cols.opponent] : "") ?? "").trim();

        if (!date || !opponent || !season) continue;
        await getOrCreateGameId(date, opponent, season, gameCache, results);
      }
    }
  }

  const processPlayerSheet = async (sheetName: string | null, kind: "batting" | "pitching") => {
    if (!sheetName) return;

    const sheet = workbook.Sheets[sheetName];
    if (!sheet) return;

    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" }) as Row[];
    const headerRowIndex = rows.findIndex(
      (row) =>
        hasColumn(row, COLUMN_ALIASES.name) &&
        rowHasAnyColumn(
          row,
          kind === "pitching"
            ? [COLUMN_ALIASES.w, COLUMN_ALIASES.ip, COLUMN_ALIASES.er]
            : [COLUMN_ALIASES.pa, COLUMN_ALIASES.ab, COLUMN_ALIASES.hits]
        )
    );

    if (headerRowIndex === -1) return;

    const cols = detectColumns(rows[headerRowIndex]);
    for (let index = headerRowIndex + 1; index < rows.length; index += 1) {
      const row = rows[index];
      const playerNumberValue = cols.number !== -1 ? Number(row[cols.number]) : null;
      const playerNumber =
        typeof playerNumberValue === "number" && Number.isFinite(playerNumberValue) && playerNumberValue > 0
          ? playerNumberValue
          : null;
      const name = sanitizeImportedPlayerName(cols.name !== -1 ? row[cols.name] : "");
      if (!name || matchesAlias(name, SHEET_ALIASES.careerTotals)) continue;

      const player = await upsertPlayer(playerNumber, name, kind === "pitching", results);
      if (!player) continue;

      const season = normalizeSeason(cols.season !== -1 ? row[cols.season] : null) || defaultSeason;
      const date = cols.date !== -1 ? normalizeDateValue(row[cols.date], season) : null;
      const opponent = String((cols.opponent !== -1 ? row[cols.opponent] : "") ?? "").trim();
      const gameId =
        date && opponent && season
          ? await getOrCreateGameId(date, opponent, season, gameCache, results)
          : null;

      if (kind === "pitching") {
        await insertStatRow("pitching_stats", {
          player_id: player.id,
          game_id: gameId,
          season,
          w: Number(row[cols.w]) || 0,
          l: Number(row[cols.l]) || 0,
          sv: Number(row[cols.sv]) || 0,
          hld: Number(row[cols.hld]) || 0,
          ip: normalizeInningsForStorage(row[cols.ip] as number | string),
          ha: Number(row[cols.ha]) || 0,
          runs_allowed: Number(row[cols.runsAllowed]) || 0,
          er: Number(row[cols.er]) || 0,
          bb: Number(row[cols.pitchingBb]) || 0,
          hbp: Number(row[cols.hbp]) || 0,
          so: Number(row[cols.so]) || 0,
          hr_allowed: Number(row[cols.hrAllowed]) || 0,
        });
        results.pitching += 1;
      } else {
        await insertStatRow("batting_stats", {
          player_id: player.id,
          game_id: gameId,
          season,
          pa: Number(row[cols.pa]) || 0,
          ab: Number(row[cols.ab]) || 0,
          runs: Number(row[cols.runs]) || 0,
          hits: Number(row[cols.hits]) || 0,
          doubles: Number(row[cols.doubles]) || 0,
          triples: Number(row[cols.triples]) || 0,
          hr: Number(row[cols.hr]) || 0,
          rbi: Number(row[cols.rbi]) || 0,
          bb: Number(row[cols.battingBb]) || 0,
          hbp: Number(row[cols.hbp]) || 0,
          so: Number(row[cols.so]) || 0,
          sb: Number(row[cols.sb]) || 0,
        });
        results.batting += 1;
      }
    }
  };

  await processPlayerSheet(structuredSheets.batting, "batting");
  await processPlayerSheet(structuredSheets.pitching, "pitching");
}

async function processDetailedBlockSheet(
  sheet: XLSX.WorkSheet,
  season: string,
  kind: "batting" | "pitching",
  results: UploadResults,
  gameCache: Map<string, number>
) {
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" }) as Row[];
  let currentPlayer: { number: number; name: string } | null = null;
  let cols: ReturnType<typeof detectColumns> | null = null;

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const firstCell = String(row[0] ?? "").trim();

    const playerHeader = firstCell.match(/^(\d+)\.\s*(.+)$/);
    if (playerHeader) {
      currentPlayer = {
        number: Number(playerHeader[1]),
        name: sanitizeImportedPlayerName(playerHeader[2]),
      };
      cols = null;
      continue;
    }

    if (!currentPlayer) continue;
    if (hasColumn(row, COLUMN_ALIASES.date) && hasColumn(row, COLUMN_ALIASES.opponent)) {
      cols = detectColumns(row);
      continue;
    }

    if (!firstCell || firstCell.includes("시즌")) continue;

    const activeCols = cols || detectColumns(["날짜", "상대팀"]);
    const date = normalizeDateValue(
      activeCols.date !== -1 ? row[activeCols.date] : row[0],
      season
    );
    const opponent = String((activeCols.opponent !== -1 ? row[activeCols.opponent] : row[1]) ?? "").trim();
    if (!date || !opponent || !currentPlayer.name) continue;

    const player = await upsertPlayer(currentPlayer.number, currentPlayer.name, kind === "pitching", results);
    if (!player) continue;

    const gameId = await getOrCreateGameId(date, opponent, season, gameCache, results);

    if (kind === "pitching") {
      await insertStatRow("pitching_stats", {
        player_id: player.id,
        game_id: gameId,
        season,
        w: Number(row[activeCols.w]) || 0,
        l: Number(row[activeCols.l]) || 0,
        sv: Number(row[activeCols.sv]) || 0,
        hld: Number(row[activeCols.hld]) || 0,
        ip: normalizeInningsForStorage(row[activeCols.ip] as number | string),
        ha: Number(row[activeCols.ha]) || 0,
        runs_allowed: Number(row[activeCols.runsAllowed]) || 0,
        er: Number(row[activeCols.er]) || 0,
        bb: Number(row[activeCols.pitchingBb]) || 0,
        hbp: Number(row[activeCols.hbp]) || 0,
        so: Number(row[activeCols.so]) || 0,
        hr_allowed: Number(row[activeCols.hrAllowed]) || 0,
      });
      results.pitching += 1;
    } else {
      await insertStatRow("batting_stats", {
        player_id: player.id,
        game_id: gameId,
        season,
        pa: Number(row[activeCols.pa]) || 0,
        ab: Number(row[activeCols.ab]) || 0,
        runs: Number(row[activeCols.runs]) || 0,
        hits: Number(row[activeCols.hits]) || 0,
        doubles: Number(row[activeCols.doubles]) || 0,
        triples: Number(row[activeCols.triples]) || 0,
        hr: Number(row[activeCols.hr]) || 0,
        rbi: Number(row[activeCols.rbi]) || 0,
        bb: Number(row[activeCols.battingBb]) || 0,
        hbp: Number(row[activeCols.hbp]) || 0,
        so: Number(row[activeCols.so]) || 0,
        sb: Number(row[activeCols.sb]) || 0,
      });
      results.batting += 1;
    }
  }
}

type Reply = { body: Record<string, unknown>; status: number; activeSeason?: string };

const reply = (body: Record<string, unknown>, status = 200, activeSeason?: string): Reply => ({ body, status, activeSeason });

function toResponse(result: Reply) {
  const response = NextResponse.json(result.body, { status: result.status });
  return result.activeSeason ? withActiveSeasonCookie(response, result.activeSeason) : response;
}

async function handleUpload(formData: FormData): Promise<Reply> {
  try {
    // 시즌은 연도만 허용 ("Spring" 같은 학기 이름이 시즌으로 들어오면 학기로 해석)
    const rawSeason = normalizeSeason(formData.get("season"));
    const hasExplicitSeason = isSeasonValue(rawSeason);
    const requestedSeason = hasExplicitSeason && rawSeason ? rawSeason : TARGET_SEASON;
    const requestedTerm = normalizeTerm(formData.get("term")) || normalizeTerm(rawSeason);

    const manualJson = formData.get("manual") as string | null;
    if (manualJson) {
      run().action = "insert";
      const players: RosterPlayer[] = JSON.parse(manualJson);
      const overwrite = formData.get("overwrite") === "true";
      const checkOnly = formData.get("checkOnly") === "true";
      const rosterSeasons = uniqueSeasons([requestedSeason]);
      const conflicts = await detectConflicts(players);

      if (checkOnly) {
        return reply({ conflicts, total: players.length });
      }

      if (conflicts.length > 0 && !overwrite) {
        return reply({ needsConfirm: true, conflicts, total: players.length });
      }

      const initialized = await initializeRosterSeasons(players, overwrite, rosterSeasons);
      await saveUploadRecord("직접 입력", players, initialized.players, initialized.updated, "manual", rosterSeasons, requestedTerm);
      const activatedSeasons = await activateUploadedSeasons(rosterSeasons, "직접 입력");
      revalidateConnectedViews();

      const skipped =
        initialized.skipped_batting > 0 ? ` (기존 기록 ${initialized.skipped_batting}건 유지)` : "";
      const activeSeason = getLatestSeason(rosterSeasons, requestedSeason);

      return reply({
        success: true,
        message: `완료! 신규 ${initialized.players}명 추가${initialized.updated > 0 ? `, ${initialized.updated}명 정보 업데이트` : ""}${skipped}${activatedSeasons.length > 0 ? ` · ${activatedSeasons.join(", ")} 시즌 대시보드 활성화` : ""}`,
        details: { ...initialized, seasons: rosterSeasons },
        validation: { processedRows: initialized.batting + initialized.pitching, matchedPlayers: initialized.updated, unmatchedNames: initialized.players },
      }, 200, activeSeason);
    }

    const file = formData.get("file") as File | null;
    if (!file) {
      return reply({ error: "파일이 없습니다" }, 400);
    }

    const overwrite = formData.get("overwrite") === "true";
    const checkOnly = formData.get("checkOnly") === "true";
    const skipConflicts = formData.get("skipConflicts") === "true";

    if (/\.docx$/i.test(file.name)) {
      run().action = "replace_game";
      const statSeasons = [extractSeasonFromFilename(file.name, requestedSeason)];
      const results: UploadResults = {
        players: 0,
        updated: 0,
        games: 0,
        batting: 0,
        pitching: 0,
        skipped_batting: 0,
        skipped_pitching: 0,
        seasons: statSeasons,
      };

      await processLiveGameDocxFile(file, file.name, requestedSeason, results);
      const activatedSeasons = await activateEligibleSeasons(statSeasons, file.name, results);
      revalidateConnectedViews();
      const activeSeason = getLatestSeason(statSeasons, requestedSeason);

      return reply({
        success: true,
        message: `업로드 완료! 경기 Word 기록을 반영했습니다. 선수 ${results.players}명 추가, 경기 ${results.games}개, 타자 ${results.batting}건, 투수 ${results.pitching}건 반영${activatedSeasons.length > 0 ? ` · ${activatedSeasons.join(", ")} 시즌 잠금 해제` : ""}`,
        details: results,
        validation: { processedRows: results.batting + results.pitching, matchedPlayers: results.updated, unmatchedNames: results.players },
      }, 200, activeSeason);
    }

    const buffer = await file.arrayBuffer();
    const workbook = readUploadedWorkbook(file.name, buffer);
    const structuredSheets = getStructuredSheetNames(workbook);

    const hasStructuredStatSheet =
      Boolean(structuredSheets.games && isStatSheet(workbook.Sheets[structuredSheets.games])) ||
      Boolean(structuredSheets.batting && isStatSheet(workbook.Sheets[structuredSheets.batting])) ||
      Boolean(structuredSheets.pitching && isStatSheet(workbook.Sheets[structuredSheets.pitching]));
    const hasLiveGameStatSheet = isOfficialLiveGameWorkbook(workbook);

    const seasonTotalTargets = getSeasonTotalTargets(workbook, file.name, requestedSeason);
    const detailedBlockTargets = getDetailedBlockTargets(workbook, file.name, requestedSeason);
    const rosterPlayers: RosterPlayer[] = extractRosterPlayersFromWorkbook(workbook);

    const isStatsUpload =
      hasStructuredStatSheet || hasLiveGameStatSheet || seasonTotalTargets.length > 0 || detailedBlockTargets.length > 0;

    if (!isStatsUpload && rosterPlayers.length > 0) {
      run().action = "insert";
      const rosterSeasons = uniqueSeasons([
        ...inferRosterSnapshotSeasons(file.name, "file"),
        ...(hasExplicitSeason ? [requestedSeason] : []),
      ]).filter((season) => isSeasonValue(season));
      const conflicts = await detectConflicts(rosterPlayers);

      if (checkOnly) {
        return reply({ conflicts, total: rosterPlayers.length });
      }

      if (conflicts.length > 0 && !overwrite && !skipConflicts) {
        return reply({ needsConfirm: true, conflicts, total: rosterPlayers.length });
      }

      // "기존 선수 유지" 모드도 명단에는 파일의 모든 선수를 남긴다 (기존 선수 정보만 수정하지 않음)
      const playersToProcess = rosterPlayers;

      const initialized = await initializeRosterSeasons(playersToProcess, overwrite, rosterSeasons);
      const rosterTerm = requestedTerm || detectTermFromText(file.name);
      await saveUploadRecord(file.name, playersToProcess, initialized.players, initialized.updated, "file", rosterSeasons, rosterTerm);
      const activatedSeasons = await activateUploadedSeasons(rosterSeasons, file.name);
      revalidateConnectedViews();

      const skipped =
        initialized.skipped_batting > 0 ? ` (기존 기록 ${initialized.skipped_batting}건 유지)` : "";
      const skippedCount =
        skipConflicts && conflicts.length > 0 ? ` · 이름/배번이 다른 기존 선수 ${conflicts.length}명은 기존 정보 유지` : "";
      const activeSeason = getLatestSeason(rosterSeasons, requestedSeason);

      return reply({
        success: true,
        message: `로스터 반영 완료!${rosterTerm ? ` (${rosterSeasons.join(", ")} ${rosterTerm} 학기 명단)` : ""} 신규 ${initialized.players}명 추가${initialized.updated > 0 ? `, ${initialized.updated}명 업데이트` : ""}${skipped}${skippedCount}${activatedSeasons.length > 0 ? ` · ${activatedSeasons.join(", ")} 시즌 대시보드 활성화` : ""}`,
        details: { ...initialized, seasons: rosterSeasons },
        validation: { processedRows: initialized.batting + initialized.pitching, matchedPlayers: initialized.updated, unmatchedNames: initialized.players },
      }, 200, activeSeason);
    }

    let statSeasons = collectFlexibleStatSeasons(workbook, file.name, requestedSeason);
    // 기록 파일로도 로스터로도 읽히지 않는 파일은 여기서 멈춘다.
    // (이전: 시즌을 파일명·현재 시즌으로 추정해 그 시즌 합계 행을 지운 뒤 아무것도 넣지 않았다)
    if (!isStatsUpload || statSeasons.length === 0) {
      return reply({ error: "지원하지 않는 파일 형식입니다. 시즌 통계 또는 로스터 형식의 파일을 업로드해 주세요." }, 400);
    }

    const results: UploadResults = {
      players: 0,
      updated: 0,
      games: 0,
      batting: 0,
      pitching: 0,
      skipped_batting: 0,
      skipped_pitching: 0,
      seasons: statSeasons,
    };

    let savedTerms: string[] = [];
    if (hasLiveGameStatSheet) {
      run().action = "replace_game";
      const gameSeason = await processLiveGameWorkbook(workbook, file.name, requestedSeason, results);
      statSeasons = [gameSeason];
      results.seasons = statSeasons;
    } else {
      await clearSeasonSnapshot(statSeasons, { includeGameRows: workbookHasDatedStatRows(workbook) });
      savedTerms = await saveTermSnapshots(workbook, file.name, requestedSeason);
    }

    if (hasLiveGameStatSheet) {
      // 경기 기록지는 위에서 이미 저장했다. 아래 처리기로 다시 넘기지 않는다.
      // (이전: '타자 기록'·'투수 기록' 시트를 시즌 누적 시트로 한 번 더 읽어, 타석 0인 시즌 합계 행과
      //  '합계'라는 이름의 선수를 만들었다. 미리보기 테스트에서 드러난 문제)
    } else if (hasStructuredStatSheet) {
      await processStructuredWorkbook(
        workbook,
        extractSeasonFromFilename(file.name, requestedSeason),
        results
      );
    } else if (seasonTotalTargets.length > 0) {
      for (const target of seasonTotalTargets) {
        const sheet = workbook.Sheets[target.sheetName];
        if (!sheet) continue;
        await processSeasonTotalSheet(sheet, target.season, results);
      }
    } else {
      const gameCache = new Map<string, number>();
      for (const target of detailedBlockTargets) {
        const sheet = workbook.Sheets[target.sheetName];
        if (!sheet) continue;
        await processDetailedBlockSheet(sheet, target.season, target.kind, results, gameCache);
      }
    }

    const activatedSeasons = await activateEligibleSeasons(statSeasons, file.name, results);
    revalidateConnectedViews();
    const activeSeason = getLatestSeason(statSeasons, requestedSeason);
    const replacedScope = hasLiveGameStatSheet
      ? "해당 경기 데이터를 최신 파일 기준으로 교체했습니다"
      : `시즌 ${statSeasons.join(", ")} 데이터를 최신 파일 기준으로 교체했습니다`;

    return reply({
      success: true,
      message: `업로드 완료! ${replacedScope}. 선수 ${results.players}명 추가, 경기 ${results.games}개, 타자 ${results.batting}건, 투수 ${results.pitching}건 반영${savedTerms.length > 0 ? ` · 학기별 명단/기록: ${savedTerms.join(", ")}` : ""}${activatedSeasons.length > 0 ? ` · ${activatedSeasons.join(", ")} 시즌 잠금 해제` : ""}`,
      details: results,
      validation: { processedRows: results.batting + results.pitching, matchedPlayers: results.updated, unmatchedNames: results.players },
    }, 200, activeSeason);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "알 수 없는 에러";
    return reply({ error: message }, 500);
  }
}

function newRun(dryRun: boolean): UploadRun {
  return {
    dryRun,
    ledger: createLedger(),
    action: "replace_season",
    nextTempId: -1,
    tempPlayers: [],
    playerOverrides: new Map(),
    syntheticNumberCursor: null,
  };
}

/** 장부 → 미리보기 요약. 지워지는 행의 선수 이름을 붙이려고 선수 표를 읽는다 (읽기 전용). */
async function buildPreview(ledger: UploadLedger): Promise<UploadPreview> {
  const ids = new Set<number>();
  for (const table of ["batting_stats", "pitching_stats"] as const) {
    for (const row of ledger.deleted[table]) if (typeof row.player_id === "number") ids.add(row.player_id);
  }
  const players = new Map<number, LedgerPlayer>();
  const idList = Array.from(ids);
  for (let index = 0; index < idList.length; index += 200) {
    const { data } = await client.from("players").select("id,name,number").in("id", idList.slice(index, index + 200));
    for (const row of (data ?? []) as LedgerPlayer[]) players.set(row.id, row);
  }
  return summarizeLedger(ledger, players);
}

function uploadSourceName(formData: FormData) {
  const file = formData.get("file");
  if (file && typeof file === "object" && "name" in file) return String((file as File).name);
  return formData.get("manual") ? "직접 입력" : "알 수 없는 파일";
}

/** 변경 기록을 남긴다. 실패해도 업로드는 그대로 두고, 화면에 띄울 경고 문구를 돌려준다. */
async function writeAuditLog(state: UploadRun, actor: string, note: string): Promise<string | null> {
  if (!ledgerHasChanges(state.ledger)) return null;
  try {
    const entries = ledgerToAuditEntries(state.ledger, { actor, action: state.action, note });
    const { error } = await client.from("console_audit_log").insert(entries);
    if (error) throw new Error(error.message);
    return null;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn("console_audit_log 기록 실패:", reason);
    return `변경 기록을 남기지 못했습니다 (${reason}). 업로드는 저장됐습니다. 운영자에게 알려 주세요.`;
  }
}

/**
 * 업로드.
 *  - mode=preview : 저장하지 않고 무엇이 추가·교체·삭제되는지 돌려준다.
 *  - 그 외(저장)   : 먼저 같은 미리보기를 서버에서 다시 계산한다. 다시 채워지지 않는 경기별 기록이
 *                    1행이라도 지워지면 confirmGameRowDeletion=<행 수>가 정확히 와야 저장한다
 *                    (화면을 거치지 않은 요청이나, 미리보기 뒤에 데이터가 바뀐 경우를 막는다).
 *                    저장한 뒤 console_audit_log에 전후 값을 남긴다.
 */
export async function POST(request: NextRequest) {
  const formData = await request.formData();
  const mode = formData.get("mode") === "preview" ? "preview" : "commit";

  const dry = newRun(true);
  const dryResult = await uploadRun.run(dry, () => handleUpload(formData));
  // 저장까지 가지 않는 응답(오류, 선수 충돌 확인, checkOnly)은 그대로 돌려준다
  if (dryResult.body.success !== true) return toResponse({ ...dryResult, activeSeason: undefined });

  const preview = await buildPreview(dry.ledger);
  if (mode === "preview") {
    return NextResponse.json({
      mode: "preview",
      preview,
      warnings: (dryResult.body.details as { warnings?: string[] } | undefined)?.warnings ?? [],
    });
  }

  const expected = preview.gameRowsDeleted.rows;
  if (expected > 0 && Number(formData.get("confirmGameRowDeletion")) !== expected) {
    return NextResponse.json(
      {
        error: `경기별 기록 ${expected}행이 삭제됩니다. 미리보기에서 삭제를 확인한 뒤 다시 저장해 주세요.`,
        code: GAME_ROW_DELETION_CODE,
        preview,
      },
      { status: 409 }
    );
  }

  const session = await verifySessionToken(request.cookies.get(ADMIN_COOKIE)?.value);
  const actor = session?.email ?? "web-upload";

  const live = newRun(false);
  const result = await uploadRun.run(live, () => handleUpload(formData));
  const saved = await buildPreview(live.ledger);
  const failed = result.status >= 400;
  const note = `${saved.seasons.join(", ") || "-"} ← ${uploadSourceName(formData)} (웹 업로드${failed ? ` · 저장 중 오류: ${String(result.body.error ?? "")}` : ""})`;
  const auditWarning = await writeAuditLog(live, actor, note);

  return toResponse({
    ...result,
    body: { ...result.body, changes: saved, ...(auditWarning ? { auditWarning } : {}) },
  });
}
