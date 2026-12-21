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


# ── 데이터 이상 규칙 (플랫폼 lib/signals/alerts.ts 와 같은 목록·문구·판정) ──────────────────
RULES_PATH = CONFIG_PATH.with_name("dataRules.json")

# 저장소 밖(콘솔만 배포)에서도 동작하도록 같은 문구를 여기에도 둔다. 파일과 같은지는 계약 테스트가 확인한다.
_FALLBACK_RULES = {
    "ip-notation": {"id": "ip-notation", "severity": "check", "ko": "이닝 표기 오류(소수점 아래 3 이상)"},
    "duplicate-player": {"id": "duplicate-player", "severity": "info", "ko": "(배번, 이름)이 같은 중복 선수 레코드"},
}


@lru_cache(maxsize=1)
def load_data_rules() -> dict:
    try:
        rules = json.loads(RULES_PATH.read_text(encoding="utf-8"))["rules"]
    except (OSError, ValueError, KeyError):
        return dict(_FALLBACK_RULES)
    return {rule["id"]: rule for rule in rules}


def data_rule(rule_id: str) -> dict:
    return load_data_rules().get(rule_id) or _FALLBACK_RULES[rule_id]


def is_valid_ip_notation(ip) -> bool:
    """야구식 이닝 표기가 맞는지 (소수 첫째 자리는 0·1·2만). ip_to_outs 가 받아들이는 값과 같다."""
    from .stats import InvalidInningsError, ip_to_outs

    try:
        ip_to_outs(ip)
    except (InvalidInningsError, TypeError, ValueError):
        return False
    return True


def duplicate_extra_records(players) -> int:
    """(배번, 이름)이 같은 선수 레코드에서 대표 하나를 뺀 나머지 수. players: [{id, number, name}, …]"""
    from .aggregate import identity_key

    seen: dict[str, int] = {}
    for player in players:
        key = identity_key(player.get("number"), player.get("name"))
        seen[key] = seen.get(key, 0) + 1
    return sum(count - 1 for count in seen.values() if count > 1)
