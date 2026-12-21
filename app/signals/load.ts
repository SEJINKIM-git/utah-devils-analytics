import { createClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { ADMIN_COOKIE, verifySessionToken } from "@/lib/adminSession";
import { ACTIVE_SEASON_COOKIE } from "@/lib/season";
import { loadRecentAudit, loadSignalCenter } from "@/lib/signals/center";
import type { SignalLang } from "@/lib/signals/text";

export type SignalSearchParams = Promise<{ season?: string; asOf?: string }>;

/** 시그널 화면 공통: 언어·시즌·기준일을 읽고 데이터를 가져온다 (읽기 전용). */
export async function loadSignalPage(searchParams: SignalSearchParams, options: { audit?: number } = {}) {
  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
  );
  const params = await searchParams;
  const cookieStore = await cookies();
  const lang: SignalLang = cookieStore.get("lang")?.value === "en" ? "en" : "ko";
  const preferredSeason = cookieStore.get(ACTIVE_SEASON_COOKIE)?.value;
  const asOf = params.asOf && /^\d{4}-\d{2}-\d{2}$/.test(params.asOf) && !Number.isNaN(new Date(params.asOf).getTime()) ? params.asOf : null;
  const center = await loadSignalCenter(supabase, { season: params.season, preferredSeason, asOf });

  // 감사 기록은 로그인한 관리자에게만
  const session = await verifySessionToken(cookieStore.get(ADMIN_COOKIE)?.value);
  const audit = options.audit && session ? await loadRecentAudit(supabase, options.audit) : null;
  return { lang, center, isAdmin: Boolean(session), audit, asOfGiven: asOf !== null };
}
