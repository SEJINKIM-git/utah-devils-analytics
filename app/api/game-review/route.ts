export const runtime = "nodejs";
// 추론 모델 리뷰 + 번역까지 한 요청에서 하므로 이 라우트만 실행 시간을 늘린다 (vercel.json의 한도와 같은 값)
export const maxDuration = 60;

import { createClient } from "@supabase/supabase-js";
import { revalidatePath } from "next/cache";
import { NextRequest } from "next/server";
import mammoth from "mammoth";
import * as XLSX from "xlsx";
import { aiErrorResponse, getAnalysisRules, parseAiJson, runChat } from "@/lib/aiModel";
import { extractGameMetaFromFilename, normalizeGameDateInput } from "@/lib/gameFileMeta";
import { getTrainingPlanGuidance } from "@/lib/trainingPlanGuidance";
import {
  findOfficialGameSheet,
  parseOfficialGameBattingSheet,
  parseOfficialGameHighlights,
  parseOfficialGamePitchingSheet,
} from "@/lib/officialGameWorkbook";
import { parseGameLines } from "@/lib/parseDocxGameRecord";
import {
  getLocalizedOpponentName,
  localizeKnownOpponentEntities,
  sanitizeEntityName,
  sanitizeGameReviewContent,
  sanitizeOpponentName,
} from "@/lib/gameReviewSanitizer";
import {
  getKnownPlayerNamePairs,
  localizeBattingRows,
  localizeObjectNameFields,
  localizePitchingRows,
} from "@/lib/playerDisplay";
import { sanitizeImportedPlayerName } from "@/lib/playerNameValidation";
import { getActivatedPlaceholderSeasons, isLockedSeason } from "@/lib/seasonVisibility";
import { formatRateStat } from "@/lib/statFormatting";
import type { Lang } from "@/lib/translations";
import { computeEra, formatRate } from "@/lib/statFormulas";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
);

type ReviewLocalizationContext = {
  opponent?: string | null;
  playerNames: string[];
};

function extractReviewText(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap((entry) => extractReviewText(entry));
  if (!value || typeof value !== "object") return [];

  return Object.values(value).flatMap((entry) => extractReviewText(entry));
}

function stripKnownNames(text: string, context: ReviewLocalizationContext) {
  const candidates = Array.from(
    new Set(
      [
        context.opponent || "",
        ...context.playerNames,
        ...context.playerNames.flatMap((name) => {
          const pair = getKnownPlayerNamePairs().find(
            (entry) => entry.ko === name || entry.en === name
          );
          return pair ? [pair.ko, pair.en] : [];
        }),
      ].filter(Boolean)
    )
  ).sort((a, b) => b.length - a.length);

  return candidates.reduce((acc, candidate) => acc.split(candidate).join(" "), text);
}

function needsReviewTranslation(review: unknown, lang: Lang, context: ReviewLocalizationContext) {
  const text = stripKnownNames(extractReviewText(review).join(" "), context);
  const hasHangul = /[가-힣]/u.test(text);
  const hasHan = /[\p{Script=Han}]/u.test(text);
  const hasLatinWord = /\b[A-Za-z]{3,}\b/.test(text);

  if (lang === "en") return hasHangul || hasHan;
  return hasHan || (!hasHangul && hasLatinWord);
}

function buildPlayerNameGuide(playerNames: string[]) {
  const normalized = new Set(playerNames);
  const relevant = getKnownPlayerNamePairs().filter(
    (entry) => normalized.has(entry.ko) || normalized.has(entry.en)
  );

  if (relevant.length === 0) return "";

  return relevant
    .map((entry) => `- Korean: ${entry.ko} | English: ${entry.en}`)
    .join("\n");
}

function buildOpponentNameGuide(opponent: string | null | undefined, lang: Lang) {
  const original = sanitizeOpponentName(opponent);
  if (!original) return "";

  const localized = getLocalizedOpponentName(original, lang);
  if (!localized || localized === original) return "";

  return `Render the opponent name "${original}" exactly as "${localized}".`;
}

