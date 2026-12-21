/**
 * 검색 팔레트의 "화면" 묶음. 선수·경기·팀 세 출발점으로 나눈다.
 * 운영 화면(업로드 등)은 로그인이 필요해 여기 넣지 않는다.
 */
export type ScreenGroup = "player" | "game" | "team";

export type ScreenDef = {
  id: string;
  href: string;
  group: ScreenGroup;
  labelKo: string;
  labelEn: string;
  hintKo: string;
  hintEn: string;
  keywords: string[];
};

export const SCREENS: readonly ScreenDef[] = [
  { id: "records", href: "/records", group: "team", labelKo: "기록 · 순위", labelEn: "Records & rankings", hintKo: "타자·투수 시즌 기록표", hintEn: "Season batting and pitching tables", keywords: ["순위", "순위표", "기록", "기록표", "랭킹", "records", "ranking", "rankings", "leaderboard"] },
  { id: "dashboard", href: "/", group: "team", labelKo: "대시보드", labelEn: "Dashboard", hintKo: "팀 한눈에 보기", hintEn: "Team at a glance", keywords: ["홈", "대시보드", "메인", "home", "dashboard"] },
  { id: "team-analysis", href: "/team-analysis", group: "team", labelKo: "AI 분석", labelEn: "AI analysis", hintKo: "팀 시즌 리포트", hintEn: "Team season report", keywords: ["ai", "분석", "리포트", "보고서", "analysis", "report"] },
  { id: "lineup", href: "/lineup", group: "player", labelKo: "선수단", labelEn: "Roster", hintKo: "명단과 라인업", hintEn: "Roster and lineup", keywords: ["선수단", "명단", "라인업", "타순", "roster", "lineup"] },
  { id: "compare", href: "/compare", group: "player", labelKo: "선수 비교", labelEn: "Compare players", hintKo: "두 선수 기록 나란히 보기", hintEn: "Two players side by side", keywords: ["비교", "선수 비교", "compare", "versus", "vs"] },
  { id: "schedule", href: "/schedule", group: "game", labelKo: "일정", labelEn: "Schedule", hintKo: "경기·훈련 일정", hintEn: "Games and practices", keywords: ["일정", "경기 일정", "스케줄", "schedule"] },
  { id: "calendar", href: "/calendar", group: "game", labelKo: "달력", labelEn: "Calendar", hintKo: "달력으로 보는 일정", hintEn: "Schedule as a calendar", keywords: ["달력", "캘린더", "calendar"] },
  { id: "signals", href: "/signals", group: "game", labelKo: "시그널", labelEn: "Signals", hintKo: "확인할 경고와 상승세·하락세", hintEn: "Alerts to check and who is trending", keywords: ["시그널", "신호", "signal", "signals", "상황", "상황 센터", "situation", "situations"] },
  { id: "signal-trends", href: "/signals/trends", group: "game", labelKo: "추세", labelEn: "Trends", hintKo: "최근 경기와 그 전을 비교", hintEn: "Recent games against earlier ones", keywords: ["추세", "상승세", "하락세", "흐름", "trend", "trends", "hot", "cold"] },
  { id: "signal-alerts", href: "/signals/alerts", group: "game", labelKo: "경고", labelEn: "Alerts", hintKo: "투구 부담·제구 급변·데이터 이상", hintEn: "Pitch load, control swings, data issues", keywords: ["경고", "알림", "투구 수", "투구 부담", "제구", "데이터 이상", "alert", "alerts", "pitch count"] },
  { id: "signal-lineup-review", href: "/signals/lineup-review", group: "game", labelKo: "타순 복기", labelEn: "Lineup review", hintKo: "지난 경기 타순을 규칙 타순과 나란히 (참고용)", hintEn: "Past lineups next to a simple rule (reference only)", keywords: ["타순 복기", "타순 규칙", "되돌아보기", "lineup review", "batting order"] },
  { id: "game-review", href: "/game-review", group: "game", labelKo: "경기 리뷰", labelEn: "Game review", hintKo: "경기 기록 다시 보기", hintEn: "Review a game's record", keywords: ["경기 리뷰", "리뷰", "review", "box score"] },
];

export function screenLabel(screen: ScreenDef, lang: "ko" | "en") {
  return lang === "ko" ? screen.labelKo : screen.labelEn;
}

export function screenHint(screen: ScreenDef, lang: "ko" | "en") {
  return lang === "ko" ? screen.hintKo : screen.hintEn;
}
