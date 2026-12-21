/**
 * 업로드 사전 점검 E2E (Playwright). 가짜 Supabase(tests/e2e/mock-supabase.mjs, 가상 선수)를 쓴다.
 *
 *   node tests/e2e/mock-supabase.mjs &
 *   ADMIN_SESSION_SECRET=ci-secret NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321 ... npm run build && npx next start -p 3100 &
 *   BASE_URL=http://localhost:3100 ADMIN_SESSION_SECRET=ci-secret node tests/e2e/upload-preview.mjs
 *
 * 확인하는 것
 *  - 파일을 고르고 "미리보기"를 누르면 저장 전에 추가·교체·삭제 행 수가 보인다
 *  - 경기별 기록이 지워지는 파일이면 "경기별 기록 N행이 삭제됩니다"를 직접 체크하기 전에는 저장 버튼이 꺼져 있다
 *  - 지워지는 경기별 기록이 없으면 체크 없이 저장 버튼이 켜진다
 *  - 누르는 영역 44px
 * 가짜 Supabase는 읽기 전용이라 실제 저장은 하지 않는다 (저장 결과는 tests/sql/upload-preflight.test.ts가 검증).
 */
import { webcrypto as crypto } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import * as XLSX from "xlsx";

const BASE = process.env.BASE_URL ?? "http://localhost:3100";
const SECRET = process.env.ADMIN_SESSION_SECRET ?? "e2e-secret";
const SHOT_DIR = process.env.SHOT_DIR || "";

let passed = 0;
const failures = [];
function check(name, ok, detail = "") {
  if (ok) passed += 1;
  else failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
  console.log(`${ok ? "✓" : "✗"} ${name}${!ok && detail ? ` — ${detail}` : ""}`);
}

const b64url = (buf) => Buffer.from(buf).toString("base64url");
async function mintToken(payload) {
  const body = b64url(JSON.stringify(payload));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `${body}.${b64url(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)))}`;
}

function workbook(sheets) {
  const book = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(sheets)) XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), name);
  return XLSX.write(book, { type: "buffer", bookType: "xlsx" });
}

const HEADER = ["배번", "이름", "타석", "타수", "득점", "안타", "2루타", "3루타", "홈런", "타점", "볼넷", "사구", "삼진", "도루"];
const TOTALS = [HEADER, [7, "가선수", 20, 17, 4, 6, 1, 0, 0, 3, 3, 0, 2, 1], [21, "다선수", 18, 16, 2, 4, 0, 0, 0, 2, 2, 0, 5, 0], [50, "새선수", 6, 6, 1, 2, 0, 0, 0, 1, 0, 0, 1, 0]];
// 시즌 합계만 있는 파일: 경기별 기록은 그대로 둔다
const SAFE_FILE = workbook({ "2026": TOTALS });
// 날짜가 든 시트가 함께 있는 파일: 경기별 기록까지 지우는 경로 (2026-12-14 사고와 같은 결과)
const RISKY_FILE = workbook({ "2026": TOTALS, 메모: [["날짜", "상대팀", "이름", "비고"], ["2026-03-14", "상대A", "가선수", "연습"]] });
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const token = await mintToken({ email: "e2e@test", role: "admin", exp: Math.floor(Date.now() / 1000) + 600 });
const browser = await chromium.launch(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {});

for (const width of [390, 1280]) {
  for (const [theme, lang] of [["dark", "ko"], ["light", "en"]]) {
    const tag = `${width}-${theme}-${lang}`;
    const context = await browser.newContext({ viewport: { width, height: width < 881 ? 844 : 800 }, deviceScaleFactor: 2 });
    await context.addCookies([
      { name: "lang", value: lang, url: BASE },
      { name: "ud_admin", value: token, url: BASE },
    ]);
    await context.addInitScript((value) => window.localStorage.setItem("ud-theme", value), theme);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await page.goto(`${BASE}/upload?season=2026`, { waitUntil: "networkidle" });
    check(`[${tag}] 로그인한 운영진은 업로드 화면이 열린다`, new URL(page.url()).pathname === "/upload", page.url());

    // 1) 경기별 기록이 지워지는 파일
    await page.setInputFiles('input[type="file"]', { name: "2026 시즌 누적.xlsx", mimeType: XLSX_MIME, buffer: RISKY_FILE });
    await page.getByTestId("upload-preview-button").click();
    const panel = page.getByTestId("upload-preview");
    await panel.waitFor({ state: "visible" });

    const save = page.getByTestId("upload-save");
    const confirm = page.getByTestId("confirm-game-row-deletion");
    const confirmText = (await page.locator(".upload-preview-confirm").innerText()).trim();
    const rowsMatch = confirmText.match(/(\d+)/);
    check(`[${tag}] 삭제 확인 문구에 행 수가 나온다`, lang === "ko" ? /경기별 기록 \d+행이 삭제됩니다/.test(confirmText) : /\d+ per-game rows will be deleted/.test(confirmText), confirmText);
    check(`[${tag}] 지워지는 경기별 행이 1건 이상`, Number(rowsMatch?.[1]) > 0, confirmText);
    check(`[${tag}] 체크 전: 저장 버튼 꺼짐`, await save.isDisabled());
    check(`[${tag}] 체크 전: 확인 칸은 비어 있다`, !(await confirm.isChecked()));

    const saveBox = await save.boundingBox();
    const confirmBox = await page.locator(".upload-preview-confirm").boundingBox();
    check(`[${tag}] 저장 버튼 44px 이상`, saveBox && saveBox.height >= 44, JSON.stringify(saveBox));
    check(`[${tag}] 삭제 확인 영역 44px 이상`, confirmBox && confirmBox.height >= 44, JSON.stringify(confirmBox));
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(`[${tag}] 가로로 넘치지 않는다`, overflow <= 1, `${overflow}px`);
    if (SHOT_DIR) {
      mkdirSync(SHOT_DIR, { recursive: true });
      await panel.scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(SHOT_DIR, `upload-preview-${tag}.png`) });
    }

    await confirm.check();
    check(`[${tag}] 체크 후: 저장 버튼 켜짐`, await save.isEnabled());
    await confirm.uncheck();
    check(`[${tag}] 체크를 풀면 다시 꺼짐`, await save.isDisabled());

    // 2) 시즌 합계만 있는 파일: 경기별 기록을 지우지 않으므로 체크 없이 저장할 수 있다
    await page.setInputFiles('input[type="file"]', { name: "2026 시즌 누적.xlsx", mimeType: XLSX_MIME, buffer: SAFE_FILE });
    check(`[${tag}] 파일을 바꾸면 이전 미리보기는 사라진다`, (await panel.count()) === 0);
    await page.getByTestId("upload-preview-button").click();
    await panel.waitFor({ state: "visible" });
    check(`[${tag}] 경기별 기록 삭제가 없으면 확인 칸이 없다`, (await confirm.count()) === 0);
    check(`[${tag}] 경기별 기록 삭제가 없으면 저장 버튼 켜짐`, await page.getByTestId("upload-save").isEnabled());
    const newPlayers = await panel.innerText();
    check(`[${tag}] 새로 만들어질 선수가 보인다`, newPlayers.includes("새선수") || (await panel.locator("details").count()) > 0, newPlayers.slice(0, 200));

    check(`[${tag}] 화면 오류 없음`, errors.length === 0, errors.join(" | "));
    await context.close();
  }
}

await browser.close();
console.log(`\n${passed}개 통과, ${failures.length}개 실패`);
if (failures.length) {
  console.log(failures.map((f) => ` - ${f}`).join("\n"));
  process.exit(1);
}
