from io import BytesIO

from openpyxl import Workbook
import pytest

from core.rating_excel import parse_rating_workbook, RatingExcelError


def _grade_text():
    return "\n".join([
        "考察点：按用户意图完成任务",
        "S（90-100分）：所有关键要素均正确",
        "A（75-89分）：核心流程正确",
        "B（60-74分）：基本完成但存在不足",
        "C（30-59分）：关键步骤存在错误",
        "D（0-29分）：无法完成目标",
    ])


def _workbook(weights=(50, 50)):
    wb = Workbook()
    ws = wb.active
    ws.title = "日程管理评分"
    ws.append(["序号", "功能", "智能等级", "评分指标", "评分维度", "权重", "评分规则"])
    rows = [
        [1, "日程管理", "L2", "MOS评分", "语义解析准确度", f"{weights[0]}%", _grade_text()],
        [None, None, None, None, "执行结果一致性", f"{weights[1]}%", _grade_text()],
    ]
    for row in rows:
        ws.append(row)
    ws.merge_cells("B2:B3")
    ws.merge_cells("C2:C3")
    ws.merge_cells("D2:D3")
    output = BytesIO()
    wb.save(output)
    return output.getvalue()


def test_parser_expands_merged_cells_without_subtotal_rows():
    parsed = parse_rating_workbook(_workbook())
    assert parsed["sheet_name"] == "日程管理评分"
    assert parsed["source_rows"] == 2
    assert parsed["function_count"] == 1
    assert parsed["level_count"] == 1
    assert parsed["indicator_count"] == 1
    assert parsed["dimension_count"] == 2
    indicator = parsed["content"]["functions"][0]["indicators"][0]
    assert indicator["level_code"] == "L2"
    assert [d["name"] for d in indicator["dimensions"]] == ["语义解析准确度", "执行结果一致性"]
    assert [d["weight_percent"] for d in indicator["dimensions"]] == [50, 50]
    assert [g["code"] for g in indicator["dimensions"][0]["grades"]] == ["S", "A", "B", "C", "D"]



def test_same_function_and_indicator_name_can_have_separate_levels_and_dimensions():
    wb = Workbook()
    ws = wb.active
    ws.append(["序号", "功能", "智能等级", "评分指标", "评分维度", "权重", "评分规则"])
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
    assert [item["dimensions"][0]["name"] for item in function["indicators"]] == [
        "语义理解", "语义理解"
    ]


def test_parser_reports_weight_sum_errors_without_losing_structure():
    parsed = parse_rating_workbook(_workbook((60, 30)))
    assert parsed["weight_errors"]
    assert "90%" in parsed["weight_errors"][0]


def test_parser_rejects_missing_grade_band():
    wb = Workbook()
    ws = wb.active
    ws.append(["功能", "级别", "指标", "维度", "占比", "评分规则"])
    ws.append(["日程管理", "L2", "MOS评分", "准确度", "100%", "D（0-29分）：无法完成"])
    output = BytesIO()
    wb.save(output)
    with pytest.raises(RatingExcelError, match="缺少等级"):
        parse_rating_workbook(output.getvalue())


def _scenario_workbook():
    wb = Workbook()
    ws = wb.active
    ws.title = "AI学习"
    for scene in ("AI学习", "AI办公", "AI生活", "AI影像", "AI社交"):
        sheet = wb[scene] if scene in wb.sheetnames else wb.create_sheet(scene)
        sheet.append(["序号", "功能", "智能等级", "评分指标", "评分维度", "权重", "评分规则"])
    wb["AI学习"].append([1, "语音助手", "L2", "响应质量", "准确性", "100%", _grade_text()])
    wb["AI办公"].append([1, "语音助手", "L2", "响应质量", "准确性", "100%", _grade_text()])
    wb.create_sheet("填写说明").append(["字段", "填写要求"])
    output = BytesIO()
    wb.save(output)
    return output.getvalue()


def test_scenario_sheets_keep_same_named_functions_separate():
    parsed = parse_rating_workbook(_scenario_workbook())
    functions = parsed["content"]["functions"]
    assert parsed["function_count"] == 2
    assert [(item["scenario_code"], item["name"]) for item in functions] == [
        ("ai_learning", "语音助手"), ("ai_office", "语音助手")
    ]
    assert len(parsed["scenario_summary"]) == 5
    assert parsed["scenario_summary"][0]["function_count"] == 1
    assert parsed["scenario_summary"][1]["function_count"] == 1


def test_legacy_named_sheet_is_imported_as_unclassified():
    parsed = parse_rating_workbook(_workbook())
    function = parsed["content"]["functions"][0]
    assert function["scenario_code"] == "unclassified"
    assert parsed["scenario_summary"][-1]["scenario_name"] == "未分类"


def test_scenario_workbook_rejects_extra_legacy_data_sheet():
    wb = Workbook()
    ws = wb.active
    ws.title = "AI学习"
    ws.append(["序号", "功能", "智能等级", "评分指标", "评分维度", "权重", "评分规则"])
    old = wb.create_sheet("评分规则")
    old.append(["序号", "功能", "智能等级", "评分指标", "评分维度", "权重", "评分规则"])
    output = BytesIO()
    wb.save(output)
    with pytest.raises(RatingExcelError, match="不能同时包含场景工作表"):
        parse_rating_workbook(output.getvalue())
