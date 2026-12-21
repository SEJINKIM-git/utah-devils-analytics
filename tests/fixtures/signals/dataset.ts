/**
 * 시그널 테스트용 가상 기록 만들기. 실제 선수 이름을 쓰지 않는다 (가선수·나선수 …).
 * 2026: 경기별 기록, 2025: 시즌 요약 행만 (경기별 기록이 없는 시즌).
 */
import type { MetricDataset } from "@/lib/metrics/query";

export type BatLine = { pa?: number; ab: number; hits: number; bb?: number; hbp?: number; runs?: number; sf?: number | null };
export type PitLine = { ip: number; er?: number; bb?: number; hbp?: number; pitches?: number | null };

export const PLAYERS = [
  { id: 1, number: 7, name: "가선수", is_pitcher: false },
  { id: 2, number: 18, name: "나선수", is_pitcher: true },
  { id: 3, number: 21, name: "다선수", is_pitcher: false },
  { id: 4, number: 30, name: "라선수", is_pitcher: true },
];

/** 경기 n → 2026-04-0n … (하루 간격) */
export const gameDate = (n: number) => `2026-04-${String(n).padStart(2, "0")}`;
export const game = (n: number, extra: Record<string, unknown> = {}) => ({
  id: 100 + n, season: "2026", date: gameDate(n), opponent: `상대${n}`, created_at: `${gameDate(n)}T12:00:00Z`, ...extra,
});

let rowId = 1;
export function batRow(player_id: number, season: string, game_id: number | null, line: BatLine) {
  const bb = line.bb ?? 0;
  const hbp = line.hbp ?? 0;
  const sf = line.sf === undefined ? 0 : line.sf;
  return {
    id: rowId++, player_id, season, game_id,
    pa: line.pa ?? line.ab + bb + hbp + (sf ?? 0), ab: line.ab, runs: line.runs ?? 0, hits: line.hits,
    doubles: 0, triples: 0, hr: 0, rbi: 0, bb, hbp, so: 0, sb: 0, sf: game_id === null ? null : sf,
  };
}
export function pitRow(player_id: number, season: string, game_id: number | null, line: PitLine) {
  return {
    id: rowId++, player_id, season, game_id, ip: line.ip,
    w: 0, l: 0, sv: 0, hld: 0, ha: 0, runs_allowed: line.er ?? 0, er: line.er ?? 0, bb: line.bb ?? 0, hbp: line.hbp ?? 0, so: 0, hr_allowed: 0,
    pitches: line.pitches ?? null,
  };
}

export function dataset(parts: {
  batting?: Array<ReturnType<typeof batRow>>;
  pitching?: Array<ReturnType<typeof pitRow>>;
  games?: Array<ReturnType<typeof game>>;
  players?: typeof PLAYERS;
}): MetricDataset {
  return {
    players: parts.players ?? PLAYERS,
    batting: parts.batting ?? [],
    pitching: parts.pitching ?? [],
    games: parts.games ?? [],
    rosterUploads: [],
    activatedSeasons: ["2025", "2026"],
    lockedSeasons: [],
  };
}

/** 가선수의 경기별 타격 줄 (경기 1부터) */
export const battingGames = (playerId: number, lines: BatLine[], firstGame = 1) =>
  lines.map((line, index) => batRow(playerId, "2026", 100 + firstGame + index, line));
export const pitchingGames = (playerId: number, lines: Array<PitLine | null>, firstGame = 1) =>
  lines.flatMap((line, index) => (line ? [pitRow(playerId, "2026", 100 + firstGame + index, line)] : []));
export const gamesUpToN = (n: number) => Array.from({ length: n }, (_, index) => game(index + 1));
