/**
 * 타순 규칙 되돌아보기 (참고용). 규칙은 하나뿐이다: "보정 출루율이 높은 순서로 1~9번".
 *
 * 지난 경기마다 그 경기 전날까지의 경기별 기록만으로 규칙 타순을 만들어 실제 타순 옆에 보여 준다.
 * 보여 주는 것은 "자리가 다른 선수 수"와 실제 경기 결과뿐이다. 규칙이 더 좋았는지는 판단하지 않는다
 * (경기 수가 적어 판단할 수 없다). 가장 좋은 타순을 찾지도, 다음 경기를 예측하지도 않는다.
 *
 * 미래 정보: 경기 G의 규칙 타순은 날짜가 G 전날 이하인 경기의 기록만 쓴다. 날짜 없는 경기와
 * 시즌 요약 행(언제 기록인지 모름)은 쓰지 않는다. 같은 날 다른 경기도 쓰지 않는다.
 */
import { buildPlayerIdentityKey } from "@/lib/playerIdentity";
import { formatMetric } from "@/lib/metrics";
import { SIGNAL_CONFIG } from "@/lib/signals/config";
import { shrinkValue } from "@/lib/signals/shrinkage";
import { assertAsOf } from "@/lib/signals/trend";
import { obpDenominator } from "@/lib/statFormulas";

export const LINEUP_SIZE = 9;

type Num = number | string | null | undefined;
export type ReviewPlayer = { id: number; name: string; number: number | null };
export type ReviewGame = { id: number | string; season?: string | null; date?: string | null; opponent?: string | null; score_us?: Num; score_them?: Num; result?: string | null };
export type ReviewBattingRow = {
  id?: number; player_id: number; season?: string | null; game_id?: number | string | null;
  pa?: Num; ab?: Num; hits?: Num; bb?: Num; hbp?: Num; sf?: number | null;
};
export type SavedLineup = { id?: number; game_id?: number | string | null; batting_order?: Array<{ player_id: number | string }> | null; updated_at?: string | null };

export type ReviewSlot = {
  slot: number;
  playerId: number;
  name: string;
  number: number | null;
  /** 경기 전날까지의 보정 출루율 */
  shrunk: number;
  shrunkDisplay: string;
  /** 경기 전날까지의 표본 (출루율 분모) */
  sample: number;
};

export type GameLineupReview = {
  gameId: string;
  date: string;
  opponent: string | null;
  /** 실제 경기 결과 (적혀 있는 그대로) */
  scoreUs: number | null;
  scoreThem: number | null;
  result: string | null;
  /** 규칙이 쓴 기록의 마지막 날짜 (경기 전날) */
  usedThrough: string;
  /** saved: 저장된 타순(lineups), record-order: 저장된 타순이 없어 기록지에 적힌 순서를 씀 */
  actualSource: "saved" | "record-order";
  status: "ok" | "no-prior-records" | "no-lineup";
  /** 그 전날까지 기록이 있던 경기 수, 선수 수 */
  priorGames: number;
  priorPlayers: number;
  actual: ReviewSlot[];
  rule: ReviewSlot[];
  /** 실제와 규칙에서 자리가 다른 선수 수 */
  differentSlots: number | null;
};

export type LineupReview = { season: string; asOf: string; rule: { ko: string; en: string }; games: GameLineupReview[] };

const n = (value: Num) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};
const has = (value: Num) => value !== null && value !== undefined && value !== "" && Number.isFinite(Number(value));

export function dayBefore(date: string): string {
  const value = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() - 1);
  return value.toISOString().slice(0, 10);
}

export const LINEUP_RULE = {
  ko: `보정 출루율이 높은 순서로 1~${LINEUP_SIZE}번`,
  en: `Slots 1–${LINEUP_SIZE} by adjusted on-base %, highest first`,
};
export const LINEUP_CAVEAT = {
  ko: "경기 수가 적어 규칙의 효과를 판단할 수 없습니다. 참고용입니다.",
  en: "There are too few games to judge whether the rule works. For reference only.",
};

