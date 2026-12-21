import { noAlertText, noPitchDataText, severityLabel } from "@/lib/signals/text";
import { type SignalSearchParams, loadSignalPage } from "../load";
import { AlertCard, Empty, RuleNotes, SignalsHeader } from "../parts";

export const dynamic = "force-dynamic";
export const revalidate = 0;

/** 경고 전체: 확인 필요 → 참고 순서 */
export default async function SignalAlertsPage({ searchParams }: { searchParams: SignalSearchParams }) {
  const { lang, center, asOfGiven } = await loadSignalPage(searchParams);
  const ko = lang === "ko";
  const { season, alerts, status } = center;

  return (
    <div className="signals-page" data-testid="signals-alerts-page">
      <SignalsHeader center={center} lang={lang} current="/signals/alerts" asOfGiven={asOfGiven} />
      <RuleNotes kind="alert" lang={lang} />
      {!center.computable ? (
        <Empty testId="signals-career">{ko ? "통산에서는 시그널을 계산하지 않습니다. 연도를 골라 주세요." : "Signals are not calculated for career totals. Pick a year."}</Empty>
      ) : (
        <>
          {status.gamesWithPitching === 0 && <Empty testId="signals-no-pitching">{noPitchDataText(season, lang)}</Empty>}
          {alerts.length === 0 && <Empty testId="signals-no-alerts">{noAlertText(season, lang)}</Empty>}
          {(["check", "info"] as const).map((severity) => {
            const items = alerts.filter((alert) => alert.severity === severity);
            if (items.length === 0) return null;
            return (
              <section key={severity} className="signals-section" data-testid={`signals-alerts-${severity}`}>
                <div className="signals-section-head">
                  <h2>{severityLabel(severity, lang)}</h2>
                  <p className="signals-count"><strong>{items.length}</strong> {ko ? "건" : ""}</p>
                </div>
                <ul className="signals-list">{items.map((alert) => <AlertCard key={alert.id} alert={alert} lang={lang} />)}</ul>
              </section>
            );
          })}
          <p className="signals-sub">
            {ko ? "검수가 끝나지 않은 경기는 지금 DB에 검수 상태가 저장되지 않아 표시하지 못합니다." : "Unreviewed games cannot be listed because the review status is not stored in the database."}
          </p>
        </>
      )}
    </div>
  );
}
