"""Schema-level tests for the AI rating rule foundation."""
import pytest
from pydantic import ValidationError

from routers.ratings import DimensionInput, GradeInput, IndicatorInput, FunctionInput, RuleContentInput


def valid_grades():
    return [
        {"code": "一般", "min_score": 0, "max_score": 59, "criteria": "大面积错误，无法理解"},
        {"code": "良好", "min_score": 60, "max_score": 79, "criteria": "少量常见错误但不影响理解"},
        {"code": "优秀", "min_score": 80, "max_score": 100, "criteria": "无错字漏字"},
    ]


def test_dimension_accepts_custom_three_grade_thresholds():
    dimension = DimensionInput(
        name="语义解析准确度",
        weight_percent=50,
        grades=valid_grades(),
    )
    assert dimension.weight_percent == 50
    assert len(dimension.grades) == 3


def test_dimension_accepts_five_custom_grade_levels():
    grades = [
        {"code": "未达标", "min_score": 0, "max_score": 29, "criteria": "无法完成"},
        {"code": "待改进", "min_score": 30, "max_score": 59, "criteria": "问题较多"},
        {"code": "合格", "min_score": 60, "max_score": 79, "criteria": "基本完成"},
        {"code": "良好", "min_score": 80, "max_score": 89, "criteria": "表现较好"},
        {"code": "优秀", "min_score": 90, "max_score": 100, "criteria": "表现优秀"},
    ]
    dimension = DimensionInput(name="维度", weight_percent=100, grades=grades)
    assert len(dimension.grades) == 5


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
    grades[1]["min_score"] = 0
    with pytest.raises(ValidationError):
        DimensionInput(name="维度", weight_percent=100, grades=grades)


def test_dimension_rejects_grade_range_gap():
    grades = valid_grades()
    grades[0]["max_score"] = 58
    with pytest.raises(ValidationError, match="空档"):
        DimensionInput(name="维度", weight_percent=100, grades=grades)


def test_dimension_rejects_grade_range_overlap():
    grades = valid_grades()
    grades[0]["max_score"] = 60
    with pytest.raises(ValidationError, match="重叠"):
        DimensionInput(name="维度", weight_percent=100, grades=grades)


def test_dimension_requires_last_grade_to_end_at_100():
    grades = valid_grades()
    grades[-1]["max_score"] = 99
    with pytest.raises(ValidationError, match="最高分必须为 100"):
        DimensionInput(name="维度", weight_percent=100, grades=grades)


def test_dimension_rejects_minimum_greater_than_maximum():
    grades = valid_grades()
    grades[1]["min_score"] = 70
    grades[1]["max_score"] = 60
    with pytest.raises(ValidationError, match="最低分不能大于最高分"):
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
