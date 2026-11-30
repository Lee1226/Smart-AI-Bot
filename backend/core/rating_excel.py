"""Parse scenario-separated Excel sheets into normalized AI rating rules."""
from __future__ import annotations

import re
from collections import OrderedDict
from io import BytesIO
from typing import Any

from openpyxl import load_workbook

SCENARIOS = {
    "AI学习": "ai_learning",
    "AI办公": "ai_office",
    "AI生活": "ai_life",
    "AI影像": "ai_imaging",
    "AI社交": "ai_social",
}
SCENARIO_LABELS = {code: name for name, code in SCENARIOS.items()}
LEGACY_SHEET_NAME = "评分规则"
UNCLASSIFIED_SCENARIO = "unclassified"

HEADER_ALIASES = {
    "功能": {"功能", "业务功能"},
    "级别": {"级别", "等级", "智能等级"},
    "指标": {"指标", "评分指标"},
    "维度": {"维度", "评分维度"},
    "占比": {"占比", "权重", "权重（%）", "权重(%)"},
    "评分规则": {"评分规则", "评分标准", "评分描述"},
}
GRADE_LINE = re.compile(
    r"^\s*([SABCD])\s*[（(]\s*(\d+(?:\.\d+)?)\s*[-－~～至]\s*"
    r"(\d+(?:\.\d+)?)\s*分?\s*[）)]\s*[:：]\s*(.*?)\s*$",
    re.IGNORECASE,
)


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
            for key, aliases in HEADER_ALIASES.items():
                if label in aliases:
                    found[key] = col_idx
        if all(key in found for key in HEADER_ALIASES):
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
    parsed: dict[str, dict] = {}
    for line in raw.split("\n"):
        line = line.strip()
        if not line:
            continue
        match = GRADE_LINE.match(line)
        if not match:
            continue
        code = match.group(1).upper()
        lower, upper = float(match.group(2)), float(match.group(3))
        criteria = match.group(4).strip()
        if code in parsed:
            raise RatingExcelError(f"工作表「{sheet_name}」第 {row_num} 行：评分规则中等级 {code} 重复")
        if lower > upper:
            raise RatingExcelError(f"工作表「{sheet_name}」第 {row_num} 行：等级 {code} 的分数区间上下限颠倒")
        if not criteria:
            raise RatingExcelError(f"工作表「{sheet_name}」第 {row_num} 行：等级 {code} 缺少评分描述")
        parsed[code] = {"code": code, "min_score": lower, "max_score": upper, "criteria": criteria}

    required = {"S", "A", "B", "C", "D"}
    missing = required - set(parsed)
    if missing:
        raise RatingExcelError(
            f"工作表「{sheet_name}」第 {row_num} 行：评分规则缺少等级 {', '.join(sorted(missing))}；"
            "每个维度都必须有 S/A/B/C/D 五档规则"
        )

    ordered = [parsed[code] for code in ("D", "C", "B", "A", "S")]
    for previous, current in zip(ordered, ordered[1:]):
        if previous["min_score"] >= current["min_score"]:
            raise RatingExcelError(f"工作表「{sheet_name}」第 {row_num} 行：等级最低分必须按 D、C、B、A、S 严格递增")
        if previous["max_score"] + 1 < current["min_score"]:
            raise RatingExcelError(f"工作表「{sheet_name}」第 {row_num} 行：等级 {previous['code']} 与 {current['code']} 之间存在分数空档")
        if previous["max_score"] >= current["min_score"]:
            raise RatingExcelError(f"工作表「{sheet_name}」第 {row_num} 行：等级 {previous['code']} 与 {current['code']} 的分数区间重叠")

    score_min = min(item["min_score"] for item in ordered)
    score_max = max(item["max_score"] for item in ordered)
    return score_min, score_max, [
        {"code": item["code"], "min_score": item["min_score"], "criteria": item["criteria"],
         "sort_order": index}
        for index, item in enumerate(ordered)
    ]


