/**
 * 경고. 사람이 확인해야 할 것을 근거 숫자와 함께 알려 준다. 자동으로 고치거나 결정하지 않는다.
 *
 *  - 투구 부담 : 한 경기 투구 수가 기준 이상이거나 본인 평소의 몇 배 이상 (투구 수가 기록된 경기만)
 *  - 제구 급변 : 한 경기 볼넷+사구가 기준 이상이고 본인 평소의 몇 배 이상
 *  - 데이터 이상: 이닝 표기, 타수 > 타석, 안타 > 타수, 타자 득점 합 ≠ 경기 점수, 중복 선수 레코드, 검수 미완료 경기
 *
 * 기준값은 lib/signals/config.json, 데이터 이상 규칙의 목록과 문구는 lib/signals/dataRules.json
 * (콘솔의 "데이터 점검"과 같은 파일).
 *
 * 미래 정보: asOf(기준일)보다 뒤의 경기, 날짜를 모르는 경기의 기록은 보지 않는다. "평소"는 그 경기보다 앞선 경기만으로 구한다.
 * 시즌 요약 행(경기 없음)은 날짜가 없으므로 데이터 이상 점검에만 쓴다.
 */
import { buildPlayerIdentityKey } from "@/lib/playerIdentity";
import { SIGNAL_CONFIG } from "@/lib/signals/config";
import rulesFile from "@/lib/signals/dataRules.json";
import { assertAsOf } from "@/lib/signals/trend";

export type Severity = "check" | "info";
export type AlertKind = "pitch-load" | "control-swing" | "data";
type Text = { ko: string; en: string };

export type AlertEvidence = {
  /** 지표 코드 또는 칸 이름 (PITCHES, BB+HBP, IP, AB, H, R …) */
  code: string;
  value: number | string;
  /** 비교 기준이 된 값 (본인 평소, 경기 점수 …). 없으면 null */
  baseline: number | string | null;
  /** 기준을 구한 표본 크기 (이전 경기 수 등). 없으면 null */
  sample: number | null;
  /** 적용한 기준 (화면에 그대로 보여 준다) */
  threshold: Text;
};

export type Alert = {
  id: string;
  kind: AlertKind;
  /** 규칙 id (pitch-load, control-swing, ip-notation …) */
  rule: string;
  severity: Severity;
  title: Text;
  detail: Text;
  target: {
    playerId: number | null;
    name: string | null;
    number: number | null;
    gameId: string | null;
    date: string | null;
    opponent: string | null;
  };
  evidence: AlertEvidence[];
  href: string;
};

export type DataRule = { id: string; severity: Severity; shared: boolean; area: string; ko: string; en: string };
export const DATA_RULES = rulesFile.rules as DataRule[];
export function dataRule(id: string): DataRule {
  const rule = DATA_RULES.find((item) => item.id === id);
  if (!rule) throw new Error(`알 수 없는 데이터 규칙: ${id}`);
  return rule;
}

type Num = number | string | null | undefined;
export type AlertPlayer = { id: number; name: string; number: number | null };
export type AlertGame = { id: number | string; season?: string | null; date?: string | null; opponent?: string | null; score_us?: Num; score_them?: Num };
export type AlertBattingRow = { id?: number; player_id: number; season?: string | null; game_id?: number | string | null; pa?: Num; ab?: Num; hits?: Num; runs?: Num };
export type AlertPitchingRow = { id?: number; player_id: number; season?: string | null; game_id?: number | string | null; ip?: Num; bb?: Num; hbp?: Num; pitches?: Num };

export type AlertInput = {
  players: AlertPlayer[];
  batting: AlertBattingRow[];
  pitching: AlertPitchingRow[];
  games: AlertGame[];
  /** 경기 id → 검수 상태. 지금 DB에는 검수 상태가 저장되지 않아 비어 있다 (있으면 "검수 완료"가 아닌 경기를 알린다) */
  reviewStatus?: Map<string, string>;
};

const n = (value: Num) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};
const has = (value: Num) => value !== null && value !== undefined && value !== "" && Number.isFinite(Number(value));
const round1 = (value: number) => Math.round(value * 10) / 10;

