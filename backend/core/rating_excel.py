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
HEADERS = ["功能", "智能等级", "评分指标", "评分维度", "权重", "评分规则"]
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
            if label in HEADERS:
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
    current = {"功能": "", "智能等级": "", "评分指标": ""}
    source_rows = 0

    for row_num in range(header_row + 1, ws.max_row + 1):
        values = {key: _text(ws.cell(row_num, col).value) for key, col in columns.items()}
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
