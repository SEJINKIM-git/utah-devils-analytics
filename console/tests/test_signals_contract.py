"""시그널 계약: 플랫폼(tests/unit/signalsContract.test.ts)과 같은 사례 파일로 등급·보정값을 검사한다."""
import json
from pathlib import Path

import pytest

from core.signals import confidence_grade, load_config, shrink_value

REPO = Path(__file__).resolve().parents[2]
CASES_PATH = REPO / "tests" / "fixtures" / "contracts" / "signal-cases.json"
pytestmark = pytest.mark.skipif(not CASES_PATH.exists(), reason="분석 플랫폼 저장소 밖에서 실행됨")
CASES = json.loads(CASES_PATH.read_text(encoding="utf-8")) if CASES_PATH.exists() else {}


@pytest.mark.parametrize("case", CASES.get("confidence", []), ids=lambda c: c["label"])
def test_confidence_grade(case):
    assert confidence_grade(case["kind"], case["sample"]) == case["grade"]


@pytest.mark.parametrize("case", CASES.get("shrinkage", []), ids=lambda c: c["label"])
def test_shrink_value(case):
    got = shrink_value(case["code"], case["success"], case["sample"], case["team_success"], case["team_sample"], case["team_players"])
    if case["value"] is None:
        assert got is None
        return
    assert got == pytest.approx(case["value"], abs=CASES["tolerance"])
    if "raw" in case:
        assert abs(got - case["raw"]) < case["within"]


def test_config_is_the_shared_file():
    cfg = load_config()
    assert cfg["confidence"]["battingPa"] == {"medium": 10, "high": 30}
    assert cfg["confidence"]["pitchingOuts"] == {"medium": 15, "high": 45}
    assert cfg["shrinkage"]["ERA"]["k"] == 30


# ── 데이터 이상 규칙: 플랫폼과 같은 판정·같은 문구 ──
from core import aggregate
from core.signals import _FALLBACK_RULES, data_rule, duplicate_extra_records, is_valid_ip_notation


@pytest.mark.parametrize("case", CASES.get("ip_notation", []), ids=lambda c: c["label"])
def test_ip_notation(case):
    assert is_valid_ip_notation(case["ip"]) is case["valid"]


@pytest.mark.parametrize("case", CASES.get("duplicate_players", []), ids=lambda c: c["label"])
def test_duplicate_players(case):
    import pandas as pd

    assert duplicate_extra_records(case["players"]) == case["extra"]
    # 콘솔 "데이터 점검"이 실제로 세는 값과도 같다
    cp = aggregate.canonical_players(pd.DataFrame(case["players"]))
    assert int((cp["id"] != cp["canonical_id"]).sum()) == case["extra"]


@pytest.mark.parametrize("rule_id", CASES.get("data_rules_shared", []))
def test_shared_rule_wording(rule_id):
    rules = {rule["id"]: rule for rule in json.loads((REPO / "lib" / "signals" / "dataRules.json").read_text(encoding="utf-8"))["rules"]}
    assert rules[rule_id]["shared"] is True
    assert data_rule(rule_id)["ko"] == rules[rule_id]["ko"] == _FALLBACK_RULES[rule_id]["ko"]