async function translateStructuredReview(
  review: unknown,
  lang: Lang,
  context: ReviewLocalizationContext
) {
  if (!review || typeof review !== "object") return review;
  if (!needsReviewTranslation(review, lang, context)) {
    return localizeKnownOpponentEntities(localizeObjectNameFields(review, lang), lang);
  }

  const targetLanguage = lang === "en" ? "English" : "Korean";
  const nameGuide = buildPlayerNameGuide(context.playerNames);
  const opponentGuide = buildOpponentNameGuide(context.opponent, lang);
  const systemPrompt = `You translate structured baseball game review JSON into natural ${targetLanguage}. Keep the same JSON object shape and keys. Do not change numbers, stats, or facts. Return JSON only.`;
  const userPrompt = `${nameGuide ? `Use these exact player names when they appear:
${nameGuide}

` : ""}${context.opponent ? `Opponent name: ${context.opponent}

` : ""}${opponentGuide ? `${opponentGuide}

` : ""}Translate every string value in the following JSON object into ${targetLanguage}. Keep arrays, keys, and numeric values unchanged.

${JSON.stringify(review)}`;

  try {
    // 이미 쓴 리뷰의 언어만 바꾸는 형식 변환이라 가벼운 모델(OPENAI_LIGHT_MODEL)을 쓴다.
    // 실패하면 아래 catch에서 번역 없이 원문을 그대로 쓴다 (리뷰 자체는 유지).
    const responseText = await runChat("light", {
      system: systemPrompt,
      user: userPrompt,
      temperature: 0.2,
      timeoutMs: 20_000,
    });
    return localizeKnownOpponentEntities(localizeObjectNameFields(parseAiJson(responseText), lang), lang);
  } catch (error) {
    console.error("Review translation failed:", error);
    return localizeKnownOpponentEntities(localizeObjectNameFields(review, lang), lang);
  }
}

async function localizeGameRecord(record: any, lang: Lang, translateReview: boolean) {
  const sourceOpponent = sanitizeOpponentName(record?.opponent);
  const opponent = getLocalizedOpponentName(sourceOpponent, lang);
  const rawBattingData = (record?.batting_data || []).map((entry: any) => ({
    ...entry,
    name: sanitizeEntityName(entry?.name),
  }));
  const rawPitchingData = (record?.pitching_data || []).map((entry: any) => ({
    ...entry,
    name: sanitizeEntityName(entry?.name),
  }));
  const localizedBattingData = localizeBattingRows(rawBattingData, lang);
  const localizedPitchingData = localizePitchingRows(rawPitchingData, lang);
  const sourcePlayerNames = [
    ...rawBattingData.map((entry: any) => entry.name),
    ...rawPitchingData.map((entry: any) => entry.name),
  ].filter(Boolean);
  const localizedPlayerNames = [
    ...localizedBattingData.map((entry: any) => entry.name),
    ...localizedPitchingData.map((entry: any) => entry.name),
  ].filter(Boolean);

  let aiReview = sanitizeGameReviewContent(record?.ai_review, {
    opponent: sourceOpponent,
    playerNames: sourcePlayerNames,
  });

  if (translateReview) {
    aiReview = await translateStructuredReview(aiReview, lang, {
      opponent: sourceOpponent,
      playerNames: localizedPlayerNames,
    });
  } else {
    aiReview = localizeKnownOpponentEntities(localizeObjectNameFields(aiReview, lang), lang);
  }

  return {
    ...record,
    opponent,
    batting_data: localizedBattingData,
    pitching_data: localizedPitchingData,
    ai_review: aiReview,
  };
}

function inferSeason(gameDate: string, fallback = String(new Date().getFullYear())) {
  const match = gameDate.match(/\b(20\d{2})\b/);
  return match ? match[1] : fallback;
}

async function saveGameRecord(record: Record<string, unknown>) {
  const withSeason = await supabase.from("game_records").insert(record).select().single();
  if (!withSeason.error) return withSeason;

  if ("season" in record) {
    const { season: _dropped, ...withoutSeason } = record;
    void _dropped;
    const fallbackInsert = await supabase.from("game_records").insert(withoutSeason).select().single();
    if (!fallbackInsert.error) return fallbackInsert;
  }

  return withSeason;
}

