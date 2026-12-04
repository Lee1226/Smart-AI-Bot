"""Execute versioned plans through one device-owned dispatcher.

The scheduler owns the device for the whole run. This module only selects the
step strategy (deterministic / AI / hybrid / system) and always uses the
existing WebSocketDevice adapter for physical actions.
"""
from __future__ import annotations

import asyncio
import base64
import json
import logging
from datetime import datetime
from typing import Any, Dict, Optional

from sqlalchemy import select, update

from agent.ws_device import WebSocketDevice
from agent.verifier import LLMVerifier
from core.run_recorder import RunRecorder
from core.lifecycle_actions import run_lifecycle_actions
from core.settings_store import (
    load_settings,
    resolve_language,
)
from core.test_agent import TestCaseAgent
from core.test_parser import TestCaseData
from db.database import AsyncSessionLocal
from db.models import ExecutionPlan, TestResult, TestRun, TestStepLog

logger = logging.getLogger(__name__)


def build_replay_step(step: Dict[str, Any]) -> Dict[str, Any]:
    """Translate a versioned plan step to the existing device replay contract."""
    action = str(step.get("action") or "").strip().lower()
    args = step.get("args") if isinstance(step.get("args"), dict) else {}
    locator = step.get("locator") if isinstance(step.get("locator"), dict) else {}
    fallback = step.get("fallback") if isinstance(step.get("fallback"), dict) else {}
    coords = fallback.get("coordinates") if isinstance(fallback.get("coordinates"), dict) else {}

    raw: Dict[str, Any] = {"kind": action}
    raw.update(args)
    if action in {"tap", "tap_element"}:
        raw["force_coordinate"] = bool(step.get("force_coordinate", False))
    if locator.get("resource_id") or locator.get("resourceId"):
        raw["resourceId"] = locator.get("resource_id") or locator.get("resourceId")
    if locator.get("text"):
        raw["text"] = locator["text"]
    if locator.get("class_name") or locator.get("className"):
        raw["className"] = locator.get("class_name") or locator.get("className")
    if locator.get("content_description") or locator.get("contentDescription"):
        raw["contentDescription"] = locator.get("content_description") or locator.get("contentDescription")

    if action == "start_app":
        raw["package"] = args.get("package_name") or args.get("package") or ""
        raw["activity"] = args.get("activity") or ""
    if action in {"tap", "tap_element"}:
        if coords:
            raw["x"], raw["y"] = coords.get("x"), coords.get("y")
            if fallback.get("coordinate_space"):
                raw["coordinate_space"] = fallback["coordinate_space"]
        elif args.get("x") is not None and args.get("y") is not None:
            raw["x"], raw["y"] = args["x"], args["y"]
            raw["coordinate_space"] = args.get("coordinate_space") or "device_px"
        if action == "tap_element" and step.get("force_coordinate"):
            # Legacy element taps can opt into the same direct-coordinate path.
            raw["kind"] = "tap"
    if action == "swipe":
        for key in ("x1", "y1", "x2", "y2", "duration_ms"):
            if key in coords and key not in raw:
                raw[key] = coords[key]
        if fallback.get("coordinate_space"):
            raw["coordinate_space"] = fallback["coordinate_space"]
    if action == "tap_element":
        raw["index"] = args.get("index", 0)
    return raw


async def verify_plan_condition(device: WebSocketDevice, condition: Optional[Dict[str, Any]]) -> Optional[bool]:
    """Evaluate supported low-cost verification conditions; None means unspecified."""
    if not condition:
        return None
    kind = str(condition.get("type") or "").strip().lower()
    if kind in {"element_visible", "element_exists", "text_visible", "text_present"}:
        expected = str(condition.get("target") or condition.get("text") or condition.get("value") or "").strip()
        if not expected:
            raise ValueError("verification target is required")
        _, elements = await device.get_ui_state()
        key = str(condition.get("field") or "text")
        aliases = {
            "resource_id": ("resourceId", "resource_id"),
            "content_description": ("contentDescription", "content_description"),
            "text": ("text",),
        }
        fields = aliases.get(key, (key,))
        return any(
            bool(el.get("visible", True))
            and any(expected in str(el.get(field) or "") for field in fields)
            for el in elements
        )
    if kind == "package_foreground":
        expected = str(condition.get("package") or condition.get("target") or "").strip()
        if not expected:
            raise ValueError("verification package is required")
        return await device.current_package() == expected
    raise ValueError(f"Unsupported verification type: {kind or '(empty)'}")


