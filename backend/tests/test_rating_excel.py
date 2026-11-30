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
