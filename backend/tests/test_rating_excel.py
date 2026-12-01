from io import BytesIO

from openpyxl import Workbook
import pytest

from core.rating_excel import parse_rating_workbook, build_rating_workbook, RatingExcelError


SCENES = ("AI学习", "AI办公", "AI生活", "AI影像", "AI社交")
HEADERS = ["序号", "功能", "智能等级", "评分指标", "评分维度", "权重", "评分规则"]


def _grade_text():
    return "\n".join([
        "考察点：按用户意图完成任务",
        "一般（0-59）：大面积错误，偏离原始内容，无法理解",
        "良好（60-79）：少量常见字错误但不影响整体理解",
        "优秀（80-100）：无错字漏字",
    ])


def _empty_workbook():
    wb = Workbook()
    for index, scene in enumerate(SCENES):
        ws = wb.active if index == 0 else wb.create_sheet()
        ws.title = scene
        ws.append(HEADERS)
    wb.create_sheet("填写说明").append(["字段", "填写要求"])
    return wb


def _workbook(weights=(50, 50)):
    wb = _empty_workbook()
    ws = wb["AI学习"]
    ws.append([1, "日程管理", "L2", "MOS评分", "语义解析准确度", f"{weights[0]}%", _grade_text()])
    ws.append([None, None, None, None, "执行结果一致性", f"{weights[1]}%", _grade_text()])
    ws.merge_cells("B2:B3")
    ws.merge_cells("C2:C3")
    ws.merge_cells("D2:D3")
    output = BytesIO()
    wb.save(output)
    return output.getvalue()


def test_parser_expands_merged_cells_and_parses_all_five_sheets():
    parsed = parse_rating_workbook(_workbook())
    assert parsed["sheet_names"] == list(SCENES)
    assert parsed["source_rows"] == 2
    assert parsed["function_count"] == 1
    assert parsed["level_count"] == 1
    assert parsed["indicator_count"] == 1
    assert parsed["dimension_count"] == 2
    indicator = parsed["content"]["functions"][0]["indicators"][0]
    assert indicator["level_code"] == "L2"
    assert [d["name"] for d in indicator["dimensions"]] == ["语义解析准确度", "执行结果一致性"]
    assert [d["weight_percent"] for d in indicator["dimensions"]] == [50, 50]
    assert [g["code"] for g in indicator["dimensions"][0]["grades"]] == ["一般", "良好", "优秀"]
    assert [(g["min_score"], g["max_score"]) for g in indicator["dimensions"][0]["grades"]] == [(0, 59), (60, 79), (80, 100)]


def test_same_function_and_indicator_name_are_separate_by_level():
    wb = _empty_workbook()
    ws = wb["AI学习"]
    ws.append([1, "语音助手", "L2", "MOS评分", "语义理解", "100%", _grade_text()])
    ws.append([2, "语音助手", "L3", "MOS评分", "语义理解", "100%", _grade_text()])
    output = BytesIO()
    wb.save(output)
    parsed = parse_rating_workbook(output.getvalue())
    function = parsed["content"]["functions"][0]
    assert parsed["function_count"] == 1
    assert parsed["level_count"] == 2
    assert parsed["indicator_count"] == 2
    assert parsed["dimension_count"] == 2
    assert [(item["level_code"], item["name"]) for item in function["indicators"]] == [
        ("L2", "MOS评分"), ("L3", "MOS评分")
    ]


def test_same_function_name_is_separate_across_scenarios():
    wb = _empty_workbook()
    for scene in ("AI学习", "AI办公"):
        wb[scene].append([1, "语音助手", "L2", "响应质量", "准确性", "100%", _grade_text()])
    output = BytesIO()
    wb.save(output)
    parsed = parse_rating_workbook(output.getvalue())
    functions = parsed["content"]["functions"]
    assert parsed["function_count"] == 2
    assert [(item["scenario_code"], item["name"]) for item in functions] == [
        ("ai_learning", "语音助手"), ("ai_office", "语音助手")
    ]
    assert len(parsed["scenario_summary"]) == 5


def test_parser_reports_weight_sum_errors():
    parsed = parse_rating_workbook(_workbook((60, 30)))
    assert parsed["weight_errors"]
    assert "90%" in parsed["weight_errors"][0]


def test_parser_rejects_noncanonical_grade_range_formats():
    invalid_rules = (
        "一般（59以下）：较差\n良好（60-79）：合格\n优秀（80以上）：优秀",
        "一般（0-59分）：较差\n良好（60-79）：合格\n优秀（80-100）：优秀",
        "一般（0～59）：较差\n良好（60-79）：合格\n优秀（80-100）：优秀",
    )
    for rules in invalid_rules:
        wb = _empty_workbook()
        wb["AI学习"].append([1, "日程管理", "L2", "MOS评分", "准确度", "100%", rules])
        output = BytesIO()
        wb.save(output)
        with pytest.raises(RatingExcelError, match="整数区间格式"):
            parse_rating_workbook(output.getvalue())


def test_parser_rejects_grade_ranges_with_gaps_or_overlaps():
    invalid_rules = (
        "一般（0-58分）：较差\n良好（60-79）：合格\n优秀（80-100）：优秀",
        "一般（0-60分）：较差\n良好（60-79）：合格\n优秀（80-100）：优秀",
    )
    for rules in invalid_rules:
        wb = _empty_workbook()
        wb["AI学习"].append([1, "日程管理", "L2", "MOS评分", "准确度", "100%", rules])
        output = BytesIO()
        wb.save(output)
        with pytest.raises(RatingExcelError):
            parse_rating_workbook(output.getvalue())


def test_parser_requires_exactly_the_five_scenario_sheets_and_guide():
    wb = Workbook()
    wb.active.title = "评分规则"
    output = BytesIO()
    wb.save(output)
    with pytest.raises(RatingExcelError, match="缺少工作表"):
        parse_rating_workbook(output.getvalue())



def test_exported_workbook_round_trips_all_scenarios_and_descriptions():
    parsed = parse_rating_workbook(_workbook())
    function = parsed["content"]["functions"][0]
    function["description"] = "功能说明"
    indicator = function["indicators"][0]
    indicator["description"] = "指标说明"
    indicator["dimensions"][0]["description"] = "维度说明"

    restored = parse_rating_workbook(build_rating_workbook(parsed["content"]))
    assert restored["sheet_names"] == list(SCENES)
    assert restored["function_count"] == 1
    restored_function = restored["content"]["functions"][0]
    assert restored_function["description"] == "功能说明"
    restored_indicator = restored_function["indicators"][0]
    assert restored_indicator["description"] == "指标说明"
    assert restored_indicator["dimensions"][0]["description"] == "维度说明"
    assert [grade["code"] for grade in restored_indicator["dimensions"][0]["grades"]] == ["一般", "良好", "优秀"]
    assert [(grade["min_score"], grade["max_score"]) for grade in restored_indicator["dimensions"][0]["grades"]] == [(0, 59), (60, 79), (80, 100)]


def test_export_keeps_same_named_functions_in_distinct_scenario_sheets():
    parsed = parse_rating_workbook(_workbook())
    source = parsed["content"]["functions"][0]
    second = {**source, "scenario_code": "ai_office"}
    parsed["content"]["functions"].append(second)

    restored = parse_rating_workbook(build_rating_workbook(parsed["content"]))
    assert [(item["scenario_code"], item["name"]) for item in restored["content"]["functions"]] == [
        ("ai_learning", "日程管理"), ("ai_office", "日程管理")
    ]