export function lineupReview(
  input: { players: ReviewPlayer[]; games: ReviewGame[]; batting: ReviewBattingRow[]; lineups?: SavedLineup[] },
  season: string,
  options: { asOf: string }
): LineupReview {
  const asOf = assertAsOf(options.asOf);
  const keyOf = new Map<number, string>();
  const latest = new Map<string, ReviewPlayer>();
  for (const player of input.players) {
    const key = buildPlayerIdentityKey(player.name, player.number);
    keyOf.set(player.id, key);
    const prev = latest.get(key);
    if (!prev || player.id > prev.id) latest.set(key, player);
  }

  // 이 시즌, 날짜가 있는 경기만 (날짜순)
  const dated = input.games
    .filter((game) => String(game.season ?? "") === season && game.date)
    .map((game) => ({ ...game, date: String(game.date).slice(0, 10) }))
    .sort((a, b) => `${a.date}|${String(a.id).padStart(12, "0")}`.localeCompare(`${b.date}|${String(b.id).padStart(12, "0")}`));
  const dateOfGame = new Map(dated.map((game) => [String(game.id), game.date]));

  // 경기별 타격 줄: 같은 사람의 레코드가 겹치면 타석이 많은 쪽 하나만 (조회 함수와 같은 규칙)
  type Line = { key: string; gameId: string; date: string; firstRowId: number; success: number; den: number; pa: number };
  const lines = new Map<string, Line>();
  for (const row of input.batting) {
    if (String(row.season ?? "") !== season || row.game_id === null || row.game_id === undefined) continue;
    const gameId = String(row.game_id);
    const date = dateOfGame.get(gameId);
    const key = keyOf.get(row.player_id);
    if (!date || !key) continue;
    const line: Line = {
      key, gameId, date, firstRowId: row.id ?? Number.MAX_SAFE_INTEGER,
      success: n(row.hits) + n(row.bb) + n(row.hbp),
      den: obpDenominator({ pa: n(row.pa), ab: n(row.ab), bb: n(row.bb), hbp: n(row.hbp), sf: row.sf ?? null }),
      pa: n(row.pa),
    };
    const id = `${gameId}|${key}`;
    const prev = lines.get(id);
    if (!prev || line.pa >= prev.pa) lines.set(id, { ...line, firstRowId: Math.min(line.firstRowId, prev?.firstRowId ?? Number.MAX_SAFE_INTEGER) });
  }
  const allLines = [...lines.values()];

  const savedByGame = new Map<string, SavedLineup>();
  for (const lineup of input.lineups ?? []) {
    if (lineup.game_id === null || lineup.game_id === undefined || !Array.isArray(lineup.batting_order)) continue;
    const prev = savedByGame.get(String(lineup.game_id));
    if (!prev || String(lineup.updated_at ?? "") >= String(prev.updated_at ?? "")) savedByGame.set(String(lineup.game_id), lineup);
  }

  const games: GameLineupReview[] = [];
  for (const game of dated) {
    if (game.date > asOf) continue;
    const gameId = String(game.id);
    const usedThrough = dayBefore(game.date);

    // 실제 타순
    const saved = savedByGame.get(gameId);
    let actualKeys: string[] = [];
    let actualSource: GameLineupReview["actualSource"] = "record-order";
    if (saved?.batting_order?.length) {
      actualSource = "saved";
      actualKeys = saved.batting_order.map((entry) => keyOf.get(Number(entry.player_id))).filter((key): key is string => Boolean(key));
    } else {
      actualKeys = allLines.filter((line) => line.gameId === gameId && line.pa > 0).sort((a, b) => a.firstRowId - b.firstRowId).map((line) => line.key);
    }
    actualKeys = [...new Set(actualKeys)].slice(0, LINEUP_SIZE);

    // 규칙이 볼 수 있는 기록: 경기 전날까지
    const prior = allLines.filter((line) => line.date <= usedThrough);
    const priorGames = new Set(prior.map((line) => line.gameId)).size;
    const byPlayer = new Map<string, { success: number; den: number }>();
    let teamSuccess = 0;
    let teamDen = 0;
    for (const line of prior) {
      const sum = byPlayer.get(line.key) ?? { success: 0, den: 0 };
      byPlayer.set(line.key, { success: sum.success + line.success, den: sum.den + line.den });
      teamSuccess += line.success;
      teamDen += line.den;
    }
    const base = {
      gameId, date: game.date, opponent: game.opponent ?? null,
      scoreUs: has(game.score_us) ? n(game.score_us) : null, scoreThem: has(game.score_them) ? n(game.score_them) : null, result: game.result ?? null,
      usedThrough, actualSource, priorGames, priorPlayers: byPlayer.size,
    };
    if (actualKeys.length === 0) {
      games.push({ ...base, status: "no-lineup", actual: [], rule: [], differentSlots: null });
      continue;
    }
    const slotOf = (key: string, slot: number): ReviewSlot | null => {
      const person = latest.get(key)!;
      const mine = byPlayer.get(key) ?? { success: 0, den: 0 };
      const shrunk = shrinkValue("OBP", mine.success, mine.den, teamSuccess, teamDen, byPlayer.size);
      if (shrunk === null) return null;
      return { slot, playerId: person.id, name: person.name, number: person.number, shrunk, shrunkDisplay: formatMetric("OBP", shrunk), sample: mine.den };
    };
    const actual = actualKeys.map((key, index) => slotOf(key, index + 1));
    if (actual.some((slot) => slot === null)) {
      // 전날까지의 기록이 없거나 선수가 minPlayers 미만 → 보정값을 구할 수 없다
      games.push({ ...base, status: "no-prior-records", actual: [], rule: [], differentSlots: null });
      continue;
    }
    const actualSlots = actual as ReviewSlot[];
    // 같은 값이면 실제 타순 순서를 지킨다 (안정 정렬)
    const rule = [...actualSlots].sort((a, b) => b.shrunk - a.shrunk || a.slot - b.slot).map((slot, index) => ({ ...slot, slot: index + 1 }));
    const differentSlots = rule.filter((slot, index) => slot.playerId !== actualSlots[index].playerId).length;
    games.push({ ...base, status: "ok", actual: actualSlots, rule, differentSlots });
  }

  return { season, asOf, rule: LINEUP_RULE, games: games.reverse() };
}