def _parse_sheet(ws, scenario_code: str, header_row: int, columns: dict[str, int],
                 functions: OrderedDict, row_errors: list[str]) -> int:
    _expand_merged_cells(ws)
    current = {"功能": "", "级别": "", "指标": ""}
    source_rows = 0

    for row_num in range(header_row + 1, ws.max_row + 1):
        values = {key: _text(ws.cell(row_num, col).value) for key, col in columns.items()}
        if not any(values.values()):
            continue
        for key in ("功能", "级别", "指标"):
            if values[key]:
                current[key] = values[key]
            elif current[key]:
                values[key] = current[key]

        function_name = values["功能"]
        level_code = values["级别"]
        indicator_name = values["指标"]
        dimension_name = values["维度"]
        weight_raw = values["占比"]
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
            "scenario_code": scenario_code, "name": function_name, "description": "",
            "sort_order": len(functions), "indicators": []
        })
        indicator = next((item for item in function["indicators"]
                          if item["level_code"] == level_code and item["name"] == indicator_name), None)
        if indicator is None:
            indicator = {
                "level_code": level_code, "name": indicator_name, "description": "",
                "sort_order": len(function["indicators"]), "dimensions": []
            }
            function["indicators"].append(indicator)

        if any(d["name"] == dimension_name for d in indicator["dimensions"]):
            row_errors.append(f"工作表「{ws.title}」第 {row_num} 行：评分指标「{indicator_name}」下评分维度「{dimension_name}」重复")
            continue
        indicator["dimensions"].append({
            "name": dimension_name, "description": "", "weight_percent": weight,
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
        # Recognize the legacy one-sheet format by its complete header, even
        # when an older workbook used a product-specific sheet title.
        candidates = []
        for candidate in workbook.worksheets:
            if candidate.title == "填写说明" or candidate.title in SCENARIOS:
                continue
            try:
                _find_header(candidate)
                candidates.append(candidate)
            except RatingExcelError:
                pass
        has_scenario_sheet = any(ws.title in SCENARIOS for ws in workbook.worksheets)
        if has_scenario_sheet and candidates:
            raise RatingExcelError("工作簿不能同时包含场景工作表和未命名场景的旧评分工作表，请保留一种结构")
        if not has_scenario_sheet and len(candidates) > 1:
            raise RatingExcelError("旧版 Excel 只能包含一个评分数据工作表；如需多场景，请使用五个标准场景工作表")
        legacy_candidate = candidates[0] if candidates else None

        # New workbooks: each scenario has its own sheet. The old single-sheet
        # layout remains importable and is deliberately marked unclassified.
        for ws in workbook.worksheets:
            if ws.title == "填写说明":
                continue
            if ws.title in SCENARIOS:
                scenario_code = SCENARIOS[ws.title]
            elif ws.title == LEGACY_SHEET_NAME or ws is legacy_candidate:
                scenario_code = UNCLASSIFIED_SCENARIO
            else:
                continue

            try:
                header_row, columns = _find_header(ws)
            except RatingExcelError:
                # Empty scenario sheets are valid; a non-empty sheet with no
                # header is not, because it is likely a misplaced data sheet.
                if any(_text(cell.value) for row in ws.iter_rows() for cell in row):
                    raise RatingExcelError(f"工作表「{ws.title}」未找到完整评分表头")
                continue
            processed_sheets.append(ws.title)
            sheet_rows = _parse_sheet(ws, scenario_code, header_row, columns, functions, row_errors)
            source_rows += sheet_rows
            scenario_source_rows[scenario_code] = scenario_source_rows.get(scenario_code, 0) + sheet_rows
    finally:
        workbook.close()

    if row_errors:
        raise RatingExcelError("Excel 内容校验失败：\n" + "\n".join(row_errors[:30]))
    if not source_rows:
        raise RatingExcelError("没有识别到有效评分维度，请检查五个场景工作表是否填写了评分数据")

    function_rows = list(functions.values())
    content = {"functions": function_rows}
    weight_errors = []
    for function in function_rows:
        for indicator in function["indicators"]:
            total = sum(d["weight_percent"] for d in indicator["dimensions"])
            if total != 100:
                scene = SCENARIO_LABELS.get(function["scenario_code"], "未分类")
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
    legacy_functions = [f for f in function_rows if f["scenario_code"] == UNCLASSIFIED_SCENARIO]
    if legacy_functions:
        scenario_summary.append({
            "scenario_code": UNCLASSIFIED_SCENARIO, "scenario_name": "未分类",
            "function_count": len(legacy_functions),
            "indicator_count": sum(len(f["indicators"]) for f in legacy_functions),
            "dimension_count": sum(len(i["dimensions"]) for f in legacy_functions for i in f["indicators"]),
        })

    return {
        "sheet_name": processed_sheets[0] if len(processed_sheets) == 1 else "",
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
