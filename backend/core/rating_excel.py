"""Parse the existing Excel rating-sheet layout into normalized rule data.

Expected columns: 序号 / 功能 / 级别 / 指标 / 维度 / 占比 / 评分规则.
Merged cells are expanded before rows are interpreted. Subtotal rows are ignored.
"""
from __future__ import annotations

import re
from collections import OrderedDict
from io import BytesIO
from typing import Any

from openpyxl import load_workbook

HEADER_ALIASES = {
    "功能": {"功能", "业务功能"},
    "级别": {"级别", "等级"},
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
    raise RatingExcelError("未找到完整表头，需要包含：功能、级别、指标、维度、占比、评分规则")


def _parse_weight(value: str, row_num: int) -> int:
    raw = value.strip().replace("％", "%")
    if raw.endswith("%"):
        number = float(raw[:-1].strip())
    else:
        number = float(raw)
        if 0 < number <= 1:
            number *= 100
    rounded = round(number)
    if abs(number - rounded) > 1e-6 or rounded < 0 or rounded > 100:
        raise RatingExcelError(f"第 {row_num} 行：维度占比必须是 0% 到 100% 的整数百分比")
    return int(rounded)


def _parse_grade_rules(raw: str, row_num: int) -> tuple[float, float, list[dict]]:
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
            raise RatingExcelError(f"第 {row_num} 行：评分规则中等级 {code} 重复")
        if lower > upper:
            raise RatingExcelError(f"第 {row_num} 行：等级 {code} 的分数区间上下限颠倒")
        if not criteria:
            raise RatingExcelError(f"第 {row_num} 行：等级 {code} 缺少评分描述")
        parsed[code] = {"code": code, "min_score": lower, "max_score": upper, "criteria": criteria}

    required = {"S", "A", "B", "C", "D"}
    missing = required - set(parsed)
    if missing:
        raise RatingExcelError(
            f"第 {row_num} 行：评分规则缺少等级 {', '.join(sorted(missing))}；"
            "每个维度都必须有 S/A/B/C/D 五档规则"
        )

    ordered = [parsed[code] for code in ("D", "C", "B", "A", "S")]
    for previous, current in zip(ordered, ordered[1:]):
        if previous["min_score"] >= current["min_score"]:
            raise RatingExcelError(f"第 {row_num} 行：等级最低分必须按 D、C、B、A、S 严格递增")
        if previous["max_score"] + 1 < current["min_score"]:
            raise RatingExcelError(f"第 {row_num} 行：等级 {previous['code']} 与 {current['code']} 之间存在分数空档")
        if previous["max_score"] >= current["min_score"]:
            raise RatingExcelError(f"第 {row_num} 行：等级 {previous['code']} 与 {current['code']} 的分数区间重叠")

    score_min = min(item["min_score"] for item in ordered)
    score_max = max(item["max_score"] for item in ordered)
    return score_min, score_max, [
        {"code": item["code"], "min_score": item["min_score"], "criteria": item["criteria"],
         "sort_order": index}
        for index, item in enumerate(ordered)
    ]


def parse_rating_workbook(data: bytes) -> dict:
    try:
        workbook = load_workbook(BytesIO(data), data_only=True, read_only=False)
    except Exception as exc:
        raise RatingExcelError(f"无法读取 Excel 文件：{exc}") from exc

    selected = None
    header_row = None
    columns = None
    for ws in workbook.worksheets:
        try:
            header_row, columns = _find_header(ws)
            selected = ws
            break
        except RatingExcelError:
            continue
    if selected is None:
        raise RatingExcelError("工作簿中没有找到包含完整评分字段的工作表")

    ws = selected
    _expand_merged_cells(ws)
    functions: OrderedDict[str, dict] = OrderedDict()
    current = {"功能": "", "级别": "", "指标": ""}
    source_rows = 0
    skipped_subtotals = 0
    row_errors: list[str] = []

    for row_num in range(header_row + 1, ws.max_row + 1):
        values = {key: _text(ws.cell(row_num, col).value) for key, col in columns.items()}
        raw_cells = [values[key] for key in columns]
        if not any(raw_cells):
            continue
        combined = " ".join(raw_cells)
        if "小计" in combined or "合计" in combined or combined.strip() in {"总计", "汇总"}:
            skipped_subtotals += 1
            current = {"功能": "", "级别": "", "指标": ""}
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
            row_errors.append(f"第 {row_num} 行：功能、级别、指标、维度、占比或评分规则字段不完整")
            continue

        try:
            weight = _parse_weight(weight_raw, row_num)
            score_min, score_max, grades = _parse_grade_rules(rule_raw, row_num)
        except (ValueError, TypeError) as exc:
            row_errors.append(str(exc))
            continue

        function = functions.setdefault(function_name, {
            "name": function_name, "description": "", "sort_order": len(functions), "indicators": []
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
            row_errors.append(f"第 {row_num} 行：指标「{indicator_name}」下维度「{dimension_name}」重复")
            continue
        indicator["dimensions"].append({
            "name": dimension_name, "description": "", "weight_percent": weight,
            "score_min": score_min, "score_max": score_max,
            "sort_order": len(indicator["dimensions"]), "grades": grades,
        })
        source_rows += 1

    workbook.close()
    if row_errors:
        raise RatingExcelError("Excel 内容校验失败：\n" + "\n".join(row_errors[:30]))
    if not source_rows:
        raise RatingExcelError("没有识别到有效评分维度，请检查工作表内容")

    content = {"functions": list(functions.values())}
    weight_errors = []
    for function in content["functions"]:
        for indicator in function["indicators"]:
            total = sum(d["weight_percent"] for d in indicator["dimensions"])
            if total != 100:
                weight_errors.append(
                    f"「{function['name']} / {indicator['level_code']} / {indicator['name']}」"
                    f"维度权重合计 {total}%，应为 100%"
                )
    return {
        "sheet_name": ws.title,
        "source_rows": source_rows,
        "skipped_subtotal_rows": skipped_subtotals,
        "function_count": len(content["functions"]),
        "indicator_count": sum(len(f["indicators"]) for f in content["functions"]),
        "dimension_count": source_rows,
        "weight_errors": weight_errors,
        "content": content,
    }