async def _execute_deterministic(device: WebSocketDevice, step: Dict[str, Any], emit) -> str:
    action = str(step.get("action") or "").strip().lower()
    if action == "wait":
        args = step.get("args") if isinstance(step.get("args"), dict) else {}
        duration = (step.get("wait_condition") or {}).get("duration_ms", args.get("duration_ms", 1000))
        seconds = max(0, min(float(duration) / 1000, 60))
        await asyncio.sleep(seconds)
        return f"waited {seconds:.2f}s"
    raw = build_replay_step(step)
    if action == "start_app":
        result = await device.start_app(raw.get("package", ""), raw.get("activity", ""))
        if str(result).startswith("ERROR:"):
            raise RuntimeError(result)
        return result
    if action == "tap" and raw.get("contentDescription") and not raw.get("force_coordinate"):
        _, elements = await device.get_ui_state()
        expected = str(raw["contentDescription"])
        match = next((el for el in elements if expected in str(el.get("contentDescription") or el.get("content_description") or "")), None)
        if match:
            return await device.tap_element(match["index"])
        if raw.get("x") is None:
            raise ValueError(f"no visible element matches contentDescription '{expected}'")
    if action == "tap" and raw.get("x") is None and not any(raw.get(k) for k in ("resourceId", "text", "className")):
        raise ValueError("tap requires a locator or recorded coordinates")
    if action == "swipe" and not all(raw.get(k) is not None for k in ("x1", "y1", "x2", "y2")):
        raise ValueError("swipe requires x1/y1/x2/y2 coordinates")
    if action in {"tap_element", "input_text"} and not (action == "tap_element" and raw.get("force_coordinate")):
        # Refresh the accessibility cache and keyboard focus state before using
        # an index or attempting text input.
        await device.get_ui_state()
    from core.test_runner import _replay_step
    result = await _replay_step(device, raw, emit)
    if action == "tap" and result == "tap (no target)":
        raise RuntimeError("点击目标未解析，未执行任何触摸操作")
    return result


async def _execute_ai(
    device: WebSocketDevice,
    step: Dict[str, Any],
    provider: str,
    model: str,
    api_key: str,
    api_base: str,
    fallbacks: list,
    language: str,
    max_steps: int,
    emit,
    login_context=None,
    target_package: str = "",
    exploration_knowledge: Optional[list] = None,
    api_extra_kwargs: Optional[dict] = None,
    verifier_provider: str = "",
    verifier_model: str = "",
    verifier_api_key: str = "",
    verifier_api_base: str = "",
    verifier_fallbacks: Optional[list] = None,
    verifier_extra_kwargs: Optional[dict] = None,
):
    intent = step.get("intent") if isinstance(step.get("intent"), dict) else {}
    description = str(intent.get("description") or "").strip()
    expected = str(intent.get("expected_result") or "").strip()
    if not description or not expected or intent.get("status") != "confirmed":
        raise ValueError("AI 执行步骤必须先填写并确认操作意图和预期结果")
    locator = step.get("locator") if isinstance(step.get("locator"), dict) else {}
    fallback = step.get("fallback") if isinstance(step.get("fallback"), dict) else {}
    args = step.get("args") if isinstance(step.get("args"), dict) else {}
    context = (
        f"执行计划步骤 {step.get('sequence', '?')}：{description}\n"
        f"动作类型：{step.get('action', '')}\n"
        f"动作参数：{json.dumps(args, ensure_ascii=False)}\n"
        f"本步骤预期结果：{expected}\n"
        "只完成当前这一个逻辑步骤，不要擅自执行后续测试步骤；达到预期结果后立即停止。\n"
        "以下定位信息仅是历史线索，不保证当前仍然有效；必须先观察当前页面并重新判断，不可盲目点击旧坐标。\n"
        f"历史定位线索：{json.dumps(locator, ensure_ascii=False)}\n"
        f"备用坐标线索：{json.dumps(fallback, ensure_ascii=False)}"
    )
    agent = TestCaseAgent(
        device=device,
        provider=provider,
        model=model,
        api_key=api_key,
        api_base=api_base,
        api_extra_kwargs=api_extra_kwargs or {},
        max_steps=max(1, min(int(max_steps), 20)),
        step_delay=0.4,
        log_callback=emit,
        verifier_provider=verifier_provider,
        verifier_model=verifier_model,
        verifier_api_key=verifier_api_key,
        verifier_api_base=verifier_api_base,
        verifier_extra_kwargs=verifier_extra_kwargs or {},
        fallbacks=fallbacks,
        verifier_fallbacks=verifier_fallbacks,
        allow_subagents=False,
        language=language,
        login_context=login_context,
        target_package=target_package,
        exploration_knowledge=exploration_knowledge,
    )
    return await agent.run(TestCaseData(path=context, expected=expected))


