/**
 * 시그널 센터 임계값. 숫자의 원본은 config.json 하나다 (콘솔의 Python 코드도 같은 파일을 읽는다).
 * 화면과 계산 코드는 숫자를 직접 적지 않고 여기서 가져온다.
 */
import raw from "./config.json";

export type ShrinkCode = "OBP" | "AVG" | "ERA";
export type TrendCode = "OBP" | "AVG" | "ERA";

export const SIGNAL_CONFIG = {
  confidence: raw.confidence,
  shrinkage: raw.shrinkage,
  trend: raw.trend,
  alerts: raw.alerts,
} as const;

export const SHRINK_CODES: ShrinkCode[] = ["OBP", "AVG", "ERA"];
export const TREND_CODES: TrendCode[] = ["OBP", "AVG", "ERA"];
