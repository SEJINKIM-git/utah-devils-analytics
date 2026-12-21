import { TREND_CODES } from "@/lib/signals/config";
import { metricShortName } from "@/lib/metrics";
import { noGameRecordsText, noTrendSignalText } from "@/lib/signals/text";
import { type SignalSearchParams, loadSignalPage } from "../load";
import { Empty, RuleNotes, SignalsHeader, TrendCard } from "../parts";

export const dynamic = "force-dynamic";
export const revalidate = 0;

/** 추세 전체: 기준을 넘은 신호, 그리고 신호가 없는 선수와 그 이유 */
export default async function SignalTrendsPage({ searchParams }: { searchParams: SignalSearchParams }) {
  const { lang, center, asOfGiven } = await loadSignalPage(searchParams);
  const ko = lang === "ko";
  const { season, trends } = center;
  const strength = (item: (typeof trends.all)[number]) => Math.abs(item.delta ?? 0) / item.threshold;
  const signals = trends.all.filter((item) => item.status === "ok" && item.direction !== "flat").sort((a, b) => strength(b) - strength(a));
  const up = signals.filter((item) => item.direction === "up");
  const down = signals.filter((item) => item.direction === "down");
  const rest = trends.all.filter((item) => !(item.status === "ok" && item.direction !== "flat"));

  return (
    <div className="signals-page" data-testid="signals-trends-page">
      <SignalsHeader center={center} lang={lang} current="/signals/trends" asOfGiven={asOfGiven} />
      <RuleNotes kind="trend" lang={lang} />
      {!center.computable ? (
        <Empty testId="signals-career">{ko ? "통산에서는 시그널을 계산하지 않습니다. 연도를 골라 주세요." : "Signals are not calculated for career totals. Pick a year."}</Empty>
      ) : trends.gamesWithRecords === 0 ? (
        <Empty testId="signals-no-games">{noGameRecordsText(season, lang)}</Empty>
      ) : (
        <>
          {signals.length === 0 && <Empty testId="signals-no-trends">{noTrendSignalText(season, trends.gamesWithRecords, lang)}</Empty>}
          {[{ title: ko ? "상승세" : "Trending up", items: up }, { title: ko ? "하락세" : "Trending down", items: down }].map((group) =>
            group.items.length > 0 ? (
              <section key={group.title} className="signals-section">
                <div className="signals-section-head"><h2>{group.title}</h2><p className="signals-count"><strong>{group.items.length}</strong></p></div>
                <ul className="signals-list">{group.items.map((item) => <TrendCard key={`${item.player.id}-${item.code}`} item={item} lang={lang} season={season} />)}</ul>
              </section>
            ) : null
          )}
          <section className="signals-section" data-testid="signals-no-signal-list">
            <div className="signals-section-head">
              <h2>{ko ? "신호 없음" : "No signal"}</h2>
              <p className="signals-count"><strong>{rest.length}</strong></p>
            </div>
            {TREND_CODES.map((code) => {
              const items = rest.filter((item) => item.code === code);
              if (items.length === 0) return null;
              return (
                <details key={code} className="signals-rules">
                  <summary>{metricShortName(code, lang)} · {ko ? `${items.length}명` : `${items.length} players`}</summary>
                  <ul className="signals-list">{items.map((item) => <TrendCard key={`${item.player.id}-${item.code}`} item={item} lang={lang} season={season} />)}</ul>
                </details>
              );
            })}
          </section>
        </>
      )}
    </div>
  );
}