async def execute_execution_plan_run(
    run_id: str,
    plan_id: str,
    state,
    max_steps: int = 8,
) -> None:
    """Run one saved plan version as a normal TestRun/TestResult."""
    async def emit(message: str) -> None:
        message = state.redact(message)
        logger.info("[plan:%s] %s", run_id, message)
        await state.emit(message)

    recorder = RunRecorder(run_id)
    validation_passed = False
    lifecycle_device = None
    lifecycle_post_actions = []
    lifecycle_result_id = None
    capture_persist_values = {}
    try:
        async with AsyncSessionLocal() as db:
            run = await db.get(TestRun, run_id)
            plan = await db.get(ExecutionPlan, plan_id)
            if not run:
                raise RuntimeError("测试运行记录不存在")
            try:
                snapshot = json.loads(run.execution_plan_snapshot_json or "{}")
            except (TypeError, json.JSONDecodeError):
                snapshot = {}
            if not isinstance(snapshot, dict) or not snapshot:
                if not plan or plan.suite_id != run.suite_id or plan.test_case_id != run.test_case_id:
                    raise RuntimeError("执行计划或测试运行记录不存在")
                snapshot = {
                    "id": plan.id, "suite_id": plan.suite_id,
                    "test_case_id": plan.test_case_id, "version": plan.version,
                    "app_package": plan.app_package or "",
                    "metadata": json.loads(plan.metadata_json or "{}"),
                    "steps": json.loads(plan.steps_json or "[]"),
                }
            if snapshot.get("suite_id") != run.suite_id:
                raise RuntimeError("执行计划与测试运行所属套件不一致")
            if snapshot.get("test_case_id") != run.test_case_id:
                raise RuntimeError("执行计划与测试运行所属测试用例不一致")
            result = (await db.execute(select(TestResult).where(
                TestResult.run_id == run_id
            ))).scalars().first()
            if not result:
                raise RuntimeError("执行计划运行结果记录不存在")
            lifecycle_result_id = result.id
            steps = snapshot.get("steps") if isinstance(snapshot.get("steps"), list) else []
            plan_metadata = snapshot.get("metadata") if isinstance(snapshot.get("metadata"), dict) else {}
            # The execution flow is the sole source of its final expected result.
            expected = str(plan_metadata.get("expected") or "")
            plan_version = snapshot.get("version") or 1
            plan_app_package = str(snapshot.get("app_package") or "")
            lifecycle_post_actions = plan_metadata.get("post_actions", [])
            lifecycle_pre_actions = plan_metadata.get("pre_actions", [])
            device_id, provider, model, model_id, account_id = run.device_id, run.provider, run.model, run.model_id, run.account_id

        if not steps:
            raise RuntimeError("执行计划没有步骤")
        device = WebSocketDevice(device_id)
        lifecycle_device = device
        if not device.is_connected():
            raise RuntimeError(f"设备 {device_id} 未连接")

        settings = await load_settings(account_id)
        from core.model_resolver import resolve_model_config
        async with AsyncSessionLocal() as model_db:
            model_config = await resolve_model_config(model_db, account_id, model_id)
        provider = model_config["provider"]
        model = model_config["model"]
        api_key = model_config["api_key"]
        api_base = model_config["api_base"]
        api_extra_kwargs = model_config.get("provider_kwargs", {})
        from core.test_runner import _resolve_verifier_model
        v_provider, v_model, v_key, v_base, verifier_extra_kwargs = await _resolve_verifier_model(account_id, settings, model_config)
        # Match TestCaseAgent: an unset verifier inherits the exact selected run model.
        # A dedicated verifier_model_id is resolved from the model repository above.
        v_provider = v_provider or provider
        v_model = v_model or model
        if not v_key and v_provider == provider:
            v_key = api_key
        if not v_base and v_provider == provider:
            v_base = api_base
        if not verifier_extra_kwargs and v_provider == provider and v_model == model:
            verifier_extra_kwargs = api_extra_kwargs
        from core.test_runner import _resolve_run_fallbacks
        fallbacks, verifier_fallbacks = await _resolve_run_fallbacks(account_id, model_config, settings)
        language = resolve_language(settings)
        if not api_key and (provider or "").lower() not in {"ollama", "bedrock"}:
            if not fallbacks:
                raise RuntimeError("当前执行模型未配置 API Key，请检查模型仓库中的连接凭据")
            await emit("⚠ 主模型未配置 API Key，将尝试已配置的备用模型")
        if not v_key and (v_provider or "").lower() not in {"ollama", "bedrock"}:
            if not verifier_fallbacks:
                raise RuntimeError("当前 Verifier 模型未配置 API Key，请检查模型仓库中的连接凭据")
            await emit("⚠ Verifier 主模型未配置 API Key，将尝试其备用模型")
        from core.test_accounts import context_for_run
        login_context = await context_for_run(run_id)
        if login_context:
            state.redact = login_context.redact

        from core.test_runner import _suite_app_package
        target_package = plan_app_package or await _suite_app_package(run.suite_id, device.platform)
        async with AsyncSessionLocal() as knowledge_db:
            from db.exploration_models import ExploreKnowledge
            knowledge_rows = (await knowledge_db.execute(select(ExploreKnowledge).where(
                ExploreKnowledge.account_id == account_id,
                ExploreKnowledge.status == "confirmed",
                ExploreKnowledge.platform.in_([device.platform, ""]),
                ExploreKnowledge.app_package.in_([target_package, ""]),
            ).order_by(ExploreKnowledge.updated_at.desc()).limit(8))).scalars().all()
            confirmed_knowledge = [{
                "title": item.title, "description": item.description, "risk_level": item.risk_level,
                "recognition_rules": json.loads(item.recognition_rules_json or "{}"),
                "handling_rules": json.loads(item.handling_rules_json or "{}"),
            } for item in knowledge_rows]
        logger.info(
            "[plan:%s] verifier model resolved: %s/%s",
            run_id, v_provider, v_model,
        )
        verifier = LLMVerifier(
            v_provider, v_model, v_key, v_base,
            fallbacks=verifier_fallbacks, language=language,
            provider_kwargs=verifier_extra_kwargs,
        )

        async with AsyncSessionLocal() as db:
            await db.execute(update(TestRun).where(TestRun.id == run_id).values(status="running"))
            await db.execute(update(TestResult).where(TestResult.id == result.id).values(
                status="running", started_at=datetime.utcnow()
            ))
            await db.commit()

        await emit(f"执行流程 v{plan_version}：{len(steps)} 步 · 设备={device_id}")
        if await recorder.start(device_id):
            await emit("音视频录制已启动 (Scrcpy)")

        await run_lifecycle_actions(device, lifecycle_pre_actions, "执行前处理", emit)
        action_history = []
        last_audio_transcript = ""
        last_audio_expected = ""
        step_count = 0
        total_tokens = 0
        final_status = "pass"
        final_reason = ""
        final_screenshot = ""
        all_steps_verified = True

        for index, step in enumerate(steps):
            if not isinstance(step, dict):
                raise ValueError(f"步骤 {index + 1} 格式无效")
            executor = str(step.get("executor") or "").lower()
            action = str(step.get("action") or "").lower()
            from core.execution_plan import SUPPORTED_ACTIONS
            if action not in SUPPORTED_ACTIONS and action != "wait":
                raise ValueError(f"步骤 {index + 1} 动作类型不受支持：{action}")
            if executor not in {"deterministic", "ai", "hybrid", "system"}:
                raise ValueError(f"步骤 {index + 1} 执行方式无效：{executor}")
            if executor == "system" and action not in {"start_app", "global_action", "press_key", "audio_play", "capture_result"}:
                raise ValueError(f"步骤 {index + 1} 不支持系统动作：{action}")
            if executor in {"ai", "hybrid"}:
                intent = step.get("intent") if isinstance(step.get("intent"), dict) else {}
                if intent.get("status") != "confirmed" or not str(intent.get("description") or "").strip() or not str(intent.get("expected_result") or "").strip():
                    raise ValueError(f"步骤 {index + 1} 的 AI 操作意图尚未确认")

            await emit(f"[{index + 1}/{len(steps)}] {action} · {executor}")
            step_started = datetime.utcnow()
            step_result = ""
            step_status = "success"
            step_tokens = 0
            step_verified = False
            try:
                if action == "capture_result":
                    args = step.get("args") if isinstance(step.get("args"), dict) else {}
                    result_kind = str(args.get("result_kind") or "translation_records")
                    input_content = str(args.get("input_content") or last_audio_transcript or "").strip()
                    try:
                        if result_kind == "translation_records":
                            if not input_content:
                                raise ValueError("未找到本次输入内容；请在结果采集步骤填写输入，或在前面的音频语料中提供转写文本")
                            from core.result_capture_executor import capture_business_result
                            capture_data = await capture_business_result(device, {
                                "enabled": True,
                                "strategy": "current_screen",
                                "source": "ui_tree",
                                "result_kind": "translation_records",
                                "fields": [
                                    {"key": "original_text", "label": "原文", "selector": "text:原文", "required": True},
                                    {"key": "translated_text", "label": "译文", "selector": "text:译文", "required": True},
                                ],
                                "record_identity": "content_match",
                                "input_content": input_content,
                                "completion_wait_ms": int(args.get("completion_wait_ms", 1200)),
                                "stability_checks": 2,
                            }, emit=emit)
                            actual_output = capture_data["actual_output"]
                            capture_metadata = {
                                **(capture_data.get("capture_metadata") or {}),
                                "source": capture_data.get("source"),
                                "captured_at": capture_data.get("captured_at"),
                                "evidence": capture_data.get("evidence") or [],
                            }
                            if capture_data.get("screenshot_b64"):
                                final_screenshot = capture_data["screenshot_b64"]
                        elif result_kind == "text":
                            snapshot_data = await device.get_ui_snapshot()
                            actual_output = {
                                "type": "text",
                                "content": str(snapshot_data.get("formatted_text") or "").strip(),
                            }
                            if not actual_output["content"]:
                                raise ValueError("当前页面没有读取到可用文本")
                            shot = await device.screenshot()
                            final_screenshot = base64.b64encode(shot).decode("ascii")
                            capture_metadata = {
                                "source": "ui_snapshot",
                                "captured_at": datetime.utcnow().isoformat(),
                                "evidence": [{"type": "screen_text", "snapshot": snapshot_data.get("raw")}],
                            }
                        else:
                            raise ValueError(f"暂不支持的结果类型：{result_kind}")
                        capture_persist_values = {
                            "actual_output_snapshot_json": json.dumps(actual_output, ensure_ascii=False),
                            "result_capture_status": "captured",
                            "result_capture_error": "",
                            "result_capture_metadata_json": json.dumps(capture_metadata, ensure_ascii=False),
                        }
                        if input_content:
                            capture_persist_values["input_snapshot_json"] = json.dumps({
                                "type": "text", "content": input_content,
                                "source": "audio_corpus_transcript" if last_audio_transcript and input_content == last_audio_transcript else "execution_plan_step",
                            }, ensure_ascii=False)
                        if last_audio_expected:
                            capture_persist_values["expected_output_snapshot_json"] = json.dumps({
                                "type": "text", "content": last_audio_expected,
                                "source": "audio_corpus_expected_result",
                            }, ensure_ascii=False)
                        step_result = "业务结果采集成功，已保存本次任务实际输出"
                        await emit(step_result)
                    except Exception as capture_error:
                        logger.exception("Business result capture failed at step %s for run %s", index + 1, run_id)
                        capture_persist_values = {
                            "result_capture_status": "failed",
                            "result_capture_error": str(capture_error)[:2000],
                            "result_capture_metadata_json": json.dumps({
                                "result_kind": result_kind,
                                "step": index + 1,
                                "captured_at": datetime.utcnow().isoformat(),
                            }, ensure_ascii=False),
                        }
                        step_result = f"结果采集失败（不影响任务执行）：{capture_error}"
                        await emit(step_result)
                    step_verified = True
                elif action == "audio_play":
                    from db.audio_models import AudioCorpus
                    from core.audio_player import play_audio_file
                    turns = step.get("args", {}).get("turns", [])
                    volume = int(step.get("args", {}).get("volume_percent", 80))
                    output_device = step.get("args", {}).get("output_device_index")
                    output_device = int(output_device) if output_device not in (None, "") else None
                    if not isinstance(turns, list) or not turns or len(turns) > 20:
                        raise ValueError("音频播放步骤必须配置 1..20 轮语料")
                    round_summaries = []
                    for round_index, turn in enumerate(turns):
                        corpus_id = str(turn.get("corpus_id") or "").strip()
                        async with AsyncSessionLocal() as audio_db:
                            audio_item = (await audio_db.execute(select(AudioCorpus).where(
                                AudioCorpus.id == corpus_id,
                                AudioCorpus.account_id == account_id,
                            ))).scalar_one_or_none()
                            if audio_item is None:
                                raise ValueError(f"第 {round_index + 1} 轮音频语料不存在或无权访问")
                            audio_path = audio_item.storage_path
                            audio_name = audio_item.name
                            audio_transcript = audio_item.transcript or ""
                            if audio_transcript:
                                last_audio_transcript = audio_transcript
                            audio_expected = audio_item.expected_result or ""
                            if audio_expected:
                                last_audio_expected = audio_expected
                        await emit(f"  音频第 {round_index + 1}/{len(turns)} 轮：开始播放 {audio_name}")
                        playback = await play_audio_file(audio_path, output_device, volume)
                        wait_ms = max(0, min(int(turn.get("wait_after_ms", 12000)), 120000))
                        await emit(f"  音频播放完成，固定等待 {wait_ms} ms（不代表已检测到回答结束）")
                        if wait_ms:
                            await asyncio.sleep(wait_ms / 1000)
                        round_shot = ""
                        response_text = ""
                        try:
                            round_shot = base64.b64encode(await device.screenshot()).decode("ascii")
                        except Exception as screenshot_error:
                            await emit(f"  本轮截图采集失败：{screenshot_error}")
                        try:
                            _, response_elements = await device.get_ui_state()
                            visible_texts = []
                            for element in response_elements:
                                if element.get("visible", True) is False:
                                    continue
                                value = str(element.get("text") or element.get("contentDescription") or element.get("content_description") or "").strip()
                                if value and value not in visible_texts:
                                    visible_texts.append(value)
                            response_text = "\n".join(visible_texts)[:6000]
                        except Exception as ui_error:
                            await emit(f"  本轮 UI 文本读取失败：{ui_error}")
                        round_result = (
                            f"语料={audio_name}（{corpus_id}）；播放={playback['started_at']}~{playback['finished_at']}；"
                            f"音频时长={playback['duration_seconds']}s；固定等待={wait_ms}ms；预期响应={audio_expected}；"
                            f"手机 UI 文本（UI Tree 尽力采集）={response_text or '未读取到文本'}"
                        )
                        round_summaries.append({
                            "round": round_index + 1, "corpus_id": corpus_id, "name": audio_name,
                            "transcript": audio_transcript, "expected_result": audio_expected,
                            "playback": playback, "wait_after_ms": wait_ms,
                        })
                        async with AsyncSessionLocal() as audio_db:
                            audio_db.add(TestStepLog(
                                result_id=result.id, step=index + 1,
                                thought=audio_transcript or f"音频第 {round_index + 1} 轮",
                                action=f"system:audio_play:round_{round_index + 1}",
                                action_result=round_result, screenshot_b64=round_shot,
                                account_id=account_id,
                            ))
                            await audio_db.commit()
                        await emit(f"  ✓ 第 {round_index + 1} 轮完成；已保存本轮截图证据")
                    step_result = f"音频播放完成，共 {len(round_summaries)} 轮；每轮按固定等待时间采集截图"
                    step_verified = False
                elif executor == "ai":
                    ai_result = await _execute_ai(
                        device, step, provider, model, api_key, api_base,
                        fallbacks, language, max_steps, emit, login_context, target_package,
                        confirmed_knowledge, api_extra_kwargs,
                        v_provider, v_model, v_key, v_base, verifier_fallbacks, verifier_extra_kwargs,
                    )
                    step_tokens = ai_result.total_tokens
                    step_result = ai_result.reason
                    if ai_result.status != "pass":
                        raise RuntimeError(ai_result.reason or "AI 未能完成当前步骤")
                    step_verified = True
                else:
                    try:
                        step_result = await _execute_deterministic(device, step, emit)
                        condition_result = await verify_plan_condition(device, step.get("verification"))
                        if condition_result is False:
                            raise RuntimeError("步骤验证条件未满足")
                        step_verified = condition_result is True
                        if executor == "hybrid" and condition_result is None:
                            raise RuntimeError("混合执行步骤尚未配置可判定的验证条件")
                    except Exception as deterministic_error:
                        if executor != "hybrid":
                            raise
                        await emit(f"  确定性执行未通过，转交 AI 恢复：{deterministic_error}")
                        ai_result = await _execute_ai(
                            device, step, provider, model, api_key, api_base,
                            fallbacks, language, max_steps, emit, login_context, target_package,
                            confirmed_knowledge, api_extra_kwargs,
                            v_provider, v_model, v_key, v_base, verifier_fallbacks, verifier_extra_kwargs,
                        )
                        step_tokens = ai_result.total_tokens
                        step_result = f"AI 恢复：{ai_result.reason}"
                        if ai_result.status != "pass":
                            raise RuntimeError(ai_result.reason or "AI 恢复失败")
                        step_verified = True

                wait_condition = step.get("wait_condition") if isinstance(step.get("wait_condition"), dict) else {}
                if wait_condition.get("type") == "delay" and action != "wait":
                    delay = max(0, min(float(wait_condition.get("duration_ms", 0)) / 1000, 60))
                    if delay:
                        await asyncio.sleep(delay)
                timing = step.get("timing") if isinstance(step.get("timing"), dict) else {}
                gap = max(0, min(float(timing.get("inter_action_gap_ms", 0)) / 1000, 60))
                if gap:
                    await asyncio.sleep(gap)
                step_count += 1
                if not step_verified:
                    all_steps_verified = False
                action_history.append({
                    "step": index + 1, "executor": executor, "action": action,
                    "result": step_result, "intent": (step.get("intent") or {}).get("description", ""),
                })
                total_tokens += step_tokens
                try:
                    shot = await device.screenshot()
                    final_screenshot = base64.b64encode(shot).decode("ascii")
                except Exception:
                    final_screenshot = ""
                async with AsyncSessionLocal() as db:
                    db.add(TestStepLog(
                        result_id=result.id, step=index + 1,
                        thought=str((step.get("intent") or {}).get("description") or ""),
                        action=f"{executor}:{action}", action_result=step_result,
                        screenshot_b64=final_screenshot, total_tokens=step_tokens,
                        account_id=account_id,
                    ))
                    await db.commit()
                await emit(f"  ✓ {step_result}")
            except Exception as exc:
                step_status = "error"
                final_status = "error"
                final_reason = f"步骤 {index + 1} 执行失败：{exc}"
                action_history.append({"step": index + 1, "executor": executor, "action": action, "error": str(exc)})
                await emit(f"  ✗ {final_reason}")
                break

        if final_status == "pass" and expected:
            await emit("所有步骤已执行，正在验证最终预期结果…")
            confirmed, reason, shot_b64, _gap = await verifier.verify(
                device, expected, log=emit, action_history=[
                    f"Step {item.get('step')}: {item.get('executor')} {item.get('action')} → {item.get('result', item.get('error', ''))}"
                    for item in action_history
                ],
            )
            final_status = "pass" if confirmed else "fail"
            final_reason = reason
            if shot_b64:
                final_screenshot = shot_b64
        elif final_status == "pass" and all_steps_verified:
            final_reason = "所有计划步骤均已完成，且每一步均通过配置的验证条件。"
        elif final_status == "pass":
            final_status = "fail"
            final_reason = "步骤执行完成，但用例未配置最终预期结果，且并非所有步骤都有可判定的验证条件，不能判定为通过。"

        validation_passed = final_status == "pass"
        async with AsyncSessionLocal() as db:
            await db.execute(update(TestResult).where(TestResult.id == result.id).values(
                status=final_status, reason=final_reason, steps=step_count,
                screenshot_b64=final_screenshot, action_history_json=json.dumps(action_history, ensure_ascii=False),
                total_tokens=total_tokens, finished_at=datetime.utcnow(),
                **capture_persist_values,
            ))
            await db.execute(update(TestRun).where(TestRun.id == run_id).values(
                status="done", finished_at=datetime.utcnow()
            ))
            await db.commit()
        await emit(f"执行计划结束：{final_status} · {final_reason}")
    except asyncio.CancelledError:
        validation_passed = False
        async with AsyncSessionLocal() as db:
            await db.execute(update(TestRun).where(TestRun.id == run_id).values(
                status="cancelled", finished_at=datetime.utcnow()
            ))
            await db.execute(update(TestResult).where(TestResult.run_id == run_id, TestResult.status.in_(["pending", "running"])).values(
                status="error", reason="任务已取消", finished_at=datetime.utcnow()
            ))
            await db.commit()
        await emit("执行计划已取消")
        raise
    except Exception as exc:
        validation_passed = False
        logger.exception("Execution plan run failed: %s", run_id)
        async with AsyncSessionLocal() as db:
            await db.execute(update(TestRun).where(TestRun.id == run_id).values(
                status="error", finished_at=datetime.utcnow()
            ))
            await db.execute(update(TestResult).where(TestResult.run_id == run_id, TestResult.status.in_(["pending", "running"])).values(
                status="error", reason=str(exc), finished_at=datetime.utcnow()
            ))
            await db.commit()
        await emit(f"执行计划运行错误：{exc}")
    finally:
        if lifecycle_device is not None and lifecycle_post_actions:
            try:
                await run_lifecycle_actions(lifecycle_device, lifecycle_post_actions, "执行后处理", emit)
            except Exception as cleanup_error:
                validation_passed = False
                logger.exception("Post-execution lifecycle actions failed: %s", run_id)
                try:
                    await emit(f"执行后处理失败：{cleanup_error}")
                except Exception:
                    pass
                if lifecycle_result_id:
                    try:
                        async with AsyncSessionLocal() as db:
                            current = await db.get(TestResult, lifecycle_result_id)
                            previous_reason = current.reason or "" if current else ""
                            await db.execute(update(TestResult).where(TestResult.id == lifecycle_result_id).values(
                                status="error",
                                reason=(previous_reason + "；执行后处理失败：" + str(cleanup_error)).strip("；"),
                                finished_at=datetime.utcnow(),
                            ))
                            await db.execute(update(TestRun).where(TestRun.id == run_id).values(
                                status="error", finished_at=datetime.utcnow()
                            ))
                            await db.commit()
                    except Exception:
                        logger.exception("Could not persist post-action failure: %s", run_id)
        await recorder.stop()
        if validation_passed:
            try:
                async with AsyncSessionLocal() as db:
                    await db.execute(update(ExecutionPlan).where(
                        ExecutionPlan.id == plan_id,
                        # Do not validate a plan that was edited after this run
                        # was queued; the run validates its immutable snapshot.
                        ExecutionPlan.steps_json == json.dumps(steps, ensure_ascii=False),
                        ExecutionPlan.metadata_json == json.dumps(plan_metadata, ensure_ascii=False),
                    ).values(
                        status="validated",
                        validated_run_id=run_id,
                        updated_at=datetime.utcnow(),
                    ))
                    await db.commit()
                await emit("计划验证通过：已记录本次真机回放结果")
            except Exception:
                logger.exception("Could not mark execution plan as validated: %s", plan_id)
        if not recorder.saved:
            try:
                await emit(f"录像未生成：{recorder.status_message}")
            except Exception:
                logger.debug("[plan:%s] could not emit recording status", run_id, exc_info=True)
