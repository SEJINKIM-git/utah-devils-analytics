import { createClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { getPlayerDisplayName } from "@/lib/playerDisplay";
import { ACTIVE_SEASON_COOKIE } from "@/lib/season";
import { loadLineupReview } from "@/lib/signals/center";
import { type GameLineupReview, type ReviewSlot, LINEUP_CAVEAT, LINEUP_RULE, lineupRuleLines } from "@/lib/signals/lineupReview";
import { type SignalLang, noGameRecordsText } from "@/lib/signals/text";
import type { SignalSearchParams } from "../load";
import { Empty, SignalsHeader } from "../parts";

export const dynamic = "force-dynamic";
export const revalidate = 0;

function SlotList({ title, slots, other, lang }: { title: string; slots: ReviewSlot[]; other: ReviewSlot[]; lang: SignalLang }) {
  return (
    <div>
      <h3>{title}</h3>
      <ol className="signals-lineup">
        {slots.map((slot, index) => {
          const moved = other[index]?.playerId !== slot.playerId;
          return (
            <li key={slot.playerId} data-moved={moved ? "1" : "0"}>
              <span className="signals-lineup-slot">{slot.slot}</span>
              <span className="signals-lineup-name">#{slot.number ?? "-"} {getPlayerDisplayName(slot.name, lang)}</span>
              <span className="signals-lineup-value">
                {lang === "ko" ? `보정 ${slot.shrunkDisplay}` : `Adj. ${slot.shrunkDisplay}`}
                {moved ? (lang === "ko" ? " · 자리 다름" : " · different slot") : ""}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function GameCard({ game, lang }: { game: GameLineupReview; lang: SignalLang }) {
  const ko = lang === "ko";
  const score = game.scoreUs !== null && game.scoreThem !== null ? `${game.scoreUs} : ${game.scoreThem}` : null;
  const result = [score, game.result].filter(Boolean).join(" · ") || (ko ? "결과 기록 없음" : "no result recorded");
  const summary =
    game.status === "ok"
      ? ko ? `자리가 다른 선수 ${game.differentSlots}명` : `${game.differentSlots} players in different slots`
      : game.status === "no-lineup"
        ? ko ? "타순 기록 없음" : "no lineup recorded"
        : ko ? "이전 기록이 없어 규칙 타순 없음" : "no earlier records, no rule lineup";
  return (
    <li className="signals-card" data-testid="lineup-game" data-status={game.status} data-different={game.differentSlots ?? ""}>
      <details>
        <summary className="signals-card-summary">
          <span className="signals-card-main">
            <span className="signals-card-name">{game.date} {game.opponent ?? ""}</span>
            <span className="signals-card-line">
              <strong data-testid="lineup-different">{summary}</strong>{" · "}
              <span data-testid="lineup-result">{ko ? `실제 결과 ${result}` : `Actual result ${result}`}</span>
            </span>
          </span>
          <span className="signals-card-more">{ko ? "타순" : "Lineups"}</span>
        </summary>
        <div className="signals-card-body">
          <p data-testid="lineup-used-through">
            {ko
              ? `규칙 타순은 ${game.usedThrough}까지의 경기별 기록만 썼습니다 (경기 ${game.priorGames}개, 선수 ${game.priorPlayers}명).`
              : `The rule lineup used only game records up to ${game.usedThrough} (${game.priorGames} games, ${game.priorPlayers} players).`}
          </p>
          {game.actualSource === "record-order" && game.status !== "no-lineup" && (
            <p>{ko ? "저장된 타순이 없어 기록지에 적힌 순서를 실제 타순으로 보았습니다. 교체 선수가 섞여 있을 수 있습니다." : "No saved lineup for this game, so the order on the score sheet is treated as the actual lineup. Substitutes may be mixed in."}</p>
          )}
          {game.status === "ok" && (
            <div className="signals-two">
              <SlotList title={ko ? "실제 타순" : "Actual lineup"} slots={game.actual} other={game.rule} lang={lang} />
              <SlotList title={ko ? "규칙 타순" : "Rule lineup"} slots={game.rule} other={game.actual} lang={lang} />
            </div>
          )}
        </div>
      </details>
    </li>
  );
}

/** 타순 규칙 되돌아보기 (참고용). 규칙의 효과를 판단하지 않는다. */
export default async function LineupReviewPage({ searchParams }: { searchParams: SignalSearchParams }) {
  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
  );
  const params = await searchParams;
  const cookieStore = await cookies();
  const lang: SignalLang = cookieStore.get("lang")?.value === "en" ? "en" : "ko";
  const preferredSeason = cookieStore.get(ACTIVE_SEASON_COOKIE)?.value;
  const asOf = params.asOf && /^\d{4}-\d{2}-\d{2}$/.test(params.asOf) && !Number.isNaN(new Date(params.asOf).getTime()) ? params.asOf : null;
  const { center, review } = await loadLineupReview(supabase, { season: params.season, preferredSeason, asOf });
  const ko = lang === "ko";
  const withLineup = review.games.filter((game) => game.status !== "no-lineup");

  return (
    <div className="signals-page" data-testid="signals-lineup-page">
      <SignalsHeader center={center} lang={lang} current="/signals/lineup-review" asOfGiven={asOf !== null} />
      <p className="signals-caveat" role="note" data-testid="lineup-caveat">{LINEUP_CAVEAT[lang]}</p>
      <details className="signals-rules" data-testid="signals-rules-lineup">
        <summary>{ko ? `규칙: ${LINEUP_RULE.ko}` : `Rule: ${LINEUP_RULE.en}`}</summary>
        <ul>{lineupRuleLines(lang).map((line) => <li key={line}>{line}</li>)}</ul>
      </details>
      {!center.computable ? (
        <Empty testId="signals-career">{ko ? "통산에서는 시그널을 계산하지 않습니다. 연도를 골라 주세요." : "Signals are not calculated for career totals. Pick a year."}</Empty>
      ) : withLineup.length === 0 ? (
        <Empty testId="signals-no-games">
          {noGameRecordsText(center.season, lang).replace(ko ? "추세를 계산할 수 없습니다" : "trends cannot be calculated", ko ? "타순을 되돌아볼 수 없습니다" : "lineups cannot be reviewed")}
        </Empty>
      ) : (
        <section className="signals-section">
          <div className="signals-section-head">
            <h2>{ko ? "지난 경기" : "Past games"}</h2>
            <p className="signals-count"><strong>{withLineup.length}</strong> {ko ? "경기" : "games"}</p>
          </div>
          <ul className="signals-list">{withLineup.map((game) => <GameCard key={game.gameId} game={game} lang={lang} />)}</ul>
        </section>
      )}
    </div>
  );
}
