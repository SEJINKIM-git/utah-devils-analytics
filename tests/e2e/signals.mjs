/**
 * 시그널 센터 E2E (Playwright). 가짜 Supabase(tests/e2e/mock-supabase.mjs, 가상 선수)를 쓴다.
 *
 *   node tests/e2e/mock-supabase.mjs &
 *   ADMIN_SESSION_SECRET=ci-secret NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321 ... npm run build && npx next start -p 3100 &
 *   BASE_URL=http://localhost:3100 ADMIN_SESSION_SECRET=ci-secret node tests/e2e/signals.mjs
 *
 * 확인하는 것
 *  - /signals 첫 화면: ① 지금 확인할 경고 ② 상승세·하락세 ③ 데이터 상태
 *  - 모든 신호에 근거가 붙는다 (펼치면 값·표본·기준)
 *  - 경기별 기록이 없는 시즌(가상 데이터의 2025)은 왜 비어 있는지 알려 준다 — 요약·추세·경고 화면 모두
 *  - 감사 기록은 로그인한 운영진에게만 보인다
 *  - 예전 상황 센터 주소는 /signals 로 영구 이동하고 ?season= 이 유지된다
 *  - 기준일(asOf) 이후의 경기는 쓰지 않는다
 *  - 타순 복기: 고정 안내 문구, 자리가 다른 선수 수와 실제 결과만, 경기 전날까지의 기록만
 *  - 390px 가로 넘침 없음, 누르는 영역 44px, 대비 4.5:1, 한·영, 다크·라이트
 */
import { webcrypto as crypto } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const BASE = process.env.BASE_URL ?? "http://localhost:3100";
const SECRET = process.env.ADMIN_SESSION_SECRET ?? "e2e-secret";
const SHOT_DIR = process.env.SHOT_DIR || "";
const SEASON = "2026"; // 경기별 기록이 있는 시즌
const EMPTY_SEASON = "2025"; // 시즌 요약 행만 있는 시즌

let passed = 0;
const failures = [];
function check(name, ok, detail = "") {
  if (ok) passed += 1;
  else failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
  console.log(`${ok ? "✓" : "✗"} ${name}${!ok && detail ? ` — ${detail}` : ""}`);
}
async function shot(page, name) {
  if (!SHOT_DIR) return;
  mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOT_DIR, `${name}.png`), fullPage: true });
}
const b64url = (buf) => Buffer.from(buf).toString("base64url");
async function mintToken(payload) {
  const body = b64url(JSON.stringify(payload));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `${body}.${b64url(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)))}`;
}

/** 글자색과 그 뒤 배경색의 대비 (반투명 배경은 뒤 배경과 섞는다) */
async function contrastOf(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const parse = (value) => {
      const m = value.match(/rgba?\(([^)]+)\)/);
      if (!m) return null;
      const [r, g, b, a = "1"] = m[1].split(/[,/ ]+/).filter(Boolean);
      return { r: +r, g: +g, b: +b, a: +a };
    };
    const layers = [];
    for (let node = el; node; node = node.parentElement) {
      const bg = parse(getComputedStyle(node).backgroundColor);
      if (bg && bg.a > 0) layers.push(bg);
      if (bg && bg.a >= 1) break;
    }
    let base = { r: 255, g: 255, b: 255 };
    for (const layer of layers.reverse()) {
      base = { r: layer.r * layer.a + base.r * (1 - layer.a), g: layer.g * layer.a + base.g * (1 - layer.a), b: layer.b * layer.a + base.b * (1 - layer.a) };
    }
    const fg = parse(getComputedStyle(el).color);
    const text = { r: fg.r * fg.a + base.r * (1 - fg.a), g: fg.g * fg.a + base.g * (1 - fg.a), b: fg.b * fg.a + base.b * (1 - fg.a) };
    const lum = ({ r, g, b }) => {
      const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const [hi, lo] = [lum(text), lum(base)].sort((a, b) => b - a);
    return (hi + 0.05) / (lo + 0.05);
  }, selector);
}
const text = async (page, testId) => ((await page.getByTestId(testId).first().textContent().catch(() => "")) || "").replace(/\s+/g, " ").trim();
const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

const token = await mintToken({ email: "e2e@test", role: "admin", exp: Math.floor(Date.now() / 1000) + 600 });
const browser = await chromium.launch(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {});

