// OpenAI 모델 설정(lib/aiModel.ts) 테스트.
// 실제 OpenAI를 부르지 않는다 — 이 파일이 띄운 가짜 서버(OPENAI_BASE_URL)가 응답한다.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  AiError,
  DEFAULT_LIGHT_MODEL,
  DEFAULT_MODEL,
  aiErrorResponse,
  buildChatRequest,
  modelFamily,
  parseAiJson,
  resolveModel,
  runChat,
} from "@/lib/aiModel";

const INPUT = { system: "지시문. JSON으로 답한다.", user: "기록", temperature: 0.4, json: true };

describe("환경변수 → 모델·추론 강도", () => {
  it("환경변수가 없으면 기본값을 쓴다", () => {
    expect(resolveModel("player", {})).toEqual({ model: "gpt-6.3-astra", family: "reasoning", reasoningEffort: "medium" });
    expect(resolveModel("review", {})).toMatchObject({ model: DEFAULT_MODEL, reasoningEffort: "medium" });
    expect(resolveModel("team", {})).toMatchObject({ model: DEFAULT_MODEL, reasoningEffort: "high" });
    expect(resolveModel("light", {})).toEqual({ model: "gpt-4o-mini", family: "sampling" });
  });

  it("빈 값·공백만 있는 값은 없는 것으로 본다", () => {
    const env = { OPENAI_MODEL: "  ", OPENAI_LIGHT_MODEL: "", OPENAI_REASONING_EFFORT: " ", OPENAI_TEAM_REASONING_EFFORT: "" };
    expect(resolveModel("player", env)).toMatchObject({ model: DEFAULT_MODEL, reasoningEffort: "medium" });
    expect(resolveModel("team", env)).toMatchObject({ reasoningEffort: "high" });
    expect(resolveModel("light", env).model).toBe(DEFAULT_LIGHT_MODEL);
  });

  it("추론 강도는 기능별 환경변수를 따로 읽는다", () => {
    const env = { OPENAI_REASONING_EFFORT: "low", OPENAI_TEAM_REASONING_EFFORT: "XHIGH" };
    expect(resolveModel("player", env).reasoningEffort).toBe("low");
    expect(resolveModel("review", env).reasoningEffort).toBe("low");
    expect(resolveModel("team", env).reasoningEffort).toBe("xhigh");
  });

  it("지원하지 않는 추론 강도 값은 기본값으로 돌린다", () => {
    for (const bad of ["max", "none", "minimal", "매우높음"]) {
      expect(resolveModel("player", { OPENAI_REASONING_EFFORT: bad }).reasoningEffort).toBe("medium");
      expect(resolveModel("team", { OPENAI_TEAM_REASONING_EFFORT: bad }).reasoningEffort).toBe("high");
    }
  });

  it("xhigh는 확인된 모델에만 보내고, 다른 추론 모델에는 high로 낮춘다", () => {
    expect(resolveModel("team", { OPENAI_MODEL: "gpt-6.2-sol", OPENAI_TEAM_REASONING_EFFORT: "xhigh" }).reasoningEffort).toBe("high");
  });

  it("모델 이름으로 계열을 가른다", () => {
    expect(modelFamily("gpt-6.3-astra")).toBe("reasoning");
    expect(modelFamily("gpt-6-luna")).toBe("reasoning");
    expect(modelFamily("o3")).toBe("reasoning");
    expect(modelFamily("gpt-4o-mini")).toBe("sampling");
    expect(modelFamily("gpt-4.1")).toBe("sampling");
    expect(modelFamily("some-future-model")).toBe("unknown");
  });
});

describe("요청 파라미터 호환성", () => {
  it("추론 모델: reasoning_effort와 developer 역할을 보내고 temperature는 보내지 않는다", () => {
    const request = buildChatRequest("team", INPUT, {});
    expect(request).toEqual({
      model: "gpt-6.3-astra",
      messages: [
        { role: "developer", content: INPUT.system },
        { role: "user", content: INPUT.user },
      ],
      reasoning_effort: "high",
      response_format: { type: "json_object" },
    });
  });

  it("gpt-4 계열: 기존 temperature와 system 역할을 그대로 보내고 reasoning_effort는 보내지 않는다", () => {
    const request = buildChatRequest("light", { ...INPUT, temperature: 0.1 }, {});
    expect(request).toEqual({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: INPUT.system },
        { role: "user", content: INPUT.user },
      ],
      temperature: 0.1,
      response_format: { type: "json_object" },
    });
  });

  it("OPENAI_MODEL을 gpt-4 계열로 되돌리면 분석 호출도 예전 파라미터로 나간다", () => {
    const request = buildChatRequest("team", INPUT, { OPENAI_MODEL: "gpt-4o-mini", OPENAI_TEAM_REASONING_EFFORT: "high" });
    expect(request.temperature).toBe(0.4);
    expect(request).not.toHaveProperty("reasoning_effort");
    expect(request.messages[0].role).toBe("system");
  });

  it("가벼운 모델을 추론 모델로 바꾸면 temperature 대신 낮은 추론 강도를 보낸다", () => {
    const request = buildChatRequest("light", INPUT, { OPENAI_LIGHT_MODEL: "gpt-6-luna" });
    expect(request.reasoning_effort).toBe("low");
    expect(request).not.toHaveProperty("temperature");
  });

  it("이름으로 알 수 없는 모델에는 temperature도 reasoning_effort도 보내지 않는다", () => {
    const request = buildChatRequest("player", INPUT, { OPENAI_MODEL: "some-future-model" });
    expect(request).not.toHaveProperty("temperature");
    expect(request).not.toHaveProperty("reasoning_effort");
    expect(request.messages[0].role).toBe("system");
  });

  it("json을 켜지 않은 호출에는 response_format을 넣지 않는다", () => {
    expect(buildChatRequest("player", { system: "s", user: "u", temperature: 0.7 }, {})).not.toHaveProperty("response_format");
  });
});

