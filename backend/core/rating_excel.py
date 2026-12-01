"""Parse scenario-separated Excel sheets into normalized AI rating rules."""
from __future__ import annotations

import re
from collections import OrderedDict
from io import BytesIO
from typing import Any

from openpyxl import Workbook, load_workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

SCENARIOS = {
    "AI学习": "ai_learning",
    "AI办公": "ai_office",
    "AI生活": "ai_life",
    "AI影像": "ai_imaging",
    "AI社交": "ai_social",
}
SCENARIO_LABELS = {code: name for name, code in SCENARIOS.items()}
HEADERS = ["功能", "智能等级", "评分指标", "评分维度", "权重", "评分规则"]
OPTIONAL_HEADERS = ["功能说明", "指标说明", "维度说明"]
EXPORT_HEADERS = ["序号", "功能", "功能说明", "智能等级", "评分指标", "指标说明", "评分维度", "维度说明", "权重", "评分规则"]
GRADE_LINE = re.compile(
    r"^\s*([^（）():：]+?)\s*[（(]\s*(.*?)\s*[）)]\s*[:：]\s*(.*?)\s*$",
)
GRADE_RANGE = re.compile(r"^(\d+(?:\.\d+)?)\s*[-－~～至]\s*(\d+(?:\.\d+)?)\s*分?$")
GRADE_LOWER = re.compile(r"^(\d+(?:\.\d+)?)\s*分?\s*(以下|及以下|以内)$")
GRADE_UPPER = re.compile(r"^(\d+(?:\.\d+)?)\s*分?\s*(以上|及以上)$")


class RatingExcelError(ValueError):
    pass


def _text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value).replace("\r\n", "\n").replace("\r", "\n").strip()


def _expand_merged_cells(ws) -> None:
    for merged_range in list(ws.merged_cells.ranges):
        min_col, min_row, max_col, max_row = merged_range.bounds
        value = ws.cell(min_row, min_col).value
        ws.unmerge_cells(str(merged_range))
        for row in range(min_row, max_row + 1):
            for col in range(min_col, max_col + 1):
                ws.cell(row, col).value = value


def _find_header(ws) -> tuple[int, dict[str, int]]:
    for row_idx in range(1, min(ws.max_row, 30) + 1):
        found: dict[str, int] = {}
        for col_idx in range(1, ws.max_column + 1):
            label = _text(ws.cell(row_idx, col_idx).value)
            if label in HEADERS or label in OPTIONAL_HEADERS:
                found[label] = col_idx
        if all(key in found for key in HEADERS):
            return row_idx, found
    raise RatingExcelError("未找到完整表头，需要包含：功能、智能等级、评分指标、评分维度、权重、评分规则")


def _parse_weight(value: str, row_num: int, sheet_name: str) -> int:
    raw = value.strip().replace("％", "%")
    try:
        if raw.endswith("%"):
            number = float(raw[:-1].strip())
        else:
            number = float(raw)
            if 0 < number <= 1:
                number *= 100
    except (ValueError, TypeError) as exc:
        raise RatingExcelError(f"工作表「{sheet_name}」第 {row_num} 行：权重不是有效数字") from exc
    rounded = round(number)
    if abs(number - rounded) > 1e-6 or rounded < 0 or rounded > 100:
        raise RatingExcelError(f"工作表「{sheet_name}」第 {row_num} 行：维度权重必须是 0% 到 100% 的整数百分比")
    return int(rounded)