for (const width of [390, 1280]) {
  for (const theme of ["dark", "light"]) {
    for (const lang of ["ko", "en"]) {
      const tag = `${width}-${theme}-${lang}`;
      const ko = lang === "ko";
      const context = await browser.newContext({ viewport: { width, height: width < 881 ? 844 : 800 }, deviceScaleFactor: 2, hasTouch: width < 881 });
      await context.addCookies([{ name: "lang", value: lang, url: BASE }]);
      await context.addInitScript((value) => window.localStorage.setItem("ud-theme", value), theme);
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));

      // ── 첫 화면 ──
      const response = await page.goto(`${BASE}/signals?season=${SEASON}`, { waitUntil: "networkidle" });
      check(`[${tag}] /signals 열림`, response?.status() === 200 && (await page.getByTestId("signals-page").count()) === 1);
      const sections = await page.locator(".signals-section").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-testid")));
      check(`[${tag}] 첫 화면 순서: 경고 → 추세 → 데이터 상태`, JSON.stringify(sections) === JSON.stringify(["signals-alerts", "signals-trends", "signals-status"]), sections.join(","));
      check(`[${tag}] 기준일 표시`, /\d{4}-\d{2}-\d{2}/.test(await text(page, "signals-asof")));

      // ① 경고: 건수와 목록
      const countText = await text(page, "signals-alert-count");
      const alertCards = page.getByTestId("signals-alerts").getByTestId("alert-card");
      const shownAlerts = await alertCards.count();
      check(`[${tag}] 확인할 경고 건수 표시`, /^\d+/.test(countText) && Number(countText.match(/^\d+/)[0]) >= 3, countText);
      const alertRules = await alertCards.evaluateAll((nodes) => nodes.map((node) => `${node.getAttribute("data-rule")}:${node.getAttribute("data-severity")}`));
      for (const rule of ["pitch-load:check", "control-swing:check", "runs-mismatch:check"]) {
        check(`[${tag}] 경고 목록에 ${rule}`, alertRules.includes(rule), alertRules.join(","));
      }
      const sevText = ((await alertCards.first().locator(".signals-sev").textContent()) || "").trim();
      check(`[${tag}] 심각도를 글자로 적는다`, sevText === (ko ? "확인 필요" : "Needs a check"), sevText);
      // 펼치면 근거: 값·비교 값·표본·기준
      const pitchCard = page.locator('[data-testid="alert-card"][data-rule="pitch-load"]').first();
      check(`[${tag}] 근거는 접혀 있다`, !(await pitchCard.getByTestId("alert-evidence").isVisible()));
      await pitchCard.locator("summary").click();
      const evidence = ((await pitchCard.getByTestId("alert-evidence").textContent()) || "").replace(/\s+/g, " ");
      check(`[${tag}] 투구 부담 근거: 값 95, 평소 60, 표본 2, 기준 80`, evidence.includes("PITCHES") && evidence.includes("95") && evidence.includes("60") && evidence.includes("80"), evidence);
      const summaryBox = await pitchCard.locator("summary").boundingBox();
      check(`[${tag}] 누르는 영역 44px: 경고 줄`, summaryBox !== null && summaryBox.height >= 44, JSON.stringify(summaryBox));

      // ② 추세: 방향별 최대 5명, 근거
      const trendCards = page.getByTestId("signals-trends").getByTestId("trend-card");
      const directions = await trendCards.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-direction")));
      check(`[${tag}] 상승세·하락세가 있다`, directions.includes("up") || directions.includes("down"), directions.join(","));
      check(`[${tag}] 방향별 최대 5명`, directions.filter((d) => d === "up").length <= 5 && directions.filter((d) => d === "down").length <= 5, directions.join(","));
      if (await trendCards.count()) {
        const first = trendCards.first();
        const dirText = ((await first.locator(".signals-dir").textContent()) || "").trim();
        check(`[${tag}] 방향을 글자로 적는다`, (ko ? /상승세|하락세/ : /Trending (up|down)/).test(dirText), dirText);
        await first.locator("summary").click();
        const line = ((await first.getByTestId("trend-evidence").textContent()) || "").trim();
        check(`[${tag}] 추세 근거: 최근·이전 값과 표본, 차이와 기준`, (ko ? /최근 \d경기 .+\(.+\) · 그 전 \d+경기 .+\(.+\) · 차이 [+−].+ \(기준 ±.+\)/ : /Last \d games .+\(.+\) · \d+ games before .+\(.+\) · Change [+−].+ \(threshold ±.+\)/).test(line), line);
      }
      await page.getByTestId("signals-rules-trend").locator("summary").click();
      const ruleText = ((await page.getByTestId("signals-rules-trend").textContent()) || "");
      check(`[${tag}] 기준 설명에 임계값이 그대로 나온다`, ruleText.includes("±0.080") && ruleText.includes("±1.50"), ruleText.slice(0, 80));

      // ③ 데이터 상태
      check(`[${tag}] 마지막 업로드 시각`, /\d/.test(await text(page, "signals-last-upload")), await text(page, "signals-last-upload"));
      const coverage = await text(page, "signals-games-coverage");
      check(`[${tag}] 경기별 기록이 있는 경기 수 / 전체`, coverage === (ko ? "4경기 중 4경기" : "4 of 4 games"), coverage);
      check(`[${tag}] 로그인 전에는 변경 기록을 보여 주지 않는다`, (await page.getByTestId("signals-audit-locked").count()) === 1 && (await page.getByTestId("signals-audit").count()) === 0);

      // 접근성·레이아웃
      check(`[${tag}] 가로 넘침 없음`, (await overflow(page)) <= 0, String(await overflow(page)));
      for (const selector of [".signals-sub", ".signals-card-line", ".signals-card-name", ".signals-count", ".signals-tab", ".signals-evidence dt", ".signals-rules > ul", ".signals-empty", ".signals-more", ".signals-card-more"]) {
        const ratio = await contrastOf(page, selector);
        check(`[${tag}] 대비 4.5:1 ${selector}`, ratio !== null && ratio >= 4.5, ratio?.toFixed(2));
      }
      for (const selector of [".signals-tab", ".signals-more", ".signals-rules > summary", ".signals-link"]) {
        const box = await page.locator(selector).first().boundingBox();
        check(`[${tag}] 누르는 영역 44px ${selector}`, box !== null && box.height >= 44 && box.width >= 44, JSON.stringify(box));
      }
      await shot(page, `signals-${tag}`);

      // ── 추세·경고 화면 ──
      await page.locator(".signals-tab").nth(1).click();
      await page.waitForURL(/\/signals\/trends/);
      check(`[${tag}] 추세 탭: 주소에 season 유지`, page.url().includes(`season=${SEASON}`), page.url());
      check(`[${tag}] 추세 화면: 신호 없는 선수와 이유`, (await page.getByTestId("signals-no-signal-list").count()) === 1);
      check(`[${tag}] 추세 화면 가로 넘침 없음`, (await overflow(page)) <= 0);
      await shot(page, `signals-trends-${tag}`);
      await page.locator(".signals-tab").nth(2).click();
      await page.waitForURL(/\/signals\/alerts/);
      check(`[${tag}] 경고 화면: 확인 필요 묶음`, (await page.getByTestId("signals-alerts-check").getByTestId("alert-card").count()) >= 3);
      check(`[${tag}] 경고 화면 가로 넘침 없음`, (await overflow(page)) <= 0);
      await shot(page, `signals-alerts-${tag}`);

      // ── 경기별 기록이 없는 시즌: 모든 화면에서 왜 비었는지 알려 준다 ──
      const emptyKo = `${EMPTY_SEASON} 시즌은 경기별 기록이 없어 추세를 계산할 수 없습니다. 경기 기록지를 올리면 표시됩니다.`;
      for (const route of ["/signals", "/signals/trends"]) {
        await page.goto(`${BASE}${route}?season=${EMPTY_SEASON}`, { waitUntil: "networkidle" });
        const empty = await text(page, "signals-no-games");
        check(`[${tag}] 빈 상태 ${route}`, ko ? empty === emptyKo : empty.includes(`The ${EMPTY_SEASON} season has no game-by-game records`), empty);
        check(`[${tag}] 빈 시즌 ${route}: 추세 카드 없음`, (await page.getByTestId("trend-card").count()) === 0);
      }
      await page.goto(`${BASE}/signals?season=${EMPTY_SEASON}`, { waitUntil: "networkidle" });
      await shot(page, `signals-empty-${tag}`);
      await page.goto(`${BASE}/signals/alerts?season=${EMPTY_SEASON}`, { waitUntil: "networkidle" });
      const noPitch = await text(page, "signals-no-pitching");
      check(`[${tag}] 빈 상태 /signals/alerts: 투구 기록이 없다고 알린다`, ko ? noPitch.includes("경기별 투구 기록이 없어") : noPitch.includes("no game-by-game pitching records"), noPitch);
      check(`[${tag}] 빈 상태 /signals/alerts: 경고 없음 문구`, (await page.getByTestId("signals-no-alerts").count()) === 1);

      // ── 타순 복기 (참고용) ──
      await page.goto(`${BASE}/signals/lineup-review?season=${SEASON}`, { waitUntil: "networkidle" });
      const caveat = await text(page, "lineup-caveat");
      check(`[${tag}] 타순 복기: 고정 안내 문구`, caveat === (ko ? "경기 수가 적어 규칙의 효과를 판단할 수 없습니다. 참고용입니다." : "There are too few games to judge whether the rule works. For reference only."), caveat);
      const lineupGames = await page.getByTestId("lineup-game").evaluateAll((nodes) => nodes.map((node) => ({ status: node.getAttribute("data-status"), different: node.getAttribute("data-different") })));
      check(`[${tag}] 타순 복기: 경기 4개 (최근 순), 첫 경기는 이전 기록 없음`, lineupGames.length === 4 && lineupGames[3].status === "no-prior-records" && lineupGames.slice(0, 3).every((item) => item.status === "ok" && /^\d$/.test(item.different)), JSON.stringify(lineupGames));
      const firstGame = page.getByTestId("lineup-game").first();
      const lineSummary = ((await firstGame.locator("summary").textContent()) || "").replace(/\s+/g, " ");
      check(`[${tag}] 타순 복기: 자리가 다른 선수 수와 실제 결과`, (ko ? /자리가 다른 선수 \d명 · 실제 결과 \d+ : \d+/ : /\d players in different slots · Actual result \d+ : \d+/).test(lineSummary), lineSummary);
      await firstGame.locator("summary").click();
      const used = ((await firstGame.getByTestId("lineup-used-through").textContent()) || "");
      check(`[${tag}] 타순 복기: 경기(04-11) 전날까지의 기록만 썼다고 적는다`, used.includes("2026-04-10") && (ko ? used.includes("경기 3개") : used.includes("3 games")), used);
      check(`[${tag}] 타순 복기: 실제·규칙 타순 나란히`, (await firstGame.locator(".signals-lineup").count()) === 2 && (await firstGame.locator(".signals-lineup").first().locator("li").count()) === 8);
      const pageText = ((await page.getByTestId("signals-lineup-page").textContent()) || "");
      check(`[${tag}] 타순 복기: 판단·예측 표현이 없다`, !/검증됨|효과 입증|최적|승리 확률|optimal|win probability|proven/i.test(pageText));
      check(`[${tag}] 타순 복기 가로 넘침 없음`, (await overflow(page)) <= 0, String(await overflow(page)));
      for (const selector of [".signals-caveat", ".signals-lineup-value", ".signals-lineup-name"]) {
        const ratio = await contrastOf(page, selector);
        check(`[${tag}] 대비 4.5:1 ${selector}`, ratio !== null && ratio >= 4.5, ratio?.toFixed(2));
      }
      await shot(page, `signals-lineup-${tag}`);
      await page.goto(`${BASE}/signals/lineup-review?season=${EMPTY_SEASON}`, { waitUntil: "networkidle" });
      const emptyLineup = await text(page, "signals-no-games");
      check(`[${tag}] 빈 상태 /signals/lineup-review`, ko ? emptyLineup === `${EMPTY_SEASON} 시즌은 경기별 기록이 없어 타순을 되돌아볼 수 없습니다. 경기 기록지를 올리면 표시됩니다.` : emptyLineup.includes("lineups cannot be reviewed"), emptyLineup);
      check(`[${tag}] 빈 시즌에도 고정 안내 문구는 나온다`, (await page.getByTestId("lineup-caveat").count()) === 1);

      // ── 메뉴·검색 ──
      await page.goto(`${BASE}/signals?season=${SEASON}`, { waitUntil: "networkidle" });
      const crumbs = (await page.locator(".crumb-item").allTextContents()).map((value) => value.replace("›", "").trim());
      check(`[${tag}] 현재 위치: 팀 › 경기 › 시그널`, JSON.stringify(crumbs) === JSON.stringify(ko ? ["팀", "경기", "시그널"] : ["Team", "Games", "Signals"]), crumbs.join(" > "));
      if (width >= 881) {
        const labels = (await page.locator(".sidebar-nav a").allTextContents()).map((value) => value.trim());
        check(`[${tag}] 메뉴: 시그널이 있고 상황 센터는 없다`, labels.includes(ko ? "시그널" : "Signals") && !labels.some((label) => /상황 센터|Situations/.test(label)), labels.join(","));
        check(`[${tag}] 메뉴의 시그널 → /signals`, ((await page.locator(".sidebar-nav a", { hasText: ko ? "시그널" : "Signals" }).first().getAttribute("href")) || "").startsWith("/signals"));
      }

      check(`[${tag}] 화면 오류 없음`, errors.length === 0, errors.join(" | "));
      await context.close();
    }
  }
}

