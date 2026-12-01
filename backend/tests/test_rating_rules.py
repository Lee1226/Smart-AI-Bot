"""Schema-level tests for the AI rating rule foundation."""
import pytest
from pydantic import ValidationError

from routers.ratings import DimensionInput, GradeInput, IndicatorInput, FunctionInput, RuleContentInput


def valid_grades():
    return [
        {"code": "一般", "min_score": 0, "criteria": "大面积错误，无法理解"},
        {"code": "良好", "min_score": 60, "criteria": "少量常见错误但不影响理解"},
        {"code": "优秀", "min_score": 80, "criteria": "无错字漏字"},
    ]


def test_dimension_accepts_custom_three_grade_thresholds():
    dimension = DimensionInput(
        name="语义解析准确度",
        weight_percent=50,
        grades=valid_grades(),
    )
    assert dimension.weight_percent == 50
    assert len(dimension.grades) == 3


def test_dimension_rejects_duplicate_grade_names():
    grades = valid_grades()
    grades[2]["code"] = "良好"
    with pytest.raises(ValidationError):
        DimensionInput(name="维度", weight_percent=100, grades=grades)


def test_dimension_rejects_nonzero_start_threshold():
    grades = valid_grades()
    grades[0]["min_score"] = 1
    with pytest.raises(ValidationError):
        DimensionInput(name="维度", weight_percent=100, grades=grades)


def test_dimension_rejects_duplicate_grade_thresholds():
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
    body = RuleContentInput(functions=[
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
        FunctionInput(name="日程管理", indicators=[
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
    body = RuleContentInput(functions=[
        FunctionInput(scenario_code="ai_learning", name="语音助手", indicators=common_indicator),
        FunctionInput(scenario_code="ai_office", name="语音助手", indicators=common_indicator),
    ])
    assert [item.scenario_code for item in body.functions] == ["ai_learning", "ai_office"]
