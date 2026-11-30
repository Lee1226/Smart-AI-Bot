"""Schema-level tests for the AI rating rule foundation."""
import pytest
from pydantic import ValidationError

from routers.ratings import DimensionInput, GradeInput, IndicatorInput, FunctionInput, VersionContentInput


def valid_grades():
    return [
        {"code": "S", "min_score": 90, "criteria": "全部关键场景表现优秀"},
        {"code": "A", "min_score": 75, "criteria": "核心场景表现良好"},
        {"code": "B", "min_score": 60, "criteria": "基本完成但存在明显不足"},
        {"code": "C", "min_score": 30, "criteria": "频繁出现关键错误"},
        {"code": "D", "min_score": 0, "criteria": "无法完成目标"},
    ]


def test_dimension_accepts_independent_grade_thresholds():
    dimension = DimensionInput(
        name="语义解析准确度",
        weight_percent=50,
        grades=valid_grades(),
    )
    assert dimension.weight_percent == 50
    assert len(dimension.grades) == 5


def test_dimension_rejects_missing_grade_band():
    grades = valid_grades()[:-1]
    with pytest.raises(ValidationError):
        DimensionInput(name="维度", weight_percent=100, grades=grades)


def test_dimension_rejects_grade_thresholds_not_ordered_by_grade():
    grades = valid_grades()
    grades[0]["min_score"] = 0
    grades[-1]["min_score"] = 90
    with pytest.raises(ValidationError):
        DimensionInput(name="维度", weight_percent=100, grades=grades)


def test_dimension_rejects_empty_grade_criteria():
    grades = valid_grades()
    grades[2]["criteria"] = " "
    with pytest.raises(ValidationError):
        DimensionInput(name="维度", weight_percent=100, grades=grades)


def test_rule_content_supports_arbitrary_levels_and_multiple_dimensions():
    body = VersionContentInput(functions=[
        FunctionInput(scenario_code="ai_life", name="日程管理", indicators=[
            IndicatorInput(level_code="L3", name="MOS评分", dimensions=[
                DimensionInput(name="意图识别准确率", weight_percent=50, grades=valid_grades()),
                DimensionInput(name="关键信息解析准确率", weight_percent=50, grades=valid_grades()),
            ])
        ])
    ])
    assert body.functions[0].indicators[0].level_code == "L3"
    assert len(body.functions[0].indicators[0].dimensions) == 2


def test_function_requires_one_of_the_five_scenarios():
    with pytest.raises(ValidationError):
        FunctionInput(scenario_code="ai_life", name="日程管理", indicators=[
            IndicatorInput(level_code="L2", name="MOS评分", dimensions=[
                DimensionInput(name="准确度", weight_percent=100, grades=valid_grades())
            ])
        ])
    with pytest.raises(ValidationError):
        FunctionInput(scenario_code="unclassified", name="日程管理", indicators=[
            IndicatorInput(level_code="L2", name="MOS评分", dimensions=[
                DimensionInput(name="准确度", weight_percent=100, grades=valid_grades())
            ])
        ])


def test_same_function_name_is_valid_across_different_scenarios():
    common_indicator = [{
        "level_code": "L2", "name": "MOS评分", "dimensions": [{
            "name": "准确度", "weight_percent": 100, "grades": valid_grades()
        }]
    }]
    body = VersionContentInput(functions=[
        FunctionInput(scenario_code="ai_learning", name="语音助手", indicators=common_indicator),
        FunctionInput(scenario_code="ai_office", name="语音助手", indicators=common_indicator),
    ])
    assert [item.scenario_code for item in body.functions] == ["ai_learning", "ai_office"]
