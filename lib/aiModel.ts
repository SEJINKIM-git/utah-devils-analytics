// lib/aiModel.ts
// OpenAI 모델·추론 강도 설정과 호출을 한 곳에 모은다.
// 모델을 바꿀 때는 코드를 고치지 않고 Vercel 환경변수만 바꾼다 (HANDOVER.md 11-3 참고).
//
//   OPENAI_MODEL                 해석·종합 분석용 모델            기본 gpt-6.3-astra
//   OPENAI_LIGHT_MODEL           단순 추출·형식 변환용 모델       기본 gpt-4o-mini
//   OPENAI_REASONING_EFFORT      선수 분석·경기 리뷰 추론 강도    기본 medium
//   OPENAI_TEAM_REASONING_EFFORT 팀·시즌 분석 추론 강도           기본 high
//
// 이 파일은 서버(API 라우트)에서만 불러 쓴다. API Key는 응답·로그에 넣지 않는다.

import OpenAI from "openai";
import type { ChatCompletionCreateParamsNonStreaming } from "openai/resources/chat/completions";

export const DEFAULT_MODEL = "gpt-6.3-astra";
export const DEFAULT_LIGHT_MODEL = "gpt-4o-mini";

/** Chat Completions에서 gpt-6.3-astra가 받는 추론 강도 (OpenAI 추론 가이드 기준. max는 Chat Completions에서 거부될 수 있어 뺐다) */
export const REASONING_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/**
 * 호출 목적.
 * - player: 선수별 분석 / review: 경기 리뷰·상황 추천 → OPENAI_MODEL + OPENAI_REASONING_EFFORT
 * - team:   팀·시즌 분석 → OPENAI_MODEL + OPENAI_TEAM_REASONING_EFFORT
 * - light:  메모 추출·번역 같은 단순 작업 → OPENAI_LIGHT_MODEL
 */
export type AiTask = "player" | "team" | "review" | "light";

type Env = Record<string, string | undefined>;
type Lang = "ko" | "en";

/** 요청 한 번이 기다리는 최대 시간. AI 라우트의 maxDuration(60초)보다 짧아야 오류 안내를 돌려줄 수 있다 */
const REQUEST_TIMEOUT_MS = 45_000;