/** 야구식 이닝 표기가 맞는지. 소수 첫째 자리는 0·1·2만 된다 (콘솔 ip_to_outs와 같은 판정). */
export function isValidIpNotation(ip: Num): boolean {
  if (ip === null || ip === undefined || ip === "") return true;
  const value = Number(ip);
  if (!Number.isFinite(value)) return false;
  if (value < 0) return false;
  const full = Math.floor(value + 1e-9);
  const frac = Math.round((value - full) * 10 * 1e6) / 1e6;
  const digit = Math.round(frac);
  return Math.abs(frac - digit) < 1e-6 && digit >= 0 && digit <= 2;
}

/** (배번, 이름)이 같은 선수 레코드 묶음 (둘 이상인 것만) */
export function duplicatePlayerGroups<T extends AlertPlayer>(players: T[]): T[][] {
  const groups = new Map<string, T[]>();
  for (const player of players) {
    const key = buildPlayerIdentityKey(player.name, player.number);
    groups.set(key, [...(groups.get(key) ?? []), player]);
  }
  return [...groups.values()].filter((group) => group.length > 1);
}

/** 콘솔 data_health의 건수와 같은 값: 대표 레코드를 뺀 나머지 레코드 수 */
export function duplicateExtraRecords(players: AlertPlayer[]): number {
  return duplicatePlayerGroups(players).reduce((sum, group) => sum + group.length - 1, 0);
}

const SEVERITY_ORDER: Record<Severity, number> = { check: 0, info: 1 };