/** 규칙 설명 (기준값 그대로) */
export function lineupRuleLines(lang: "ko" | "en"): string[] {
  const k = SIGNAL_CONFIG.shrinkage.OBP.k;
  const min = SIGNAL_CONFIG.shrinkage.minPlayers;
  return lang === "ko"
    ? [
        `규칙은 하나입니다: ${LINEUP_RULE.ko}.`,
        `그 경기에 실제로 나온 ${LINEUP_SIZE}명을 그 경기 전날까지의 경기별 기록으로만 다시 줄 세웁니다.`,
        `보정 출루율 = (출루 수 + ${k} × 팀 출루율) ÷ (출루율 분모 + ${k}). 기록이 적은 선수는 팀 평균에 가깝습니다.`,
        `전날까지 기록이 있는 선수가 ${min}명 미만이면 규칙 타순을 만들지 않습니다.`,
        `보여 주는 것은 자리가 다른 선수 수와 실제 경기 결과뿐입니다. 규칙대로 했다면 어땠을지는 알 수 없습니다.`,
      ]
    : [
        `There is one rule: ${LINEUP_RULE.en}.`,
        `The ${LINEUP_SIZE} players who actually played are re-ordered using only game records up to the day before that game.`,
        `Adjusted OBP = (times on base + ${k} × team OBP) ÷ (OBP denominator + ${k}). Players with few records sit near the team average.`,
        `No rule lineup is built when fewer than ${min} players have records before the game.`,
        `Only the number of players in different slots and the actual result are shown. What the rule would have done cannot be known.`,
      ];
}