function envValue(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

/**
 * 모델 계열. 계열마다 받는 파라미터가 다르다.
 * - reasoning: 추론 모델 (gpt-5 이상, o 시리즈). reasoning_effort를 받고, temperature를 보내면 400으로 거부될 수 있다.
 * - sampling:  gpt-4 계열 이하. temperature를 받고 reasoning_effort는 받지 않는다.
 * - unknown:   이름으로 알 수 없는 모델. 둘 다 보내지 않고 모델 기본값에 맡긴다.
 */
export type ModelFamily = "reasoning" | "sampling" | "unknown";

export function modelFamily(model: string): ModelFamily {
  const id = model.trim().toLowerCase();
  if (/^(gpt-[5-9]|o\d)/.test(id)) return "reasoning";
  if (/^gpt-(4|3\.5)/.test(id)) return "sampling";
  return "unknown";
}

/** xhigh는 모델 문서에서 확인한 모델에만 보낸다. 그 밖의 추론 모델에는 high로 낮춘다 */
const XHIGH_MODELS = /^(gpt-6\.3-astra|gpt-6-luna)/;

function readEffort(env: Env, name: string, fallback: ReasoningEffort): ReasoningEffort {
  const raw = envValue(env, name)?.toLowerCase();
  if (!raw) return fallback;
  if ((REASONING_EFFORTS as readonly string[]).includes(raw)) return raw as ReasoningEffort;
  console.warn(`[AI] ${name} 값 "${raw}"은(는) 지원하지 않습니다. 기본값 ${fallback}을(를) 씁니다. (허용: ${REASONING_EFFORTS.join(", ")})`);
  return fallback;
}

export type ResolvedModel = {
  model: string;
  family: ModelFamily;
  /** 추론 모델일 때만 값이 있다 */
  reasoningEffort?: ReasoningEffort;
};

export function resolveModel(task: AiTask, env: Env = process.env): ResolvedModel {
  const model =
    task === "light"
      ? envValue(env, "OPENAI_LIGHT_MODEL") ?? DEFAULT_LIGHT_MODEL
      : envValue(env, "OPENAI_MODEL") ?? DEFAULT_MODEL;
  const family = modelFamily(model);
  if (family !== "reasoning") return { model, family };

  let effort: ReasoningEffort =
    task === "light"
      ? "low"
      : task === "team"
        ? readEffort(env, "OPENAI_TEAM_REASONING_EFFORT", "high")
        : readEffort(env, "OPENAI_REASONING_EFFORT", "medium");
  if (effort === "xhigh" && !XHIGH_MODELS.test(model.toLowerCase())) effort = "high";
  return { model, family, reasoningEffort: effort };
}

export type ChatInput = {
  /** 지시문 (추론 모델에는 developer, 그 밖에는 system 역할로 보낸다) */
  system: string;
  user: string;
  /** gpt-4 계열에만 전달된다. 추론 모델에는 보내지 않는다 */
  temperature?: number;
  /** JSON 모드 (response_format: json_object). 프롬프트에 "JSON"이라는 말이 들어 있어야 한다 */
  json?: boolean;
  timeoutMs?: number;
};

/** 모델 계열에 맞는 Chat Completions 요청을 만든다. 지원하지 않는 파라미터는 넣지 않는다 */
export function buildChatRequest(
  task: AiTask,
  input: ChatInput,
  env: Env = process.env
): ChatCompletionCreateParamsNonStreaming {
  const { model, family, reasoningEffort } = resolveModel(task, env);
  const request: ChatCompletionCreateParamsNonStreaming = {
    model,
    messages: [
      family === "reasoning"
        ? { role: "developer", content: input.system }
        : { role: "system", content: input.system },
      { role: "user", content: input.user },
    ],
  };
  if (family === "reasoning" && reasoningEffort) request.reasoning_effort = reasoningEffort;
  if (family === "sampling" && input.temperature !== undefined) request.temperature = input.temperature;
  if (input.json) request.response_format = { type: "json_object" };
  return request;
}

export type AiErrorCode =
  | "AI_KEY_MISSING"
  | "AI_KEY_INVALID"
  | "AI_MODEL_UNAVAILABLE"
  | "AI_QUOTA_EXCEEDED"
  | "AI_RATE_LIMITED"
  | "AI_TIMEOUT"
  | "AI_BAD_REQUEST"
  | "AI_INCOMPLETE"
  | "AI_UNAVAILABLE";

const AI_ERROR: Record<AiErrorCode, { status: number; ko: string; en: string }> = {
  AI_KEY_MISSING: {
    status: 503,
    ko: "AI 분석을 쓸 수 없습니다. 서버에 OPENAI_API_KEY가 설정되어 있지 않습니다. 기술 담당자에게 알려 주세요.",
    en: "AI analysis is unavailable: OPENAI_API_KEY is not set on the server. Please contact the maintainer.",
  },
  AI_KEY_INVALID: {
    status: 502,
    ko: "OpenAI API Key가 올바르지 않거나 만료되었습니다. 기술 담당자에게 알려 주세요.",
    en: "The OpenAI API key is invalid or expired. Please contact the maintainer.",
  },
  AI_MODEL_UNAVAILABLE: {
    status: 502,
    ko: "설정된 AI 모델({model})을 이 API Key로 쓸 수 없습니다. 모델 이름과 접근 권한을 확인해 주세요.",
    en: "The configured AI model ({model}) is not available to this API key. Check the model name and access.",
  },
  AI_QUOTA_EXCEEDED: {
    status: 503,
    ko: "OpenAI 사용 한도(결제 잔액)를 넘었습니다. 기술 담당자에게 알려 주세요.",
    en: "The OpenAI usage quota has been exceeded. Please contact the maintainer.",
  },
  AI_RATE_LIMITED: {
    status: 429,
    ko: "AI 요청이 잠시 몰렸습니다. 1분쯤 뒤에 다시 시도해 주세요.",
    en: "Too many AI requests right now. Please try again in a minute.",
  },
  AI_TIMEOUT: {
    status: 504,
    ko: "AI 응답이 제한 시간 안에 오지 않았습니다. 잠시 뒤 다시 시도해 주세요. 계속되면 기술 담당자에게 알려 주세요.",
    en: "The AI did not respond in time. Please try again shortly, and contact the maintainer if it keeps happening.",
  },
  AI_BAD_REQUEST: {
    status: 502,
    ko: "AI 모델({model})이 요청 형식을 받아들이지 않았습니다. 모델 설정을 확인해 주세요.",
    en: "The AI model ({model}) rejected the request format. Check the model settings.",
  },
  AI_INCOMPLETE: {
    status: 502,
    ko: "AI 응답이 비어 있거나 중간에 끊겼습니다. 다시 시도해 주세요.",
    en: "The AI response was empty or cut off. Please try again.",
  },
  AI_UNAVAILABLE: {
    status: 502,
    ko: "OpenAI 서버에 연결하지 못했습니다. 잠시 뒤 다시 시도해 주세요.",
    en: "Could not reach OpenAI. Please try again shortly.",
  },
};

export class AiError extends Error {
  constructor(
    public readonly code: AiErrorCode,
    public readonly model: string
  ) {
    super(code);
    this.name = "AiError";
  }
}

function classifyOpenAiError(error: unknown): AiErrorCode | null {
  if (error instanceof OpenAI.APIConnectionTimeoutError) return "AI_TIMEOUT";
  if (error instanceof OpenAI.APIConnectionError) return "AI_UNAVAILABLE";
  if (!(error instanceof OpenAI.APIError)) return null;
  if (error.status === 401) return "AI_KEY_INVALID";
  if (error.status === 403 || error.status === 404) return "AI_MODEL_UNAVAILABLE";
  if (error.status === 429) return error.code === "insufficient_quota" ? "AI_QUOTA_EXCEEDED" : "AI_RATE_LIMITED";
  if (error.status === 400) return "AI_BAD_REQUEST";
  return "AI_UNAVAILABLE";
}

/**
 * AI 호출에서 난 오류면 화면에 보여 줄 안내를 돌려준다. AI와 무관한 오류면 null.
 * 라우트의 catch에서 쓴다: const ai = aiErrorResponse(error, lang); if (ai) return Response.json(ai.body, { status: ai.status });
 */
export function aiErrorResponse(error: unknown, lang: Lang = "ko") {
  if (!(error instanceof AiError)) return null;
  const entry = AI_ERROR[error.code];
  return {
    status: entry.status,
    body: { error: entry[lang].replace("{model}", error.model), code: error.code },
  };
}

let client: OpenAI | null = null;

function getClient(model: string): OpenAI {
  const apiKey = envValue(process.env, "OPENAI_API_KEY");
  if (!apiKey) throw new AiError("AI_KEY_MISSING", model);
  // maxRetries 0: 실패한 유료 요청을 SDK가 알아서 다시 보내지 않게 한다 (다시 시도는 사용자가 버튼으로 한다)
  client ??= new OpenAI({ apiKey, maxRetries: 0, timeout: REQUEST_TIMEOUT_MS });
  return client;
}

/**
 * 모델을 한 번 호출하고 응답 글을 돌려준다.
 * 실패하면 AiError를 던진다 — 다른 모델로 넘어가거나 다시 시도하지 않는다.
 */
export async function runChat(task: AiTask, input: ChatInput): Promise<string> {
  const request = buildChatRequest(task, input);
  const openai = getClient(request.model);

  let completion;
  try {
    completion = await openai.chat.completions.create(request, input.timeoutMs ? { timeout: input.timeoutMs } : undefined);
  } catch (error) {
    const code = classifyOpenAiError(error);
    if (!code) throw error;
    // Key가 섞일 수 있는 원문 메시지는 남기지 않고 상태·코드만 남긴다
    const status = error instanceof OpenAI.APIError ? error.status : undefined;
    const apiCode = error instanceof OpenAI.APIError ? error.code : undefined;
    console.error(`[AI] ${code} model=${request.model} status=${status ?? "-"} code=${apiCode ?? "-"}`);
    throw new AiError(code, request.model);
  }

  const choice = completion.choices?.[0];
  const content = choice?.message?.content?.trim() ?? "";
  // length: 추론에 토큰을 다 써서 글이 없거나 JSON이 중간에 끊긴 경우
  if (!content || choice?.finish_reason === "length" || choice?.finish_reason === "content_filter") {
    console.error(`[AI] AI_INCOMPLETE model=${request.model} finish_reason=${choice?.finish_reason ?? "-"}`);
    throw new AiError("AI_INCOMPLETE", request.model);
  }
  return content;
}

/** 모델이 JSON을 코드블록으로 감싸 보냈을 때 벗겨 낸다 */
export function parseAiJson<T = unknown>(text: string): T {
  return JSON.parse(text.replace(/```json\n?/g, "").replace(/```\n?/g, "").trim()) as T;
}

/**
 * 분석 프롬프트에 공통으로 붙이는 원칙. 출력 JSON의 필드는 바꾸지 않는다.
 * 숫자는 프로그램(lib/metrics)이 계산해 넘긴 값이 기준이고, 모델은 해석만 한다.
 */
export function getAnalysisRules(lang: Lang): string {
  return lang === "en"
    ? `[Analysis rules]
- Use only the records provided in this request. Never invent players, games, plays, or situations that are not in the data.
- Every number given was calculated by the program from official records. Quote it as given; do not recalculate, round differently, or correct it.
- Mention only stats that appear in the data. If something is not provided (for example adjusted stats, recent-form trends, or pitch counts), say it is not available instead of estimating it.
- Small samples: do not draw firm conclusions about a player with few plate appearances or innings. Say the sample is small and treat the reading as tentative.
- Keep a single-season number separate from a change across seasons, and call something a trend only when more than one season or game supports it.
- In each sentence, make it clear what is a recorded fact (cite the number) and what is your interpretation or suggestion.
- If the data is too thin to judge, state that limitation plainly rather than filling the gap.
- This is a university club team: players have classes, limited practice time, and mixed experience levels. Keep suggestions realistic for that setting.`
    : `[분석 원칙]
- 이 요청에 담긴 기록만 사용합니다. 데이터에 없는 선수·경기·장면·상황을 만들어 내지 않습니다.
- 주어진 숫자는 모두 프로그램이 공식 기록에서 계산한 값입니다. 받은 그대로 인용하고, 다시 계산하거나 반올림을 바꾸거나 고치지 않습니다.
- 데이터에 나온 지표만 언급합니다. 주어지지 않은 것(예: 보정 기록, 최근 경기 흐름, 투구 수)은 추정하지 말고 자료가 없다고 밝힙니다.
- 표본이 작은 선수(타석이나 이닝이 적은 선수)는 단정하지 않습니다. 표본이 작다고 밝히고 잠정적인 해석으로 씁니다.
- 한 시즌의 수치와 시즌 사이의 변화를 구분하고, 둘 이상의 시즌이나 경기가 뒷받침할 때만 추세라고 부릅니다.
- 문장마다 무엇이 기록된 사실(숫자 인용)이고 무엇이 해석·제안인지 드러나게 씁니다.
- 판단하기에 자료가 부족하면 빈칸을 채우지 말고 그 한계를 분명히 적습니다.
- 대학 야구 동아리입니다. 학업과 병행하고 훈련 시간이 제한적이며 경력 차이가 크다는 점에 맞춰 현실적인 제안만 합니다.`;
}
