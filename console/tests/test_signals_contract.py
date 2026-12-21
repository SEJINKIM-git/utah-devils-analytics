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
