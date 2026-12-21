import Link from "next/link";
import { SIGNAL_CONFIG } from "@/lib/signals/config";
import { noAlertText, noGameRecordsText, noPitchDataText, noTrendSignalText } from "@/lib/signals/text";
import { type SignalSearchParams, loadSignalPage } from "./load";
import { AlertCard, Empty, RuleNotes, SignalsHeader, TrendCard, withQuery } from "./parts";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const AUDIT_ROWS = 5;
const TOP_ALERTS = 5;

/** 시그널 센터 첫 화면: ① 지금 확인할 경고 ② 상승세·하락세 ③ 데이터 상태 */
export default async function SignalsPage({ searchParams }: { searchParams: SignalSearchParams }) {
  const { lang, center, isAdmin, audit, asOfGiven } = await loadSignalPage(searchParams, { audit: AUDIT_ROWS });
  const ko = lang === "ko";
  const { season, trends, alerts, counts, status } = center;
  const checks = alerts.filter((alert) => alert.severity === "check");
  const shown = (checks.length > 0 ? checks : alerts).slice(0, TOP_ALERTS);
  const hasGames = trends.gamesWithRecords > 0;
  const when = (iso: string) =>
    `${new Intl.DateTimeFormat(ko ? "ko-KR" : "en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Seoul" }).format(new Date(iso))} KST`;

  return (
    <div className="signals-page" data-testid="signals-page">
      <SignalsHeader center={center} lang={lang} current="/signals" asOfGiven={asOfGiven} />

      {!center.computable && (
        <Empty testId="signals-career">{ko ? "통산에서는 시그널을 계산하지 않습니다. 연도를 골라 주세요." : "Signals are not calculated for career totals. Pick a year."}</Empty>
      )}

      {/* ① 지금 확인할 경고 */}
      <section className="signals-section" aria-labelledby="signals-alerts-title" data-testid="signals-alerts">
        <div className="signals-section-head">
          <h2 id="signals-alerts-title">{ko ? "지금 확인할 경고" : "Alerts to check now"}</h2>
          <p className="signals-count" data-testid="signals-alert-count">
            <strong>{counts.check}</strong> {ko ? "건" : counts.check === 1 ? "alert" : "alerts"}
            <span> · {ko ? `참고 ${counts.info}건` : `${counts.info} for reference`}</span>
          </p>
        </div>
        {center.computable && status.gamesWithPitching === 0 && <Empty testId="signals-no-pitching">{noPitchDataText(season, lang)}</Empty>}
        {alerts.length === 0 ? (
          center.computable && <Empty testId="signals-no-alerts">{noAlertText(season, lang)}</Empty>
        ) : (
          <ul className="signals-list">{shown.map((alert) => <AlertCard key={alert.id} alert={alert} lang={lang} />)}</ul>
        )}
        <Link className="signals-more" href={withQuery("/signals/alerts", center, asOfGiven)}>
          {ko ? `경고 모두 보기 (${counts.total}건)` : `All alerts (${counts.total})`}
        </Link>
      </section>

      {/* ② 상승세 · 하락세 */}
      <section className="signals-section" aria-labelledby="signals-trends-title" data-testid="signals-trends">
        <div className="signals-section-head">
          <h2 id="signals-trends-title">{ko ? "상승세 · 하락세" : "Trending up and down"}</h2>
          <p className="signals-count">
            {ko ? `각 최대 ${SIGNAL_CONFIG.trend.maxPerDirection}명` : `up to ${SIGNAL_CONFIG.trend.maxPerDirection} each`}
          </p>
        </div>
        {!center.computable ? null : !hasGames ? (
          <Empty testId="signals-no-games">{noGameRecordsText(season, lang)}</Empty>
        ) : trends.rising.length + trends.falling.length === 0 ? (
          <Empty testId="signals-no-trends">{noTrendSignalText(season, trends.gamesWithRecords, lang)}</Empty>
        ) : (
          <div className="signals-two">
            <div>
              <h3>{ko ? "상승세" : "Trending up"} <span>{trends.rising.length}</span></h3>
              {trends.rising.length === 0
                ? <Empty>{ko ? "기준을 넘는 상승세가 없습니다." : "No one is trending up past the threshold."}</Empty>
                : <ul className="signals-list">{trends.rising.map((item) => <TrendCard key={`${item.player.id}-${item.code}`} item={item} lang={lang} season={season} />)}</ul>}
            </div>
            <div>
              <h3>{ko ? "하락세" : "Trending down"} <span>{trends.falling.length}</span></h3>
              {trends.falling.length === 0
                ? <Empty>{ko ? "기준을 넘는 하락세가 없습니다." : "No one is trending down past the threshold."}</Empty>
                : <ul className="signals-list">{trends.falling.map((item) => <TrendCard key={`${item.player.id}-${item.code}`} item={item} lang={lang} season={season} />)}</ul>}
            </div>
          </div>
        )}
        <RuleNotes kind="trend" lang={lang} />
        <Link className="signals-more" href={withQuery("/signals/trends", center, asOfGiven)}>{ko ? "추세 모두 보기" : "All trends"}</Link>
      </section>

      {/* ③ 데이터 상태 */}
      <section className="signals-section" aria-labelledby="signals-status-title" data-testid="signals-status">
        <div className="signals-section-head">
          <h2 id="signals-status-title">{ko ? "데이터 상태" : "Data status"}</h2>
        </div>
        <dl className="signals-status">
          <div>
            <dt>{ko ? "마지막 업로드" : "Last upload"}</dt>
            <dd data-testid="signals-last-upload">{status.lastUpload ? when(status.lastUpload) : ko ? "기록 없음" : "none"}</dd>
          </div>
          <div>
            <dt>{ko ? "경기별 기록이 있는 경기" : "Games with game-by-game records"}</dt>
            <dd data-testid="signals-games-coverage">
              {ko ? `${status.gamesTotal}경기 중 ${status.gamesWithRecords}경기` : `${status.gamesWithRecords} of ${status.gamesTotal} games`}
            </dd>
          </div>
        </dl>
        <h3>{ko ? `최근 변경 기록 ${AUDIT_ROWS}건` : `Last ${AUDIT_ROWS} change records`}</h3>
        {!isAdmin ? (
          <Empty testId="signals-audit-locked">{ko ? "변경 기록은 로그인한 운영진에게만 보입니다." : "Change records are shown only to signed-in staff."}</Empty>
        ) : audit === null ? (
          <Empty testId="signals-audit-error">{ko ? "변경 기록을 읽지 못했습니다." : "Could not read the change records."}</Empty>
        ) : audit.length === 0 ? (
          <Empty testId="signals-audit-empty">{ko ? "아직 변경 기록이 없습니다." : "No change records yet."}</Empty>
        ) : (
          <ul className="signals-audit" data-testid="signals-audit">
            {audit.map((entry) => (
              <li key={entry.id}>
                <span className="signals-audit-when">{when(entry.created_at)}</span>
                <span className="signals-audit-what">{entry.action}{entry.table_name ? ` · ${entry.table_name}` : ""}</span>
                <span className="signals-audit-note">{[entry.actor, entry.note].filter(Boolean).join(" · ")}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