export function buildAlerts(input: AlertInput, season: string, options: { asOf: string }): Alert[] {
  const asOf = assertAsOf(options.asOf);
  const cfg = SIGNAL_CONFIG.alerts;
  const alerts: Alert[] = [];

  // ── 대상 좁히기: 이 시즌, asOf까지의 경기 ──
  const games = input.games
    .filter((game) => String(game.season ?? "") === season && game.date && String(game.date).slice(0, 10) <= asOf)
    .sort((a, b) => `${a.date}|${String(a.id).padStart(12, "0")}`.localeCompare(`${b.date}|${String(b.id).padStart(12, "0")}`));
  const gameById = new Map(games.map((game) => [String(game.id), game]));
  const inSeason = <T extends { season?: string | null; game_id?: number | string | null }>(rows: T[]) =>
    rows.filter((row) => String(row.season ?? "") === season);
  const hasGame = (row: { game_id?: number | string | null }) => row.game_id !== null && row.game_id !== undefined;
  /** 경기별 행은 asOf까지의 경기만, 시즌 요약 행은 그대로 */
  const visible = <T extends { season?: string | null; game_id?: number | string | null }>(rows: T[]) =>
    inSeason(rows).filter((row) => !hasGame(row) || gameById.has(String(row.game_id)));

  // 같은 사람의 레코드가 여럿이면 가장 최근(id가 큰) 레코드로 부른다
  const latest = new Map<string, AlertPlayer>();
  const keyOfPlayerId = new Map<number, string>();
  for (const player of input.players) {
    const key = buildPlayerIdentityKey(player.name, player.number);
    keyOfPlayerId.set(player.id, key);
    const prev = latest.get(key);
    if (!prev || player.id > prev.id) latest.set(key, player);
  }
  const personOf = (playerId: number) => latest.get(keyOfPlayerId.get(playerId) ?? "") ?? null;
  const who = (person: AlertPlayer | null): Text =>
    person ? { ko: `#${person.number ?? "-"} ${person.name}`, en: `#${person.number ?? "-"} ${person.name}` } : { ko: "선수 미상", en: "Unknown player" };
  const when = (game: AlertGame | null): Text =>
    game ? { ko: `${String(game.date).slice(0, 10)} ${game.opponent ?? ""}`.trim(), en: `${String(game.date).slice(0, 10)} ${game.opponent ?? ""}`.trim() } : { ko: "시즌 요약", en: "season total" };
  const target = (person: AlertPlayer | null, game: AlertGame | null): Alert["target"] => ({
    playerId: person?.id ?? null,
    name: person?.name ?? null,
    number: person?.number ?? null,
    gameId: game ? String(game.id) : null,
    date: game?.date ? String(game.date).slice(0, 10) : null,
    opponent: game?.opponent ?? null,
  });
  const playerHref = (person: AlertPlayer | null) => (person ? `/players/${person.id}?season=${season}` : `/records?season=${season}`);

  // ── 투구 부담 · 제구 급변 ──
  // 같은 사람·같은 경기에 행이 겹치면(중복 레코드) 값이 큰 쪽 하나만 쓴다
  type Outing = { person: AlertPlayer; game: AlertGame; pitches: number | null; walks: number };
  const outings = new Map<string, Outing>();
  for (const row of visible(input.pitching)) {
    if (!hasGame(row)) continue;
    const person = personOf(row.player_id);
    const game = gameById.get(String(row.game_id));
    if (!person || !game) continue;
    const key = `${keyOfPlayerId.get(person.id)}|${game.id}`;
    const next: Outing = { person, game, pitches: has(row.pitches) && n(row.pitches) > 0 ? n(row.pitches) : null, walks: n(row.bb) + n(row.hbp) };
    const prev = outings.get(key);
    outings.set(key, prev ? { ...prev, pitches: Math.max(prev.pitches ?? 0, next.pitches ?? 0) || null, walks: Math.max(prev.walks, next.walks) } : next);
  }
  const gameOrder = new Map(games.map((game, index) => [String(game.id), index]));
  const pitchedGameIds = [...new Set([...outings.values()].map((outing) => String(outing.game.id)))].sort((a, b) => gameOrder.get(a)! - gameOrder.get(b)!);
  const recentGameIds = new Set(pitchedGameIds.slice(-cfg.recentGames));
  const byPerson = new Map<number, Outing[]>();
  for (const outing of outings.values()) byPerson.set(outing.person.id, [...(byPerson.get(outing.person.id) ?? []), outing]);

  for (const list of byPerson.values()) {
    list.sort((a, b) => gameOrder.get(String(a.game.id))! - gameOrder.get(String(b.game.id))!);
    list.forEach((outing, index) => {
      if (!recentGameIds.has(String(outing.game.id))) return;
      const earlier = list.slice(0, index);
      const mean = (values: number[]) => (values.length >= cfg.minPriorGames ? values.reduce((sum, v) => sum + v, 0) / values.length : null);

      // 투구 부담 (투구 수가 기록된 경기만)
      if (outing.pitches !== null) {
        const prior = earlier.filter((item) => item.pitches !== null).map((item) => item.pitches as number);
        const usual = mean(prior);
        const overCount = outing.pitches >= cfg.pitchLoad.pitches;
        const overUsual = usual !== null && usual > 0 && outing.pitches >= usual * cfg.pitchLoad.ratioToOwnAverage - 1e-9;
        if (overCount || overUsual) {
          const usualKo = usual !== null ? `평소 ${round1(usual)}개 (이전 ${prior.length}경기)` : `평소 값 없음 (이전 투구 수 기록 ${prior.length}경기)`;
          const usualEn = usual !== null ? `usual ${round1(usual)} (previous ${prior.length} games)` : `no usual value (${prior.length} earlier games with pitch counts)`;
          alerts.push({
            id: `pitch-load:${outing.person.id}:${outing.game.id}`,
            kind: "pitch-load", rule: "pitch-load", severity: overCount ? "check" : "info",
            title: { ko: `투구 부담 · ${who(outing.person).ko}`, en: `Pitch load · ${who(outing.person).en}` },
            detail: { ko: `${when(outing.game).ko} 경기 투구 수 ${outing.pitches}개 · ${usualKo}`, en: `${when(outing.game).en}: ${outing.pitches} pitches · ${usualEn}` },
            target: target(outing.person, outing.game),
            evidence: [{
              code: "PITCHES", value: outing.pitches, baseline: usual !== null ? round1(usual) : null, sample: prior.length,
              threshold: {
                ko: `한 경기 ${cfg.pitchLoad.pitches}개 이상이면 확인 필요, 본인 평소의 ${cfg.pitchLoad.ratioToOwnAverage}배 이상이면 참고 (평소 = 이전 ${cfg.minPriorGames}경기 이상의 평균)`,
                en: `${cfg.pitchLoad.pitches}+ pitches in a game needs a check; ${cfg.pitchLoad.ratioToOwnAverage}× the pitcher's usual is for reference (usual = mean of at least ${cfg.minPriorGames} earlier games)`,
              },
            }],
            href: playerHref(outing.person),
          });
        }
      }

      // 제구 급변
      const priorWalks = earlier.map((item) => item.walks);
      const usualWalks = mean(priorWalks);
      if (outing.walks >= cfg.controlSwing.walksPlusHbp && usualWalks !== null && outing.walks >= usualWalks * cfg.controlSwing.ratioToOwnAverage - 1e-9) {
        alerts.push({
          id: `control-swing:${outing.person.id}:${outing.game.id}`,
          kind: "control-swing", rule: "control-swing", severity: "check",
          title: { ko: `제구 급변 · ${who(outing.person).ko}`, en: `Control swing · ${who(outing.person).en}` },
          detail: {
            ko: `${when(outing.game).ko} 경기 볼넷+사구 ${outing.walks}개 · 평소 ${round1(usualWalks)}개 (이전 ${priorWalks.length}경기)`,
            en: `${when(outing.game).en}: ${outing.walks} walks + HBP · usual ${round1(usualWalks)} (previous ${priorWalks.length} games)`,
          },
          target: target(outing.person, outing.game),
          evidence: [{
            code: "BB+HBP", value: outing.walks, baseline: round1(usualWalks), sample: priorWalks.length,
            threshold: {
              ko: `한 경기 볼넷+사구 ${cfg.controlSwing.walksPlusHbp}개 이상이고 본인 평소의 ${cfg.controlSwing.ratioToOwnAverage}배 이상 (평소 = 이전 ${cfg.minPriorGames}경기 이상의 평균)`,
              en: `${cfg.controlSwing.walksPlusHbp}+ walks and HBP in a game and ${cfg.controlSwing.ratioToOwnAverage}× the pitcher's usual (usual = mean of at least ${cfg.minPriorGames} earlier games)`,
            },
          }],
          href: playerHref(outing.person),
        });
      }
    });
  }

  // ── 데이터 이상 ──
  const dataAlert = (ruleId: string, idSuffix: string, person: AlertPlayer | null, game: AlertGame | null, detail: Text, evidence: Omit<AlertEvidence, "threshold">, href: string) => {
    const rule = dataRule(ruleId);
    alerts.push({
      id: `${ruleId}:${idSuffix}`, kind: "data", rule: ruleId, severity: rule.severity,
      title: { ko: `${rule.ko}${person ? ` · ${who(person).ko}` : ""}`, en: `${rule.en}${person ? ` · ${who(person).en}` : ""}` },
      detail, target: target(person, game),
      evidence: [{ ...evidence, threshold: { ko: rule.ko, en: rule.en } }],
      href,
    });
  };
  const gameOfRow = (row: { game_id?: number | string | null }) => (hasGame(row) ? gameById.get(String(row.game_id)) ?? null : null);

  for (const row of visible(input.pitching)) {
    if (isValidIpNotation(row.ip)) continue;
    const person = personOf(row.player_id);
    const game = gameOfRow(row);
    dataAlert("ip-notation", String(row.id ?? `${row.player_id}-${row.game_id ?? "season"}`), person, game,
      { ko: `${when(game).ko} · 이닝 ${row.ip} (소수점 아래는 0·1·2만 가능)`, en: `${when(game).en} · innings ${row.ip} (only .0, .1, .2 are valid)` },
      { code: "IP", value: String(row.ip), baseline: null, sample: null }, playerHref(person));
  }
  for (const row of visible(input.batting)) {
    const person = personOf(row.player_id);
    const game = gameOfRow(row);
    const suffix = String(row.id ?? `${row.player_id}-${row.game_id ?? "season"}`);
    if (n(row.ab) > n(row.pa)) {
      dataAlert("ab-over-pa", suffix, person, game,
        { ko: `${when(game).ko} · 타수 ${n(row.ab)} > 타석 ${n(row.pa)}`, en: `${when(game).en} · AB ${n(row.ab)} > PA ${n(row.pa)}` },
        { code: "AB", value: n(row.ab), baseline: n(row.pa), sample: null }, playerHref(person));
    }
    if (n(row.hits) > n(row.ab)) {
      dataAlert("hits-over-ab", suffix, person, game,
        { ko: `${when(game).ko} · 안타 ${n(row.hits)} > 타수 ${n(row.ab)}`, en: `${when(game).en} · H ${n(row.hits)} > AB ${n(row.ab)}` },
        { code: "H", value: n(row.hits), baseline: n(row.ab), sample: null }, playerHref(person));
    }
  }
  // 타자 득점 합 ≠ 경기 점수 (점수가 적혀 있고 타격 기록이 있는 경기만)
  const runsByGame = new Map<string, Map<string, { pa: number; runs: number }>>();
  for (const row of visible(input.batting)) {
    if (!hasGame(row)) continue;
    const gameKey = String(row.game_id);
    const personKey = keyOfPlayerId.get(row.player_id) ?? `id:${row.player_id}`;
    const perPerson = runsByGame.get(gameKey) ?? new Map();
    const prev = perPerson.get(personKey);
    // 같은 사람의 레코드가 겹치면 타석이 많은 쪽 하나만 (조회 함수와 같은 규칙)
    if (!prev || n(row.pa) >= prev.pa) perPerson.set(personKey, { pa: n(row.pa), runs: n(row.runs) });
    runsByGame.set(gameKey, perPerson);
  }
  for (const game of games) {
    const perPerson = runsByGame.get(String(game.id));
    if (!perPerson || !has(game.score_us)) continue;
    const sum = [...perPerson.values()].reduce((total, item) => total + item.runs, 0);
    if (sum === n(game.score_us)) continue;
    dataAlert("runs-mismatch", String(game.id), null, game,
      { ko: `${when(game).ko} · 타자 득점 합 ${sum} ≠ 경기 점수 ${n(game.score_us)}`, en: `${when(game).en} · batters' runs ${sum} ≠ game score ${n(game.score_us)}` },
      { code: "R", value: sum, baseline: n(game.score_us), sample: perPerson.size }, `/game-review?season=${season}`);
  }
  for (const group of duplicatePlayerGroups(input.players)) {
    const person = [...group].sort((a, b) => b.id - a.id)[0];
    const ids = group.map((item) => item.id).sort((a, b) => a - b).join(", ");
    dataAlert("duplicate-player", buildPlayerIdentityKey(person.name, person.number), person, null,
      { ko: `선수 레코드 ${group.length}개 (id ${ids}) · 기록은 한 사람으로 합쳐 계산합니다`, en: `${group.length} player records (ids ${ids}) · stats are merged into one person` },
      { code: "PLAYERS", value: group.length, baseline: 1, sample: null }, playerHref(person));
  }
  for (const game of games) {
    const status = input.reviewStatus?.get(String(game.id));
    if (!status || status === "검수 완료") continue;
    dataAlert("unreviewed-game", String(game.id), null, game,
      { ko: `${when(game).ko} · 검수 상태: ${status}`, en: `${when(game).en} · review status: ${status}` },
      { code: "REVIEW", value: status, baseline: "검수 완료", sample: null }, `/game-review?season=${season}`);
  }

  const kindOrder: Record<AlertKind, number> = { "pitch-load": 0, "control-swing": 1, data: 2 };
  return alerts.sort((a, b) =>
    SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]
    || kindOrder[a.kind] - kindOrder[b.kind]
    || String(b.target.date ?? "").localeCompare(String(a.target.date ?? ""))
    || a.id.localeCompare(b.id));
}

/** 종류별 건수 (첫 화면 요약, 보고용) */
export function countAlerts(alerts: Alert[]) {
  const byRule: Record<string, number> = {};
  for (const alert of alerts) byRule[alert.rule] = (byRule[alert.rule] ?? 0) + 1;
  return {
    total: alerts.length,
    check: alerts.filter((alert) => alert.severity === "check").length,
    info: alerts.filter((alert) => alert.severity === "info").length,
    byRule,
  };
}