// ── 로그인한 운영진: 감사 기록 최근 5건 ──
{
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.addCookies([{ name: "lang", value: "ko", url: BASE }, { name: "ud_admin", value: token, url: BASE }]);
  const page = await context.newPage();
  await page.goto(`${BASE}/signals?season=${SEASON}`, { waitUntil: "networkidle" });
  const rows = await page.getByTestId("signals-audit").locator("li").allTextContents();
  check("[운영진] 변경 기록 최근 5건", rows.length === 5, String(rows.length));
  check("[운영진] 가장 최근 기록이 먼저", rows[0]?.includes("가상 기록지 7.xlsx") && rows[4]?.includes("가상 기록지 3.xlsx"), rows.map((row) => row.slice(-14)).join(" | "));
  check("[운영진] 잠금 안내는 없다", (await page.getByTestId("signals-audit-locked").count()) === 0);
  await shot(page, "signals-admin-390-dark-ko");
  await context.close();
}

// ── 예전 상황 센터 주소 → /signals (영구 이동, season 유지) ──
for (const route of ["/situations", "/situations/hub", "/situations/offense", "/situations/defense", "/situations/game-notes", "/situations/post-game", "/situations/123"]) {
  const first = await fetch(`${BASE}${route}?season=${EMPTY_SEASON}`, { redirect: "manual" });
  const location = first.headers.get("location") || "";
  const target = location ? new URL(location, BASE) : null;
  check(`[이동] ${route} → /signals (308, season 유지)`, first.status === 308 && target?.pathname === "/signals" && target.searchParams.get("season") === EMPTY_SEASON, `${first.status} ${location}`);
}
{
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await page.goto(`${BASE}/situations/hub?season=${SEASON}`, { waitUntil: "networkidle" });
  const url = new URL(page.url());
  check("[이동] 브라우저에서 /situations/hub → /signals 화면", url.pathname === "/signals" && url.searchParams.get("season") === SEASON && (await page.getByTestId("signals-page").count()) === 1, page.url());
  await context.close();
}
// 상황 API는 그대로 동작한다 (지우지 않았다)
{
  const res = await fetch(`${BASE}/api/situations?season=${SEASON}&limit=1`, { redirect: "manual" });
  check("[이동] /api/situations 는 이동하지 않는다", res.status !== 308 && res.status !== 307, String(res.status));
}