export async function POST(request: NextRequest) {
  let errorLang: Lang = "ko";
  try {
    const formData = await request.formData();
    const file = formData.get("file") as File;
    const lang = ((formData.get("lang") as string) || "ko") === "en" ? "en" : "ko";
    errorLang = lang;
    const requestedSeason = (formData.get("season") as string) || String(new Date().getFullYear());
    const fileMeta = extractGameMetaFromFilename(file?.name || "", requestedSeason);
    const opponent = sanitizeOpponentName((formData.get("opponent") as string) || fileMeta.opponent || "");
    const rawGameDate = ((formData.get("gameDate") as string) || fileMeta.date || "").trim();
    const season = requestedSeason || fileMeta.season || inferSeason(rawGameDate);
    const gameDate = normalizeGameDateInput(rawGameDate, season) || rawGameDate;

    if (!file) return Response.json({ error: "파일이 없습니다" }, { status: 400 });

    const buffer = Buffer.from(await file.arrayBuffer());
    const battingData: any[] = [];
    const pitchingData: any[] = [];
    const highlights: any = {};
    let noteText = "";

    if (/\.docx$/i.test(file.name)) {
      const { value } = await mammoth.extractRawText({ buffer });
      noteText = value.trim();
      const lines = value.split("\n").filter((line) => line.trim().length > 0);
      const parsed = parseGameLines(lines);

      for (const [index, batter] of parsed.battingStats.entries()) {
        const ab = batter.atBats || 0;
        const hits = batter.hits || 0;
        battingData.push({
          order: index + 1,
          position: "",
          name: sanitizeEntityName(batter.name),
          ab,
          runs: batter.runs || 0,
          hits,
          doubles: batter.doubles || 0,
          triples: batter.triples || 0,
          hr: batter.homeRuns || 0,
          rbi: batter.rbi || 0,
          bb: batter.walks || 0,
          hbp: batter.hbp || 0,
          so: batter.strikeouts || 0,
          avg: ab > 0 ? (hits / ab).toFixed(3) : "0",
          sb: 0,
        });
      }

      for (const pitcher of parsed.pitchingStats) {
        const ip = Number(pitcher.innings) || 0;
        const er = Number(pitcher.earnedRuns) || 0;
        pitchingData.push({
          name: sanitizeEntityName(pitcher.name),
          decision: "",
          ip,
          ha: pitcher.hits || 0,
          runs_allowed: pitcher.runs || 0,
          er,
          bb: pitcher.walks || 0,
          so: pitcher.strikeouts || 0,
          hr_allowed: 0,
          batters_faced: 0,
          ab_against: 0,
          pitches: 0,
          w: 0,
          l: 0,
          sv: 0,
          hld: 0,
          era: formatRate(computeEra(er, ip), 2, "0"),
        });
      }

      if (noteText) highlights["현장 기록 메모"] = noteText.slice(0, 3000);
    } else {
      const wb = XLSX.read(buffer, { type: "buffer" });
      const batSheet = findOfficialGameSheet(wb, "batting");
      if (batSheet) {
        for (const row of parseOfficialGameBattingSheet(batSheet)) {
          battingData.push({
            order: row.order,
            position: row.position,
            name: row.name,
            ab: row.ab,
            runs: row.runs,
            hits: row.hits,
            doubles: row.doubles,
            triples: row.triples,
            hr: row.hr,
            rbi: row.rbi,
            bb: row.bb,
            hbp: row.hbp,
            so: row.so,
            avg: row.avg,
            sb: row.sb,
          });
        }
      }

      const pitSheet = findOfficialGameSheet(wb, "pitching");
      if (pitSheet) {
        for (const row of parseOfficialGamePitchingSheet(pitSheet)) {
          pitchingData.push({
            name: row.name,
            decision: row.decision,
            ip: row.ip,
            ha: row.ha,
            runs_allowed: row.runs_allowed,
            er: row.er,
            bb: row.bb,
            so: row.so,
            hr_allowed: row.hr_allowed,
            batters_faced: row.batters_faced,
            ab_against: row.ab_against,
            pitches: row.pitches,
            w: row.w,
            l: row.l,
            sv: row.sv,
            hld: row.hld,
            era: row.era,
          });
        }
      }

      for (const line of parseOfficialGameHighlights(findOfficialGameSheet(wb, "highlights"))) {
        const [label, ...valueParts] = line.split(":");
        const value = valueParts.join(":").trim();
        if (!label || !value) continue;
        highlights[sanitizeEntityName(label)] = sanitizeEntityName(value);
      }
    }

    const cleanedBattingData = battingData
      .map((row) => {
        const name = sanitizeImportedPlayerName(row.name);
        if (!name) return null;

        const ab = Number(row.ab) || 0;
        const hits = Number(row.hits) || 0;

        return {
          ...row,
          name,
          position: String(row.position || "").trim(),
          avg: formatRateStat(row.avg ?? (ab > 0 ? hits / ab : 0), 3, "0.000"),
        };
      })
      .filter(Boolean) as typeof battingData;

    const cleanedPitchingData = pitchingData
      .map((row) => {
        const name = sanitizeImportedPlayerName(row.name);
        if (!name) return null;

        return {
          ...row,
          name,
        };
      })
      .filter(Boolean) as typeof pitchingData;

    battingData.length = 0;
    battingData.push(...cleanedBattingData);
    pitchingData.length = 0;
    pitchingData.push(...cleanedPitchingData);

    if (battingData.length === 0 && pitchingData.length === 0) {
      return Response.json(
        {
          error: "엑셀에서 경기 기록을 읽지 못했습니다. 시트명을 타자기록/타자 기록, 투수기록/투수 기록, 주요기록/주요 기록 형태로 확인해주세요.",
        },
        { status: 400 }
      );
    }

    // 팀 합산
    const teamAB = battingData.reduce((a, b) => a + b.ab, 0);
    const teamH = battingData.reduce((a, b) => a + b.hits, 0);
    const teamR = battingData.reduce((a, b) => a + b.runs, 0);
    const teamRBI = battingData.reduce((a, b) => a + b.rbi, 0);
    const teamHR = battingData.reduce((a, b) => a + b.hr, 0);
    const teamBB = battingData.reduce((a, b) => a + b.bb, 0);
    const teamSO = battingData.reduce((a, b) => a + b.so, 0);
    const teamAvg = teamAB > 0 ? (teamH / teamAB).toFixed(3) : "0";
    const totalIP = pitchingData.reduce((a, b) => a + b.ip, 0);
    const totalER = pitchingData.reduce((a, b) => a + b.er, 0);
    const totalRA = pitchingData.reduce((a, b) => a + b.runs_allowed, 0);
    const totalPitches = pitchingData.reduce((a, b) => a + b.pitches, 0);

    // AI 분석용 텍스트 구성
    let statsText = `[Game Info]\nOpponent: ${opponent || "Unknown"}\nDate: ${gameDate || "Unknown"}\n`;
    statsText += `\n[Team Batting Summary]\nAB: ${teamAB} | H: ${teamH} | AVG: ${teamAvg} | R: ${teamR} | RBI: ${teamRBI} | HR: ${teamHR} | BB: ${teamBB} | SO: ${teamSO}\n`;

    statsText += `\n[Individual Batting]\n`;
    for (const b of battingData) {
      statsText += `${b.order}번 ${b.position} ${b.name}: ${b.ab}타수 ${b.hits}안타(AVG ${b.avg}) ${b.doubles}이타 ${b.triples}삼타 ${b.hr}홈런 ${b.rbi}타점 ${b.runs}득점 ${b.bb}볼넷 ${b.so}삼진 ${b.sb}도루\n`;
    }

    statsText += `\n[Pitching Summary]\nTotal IP: ${totalIP} | Total ER: ${totalER} | Total RA: ${totalRA} | Total Pitches: ${totalPitches}\n`;
    statsText += `\n[Individual Pitching]\n`;
    for (const p of pitchingData) {
      statsText += `${p.name}: ${p.ip}이닝 ${p.pitches}투구 ${p.ha}피안타 ${p.er}자책 ${p.runs_allowed}실점 ${p.bb}볼넷 ${p.so}삼진 ${p.hr_allowed}피홈런 ERA:${p.era}${p.decision ? ` (${p.decision})` : ""}\n`;
    }

    if (Object.keys(highlights).length > 0) {
      statsText += `\n[Key Highlights]\n`;
      for (const [key, val] of Object.entries(highlights)) {
        if (val && val !== "-") statsText += `${key}: ${val}\n`;
      }
    }

    if (noteText) {
      statsText += `\n[Scouting Notes]\n${noteText.slice(0, 4000)}\n`;
    }

    const isSocialGame = opponent === "사회인";
    const socialGameNoteKo = isSocialGame
      ? "\n\n중요: 이 경기의 상대는 사회인 야구팀입니다. 리뷰 전체에서 상대팀을 반드시 '사회인 야구팀'으로 지칭하세요. '사회인 경기 기록' 같은 파일명이나 문서명을 절대 팀 이름으로 사용하지 마세요."
      : "";
    const socialGameNoteEn = isSocialGame
      ? "\n\nImportant: The opponent is a social/recreational baseball team. Refer to them as 'Social Baseball Team' throughout the review. Never use document or file names as team names."
      : "";

    const systemPrompt = lang === "en"
      ? `You are an expert baseball analyst reviewing a school baseball team's game record. Provide a comprehensive post-game review with statistical analysis and strategic insights. Be specific with player names and numbers. Respond ONLY in JSON format.\n\n${getAnalysisRules("en")}\n\n${getTrainingPlanGuidance("en", "gameReview")}`
      : `당신은 학교 야구부 전문 분석가입니다. 경기 기록을 바탕으로 수치와 지표 위주의 상세한 경기 리뷰를 작성합니다. 선수 이름을 구체적으로 언급하며, 전략적 시사점까지 포함해주세요. 반드시 JSON 형식으로만 응답하세요.\n\n${getAnalysisRules("ko")}\n\n${getTrainingPlanGuidance("ko", "gameReview")}`;

    const userPrompt = lang === "en"
      ? `Analyze this game record comprehensively:\n\n${statsText}\n\nMake the improvement plan and next-game strategy realistic within the Utah Devils spring training structure. Tie follow-up actions to Monday team practice, Friday hitting sessions, position-group defensive work, pitching check-ins, or voluntary pre-game batting cage prep.\n\nRespond ONLY in this JSON format:\n{
  "game_summary": "4-5 sentence game overview with score context and flow",
  "mvp": {"name": "Player name", "reason": "Why they were MVP with specific stats"},
  "batting_review": {"overview": "3-4 sentences on team batting with specific stats", "standout_hitters": ["Player1: specific performance", "Player2: specific performance"], "areas_to_improve": "2-3 sentences on batting weaknesses"},
  "pitching_review": {"overview": "3-4 sentences on pitching with specific stats per pitcher", "standout_pitchers": ["Pitcher1: specific performance"], "areas_to_improve": "2-3 sentences on pitching weaknesses"},
  "key_moments": ["Key moment 1 with context", "Key moment 2"],
  "tactical_analysis": "4-5 sentences on strategic observations, lineup decisions, and tactical takeaways",
  "improvement_plan": ["Specific actionable improvement 1", "Improvement 2", "Improvement 3"],
  "next_game_strategy": "3-4 sentences on what to focus on for the next game based on this performance"
}\n\nUse the opponent and player names exactly as provided in the source data. Do not alter spellings or replace them with similar words.${socialGameNoteEn}`
      : `이 경기 기록을 종합적으로 분석해주세요:\n\n${statsText}\n\n개선 방안과 다음 경기 전략은 반드시 Utah Devils 봄학기 훈련 계획 안에서 실현 가능한 내용으로 작성해주세요. 월요일 팀훈련, 금요일 타격훈련, 포지션별 수비훈련, 피칭 점검, 경기 전 배팅장 준비와 연결해서 제안해야 합니다.\n\n반드시 아래 JSON 형식으로만 응답하세요:\n{
  "game_summary": "4~5문장으로 경기 흐름과 결과 요약 (점수, 분위기 포함)",
  "mvp": {"name": "선수 이름", "reason": "구체적 수치로 MVP 선정 이유"},
  "batting_review": {"overview": "3~4문장으로 팀 타격 분석 (구체적 수치 포함)", "standout_hitters": ["선수1: 구체적 활약 내용", "선수2: 구체적 활약 내용"], "areas_to_improve": "2~3문장으로 타격 개선점"},
  "pitching_review": {"overview": "3~4문장으로 투수진 분석 (투수별 구체적 수치)", "standout_pitchers": ["투수1: 구체적 성적"], "areas_to_improve": "2~3문장으로 투구 개선점"},
  "key_moments": ["핵심 장면 1 (맥락 포함)", "핵심 장면 2"],
  "tactical_analysis": "4~5문장으로 전략적 분석 (라인업 운용, 작전 평가, 전술적 시사점)",
  "improvement_plan": ["구체적 개선 방안 1", "개선 방안 2", "개선 방안 3"],
  "next_game_strategy": "3~4문장으로 다음 경기 대비 포인트"
}\n\n상대팀과 선수 이름은 위 기록에 나온 표기를 그대로 사용하고, 철자를 바꾸거나 비슷한 단어로 대체하지 마세요.${socialGameNoteKo}`;

    // 경기 해석·종합 리뷰: OPENAI_MODEL + OPENAI_REASONING_EFFORT (temperature는 gpt-4 계열로 되돌렸을 때만 전달된다)
    const responseText = await runChat("review", { system: systemPrompt, user: userPrompt, temperature: 0.7 });
    let review;
    try {
      review = parseAiJson<any>(responseText);
    } catch {
      return Response.json({ error: "AI 응답 파싱 실패", raw: responseText }, { status: 500 });
    }

    review = sanitizeGameReviewContent(review, {
      opponent,
      playerNames: [...battingData.map((entry) => entry.name), ...pitchingData.map((entry) => entry.name)],
    });

    const localizedBattingData = localizeBattingRows(battingData, lang);
    const localizedPitchingData = localizePitchingRows(pitchingData, lang);
    const localizedReview = await translateStructuredReview(review, lang, {
      opponent,
      playerNames: [
        ...localizedBattingData.map((entry) => entry.name),
        ...localizedPitchingData.map((entry) => entry.name),
      ],
    });

    // DB 저장
    const { data: saved, error: dbError } = await saveGameRecord({
      game_date: gameDate,
      opponent,
      season,
      score: `${teamR}`,
      batting_data: battingData,
      pitching_data: pitchingData,
      highlights,
      ai_review: localizedReview,
    });

    if (dbError) console.error("DB save error:", dbError);
    revalidatePath("/game-review");

    return Response.json({
      review: localizedReview,
      battingData: localizedBattingData,
      pitchingData: localizedPitchingData,
      highlights,
      gameId: saved?.id,
      season,
      opponent,
      gameDate,
    });
  } catch (error: unknown) {
    const ai = aiErrorResponse(error, errorLang);
    if (ai) return Response.json(ai.body, { status: ai.status });
    const message = error instanceof Error ? error.message : "알 수 없는 에러";
    console.error("Game review error:", message);
    return Response.json({ error: message }, { status: 500 });
  }
}

