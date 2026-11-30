from io import BytesIO

from openpyxl import Workbook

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
    ws.append(["序号", "功能", "级别", "指标", "维度", "占比", "评分规则"])
    rows = [
        [1, "日程管理", "L2", "MOS评分", "语义解析准确度", f"{weights[0]}%", _grade_text()],
        [None, None, None, None, "执行结果一致性", f"{weights[1]}%", _grade_text()],
    ]
    for row in rows:
        ws.append(row)
    ws.merge_cells("B2:B3")
    ws.merge_cells("C2:C3")
    ws.merge_cells("D2:D3")
    ws.append([None, "小计", None, None, None, "100%", None])
    output = BytesIO()
    wb.save(output)
    return output.getvalue()


def test_parser_expands_merged_cells_and_skips_subtotal_rows():
    parsed = parse_rating_workbook(_workbook())
    assert parsed["sheet_name"] == "日程管理评分"
    assert parsed["source_rows"] == 2
    assert parsed["skipped_subtotal_rows"] == 1
    indicator = parsed["content"]["functions"][0]["indicators"][0]
    assert indicator["level_code"] == "L2"
    assert [d["name"] for d in indicator["dimensions"]] == ["语义解析准确度", "执行结果一致性"]
    assert [d["weight_percent"] for d in indicator["dimensions"]] == [50, 50]
    assert [g["code"] for g in indicator["dimensions"][0]["grades"]] == ["S", "A", "B", "C", "D"]


def test_parser_reports_weight_sum_errors_without_losing_structure():
    parsed = parse_rating_workbook(_workbook((60, 30)))
    assert parsed["weight_errors"]
    assert "90%" in parsed["weight_errors"][0]


def test_parser_rejects_missing_grade_band():
    data = _workbook().replace(b"S", b"X", 1)
    # The malformed workbook is covered by direct parser error validation below.
    wb = Workbook()
    ws = wb.active
    ws.append(["功能", "级别", "指标", "维度", "占比", "评分规则"])
    ws.append(["日程管理", "L2", "MOS评分", "准确度", "100%", "D（0-29分）：无法完成"])
    output = BytesIO()
    wb.save(output)
    try:
        parse_rating_workbook(output.getvalue())
        assert False, "Expected an incomplete grade-band error"
    except RatingExcelError as exc:
        assert "缺少等级" in str(exc)