def _parse_grade_rules(raw: str, row_num: int, sheet_name: str) -> tuple[float, float, list[dict]]:
    parsed: list[dict] = []
    seen_names: set[str] = set()
    for line in raw.split("\n"):
        line = line.strip()
        if not line:
            continue
        match = GRADE_LINE.match(line)
        if not match:
            continue
        name = match.group(1).strip()
        range_text = match.group(2).strip()
        criteria = match.group(3).strip()

        range_match = GRADE_RANGE.fullmatch(range_text)
        lower_match = GRADE_LOWER.fullmatch(range_text)
        upper_match = GRADE_UPPER.fullmatch(range_text)
        if range_match:
            lower, upper = float(range_match.group(1)), float(range_match.group(2))
        elif lower_match:
            lower, upper = 0.0, float(lower_match.group(1))
        elif upper_match:
            lower, upper = float(upper_match.group(1)), 100.0
        else:
            raise RatingExcelError(
                f"工作表「{sheet_name}」第 {row_num} 行：等级「{name}」的分数范围格式无法识别，请使用 0-59分、59以下或80以上等格式"
            )

        key = name.casefold()
        if key in seen_names:
            raise RatingExcelError(f"工作表「{sheet_name}」第 {row_num} 行：评分规则中等级「{name}」重复")
        if not lower.is_integer() or not upper.is_integer():
            raise RatingExcelError(f"工作表「{sheet_name}」第 {row_num} 行：等级「{name}」的分数边界必须是整数")
        if lower < 0 or upper > 100 or lower > upper:
            raise RatingExcelError(f"工作表「{sheet_name}」第 {row_num} 行：等级「{name}」的分数区间必须在 0-100 内且下限不大于上限")
        if not criteria:
            raise RatingExcelError(f"工作表「{sheet_name}」第 {row_num} 行：等级「{name}」缺少评分描述")
        seen_names.add(key)
        parsed.append({"code": name, "min_score": lower, "max_score": upper, "criteria": criteria})

    if not parsed:
        raise RatingExcelError(f"工作表「{sheet_name}」第 {row_num} 行：至少需要配置一个评分等级")
    ordered = sorted(parsed, key=lambda item: item["min_score"])
    if ordered[0]["min_score"] != 0 or ordered[-1]["max_score"] != 100:
        raise RatingExcelError(f"工作表「{sheet_name}」第 {row_num} 行：评分等级必须完整覆盖 0-100 分")
    for previous, current in zip(ordered, ordered[1:]):
        if current["min_score"] <= previous["max_score"]:
            raise RatingExcelError(f"工作表「{sheet_name}」第 {row_num} 行：等级「{previous['code']}」与「{current['code']}」的分数区间重叠")
        if current["min_score"] != previous["max_score"] + 1:
            raise RatingExcelError(f"工作表「{sheet_name}」第 {row_num} 行：等级「{previous['code']}」与「{current['code']}」之间存在分数空档")

    return 0, 100, [
        {"code": item["code"], "min_score": item["min_score"], "criteria": item["criteria"],
         "sort_order": index}
        for index, item in enumerate(ordered)
    ]


def _parse_sheet(ws, scenario_code: str, header_row: int, columns: dict[str, int],
                 functions: OrderedDict, row_errors: list[str]) -> int:
    _expand_merged_cells(ws)
    current = {"功能": "", "功能说明": "", "智能等级": "", "评分指标": "", "指标说明": "", "维度说明": ""}
    source_rows = 0

    for row_num in range(header_row + 1, ws.max_row + 1):
        values = {key: _text(ws.cell(row_num, col).value) for key, col in columns.items()}
        for optional in OPTIONAL_HEADERS:
            values.setdefault(optional, "")
        if not any(values.values()):
            continue
        for key in ("功能", "智能等级", "评分指标"):
            if values[key]:
                current[key] = values[key]
            elif current[key]:
                values[key] = current[key]

        function_name = values["功能"]
        level_code = values["智能等级"]
        indicator_name = values["评分指标"]
        dimension_name = values["评分维度"]
        weight_raw = values["权重"]
        rule_raw = values["评分规则"]

        if not any((function_name, level_code, indicator_name, dimension_name, weight_raw, rule_raw)):
            continue
        if not all((function_name, level_code, indicator_name, dimension_name, weight_raw, rule_raw)):
            row_errors.append(f"工作表「{ws.title}」第 {row_num} 行：功能、智能等级、评分指标、评分维度、权重或评分规则字段不完整")
            continue

        try:
            weight = _parse_weight(weight_raw, row_num, ws.title)
            score_min, score_max, grades = _parse_grade_rules(rule_raw, row_num, ws.title)
        except (ValueError, TypeError) as exc:
            row_errors.append(str(exc))
            continue

        function_key = (scenario_code, function_name)
        function = functions.setdefault(function_key, {
            "scenario_code": scenario_code, "name": function_name, "description": values.get("功能说明", ""),
            "sort_order": len(functions), "indicators": []
        })
        indicator = next((item for item in function["indicators"]
                          if item["level_code"] == level_code and item["name"] == indicator_name), None)
        if indicator is None:
            indicator = {
                "level_code": level_code, "name": indicator_name, "description": values.get("指标说明", ""),
                "sort_order": len(function["indicators"]), "dimensions": []
            }
            function["indicators"].append(indicator)

        if any(d["name"] == dimension_name for d in indicator["dimensions"]):
            row_errors.append(f"工作表「{ws.title}」第 {row_num} 行：评分指标「{indicator_name}」下评分维度「{dimension_name}」重复")
            continue
        indicator["dimensions"].append({
            "name": dimension_name, "description": values.get("维度说明", ""), "weight_percent": weight,
            "score_min": score_min, "score_max": score_max,
            "sort_order": len(indicator["dimensions"]), "grades": grades,
        })
        source_rows += 1
    return source_rows