// 과거 기록 조회
export async function GET(request: NextRequest) {
  const season = request.nextUrl.searchParams.get("season");
  const id = request.nextUrl.searchParams.get("id");
  const lang = request.nextUrl.searchParams.get("lang") === "en" ? "en" : "ko";
  const activatedSeasons = await getActivatedPlaceholderSeasons(supabase);
  if (season && isLockedSeason(season, activatedSeasons)) {
    return Response.json({ records: [] });
  }

  if (id) {
    const { data, error } = await supabase
      .from("game_records")
      .select("*")
      .eq("id", id)
      .maybeSingle();

    if (error) return Response.json({ error: error.message }, { status: 500 });
    if (!data) return Response.json({ error: "Record not found" }, { status: 404 });

    const record = await localizeGameRecord(data, lang, true);
    return Response.json({ record });
  }

  const { data } = await supabase
    .from("game_records")
    .select("*")
    .order("created_at", { ascending: false });
  const filteredRecords = !season
    ? (data || [])
    : (data || []).filter((record: any) => !("season" in record) || record.season === season);
  const records = await Promise.all(
    filteredRecords.map((record: any) => localizeGameRecord(record, lang, false))
  );
  return Response.json({ records });
}

// 기록 삭제
export async function DELETE(request: NextRequest) {
  const id = request.nextUrl.searchParams.get("id");
  if (!id) return Response.json({ error: "id required" }, { status: 400 });
  await supabase.from("game_records").delete().eq("id", id);
  revalidatePath("/game-review");
  return Response.json({ success: true });
}
