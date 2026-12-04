"""Deterministic UI-tree result capture shared by device execution modes.

This first adapter intentionally captures only accessibility-tree-backed data.
Visual/OCR and file adapters can be added without changing the normalized result
contract.
"""
from __future__ import annotations

import asyncio
import base64
from collections import Counter
from datetime import datetime
from typing import Any, Dict, Iterable, List


def _children(node: Any) -> list:
    if not isinstance(node, dict):
        return []
    value = node.get("children")
    return value if isinstance(value, list) else []


def _node_text(node: Dict[str, Any]) -> str:
    return str(node.get("text") or node.get("contentDescription") or "").strip()


def _walk(node: Any, path: tuple = ()) -> Iterable[tuple[Dict[str, Any], tuple]]:
    if isinstance(node, list):
        for index, child in enumerate(node):
            yield from _walk(child, path + (str(index),))
        return
    if not isinstance(node, dict):
        return
    label = _node_text(node)
    current = path + ((label[:80] or str(node.get("resourceId") or node.get("className") or "node")),)
    yield node, current
    for child in _children(node):
        yield from _walk(child, current)


def _matches(node: Dict[str, Any], selector: str) -> bool:
    selector = (selector or "").strip()
    if not selector:
        return False
    key, sep, value = selector.partition(":")
    if not sep:
        key, value = "text", selector
    aliases = {
        "text": ("text", "contentDescription"),
        "content_description": ("contentDescription", "content_description"),
        "resource_id": ("resourceId", "resource_id"),
        "class": ("className", "class_name"),
    }
    fields = aliases.get(key.strip().lower(), (key.strip(),))
    return any(value.strip() in str(node.get(field) or "") for field in fields)


def _extract_fields(raw_tree: Any, fields: list[dict]) -> dict:
    output: dict[str, Any] = {}

    def visit(node: Any, parent: dict | None = None):
        if isinstance(node, list):
            for child in node:
                visit(child, parent)
            return
        if not isinstance(node, dict):
            return
        yield_node = node
        for field in fields:
            key = str(field.get("key") or "").strip()
            selector = str(field.get("selector") or "").strip()
            if not key or not selector or node.get("isVisibleToUser", True) is False:
                continue
            if not _matches(yield_node, selector):
                continue
            values = output.setdefault(key, [])
            # A label such as "原文" often has its value in a sibling TextView
            # inside the same row/container. Prefer child text, then sibling text.
            candidates = [_node_text(child) for child in _children(node)]
            if not any(candidates) and parent is not None:
                candidates = [
                    _node_text(child) for child in _children(parent)
                    if child is not node and not _matches(child, selector)
                ]
            candidates = [value for value in candidates if value]
            if not candidates:
                direct = _node_text(node)
                # Do not mistake a standalone label for its value.
                if direct and not _matches({"text": direct}, selector):
                    candidates = [direct]
            values.extend(candidates)
        for child in _children(node):
            visit(child, node)

    visit(raw_tree)
    for field in fields:
        key = str(field.get("key") or "").strip()
        if not key:
            continue
        values = output.get(key) or []
        if values:
            output[key] = values[0] if len(values) == 1 else values
        else:
            output.pop(key, None)
            if field.get("required", True):
                raise ValueError(f"UI Tree 未找到必需采集字段：{field.get('label') or key}（{field.get('selector') or ''}）")
    return output


def _translation_records(extracted: dict) -> list[dict]:
    original = extracted.get("original_text")
    translated = extracted.get("translated_text")
    originals = original if isinstance(original, list) else [original]
    translations = translated if isinstance(translated, list) else [translated]
    originals = [str(value).strip() for value in originals if value]
    translations = [str(value).strip() for value in translations if value]
    if not originals or not translations:
        raise ValueError("未能同时提取到翻译原文和译文")
    if len(originals) != len(translations):
        raise ValueError(
            f"翻译记录原文与译文数量不一致：原文 {len(originals)} 条，译文 {len(translations)} 条；"
            "为避免错配，本次不自动生成记录"
        )
    return [
        {"original_text": source, "translated_text": target}
        for source, target in zip(originals, translations)
    ]


async def _navigate(device, steps: list[dict], emit=None) -> None:
    for index, step in enumerate(steps):
        if not isinstance(step, dict):
            raise ValueError(f"结果采集导航步骤 {index + 1} 格式无效")
        action = str(step.get("action") or "").strip().lower()
        if action in {"wait", "delay"}:
            await asyncio.sleep(max(0, min(float(step.get("duration_ms", 500)) / 1000, 30)))
        elif action in {"back", "home"}:
            await device.press_key(action)
        elif action == "tap_text":
            await device.tap_element_by_text(str(step.get("text") or ""))
        elif action == "tap_resource_id":
            await device.tap_element_by_id(str(step.get("resource_id") or step.get("resourceId") or ""))
        elif action == "scroll":
            await device.scroll(str(step.get("direction") or "down"), str(step.get("distance") or "medium"))
        else:
            raise ValueError(f"不支持的结果采集导航动作：{action or '(empty)'}")
        if emit:
            await emit(f"结果采集导航 {index + 1}/{len(steps)}：{action}")