// ── API: 읽기 전용, 근거 포함, 기준일 이후 경기 무시 ──
{
  const get = async (query) => {
    const res = await fetch(`${BASE}/api/signals?${query}`);
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const trend = await get(`season=${SEASON}&kind=trend`);
  check("[API] kind=trend 200", trend.status === 200 && Array.isArray(trend.body?.all) && trend.body.all.length > 0);
  const sample = trend.body?.all?.find((item) => item.status === "ok");
  check("[API] 추세 근거: 지표 코드·값·표본·기준", Boolean(sample) && typeof sample.code === "string" && typeof sample.recent?.value === "number" && typeof sample.recent?.sample === "number" && typeof sample.baseline?.sample === "number" && typeof sample.threshold === "number", JSON.stringify(sample)?.slice(0, 160));
  check("[API] 추세 응답에 config", trend.body?.config?.window === 3 && trend.body?.config?.delta?.OBP === 0.08);
  const alert = await get(`season=${SEASON}&kind=alert`);
  check("[API] kind=alert 200", alert.status === 200 && alert.body?.counts?.check >= 3, JSON.stringify(alert.body?.counts));
  check("[API] 경고마다 근거가 있다", (alert.body?.alerts || []).every((item) => item.evidence?.length > 0 && item.evidence.every((e) => e.code && e.threshold?.ko)));
  // 마지막 경기(2026-04-11) 전날 기준: 그 경기의 투구 부담·제구 급변은 나오지 않는다
  const before = await get(`season=${SEASON}&kind=alert&asOf=2026-04-10`);
  const datesBefore = (before.body?.alerts || []).map((item) => `${item.rule}@${item.target.date}`);
  check("[API] asOf 이전 기록만: 전날 기준에는 마지막 경기(04-11)의 경고가 없다",
    before.status === 200 && (before.body?.alerts || []).every((item) => !item.target.date || item.target.date <= "2026-04-10") && !datesBefore.some((value) => value.startsWith("control-swing")),
    datesBefore.join(","));
  check("[API] 기준일을 생략하면 마지막 경기의 투구 부담·제구 급변이 나온다",
    ["pitch-load", "control-swing"].every((rule) => (alert.body?.alerts || []).some((item) => item.rule === rule && item.target.date === "2026-04-11")));
  const trendBefore = await get(`season=${SEASON}&kind=trend&asOf=2026-04-10`);
  check("[API] asOf 이전 기록만: 전날 기준 경기 수는 3", trendBefore.body?.status?.gamesTotal === 3 && (trendBefore.body?.all || []).every((item) => item.games <= 3), JSON.stringify(trendBefore.body?.status));
  const empty = await get(`season=${EMPTY_SEASON}&kind=trend`);
  check("[API] 경기별 기록이 없는 시즌: 빈 목록", empty.status === 200 && empty.body?.gamesWithRecords === 0 && empty.body?.all?.length === 0 && empty.body?.rising?.length === 0);
  const lineup = await get(`season=${SEASON}&kind=lineup-review`);
  check("[API] kind=lineup-review 200, 안내 문구 포함", lineup.status === 200 && lineup.body?.games?.length === 4 && lineup.body?.caveat?.ko?.includes("참고용"));
  check("[API] 타순 복기: 경기마다 전날까지만 썼다", (lineup.body?.games || []).every((item) => item.usedThrough < item.date));
  check("[API] 타순 복기: 저장된 타순이 있는 경기는 saved", lineup.body?.games?.[0]?.actualSource === "saved" && lineup.body?.games?.[1]?.actualSource === "record-order");
  const lineupBefore = await get(`season=${SEASON}&kind=lineup-review&asOf=2026-04-10`);
  check("[API] 타순 복기: 기준일 이후 경기는 없다", lineupBefore.body?.games?.length === 3 && lineupBefore.body.games.every((item) => item.date <= "2026-04-10"));
  check("[API] 타순 복기: 기준일을 당겨도 지난 경기의 규칙 타순은 같다", JSON.stringify(lineupBefore.body?.games?.[0]?.rule) === JSON.stringify(lineup.body?.games?.[1]?.rule));
  check("[API] kind 없음 → 400", (await get(`season=${SEASON}`)).status === 400);
  check("[API] 예측 종류는 없다 (kind=predict → 400)", (await get(`season=${SEASON}&kind=predict`)).status === 400);
  check("[API] season 형식 오류 → 400", (await get(`season=Career&kind=trend`)).status === 400);
  check("[API] asOf 형식 오류 → 400", (await get(`season=${SEASON}&kind=trend&asOf=tomorrow`)).status === 400);
  for (const method of ["POST", "PUT", "DELETE"]) {
    const res = await fetch(`${BASE}/api/signals?season=${SEASON}&kind=trend`, { method });
    check(`[API] ${method} 는 받지 않는다`, [401, 405].includes(res.status), String(res.status));
  }
}

await browser.close();
console.log(`\n${passed}개 통과, ${failures.length}개 실패`);
if (failures.length) {
  for (const failure of failures) console.log(`  ✗ ${failure}`);
  process.exit(1);
}
