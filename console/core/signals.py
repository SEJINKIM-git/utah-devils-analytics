"""
시그널 센터 계산 중 콘솔과 분석 플랫폼이 같아야 하는 것: 표본 신뢰도 등급, 팀 평균 쪽으로 보정한 값.

임계값의 원본은 저장소의 lib/signals/config.json 하나다 (플랫폼의 lib/signals/config.ts와 같은 파일).
플랫폼 구현은 lib/signals/confidence.ts, lib/signals/shrinkage.ts. 두 구현이 같은지는
tests/fixtures/contracts/signal-cases.json 으로 양쪽에서 검사한다.
"""
from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path

from .stats import ERA_BASE_INNINGS

CONFIG_PATH = Path(__file__).resolve().parents[2] / "lib" / "signals" / "config.json"

GRADE_LABEL = {"low": "표본 적음", "medium": "표본 보통", "high": "표본 충분"}


@lru_cache(maxsize=1)
def load_config() -> dict:
    return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))


def confidence_grade(kind: str, sample) -> str:
    """kind: 'batting'(표본 = 타석) | 'pitching'(표본 = 아웃 수) → 'low' | 'medium' | 'high'"""
    bounds = load_config()["confidence"]["battingPa" if kind == "batting" else "pitchingOuts"]
    try:
        size = float(sample)
    except (TypeError, ValueError):
        size = 0.0
    if size != size:  # NaN
        size = 0.0
    if size >= bounds["high"]:
        return "high"
    if size >= bounds["medium"]:
        return "medium"
    return "low"


def shrink_value(code: str, success, sample, team_success, team_sample, team_players) -> float | None:
    """(성공 + k × 팀 비율) ÷ (표본 + k). ERA는 (자책, 아웃 수)로 계산한 뒤 ERA 단위로 바꾼다.
    선수 수가 기준 미만이거나 팀 표본이 0이면 None."""
    cfg = load_config()["shrinkage"]
    if team_players < cfg["minPlayers"] or not team_sample or team_sample <= 0 or sample < 0:
        return None
    k = cfg[code]["k"]
    rate = (success + k * (team_success / team_sample)) / (sample + k)
    return rate * ERA_BASE_INNINGS * 3 if code == "ERA" else rate
