export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { createClient } from "@supabase/supabase-js";
import { NextRequest } from "next/server";
import { SIGNAL_CONFIG } from "@/lib/signals/config";
import { isSeasonYear, loadLineupReview, loadSignalCenter, todayIso } from "@/lib/signals/center";
import { LINEUP_CAVEAT } from "@/lib/signals/lineupReview";

/**
 * 시그널 조회 API (읽기 전용, GET만 있다).
 *
 *   GET /api/signals?season=2026&kind=trend
 *   GET /api/signals?season=2026&kind=alert&asOf=2026-04-10
 *   GET /api/signals?season=2026&kind=lineup-review          타순 규칙 되돌아보기 (참고용)
 *
 * asOf(기준일, YYYY-MM-DD) 이후의 경기는 쓰지 않는다. 생략하면 오늘.
 * 값은 lib/signals 의 함수에서 나온다. 모든 신호에 근거(지표 코드, 값, 표본, 기준)가 붙는다.
 * 감사 기록은 여기서 주지 않는다 (화면에서 로그인한 관리자에게만 보여 준다).
 */
const KINDS = ["trend", "alert", "lineup-review"] as const;

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const kind = params.get("kind") ?? "";
  const season = params.get("season") ?? "";
  const asOf = params.get("asOf") || todayIso();
  if (!(KINDS as readonly string[]).includes(kind)) {
    return Response.json({ error: `kind는 ${KINDS.join(", ")} 중 하나여야 합니다.` }, { status: 400 });
  }
  if (!isSeasonYear(season)) return Response.json({ error: "season은 연도(예: 2026)여야 합니다." }, { status: 400 });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf) || Number.isNaN(new Date(asOf).getTime())) {
    return Response.json({ error: "asOf는 YYYY-MM-DD 날짜여야 합니다." }, { status: 400 });
  }

  try {
    const supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
    );
    if (kind === "lineup-review") {
      const { center, review } = await loadLineupReview(supabase, { season, preferredSeason: season, asOf });
      if (center.season !== season) return Response.json({ error: `${season} 시즌 기록이 없습니다.` }, { status: 404 });
      return Response.json({ kind, season, asOf, status: center.status, config: SIGNAL_CONFIG.shrinkage, caveat: LINEUP_CAVEAT, rule: review.rule, games: review.games });
    }
    const center = await loadSignalCenter(supabase, { season, preferredSeason: season, asOf });
    if (center.season !== season) return Response.json({ error: `${season} 시즌 기록이 없습니다.` }, { status: 404 });
    const base = { kind, season, asOf, status: center.status };
    if (kind === "trend") {
      const { rising, falling, all, gamesWithRecords } = center.trends;
      return Response.json({ ...base, config: SIGNAL_CONFIG.trend, gamesWithRecords, rising, falling, all });
    }
    return Response.json({ ...base, config: SIGNAL_CONFIG.alerts, counts: center.counts, alerts: center.alerts });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "시그널을 읽지 못했습니다." }, { status: 500 });
  }
}