async def capture_business_result(device, config: dict, baseline: dict | None = None, emit=None) -> dict:
    """Navigate (if configured), capture UI tree and normalize configured fields."""
    if not isinstance(config, dict) or not config.get("enabled"):
        return {"status": "not_configured"}
    if config.get("source", "ui_tree") != "ui_tree":
        raise ValueError("当前自动采集器第一版仅支持 UI Tree；视觉、文件和人工采集暂未接入")
    strategy = config.get("strategy", "current_screen")
    if strategy == "navigate_then_capture":
        await _navigate(device, config.get("navigation_steps") or [], emit)
    elif strategy not in {"current_screen", "manual"}:
        raise ValueError(f"不支持的结果采集策略：{strategy}")

    wait_ms = max(0, min(int(config.get("completion_wait_ms", 1500)), 60000))
    if wait_ms:
        await asyncio.sleep(wait_ms)
    checks = max(1, min(int(config.get("stability_checks", 2)), 10))
    previous = None
    snapshot = None
    for _ in range(checks):
        snapshot = await device.get_ui_snapshot()
        signature = snapshot.get("formatted_text", "")
        if previous is not None and signature == previous:
            break
        previous = signature
        await asyncio.sleep(0.35)
    if snapshot is None:
        raise RuntimeError("未能获取设备 UI Tree")

    fields = [item if isinstance(item, dict) else {} for item in (config.get("fields") or [])]
    raw_state = snapshot.get("raw") or {}
    ui_tree = raw_state.get("a11y_tree", raw_state) if isinstance(raw_state, dict) else raw_state
    extracted = _extract_fields(ui_tree, fields)
    kind = config.get("result_kind", "text")
    if kind == "translation_records":
        records = _translation_records(extracted)
        identity = config.get("record_identity", "new_since_baseline")
        if identity == "latest":
            records = records[-1:]
        elif identity == "content_match":
            input_content = str(config.get("input_content") or "").strip()
            if not input_content:
                raise ValueError("content_match 需要配置本次任务的 input_content")
            records = [
                item for item in records
                if input_content in item["original_text"]
            ]
        elif identity == "new_since_baseline":
            if not baseline:
                raise ValueError("缺少执行前基线，无法安全地区分历史翻译记录和本次新增记录")
            baseline_state = baseline.get("raw") or {}
            # Portal state uses "phone_state" (not "phone"); require complete
            # identity data so missing metadata can never make two pages appear equal.
            baseline_phone = baseline_state.get("phone_state") or {}
            current_phone = raw_state.get("phone_state") or {}
            baseline_package = str(baseline_phone.get("packageName") or "").strip()
            current_package = str(current_phone.get("packageName") or "").strip()
            baseline_activity = str(baseline_phone.get("activityName") or "").strip()
            current_activity = str(current_phone.get("activityName") or "").strip()
            same_page = bool(
                baseline_package and current_package
                and baseline_activity and current_activity
                and baseline_package == current_package
                and baseline_activity == current_activity
            )
            if not same_page:
                raise ValueError(
                    "执行前基线页面与结果采集页面不同，无法可靠识别新增翻译记录；"
                    "请配置 content_match 或 latest，或让执行前基线采集到同一结果页面"
                )
            baseline_tree = (
                baseline_state.get("a11y_tree", baseline_state)
                if isinstance(baseline_state, dict) else baseline_state
            )
            try:
                baseline_fields = _extract_fields(baseline_tree, fields)
                baseline_records = _translation_records(baseline_fields)
            except ValueError:
                # No matching records on the baseline page means the history
                # was empty before execution.
                baseline_records = []
            baseline_counts = Counter(
                (item["original_text"], item["translated_text"]) for item in baseline_records
            )
            remaining = []
            for item in records:
                key = (item["original_text"], item["translated_text"])
                if baseline_counts[key]:
                    baseline_counts[key] -= 1
                else:
                    remaining.append(item)
            records = remaining
        elif identity == "manual":
            raise ValueError("record_identity=manual 需要人工提供结果，当前自动 UI Tree 采集器不支持")
        if not records:
            raise ValueError("未发现符合本次任务身份条件的翻译记录；未将历史记录作为本次业务结果")
        actual_output = {
            "type": "structured",
            "schema": "translation_records",
            "records": records,
        }
    else:
        actual_output = {"type": kind, "data": extracted}
    screenshot = await device.screenshot()
    evidence = {
        "type": "ui_tree",
        "captured_at": datetime.utcnow().isoformat(),
        "snapshot": snapshot.get("raw"),
        "formatted_text": snapshot.get("formatted_text", ""),
    }
    return {
        "status": "captured",
        "actual_output": actual_output,
        "source": "ui_tree",
        "captured_at": datetime.utcnow().isoformat(),
        "screenshot_b64": base64.b64encode(screenshot).decode("ascii"),
        "evidence": [evidence],
        "capture_metadata": {
            "strategy": strategy,
            "result_kind": kind,
            "target_description": config.get("target_description", ""),
            "app_package": (raw_state.get("phone_state") or {}).get("packageName", "") if isinstance(raw_state, dict) else "",
            "activity": (raw_state.get("phone_state") or {}).get("activityName", "") if isinstance(raw_state, dict) else "",
            "baseline_available": baseline is not None,
            "baseline_snapshot": baseline,
            "stability_checks": checks,
            "extracted_field_keys": sorted(extracted.keys()),
        },
    }


async def capture_baseline(device) -> dict:
    """Capture a lightweight pre-task UI baseline for later record comparison."""
    snapshot = await device.get_ui_snapshot()
    return {
        "formatted_text": snapshot.get("formatted_text", ""),
        "raw": snapshot.get("raw"),
        "captured_at": datetime.utcnow().isoformat(),
    }
