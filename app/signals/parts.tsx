import Link from "next/link";
import SeasonFilter from "@/app/components/SeasonFilter";
import { metricShortName } from "@/lib/metrics";
import { getPlayerDisplayName } from "@/lib/playerDisplay";
import type { Alert } from "@/lib/signals/alerts";
import type { SignalCenter } from "@/lib/signals/center";
import {
  type SignalLang, alertRuleLines, directionLabel, severityLabel, signed, trendEvidence, trendGradeText, trendReason, trendRuleLines,
} from "@/lib/signals/text";
import type { PlayerTrend } from "@/lib/signals/trend";

const TABS = [
  { href: "/signals", ko: "요약", en: "Summary" },
  { href: "/signals/trends", ko: "추세", en: "Trends" },
  { href: "/signals/alerts", ko: "경고", en: "Alerts" },
  { href: "/signals/lineup-review", ko: "타순 복기", en: "Lineup review" },
] as const;

const withQuery = (href: string, center: SignalCenter, asOfGiven: boolean) =>
  `${href}?season=${encodeURIComponent(center.season)}${asOfGiven ? `&asOf=${center.asOf}` : ""}`;

export function SignalsHeader({ center, lang, current, asOfGiven }: { center: SignalCenter; lang: SignalLang; current: string; asOfGiven: boolean }) {
  const ko = lang === "ko";
  return (
    <header className="signals-header">
      <p className="signals-eyebrow">SIGNALS</p>
      <div className="signals-title-row">
        <h1 className="signals-title">{ko ? "시그널" : "Signals"}</h1>
        <SeasonFilter seasons={center.seasons} basePath={current} lang={lang} />
      </div>
      <p className="signals-sub" data-testid="signals-asof">
        {ko ? `기준일 ${center.asOf} · 이 날짜까지의 기록만 씁니다` : `As of ${center.asOf} · only records up to this date are used`}
      </p>
      <p className="signals-sub">
        {ko ? "숫자를 확인하도록 돕는 참고 자료입니다. 다음 경기를 예측하지 않습니다." : "A reference to help you check the numbers. It does not predict the next game."}
      </p>
      <nav className="signals-tabs" aria-label={ko ? "시그널 화면" : "Signal views"}>
        {TABS.map((tab) => (
          <Link key={tab.href} href={withQuery(tab.href, center, asOfGiven)} className="signals-tab" aria-current={tab.href === current ? "page" : undefined}>
            {ko ? tab.ko : tab.en}
          </Link>
        ))}
      </nav>
    </header>
  );
}

export function Empty({ children, testId }: { children: React.ReactNode; testId?: string }) {
  return <p className="signals-empty" data-testid={testId ?? "signals-empty"}>{children}</p>;
}

export function TrendCard({ item, lang, season }: { item: PlayerTrend; lang: SignalLang; season: string }) {
  const ko = lang === "ko";
  const direction = item.direction === "up" || item.direction === "down" ? item.direction : null;
  const name = getPlayerDisplayName(item.player.name, lang);
  return (
    <li className="signals-card" data-testid="trend-card" data-direction={item.direction ?? "none"} data-code={item.code}>
      <details>
        <summary className="signals-card-summary">
          <span className="signals-card-main">
            <span className="signals-card-name">#{item.player.number ?? "-"} {name}</span>
            <span className="signals-card-line">
              {direction ? (
                <>
                  <span className={`signals-dir signals-dir-${direction}`}>{direction === "up" ? "▲" : "▼"} {directionLabel(direction, lang)}</span>
                  {" · "}{metricShortName(item.code, lang)} {item.delta !== null ? signed(item.code, item.delta) : ""}
                </>
              ) : (
                <>{metricShortName(item.code, lang)} · {ko ? "신호 없음" : "no signal"}</>
              )}
            </span>
          </span>
          <span className="signals-card-more">{ko ? "근거" : "Evidence"}</span>
        </summary>
        <div className="signals-card-body">
          {item.recent && <p data-testid="trend-evidence">{trendEvidence(item, lang)}</p>}
          {item.status !== "ok" || item.direction === "flat" ? <p>{trendReason(item, lang)}</p> : null}
          {item.grade && (
            <p>{ko ? `최근 표본 등급: ${trendGradeText(item, lang)}` : `Recent sample: ${trendGradeText(item, lang)}`}</p>
          )}
          {item.recent?.from && (
            <p>{ko ? `최근 구간 ${item.recent.from} ~ ${item.recent.to}` : `Recent span ${item.recent.from} – ${item.recent.to}`}</p>
          )}
          <Link className="signals-link" href={`/players/${item.player.id}?season=${season}&metric=${item.code}`}>
            {ko ? "선수 기록에서 확인" : "Check on the player page"}
          </Link>
        </div>
      </details>
    </li>
  );
}

export function AlertCard({ alert, lang }: { alert: Alert; lang: SignalLang }) {
  const ko = lang === "ko";
  return (
    <li className="signals-card" data-testid="alert-card" data-severity={alert.severity} data-rule={alert.rule}>
      <details>
        <summary className="signals-card-summary">
          <span className="signals-card-main">
            <span className="signals-card-name">{alert.title[lang]}</span>
            <span className="signals-card-line">
              <span className={`signals-sev signals-sev-${alert.severity}`}>{severityLabel(alert.severity, lang)}</span>
              {" · "}{alert.detail[lang]}
            </span>
          </span>
          <span className="signals-card-more">{ko ? "근거" : "Evidence"}</span>
        </summary>
        <div className="signals-card-body">
          {alert.evidence.map((evidence, index) => (
            <dl key={index} className="signals-evidence" data-testid="alert-evidence">
              <div><dt>{ko ? "항목" : "Field"}</dt><dd>{evidence.code}</dd></div>
              <div><dt>{ko ? "값" : "Value"}</dt><dd>{evidence.value}</dd></div>
              <div><dt>{ko ? "비교 값" : "Compared with"}</dt><dd>{evidence.baseline ?? "—"}</dd></div>
              <div><dt>{ko ? "표본" : "Sample"}</dt><dd>{evidence.sample ?? "—"}</dd></div>
              <div className="signals-evidence-wide"><dt>{ko ? "기준" : "Rule"}</dt><dd>{evidence.threshold[lang]}</dd></div>
            </dl>
          ))}
          <Link className="signals-link" href={alert.href}>{ko ? "기록에서 확인" : "Check the record"}</Link>
        </div>
      </details>
    </li>
  );
}

export function RuleNotes({ kind, lang }: { kind: "trend" | "alert"; lang: SignalLang }) {
  const lines = kind === "trend" ? trendRuleLines(lang) : alertRuleLines(lang);
  return (
    <details className="signals-rules" data-testid={`signals-rules-${kind}`}>
      <summary>{lang === "ko" ? (kind === "trend" ? "추세 기준 보기" : "경고 기준 보기") : kind === "trend" ? "How trends are decided" : "How alerts are decided"}</summary>
      <ul>{lines.map((line) => <li key={line}>{line}</li>)}</ul>
    </details>
  );
}

export { withQuery };