def parse_rating_workbook(data: bytes) -> dict:
    try:
        workbook = load_workbook(BytesIO(data), data_only=True, read_only=False)
    except Exception as exc:
        raise RatingExcelError(f"无法读取 Excel 文件：{exc}") from exc

    functions: OrderedDict[tuple[str, str], dict] = OrderedDict()
    row_errors: list[str] = []
    source_rows = 0
    processed_sheets: list[str] = []
    scenario_source_rows: dict[str, int] = {}

    try:
        expected_sheets = [*SCENARIOS.keys(), "填写说明"]
        if set(workbook.sheetnames) != set(expected_sheets):
            missing = [name for name in expected_sheets if name not in workbook.sheetnames]
            extra = [name for name in workbook.sheetnames if name not in expected_sheets]
            details = []
            if missing:
                details.append(f"缺少工作表：{'、'.join(missing)}")
            if extra:
                details.append(f"存在不支持的工作表：{'、'.join(extra)}")
            raise RatingExcelError("Excel 工作表结构不正确，" + "；".join(details))

        for sheet_name, scenario_code in SCENARIOS.items():
            ws = workbook[sheet_name]
            header_row, columns = _find_header(ws)
            processed_sheets.append(sheet_name)
            sheet_rows = _parse_sheet(ws, scenario_code, header_row, columns, functions, row_errors)
            source_rows += sheet_rows
            scenario_source_rows[scenario_code] = sheet_rows
    finally:
        workbook.close()

    if row_errors:
        raise RatingExcelError("Excel 内容校验失败：\n" + "\n".join(row_errors[:30]))
    if not source_rows:
        raise RatingExcelError("五个场景工作表中没有有效评分数据")

    function_rows = list(functions.values())
    content = {"functions": function_rows}
    weight_errors = []
    for function in function_rows:
        for indicator in function["indicators"]:
            total = sum(d["weight_percent"] for d in indicator["dimensions"])
            if total != 100:
                scene = SCENARIO_LABELS[function["scenario_code"]]
                weight_errors.append(
                    f"「{scene} / {function['name']} / {indicator['level_code']} / {indicator['name']}」"
                    f"维度权重合计 {total}%，应为 100%"
                )

    level_count = len({item["level_code"] for function in function_rows for item in function["indicators"]})
    scenario_summary = []
    for scene_name, scene_code in SCENARIOS.items():
        scene_functions = [f for f in function_rows if f["scenario_code"] == scene_code]
        scenario_summary.append({
            "scenario_code": scene_code, "scenario_name": scene_name,
            "source_rows": scenario_source_rows.get(scene_code, 0),
            "function_count": len(scene_functions),
            "indicator_count": sum(len(f["indicators"]) for f in scene_functions),
            "dimension_count": sum(len(i["dimensions"]) for f in scene_functions for i in f["indicators"]),
        })

    return {
        "sheet_names": processed_sheets,
        "source_rows": source_rows,
        "function_count": len(function_rows),
        "level_count": level_count,
        "indicator_count": sum(len(f["indicators"]) for f in function_rows),
        "dimension_count": source_rows,
        "scenario_summary": scenario_summary,
        "weight_errors": weight_errors,
        "content": content,
    }



def _format_number(value: float) -> str:
    return str(int(value)) if float(value).is_integer() else f"{value:g}"