describe("runChat — 가짜 OpenAI 서버", () => {
  type Reply = { status: number; body: unknown };
  let server: Server;
  let reply: Reply;
  const received: Array<{ body: any; auth: string | undefined }> = [];

  const ok = (content: string | null, finish_reason = "stop"): Reply => ({
    status: 200,
    body: { id: "c1", object: "chat.completion", model: "mock", choices: [{ index: 0, finish_reason, message: { role: "assistant", content } }] },
  });
  const fail = (status: number, code: string): Reply => ({ status, body: { error: { message: "mock", type: "mock", code } } });

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        received.push({ body: JSON.parse(raw || "{}"), auth: req.headers.authorization });
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    process.env.OPENAI_API_KEY = "test-key";
    for (const name of ["OPENAI_MODEL", "OPENAI_LIGHT_MODEL", "OPENAI_REASONING_EFFORT", "OPENAI_TEAM_REASONING_EFFORT"]) delete process.env[name];
  });
  afterAll(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
  beforeEach(() => { received.length = 0; });

  it("응답 글을 돌려주고, 기본 설정의 요청 본문을 보낸다", async () => {
    reply = ok('{"overview":"요약"}');
    await expect(runChat("team", INPUT)).resolves.toBe('{"overview":"요약"}');
    expect(received).toHaveLength(1);
    expect(received[0].body).toMatchObject({ model: "gpt-6.3-astra", reasoning_effort: "high", response_format: { type: "json_object" } });
    expect(received[0].body).not.toHaveProperty("temperature");
    expect(received[0].body).not.toHaveProperty("max_tokens");
    expect(received[0].body.messages[0].role).toBe("developer");
  });

  it.each([
    [401, "invalid_api_key", "AI_KEY_INVALID", 502],
    [403, "model_not_found", "AI_MODEL_UNAVAILABLE", 502],
    [404, "model_not_found", "AI_MODEL_UNAVAILABLE", 502],
    [429, "insufficient_quota", "AI_QUOTA_EXCEEDED", 503],
    [429, "rate_limit_exceeded", "AI_RATE_LIMITED", 429],
    [400, "unsupported_value", "AI_BAD_REQUEST", 502],
    [500, "server_error", "AI_UNAVAILABLE", 502],
  ])("OpenAI %i(%s) → %s, 다시 보내지 않는다", async (status, apiCode, code, httpStatus) => {
    reply = fail(status, apiCode);
    const error = await runChat("player", INPUT).catch((e) => e);
    expect(error).toBeInstanceOf(AiError);
    expect(error.code).toBe(code);
    expect(received).toHaveLength(1); // 유료 요청 자동 재시도 없음, 다른 모델로 넘어가지 않음
    const response = aiErrorResponse(error, "ko")!;
    expect(response.status).toBe(httpStatus);
    expect(response.body.code).toBe(code);
    expect(response.body.error).not.toContain("test-key");
  });

  it("빈 응답과 중간에 끊긴 응답은 AI_INCOMPLETE", async () => {
    for (const incomplete of [ok(null), ok("   "), ok('{"overview":"요', "length"), { status: 200, body: { choices: [] } }]) {
      reply = incomplete;
      await expect(runChat("review", INPUT)).rejects.toMatchObject({ code: "AI_INCOMPLETE" });
    }
  });

  it("모델 권한 오류 안내에 모델 이름이 들어가고, 영어 안내도 나온다", async () => {
    reply = fail(404, "model_not_found");
    const error = await runChat("team", INPUT).catch((e) => e);
    expect(aiErrorResponse(error, "ko")!.body.error).toContain("gpt-6.3-astra");
    expect(aiErrorResponse(error, "en")!.body.error).toMatch(/gpt-6\.3-astra.*not available/);
  });

  it("API Key가 없으면 OpenAI를 부르지 않고 AI_KEY_MISSING", async () => {
    const saved = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = " ";
    try {
      const error = await runChat("light", INPUT).catch((e) => e);
      expect(error).toMatchObject({ code: "AI_KEY_MISSING" });
      expect(aiErrorResponse(error)!.status).toBe(503);
      expect(received).toHaveLength(0);
    } finally {
      process.env.OPENAI_API_KEY = saved;
    }
  });
});

describe("응답 처리", () => {
  it("AI와 무관한 오류는 aiErrorResponse가 null을 돌려준다", () => {
    expect(aiErrorResponse(new Error("DB 오류"))).toBeNull();
  });

  it("코드블록으로 감싼 JSON도 읽는다", () => {
    expect(parseAiJson('```json\n{"summary":"a","strengths":["b"]}\n```')).toEqual({ summary: "a", strengths: ["b"] });
    expect(() => parseAiJson("JSON이 아님")).toThrow();
  });
});
