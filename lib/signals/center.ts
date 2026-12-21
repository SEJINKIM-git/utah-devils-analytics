/**
 * 시그널 센터가 쓰는 데이터 묶음. 읽기만 한다.
 *
 * 값은 조회 함수(lib/metrics/query.ts)에서 온다. 여기서 기록을 다시 계산하지 않는다.
 * asOf(기준일) 이후의 경기는 추세·경고에 쓰지 않는다.
 */
import { createMetricQuery, loadMetricDataset } from "@/lib/metrics/query";
import { appendCareerSeasonIfNeeded } from "@/lib/careerStats";
import { type Alert, type AlertGame, buildAlerts, countAlerts } from "@/lib/signals/alerts";
import { type LineupReview, type ReviewGame, type SavedLineup, lineupReview } from "@/lib/signals/lineupReview";
import { type SeasonTrends, assertAsOf, seasonTrends } from "@/lib/signals/trend";

type Supabase = Parameters<typeof loadMetricDataset>[0];

export const todayIso = () => new Date().toISOString().slice(0, 10);
export const isSeasonYear = (value: string | null | undefined): value is string => /^20\d{2}$/.test(String(value ?? ""));

export type SignalCenter = {
  /** 고를 수 있는 시즌 (통산 포함 — 통산은 시그널을 계산하지 않는다) */
  seasons: string[];
  season: string;
  asOf: string;
  /** 연도 시즌인지 (통산이면 false → 계산하지 않음) */
  computable: boolean;
  trends: SeasonTrends;
  alerts: Alert[];
  counts: ReturnType<typeof countAlerts>;
  status: {
    /** 마지막으로 기록이 올라온 시각 (명단 업로드·기록 행 생성 시각 중 가장 늦은 것). 없으면 null */
    lastUpload: string | null;
    /** 이 시즌 asOf까지의 경기 수 */
    gamesTotal: number;
    /** 그 가운데 경기별 기록(타격 또는 투구)이 있는 경기 수 */
    gamesWithRecords: number;
    /** 경기별 투구 기록이 있는 경기 수 */
    gamesWithPitching: number;
  };
};

export async function loadSignalCenter(
  supabase: Supabase,
  options: { season?: string | null; preferredSeason?: string | null; asOf?: string | null } = {}
): Promise<SignalCenter> {
  const asOf = assertAsOf(options.asOf || todayIso());
  const [{ dataset, visibility, seasonValues }, gamesResult] = await Promise.all([
    loadMetricDataset(supabase, { preferredSeason: options.preferredSeason }),
    supabase.from("games").select("*"),
  ]);
  const query = createMetricQuery(dataset);
  const fallback = options.preferredSeason || "2025";
  const seasons = appendCareerSeasonIfNeeded(visibility.seasons.length > 0 ? visibility.seasons : [fallback], seasonValues);
  const season = options.season && seasons.includes(options.season) ? options.season : seasons.includes(fallback) ? fallback : seasons[0];
  const computable = isSeasonYear(season);

  const games = ((gamesResult as { data?: AlertGame[] | null }).data ?? dataset.games) as AlertGame[];
  const seasonGames = games.filter((game) => String(game.season ?? "") === season && game.date && String(game.date).slice(0, 10) <= asOf);
  const ids = new Set(seasonGames.map((game) => String(game.id)));
  const withRows = (rows: Array<{ season?: string | null; game_id?: number | string | null }>) =>
    new Set(rows.filter((row) => String(row.season ?? "") === season && row.game_id != null && ids.has(String(row.game_id))).map((row) => String(row.game_id)));
  const battingGames = withRows(dataset.batting);
  const pitchingGames = withRows(dataset.pitching);

  const trends: SeasonTrends = computable
    ? seasonTrends(query, season, { asOf })
    : { season, asOf, gamesWithRecords: 0, rising: [], falling: [], all: [] };
  const alerts = computable
    ? buildAlerts({ players: dataset.players, batting: dataset.batting, pitching: dataset.pitching, games }, season, { asOf })
    : [];

  const stamps = [
    ...dataset.rosterUploads.map((upload) => (upload as { uploaded_at?: string | null }).uploaded_at),
    ...[...dataset.batting, ...dataset.pitching].map((row) => (row as { created_at?: string | null }).created_at),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  const lastUpload = stamps.length > 0 ? stamps.reduce((a, b) => (new Date(a).getTime() >= new Date(b).getTime() ? a : b)) : null;

  return {
    seasons, season, asOf, computable, trends, alerts, counts: countAlerts(alerts),
    status: {
      lastUpload,
      gamesTotal: seasonGames.length,
      gamesWithRecords: new Set([...battingGames, ...pitchingGames]).size,
      gamesWithPitching: pitchingGames.size,
    },
  };
}

export type AuditEntry = { id: number | string; created_at: string; actor: string | null; action: string; table_name: string | null; note: string | null };

/** 최근 감사 기록. 로그인한 관리자에게만 보여 준다 (호출하는 쪽에서 세션을 확인한다). 읽지 못하면 null. */
export async function loadRecentAudit(supabase: Supabase, limit: number): Promise<AuditEntry[] | null> {
  try {
    const result = await (supabase as unknown as {
      from: (table: string) => { select: (columns: string) => { order: (column: string, options: { ascending: boolean }) => { limit: (count: number) => Promise<{ data: AuditEntry[] | null; error: unknown }> } } };
    }).from("console_audit_log").select("id,created_at,actor,action,table_name,note").order("created_at", { ascending: false }).limit(limit);
    if (result.error) return null;
    return result.data ?? [];
  } catch {
    return null;
  }
}

// ── 타순 규칙 되돌아보기 ─────────────────────────────────────────────────────

/** 저장된 타순(lineups)과 경기별 타격 기록을 읽어 되돌아보기를 만든다. 읽기만 한다. */
export async function loadLineupReview(
  supabase: Supabase,
  options: { season?: string | null; preferredSeason?: string | null; asOf?: string | null } = {}
): Promise<{ center: SignalCenter; review: LineupReview }> {
  const center = await loadSignalCenter(supabase, options);
  const [{ dataset }, gamesResult, lineupsResult] = await Promise.all([
    loadMetricDataset(supabase, { preferredSeason: options.preferredSeason }),
    supabase.from("games").select("*"),
    supabase.from("lineups").select("*"),
  ]);
  const games = ((gamesResult as { data?: ReviewGame[] | null }).data ?? dataset.games) as ReviewGame[];
  const lineups = ((lineupsResult as { data?: SavedLineup[] | null }).data ?? []) as SavedLineup[];
  const review = center.computable
    ? lineupReview({ players: dataset.players, games, batting: dataset.batting, lineups }, center.season, { asOf: center.asOf })
    : { season: center.season, asOf: center.asOf, rule: { ko: "", en: "" }, games: [] };
  return { center, review };
}