def build_rating_workbook(content: dict) -> bytes:
    """Serialize a normalized rule hierarchy into the canonical five-sheet workbook."""
    workbook = Workbook()
    for index, (sheet_name, scenario_code) in enumerate(SCENARIOS.items()):
        ws = workbook.active if index == 0 else workbook.create_sheet()
        ws.title = sheet_name
        ws.append(EXPORT_HEADERS)
        ws.freeze_panes = "A2"
        ws.auto_filter.ref = "A1:J1"
        widths = [8, 22, 30, 12, 22, 30, 24, 30, 12, 76]
        for column, width in enumerate(widths, start=1):
            ws.column_dimensions[get_column_letter(column)].width = width
        for cell in ws[1]:
            cell.font = Font(bold=True, color="FFFFFF")
            cell.fill = PatternFill("solid", fgColor="24476B")
            cell.alignment = Alignment(horizontal="center", vertical="center")
        ws.row_dimensions[1].height = 26
        serial = 0
        scene_functions = (item for item in content.get("functions", [])
                           if item.get("scenario_code") == scenario_code)
        for function in sorted(scene_functions, key=lambda item: (item.get("sort_order", 0), item.get("name", ""))):
            indicators = sorted(function.get("indicators", []),
                                key=lambda item: (item.get("sort_order", 0), item.get("level_code", ""), item.get("name", "")))
            for indicator in indicators:
                dimensions = sorted(indicator.get("dimensions", []),
                                    key=lambda item: (item.get("sort_order", 0), item.get("name", "")))
                for dimension in dimensions:
                    serial += 1
                    grades = sorted(
                        dimension.get("grades", []),
                        key=lambda grade: (float(grade.get("min_score", 0)), grade.get("sort_order", 0)),
                    )
                    if not grades or float(grades[0]["min_score"]) != 0:
                        raise RatingExcelError(f"维度「{dimension.get('name', '')}」的评分等级必须从 0 分开始")
                    if len({str(grade.get("code", "")).strip().casefold() for grade in grades}) != len(grades):
                        raise RatingExcelError(f"维度「{dimension.get('name', '')}」存在重复的等级名称")
                    grade_lines = []
                    for index, grade in enumerate(grades):
                        lower = float(grade["min_score"])
                        upper = float(grades[index + 1]["min_score"]) - 1 if index + 1 < len(grades) else float(dimension.get("score_max", 100))
                        if index + 1 < len(grades) and upper < lower:
                            raise RatingExcelError(f"维度「{dimension.get('name', '')}」的等级分数阈值无效")
                        if not str(grade.get("code", "")).strip() or not str(grade.get("criteria", "")).strip():
                            raise RatingExcelError(f"维度「{dimension.get('name', '')}」存在等级名称或评分描述为空")
                        grade_lines.append(
                            f"{grade['code']}（{_format_number(lower)}-{_format_number(upper)}分）：{grade['criteria']}"
                        )
                    ws.append([
                        serial, function.get("name", ""), function.get("description", ""),
                        indicator.get("level_code", ""), indicator.get("name", ""),
                        indicator.get("description", ""), dimension.get("name", ""),
                        dimension.get("description", ""), f"{dimension.get('weight_percent', 0)}%",
                        "\n".join(grade_lines),
                    ])
        for row in ws.iter_rows(min_row=2):
            for cell in row:
                cell.alignment = Alignment(vertical="top", wrap_text=True)
            ws.row_dimensions[row[0].row].height = 96

    guide = workbook.create_sheet("填写说明")
    guide.append(["字段", "填写要求"])
    guidance = [
        ["场景", "每个场景对应独立工作表：AI学习、AI办公、AI生活、AI影像、AI社交。"],
        ["功能 / 功能说明", "填写功能名称及其说明；同名功能可分别存在于不同场景。"],
        ["智能等级", "例如 L1、L2、L3；不同等级分别配置独立评分指标。"],
        ["评分指标 / 指标说明", "填写指标名称及说明；同名指标在不同智能等级下独立存在。"],
        ["评分维度 / 维度说明", "每个维度单独占一行，填写维度名称及说明。"],
        ["权重", "同一评分指标下所有维度权重合计必须为 100%。"],
        ["评分规则", "每个维度可配置任意数量的等级；分数从 0 到 100 连续覆盖，按分数从低到高填写等级名称、区间和描述。"],
        ["注意", "导出文件可直接重新导入；评分区间必须覆盖 0-100 分且不能重叠或留空档；不要添加小计或合计行。空场景工作表也会保留。"],
    ]
    for row in guidance:
        guide.append(row)
    guide.column_dimensions["A"].width = 24
    guide.column_dimensions["B"].width = 100
    for cell in guide[1]:
        cell.font = Font(bold=True, color="FFFFFF")
        cell.fill = PatternFill("solid", fgColor="24476B")
    for row in guide.iter_rows(min_row=2):
        for cell in row:
            cell.alignment = Alignment(vertical="top", wrap_text=True)
    output = BytesIO()
    workbook.save(output)
    workbook.close()
    return output.getvalue()
