"""Test run management — trigger runs, stream logs via SSE, fetch results."""
import asyncio
import json
from datetime import datetime
from pathlib import Path
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse, HTMLResponse, StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from auth.access import require_device, require_node, require_run, require_suite
from core.report import generate_html_report
from core.run_recorder import has_recording, recording_path, recording_directory
from core.settings_store import load_settings
from core.test_runner import active_runs, cancel_run, run_log_stream, start_run, start_batch_run
from db.database import AsyncSessionLocal
from db.models import (
    QUICK_SUITE_FORMAT,
    QUICK_SUITE_PREFIX,
    INDEPENDENT_TREE_FORMAT,
    Device,
    LessonLearned,
    TestCase,
    TestResult,
    TestRun,
    TestStepLog,
    TestSuite,
)
from ws.portal_ws import connected_devices
from agent.ws_device import WebSocketDevice

router = APIRouter(prefix="/api/runs", tags=["runs"])


async def _initial_result_snapshots(case: TestCase, db: AsyncSession, account_id: str) -> dict:
    """Freeze configured multimodal inputs and the expected output for this run."""
    expected = case.expected or ""
    try:
        input_config = json.loads(case.input_config_json or "{}")
        if not isinstance(input_config, dict):
            input_config = {"version": 1, "items": []}
    except (TypeError, ValueError):
        input_config = {"version": 1, "items": []}
    input_config.setdefault("version", 1)
    input_config.setdefault("items", [])
    input_config["source"] = "test_case.input_config"
    input_config["test_case_name"] = case.name or case.path
    input_config["test_case_path"] = case.path
    try:
        from core.ai_evaluator import _resolve_input_materials
        _, resolved_materials = await _resolve_input_materials(db, account_id, input_config)
        input_config["resolved_materials"] = resolved_materials
    except Exception as exc:
        # Do not prevent device execution; surface the snapshot issue when AI rating is requested.
        input_config["snapshot_error"] = str(exc)[:1000]
    return {
        "input_snapshot_json": json.dumps(input_config, ensure_ascii=False),
        "expected_output_snapshot_json": json.dumps({"type": "text", "content": expected, "source": "test_case.expected" if expected else "not_configured"}, ensure_ascii=False),
        "result_capture_status": "not_configured",
    }

async def _selected_provider_model(db: AsyncSession, account_id: str, model_id: str) -> tuple[str, str]:
    """Resolve the selected repository model; client-supplied labels are never trusted."""
    from core.model_resolver import validate_model_selection
    model, connection = await validate_model_selection(db, account_id, model_id)
    return connection.provider, model.model_name


async def get_db():
    async with AsyncSessionLocal() as session:
        yield session


# ── Request / Response models ────────────────────────────────────────────────

class StartRunRequest(BaseModel):
    test_account_id: str = ""  # empty=project default; -=no login account
    suite_id: str
    test_case_id: str = ""
    device_id: str
    provider: str = ""
    model: str = ""
    model_id: str = Field(min_length=1, max_length=128)
    max_steps: int = 20
    step_delay: float = 1.0
    max_retries: int = 0
    # Default: run the suite as one tree-aware session (shared navigation runs
    # once). Set true to run each case cold + isolated (max isolation, slower).
    isolated: bool = False
    webhook_url: str = ""   # optional — POST structured result here on completion
    mode: str = "ai"        # "ai" (LLM drives each step) | "replay" (deterministic playback)


class StartBatchRunRequest(BaseModel):
    test_account_id: str = ""  # empty=project default; -=no login account
    suite_id: str
    device_id: str
    provider: str = ""
    model: str = ""
    model_id: str = Field(min_length=1, max_length=128)
    max_steps: int = 20
    base_path: str = ""          # the shared navigation prefix to enter once
    case_ids: List[str]          # the leaf cases to verify in one session
    webhook_url: str = ""


class QuickRunRequest(BaseModel):
    test_account_id: str = ""  # empty=project default; -=no login account
    goal: str
    expected: str = "任务完成"
    device_id: str
    provider: str = ""
    model: str = ""
    model_id: str = Field(min_length=1, max_length=128)
    max_steps: int = 20
    step_delay: float = 1.0
    max_retries: int = 0
    project_id: str = ""
    app_package: str = ""  # optional — match a Project Profile to load its KB
    webhook_url: str = ""
    mode: str = "ai"       # "ai" | "replay"


class RunOut(BaseModel):
    id: str
    suite_id: str
    test_case_id: str = ""
    suite_name: Optional[str] = None
    suite_source_format: str = ""
    test_account_name: str = ""
    test_account_id: str = ""
    device_id: str
    status: str
    provider: str
    model: str
    model_id: str = ""
    created_at: str
    finished_at: Optional[str] = None
    passed: int = 0
    failed: int = 0
    errored: int = 0
    skipped: int = 0
    total: int = 0
    total_tokens: int = 0
    has_recording: bool = False
    recording_status: str = "pending"
    recording_message: str = ""


class ResultOut(BaseModel):
    id: str
    case_id: str = ""
    node_id: Optional[str] = None
    target_name: str = ""
    target_path: str = ""
    target_expected: str = ""
    path: str
    expected: str
    status: str
    reason: str
    steps: int
    screenshot_b64: str
    log: str
    started_at: Optional[str] = None
    finished_at: Optional[str] = None
    is_starred: bool = False
    total_tokens: int = 0
    input_snapshot: dict = Field(default_factory=dict)
    expected_output_snapshot: dict = Field(default_factory=dict)
    actual_output_snapshot: dict = Field(default_factory=dict)
    result_capture_status: str = "not_configured"
    result_capture_error: str = ""
    result_capture_metadata: dict = Field(default_factory=dict)


class StepOut(BaseModel):
    id: str
    step: int
    thought: str
    action: str
    action_result: str
    screenshot_b64: str
    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0
    perception_ms: int = 0
    llm_ms: int = 0
    action_ms: int = 0
    subgoal_index: Optional[int] = None
    subgoal_desc: str = ""


# ── Helpers ──────────────────────────────────────────────────────────────────

async def _run_out(run: TestRun, db: AsyncSession) -> RunOut:
    res = await db.execute(select(TestResult).where(TestResult.run_id == run.id))
    results = res.scalars().all()
    counts = {"pass": 0, "fail": 0, "error": 0, "skip": 0, "pending": 0, "running": 0}
    total_tokens = 0
    for r in results:
        counts[r.status] = counts.get(r.status, 0) + 1
        total_tokens += r.total_tokens or 0
    suite = await db.get(TestSuite, run.suite_id)
    run_settings = await load_settings(run.account_id or "")
    run_recording_dir = recording_directory(run_settings)
    recording_exists = has_recording(run.id, run_recording_dir)
    run_device = await db.get(Device, run.device_id)
    if recording_exists:
        recording_status = "saved"
        recording_message = "录像文件已生成，可以在任务详情中播放或下载。"
    elif not run_settings.get("recording_auto_enabled", True):
        recording_status = "disabled"
        recording_message = "该账号已关闭自动录像。请到「录制与存储」设置中开启。"
    elif run_device is None or run_device.connection_type != "adb_usb" or not run_device.adb_serial:
        recording_status = "unsupported_device"
        connection_type = getattr(run_device, "connection_type", "设备记录不存在")
        recording_message = f"当前录像功能仅支持本机 ADB USB 设备；当前设备连接方式：{connection_type}。"
    elif run.status in ("pending", "queued", "preparing", "running"):
        recording_status = "pending"
        recording_message = "测试执行中，录像文件将在任务结束并完成封装后显示。"
    else:
        recording_status = "failed"
        recording_message = "任务已结束，但没有生成完整的音视频文件。请检查后端日志中该任务对应的 [rec:运行ID] 记录。"
    return RunOut(
        id=run.id,
        suite_id=run.suite_id,
        test_case_id=run.test_case_id or "",
        suite_name=suite.name if suite else None,
        suite_source_format=suite.source_format if suite else "",
        test_account_name=run.test_account_name or "",
        test_account_id=run.test_account_id or "",
        device_id=run.device_id,
        status=run.status,
        provider=run.provider,
        model=run.model,
        model_id=run.model_id or "",
        created_at=run.created_at.isoformat(),
        finished_at=run.finished_at.isoformat() if run.finished_at else None,
        passed=counts.get("pass", 0),
        failed=counts.get("fail", 0),
        errored=counts.get("error", 0),
        skipped=counts.get("skip", 0),
        total=len(results),
        total_tokens=total_tokens,
        has_recording=recording_exists,
        recording_status=recording_status,
        recording_message=recording_message,
    )


async def _validate_project_target(db, suite_id, device_id):
    from core.test_runner import _suite_app_package
    conn = connected_devices.get(device_id)
    if conn or WebSocketDevice(device_id).is_connected():
        try:
            await _suite_app_package(suite_id, WebSocketDevice(device_id).platform)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))


async def _attach_test_account(db, run, req):
    from core.test_accounts import select_run_account
    platform = WebSocketDevice(req.device_id).platform
    if getattr(req, "mode", "ai") == "replay":
        if req.test_account_id and req.test_account_id != '-':
            raise HTTPException(400, '测试账号自动登录仅支持 AI 模式，回放不注入凭据')
        return
    await select_run_account(db, run, req.test_account_id, platform)


# ── Endpoints ────────────────────────────────────────────────────────────────

@router.post("", response_model=RunOut, status_code=201)
async def create_run(req: StartRunRequest, request: Request, db: AsyncSession = Depends(get_db)):
    await require_device(request, db, req.device_id)
    await require_suite(request, db, req.suite_id)
    await _validate_project_target(db, req.suite_id, req.device_id)
    # Validate device is connected
    if not WebSocketDevice(req.device_id).is_connected():
        raise HTTPException(status_code=400, detail=f"Device {req.device_id} is not connected")

    # Validate suite exists and has cases
    cases_res = await db.execute(
        select(TestCase)
        .where(TestCase.suite_id == req.suite_id)
        .order_by(TestCase.order)
    )
    cases = cases_res.scalars().all()
    if not cases:
        raise HTTPException(status_code=404, detail="Suite not found or has no test cases")

    # Create run row
    account_id = request.state.account_id
    provider, model = await _selected_provider_model(db, account_id, req.model_id)
    run = TestRun(
        suite_id=req.suite_id,
        device_id=req.device_id,
        provider=provider,
        model=model, model_id=req.model_id,
        status="pending",
        account_id=account_id,
        webhook_url=req.webhook_url,
    )
    db.add(run)
    await db.flush()
    await _attach_test_account(db, run, req)

    # Pre-create result rows
    for case in cases:
        snapshots = await _initial_result_snapshots(case, db, account_id)
        db.add(TestResult(run_id=run.id, case_id=case.id, target_name=case.path, target_path=case.path, target_expected=case.expected, status="pending", account_id=account_id, **snapshots))

    await db.commit()
    await db.refresh(run)

    # Launch background task. Default = tree-aware single session (cases already
    # ordered by TestCase.order, i.e. xmind depth-first order, so siblings are
    # adjacent → minimal re-navigation). isolated = legacy cold-run-each.
    if req.isolated or req.mode == "replay":
        # isolated = legacy cold-run-each; replay = deterministic playback
        # (batch/tree runs are AI-driven, so replay falls back to per-case runs).
        await start_run(run.id, max_steps=req.max_steps, step_delay=req.step_delay,
                        max_retries=req.max_retries, mode=req.mode)
    else:
        await start_batch_run(run.id, base_path="", case_ids=[c.id for c in cases], max_steps=req.max_steps)

    return await _run_out(run, db)


@router.post("/batch", response_model=RunOut, status_code=201)
async def create_batch_run(req: StartBatchRunRequest, request: Request, db: AsyncSession = Depends(get_db)):
    """Run a subset of cases (a tree folder's leaves) as ONE session — navigate to
    the shared base path once, then verify each leaf, with per-leaf results."""
    await require_device(request, db, req.device_id)
    await require_suite(request, db, req.suite_id)
    await _validate_project_target(db, req.suite_id, req.device_id)
    if not WebSocketDevice(req.device_id).is_connected():
        raise HTTPException(status_code=400, detail=f"Device {req.device_id} is not connected")
    if not req.case_ids:
        raise HTTPException(status_code=400, detail="No cases selected")

    cases_res = await db.execute(
        select(TestCase).where(TestCase.id.in_(req.case_ids), TestCase.suite_id == req.suite_id)
    )
    cases = {c.id: c for c in cases_res.scalars().all()}
    ordered_ids = [cid for cid in req.case_ids if cid in cases]
    if not ordered_ids:
        raise HTTPException(status_code=404, detail="None of the selected cases were found")

    provider, model = await _selected_provider_model(db, request.state.account_id, req.model_id)
    run = TestRun(
        suite_id=req.suite_id, device_id=req.device_id,
        provider=provider, model=model, model_id=req.model_id, status="pending",
        account_id=request.state.account_id, webhook_url=req.webhook_url,
    )
    db.add(run)
    await db.flush()
    await _attach_test_account(db, run, req)
    for cid in ordered_ids:
        case = cases[cid]
        snapshots = await _initial_result_snapshots(case, db, request.state.account_id)
        db.add(TestResult(run_id=run.id, case_id=cid, target_name=case.path, target_path=case.path, target_expected=case.expected, status="pending", account_id=request.state.account_id, **snapshots))
    await db.commit()
    await db.refresh(run)

    await start_batch_run(run.id, base_path=req.base_path, case_ids=ordered_ids, max_steps=req.max_steps)
    return await _run_out(run, db)


@router.get("")
async def list_runs(
    request: Request,
    suite_id: Optional[str] = None,
    status: str = Query("all", pattern="^(all|active|done|problem)$"),
    device_id: Optional[str] = None,
    q: str = "",
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=10, le=100),
    db: AsyncSession = Depends(get_db),
):
    """List account-owned runs with database pagination and server-side filters."""
    stmt = select(TestRun)
    if suite_id:
        stmt = stmt.where(TestRun.suite_id == suite_id)
    if request.state.account_id:
        stmt = stmt.where(TestRun.account_id == request.state.account_id)
    if device_id:
        stmt = stmt.where(TestRun.device_id == device_id)
    if status == "active":
        stmt = stmt.where(TestRun.status.in_(["queued", "preparing", "pending", "running"]))
    elif status == "done":
        stmt = stmt.where(TestRun.status == "done")
    elif status == "problem":
        stmt = stmt.where(TestRun.status.in_(["error", "interrupted"]))
    search = q.strip()
    if search:
        stmt = stmt.outerjoin(TestSuite, TestSuite.id == TestRun.suite_id).where(or_(
            TestRun.id.ilike(f"%{search}%"),
            TestRun.provider.ilike(f"%{search}%"),
            TestRun.model.ilike(f"%{search}%"),
            TestSuite.name.ilike(f"%{search}%"),
        ))
    total = await db.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    rows = (await db.execute(
        stmt.order_by(TestRun.created_at.desc()).offset((page - 1) * page_size).limit(page_size)
    )).scalars().all()
    active_stmt = select(func.count()).select_from(TestRun).where(
        TestRun.status.in_(["queued", "preparing", "pending", "running"])
    )
    if request.state.account_id:
        active_stmt = active_stmt.where(TestRun.account_id == request.state.account_id)
    has_active = (await db.scalar(active_stmt) or 0) > 0
    return {
        "items": [await _run_out(run, db) for run in rows],
        "total": total,
        "has_active": has_active,
    }


@router.post("/quick", response_model=RunOut, status_code=201)
async def quick_run(req: QuickRunRequest, request: Request, db: AsyncSession = Depends(get_db)):
    """Create an internal single-case container and start a run immediately.

    The container preserves run history/report foreign keys, but is marked as
    internal and never appears in the user's Test Suites library.
    """
    await require_device(request, db, req.device_id)
    if not WebSocketDevice(req.device_id).is_connected():
        raise HTTPException(status_code=400, detail=f"Device {req.device_id} is not connected")

    account_id = request.state.account_id
    suite = TestSuite(name=f"{QUICK_SUITE_PREFIX} {req.goal[:60]}", source_format=QUICK_SUITE_FORMAT,
                      app_package=req.app_package or "", project_id=req.project_id, account_id=account_id)
    from auth.access import require_operator, operator_account_id
    from core.projects import target_for_suite
    if req.project_id:
        await require_operator(request, db)
    try:
        # Quick-run resolves the platform from the connected device wrapper.
        platform = WebSocketDevice(req.device_id).platform
        if account_id == await operator_account_id(db):
            target_for_suite(suite, platform)
        elif req.app_package and platform != "android":
            raise ValueError("旧版包名仅适用于 Android")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    db.add(suite)
    await db.flush()

    case = TestCase(suite_id=suite.id, path=req.goal, expected=req.expected, order=0,
                    account_id=account_id)
    db.add(case)
    await db.flush()

    provider, model = await _selected_provider_model(db, account_id, req.model_id)
    run = TestRun(
        suite_id=suite.id,
        device_id=req.device_id,
        provider=provider,
        model=model, model_id=req.model_id,
        status="pending",
        account_id=account_id,
        webhook_url=req.webhook_url,
    )
    db.add(run)
    await db.flush()
    await _attach_test_account(db, run, req)

    db.add(TestResult(
        run_id=run.id, case_id=case.id, target_name=case.path, target_path=case.path,
        target_expected=case.expected, status="pending", account_id=account_id,
        input_snapshot_json=json.dumps({"type": "text", "content": req.goal, "source": "quick_run.goal"}, ensure_ascii=False),
        expected_output_snapshot_json=json.dumps({"type": "text", "content": req.expected, "source": "quick_run.expected"}, ensure_ascii=False),
    ))
    await db.commit()
    await db.refresh(run)

    await start_run(run.id, max_steps=req.max_steps, step_delay=req.step_delay,
                    max_retries=req.max_retries, mode=req.mode)
    return await _run_out(run, db)



class IndependentTreeRunRequest(BaseModel):
    tree_id: str
    test_account_id: str = ""
    device_id: str
    model_id: str = Field(min_length=1, max_length=128)
    max_steps: int = 20
    webhook_url: str = ""


@router.post("/suite-tree", response_model=RunOut, status_code=201)
async def create_independent_tree_run(req: IndependentTreeRunRequest, request: Request, db: AsyncSession = Depends(get_db)):
    await require_device(request, db, req.device_id)
    tree = await require_suite(request, db, req.tree_id)
    if not WebSocketDevice(req.device_id).is_connected():
        raise HTTPException(status_code=400, detail=f"Device {req.device_id} is not connected")
    from core.test_runner import node_targets_for_case, start_tree_run
    targets = await node_targets_for_case(db, tree.id, None)
    if not targets:
        raise HTTPException(status_code=404, detail="套件级步骤树没有可执行节点")
    provider, model = await _selected_provider_model(db, request.state.account_id, req.model_id)
    run = TestRun(suite_id=tree.id, test_case_id=None, device_id=req.device_id, provider=provider, model=model, model_id=req.model_id, status="pending", account_id=request.state.account_id, webhook_url=req.webhook_url)
    db.add(run)
    await db.flush()
    await _attach_test_account(db, run, req)
    for target in targets:
        chain = target.chain
        db.add(TestResult(run_id=run.id, node_id=target.node_id, target_name=chain[-1].action if chain else "", target_path=" > ".join(item.action for item in chain), target_expected=chain[-1].expected if chain else "", status="pending", account_id=request.state.account_id))
    await db.commit()
    await db.refresh(run)
    await start_tree_run(run.id, max_steps=req.max_steps)
    return await _run_out(run, db)

class IndependentTreeNodeRunRequest(IndependentTreeRunRequest):
    node_id: str


@router.post("/suite-tree/node", response_model=RunOut, status_code=201)
async def create_independent_tree_node_run(req: IndependentTreeNodeRunRequest, request: Request, db: AsyncSession = Depends(get_db)):
    """Run the root-to-node chain inside an independent step tree."""
    await require_device(request, db, req.device_id)
    tree = await require_suite(request, db, req.tree_id)
    node = await require_node(request, db, req.node_id)
    if node.suite_id != tree.id or node.test_case_id is not None:
        raise HTTPException(status_code=404, detail="套件级步骤树节点不存在")
    if not WebSocketDevice(req.device_id).is_connected():
        raise HTTPException(status_code=400, detail=f"Device {req.device_id} is not connected")
    from core.test_runner import node_targets_for_case, start_tree_run
    targets = await node_targets_for_case(db, tree.id, None, req.node_id)
    if not targets:
        raise HTTPException(status_code=404, detail="节点没有可执行内容")
    provider, model = await _selected_provider_model(db, request.state.account_id, req.model_id)
    run = TestRun(suite_id=tree.id, test_case_id=None, device_id=req.device_id, provider=provider, model=model, model_id=req.model_id, status="pending", account_id=request.state.account_id, webhook_url=req.webhook_url)
    db.add(run)
    await db.flush()
    await _attach_test_account(db, run, req)
    for target in targets:
        chain = target.chain
        db.add(TestResult(run_id=run.id, node_id=target.node_id, target_name=chain[-1].action if chain else "", target_path=" > ".join(item.action for item in chain), target_expected=chain[-1].expected if chain else "", status="pending", account_id=request.state.account_id))
    await db.commit()
    await db.refresh(run)
    await start_tree_run(run.id, max_steps=req.max_steps)
    return await _run_out(run, db)


@router.post("/tree", response_model=RunOut, status_code=201)
async def create_tree_run(req: StartRunRequest, request: Request, db: AsyncSession = Depends(get_db)):
    """Run a suite's step-tree as a DFS over its leaf cases."""
    await require_device(request, db, req.device_id)
    await require_suite(request, db, req.suite_id)
    await _validate_project_target(db, req.suite_id, req.device_id)
    if not WebSocketDevice(req.device_id).is_connected():
        raise HTTPException(status_code=400, detail=f"Device {req.device_id} is not connected")
    if not req.test_case_id:
        raise HTTPException(status_code=422, detail="请指定要运行的测试用例")
    if not req.test_case_id:
        raise HTTPException(status_code=422, detail="请指定要运行的测试用例")
    from core.test_runner import node_targets_for_case, start_tree_run
    case = (await db.execute(select(TestCase).where(
        TestCase.id == req.test_case_id, TestCase.suite_id == req.suite_id
    ))).scalar_one_or_none()
    if not case:
        raise HTTPException(status_code=404, detail="Test case not found in suite")
    targets = await node_targets_for_case(db, req.suite_id, case.id)
    if not targets:
        raise HTTPException(status_code=404, detail="Suite has no step-tree nodes")
    provider, model = await _selected_provider_model(db, request.state.account_id, req.model_id)
    run = TestRun(suite_id=req.suite_id, test_case_id=case.id, device_id=req.device_id,
                  provider=provider, model=model, model_id=req.model_id, status="pending",
                  account_id=request.state.account_id, webhook_url=req.webhook_url)
    db.add(run); await db.flush()
    await _attach_test_account(db, run, req)
    for t in targets:
        node_chain = t.chain
        node_name = node_chain[-1].action if node_chain else ""
        node_path = " > ".join(item.action for item in node_chain)
        node_expected = node_chain[-1].expected if node_chain else ""
        db.add(TestResult(run_id=run.id, node_id=t.node_id, target_name=node_name, target_path=node_path, target_expected=node_expected, status="pending", account_id=request.state.account_id))
    await db.commit(); await db.refresh(run)
    await start_tree_run(run.id, max_steps=req.max_steps)
    return await _run_out(run, db)


class NodeRunRequest(BaseModel):
    test_account_id: str = ""  # empty=project default; -=no login account
    suite_id: str
    test_case_id: str = ""
    device_id: str
    node_id: str
    provider: str = ""
    model: str = ""
    model_id: str = Field(min_length=1, max_length=128)
    max_steps: int = 20
    webhook_url: str = ""


@router.post("/node", response_model=RunOut, status_code=201)
async def create_node_run(req: NodeRunRequest, request: Request, db: AsyncSession = Depends(get_db)):
    """Run a single step-tree node: execute its root→node chain."""
    await require_device(request, db, req.device_id)
    await require_suite(request, db, req.suite_id)
    await _validate_project_target(db, req.suite_id, req.device_id)
    node = await require_node(request, db, req.node_id)
    if node.suite_id != req.suite_id or node.test_case_id != req.test_case_id:
        raise HTTPException(status_code=404, detail="Node not found in test case")
    if not WebSocketDevice(req.device_id).is_connected():
        raise HTTPException(status_code=400, detail=f"Device {req.device_id} is not connected")
    from core.test_runner import node_targets_for_case, start_tree_run
    case = (await db.execute(select(TestCase).where(
        TestCase.id == req.test_case_id, TestCase.suite_id == req.suite_id
    ))).scalar_one_or_none()
    if not case:
        raise HTTPException(status_code=404, detail="Test case not found in suite")
    targets = await node_targets_for_case(db, req.suite_id, case.id, req.node_id)
    if not targets:
        raise HTTPException(status_code=404, detail="Node not found in this suite's step-tree")
    provider, model = await _selected_provider_model(db, request.state.account_id, req.model_id)
    run = TestRun(suite_id=req.suite_id, test_case_id=case.id, device_id=req.device_id,
                  provider=provider, model=model, model_id=req.model_id, status="pending",
                  account_id=request.state.account_id, webhook_url=req.webhook_url)
    db.add(run); await db.flush()
    await _attach_test_account(db, run, req)
    node_chain = targets[0].chain
    node_name = node_chain[-1].action if node_chain else ""
    node_path = " > ".join(item.action for item in node_chain)
    node_expected = node_chain[-1].expected if node_chain else ""
    db.add(TestResult(run_id=run.id, node_id=req.node_id, target_name=node_name, target_path=node_path, target_expected=node_expected, status="pending", account_id=request.state.account_id))
    await db.commit(); await db.refresh(run)
    await start_tree_run(run.id, max_steps=req.max_steps, only_node_id=req.node_id)
    return await _run_out(run, db)


# ── Run Comparison (must be before /{run_id} to avoid route shadowing) ──────

class CompareItem(BaseModel):
    target_id: str
    target_type: str
    case_id: Optional[str] = None
    node_id: Optional[str] = None
    path: str
    expected: str
    status_a: Optional[str] = None
    status_b: Optional[str] = None
    reason_a: str = ""
    reason_b: str = ""
    steps_a: int = 0
    steps_b: int = 0

class CompareOut(BaseModel):
    run_a: RunOut
    run_b: RunOut
    cases: List[CompareItem]
    summary: dict


@router.get("/compare", response_model=CompareOut)
async def compare_runs(
    request: Request,
    a: str = Query(..., description="Run A id"),
    b: str = Query(..., description="Run B id"),
    db: AsyncSession = Depends(get_db),
):
    """Compare results of two runs that share the same suite."""
    run_a = await require_run(request, db, a)
    run_b = await require_run(request, db, b)

    async def _results_by_target(run_id: str):
        rows = (await db.execute(
            select(TestResult).where(TestResult.run_id == run_id)
        )).scalars().all()
        mapped = {}
        for result in rows:
            if result.case_id:
                key = ("case", result.case_id)
                target_type, target_id = "case", result.case_id
            elif result.node_id:
                key = ("node", result.node_id)
                target_type, target_id = "node", result.node_id
            else:
                key = ("flow", "flow")
                target_type, target_id = "flow", "flow"
            mapped[key] = (result, target_type, target_id)
        return mapped

    map_a = await _results_by_target(a)
    map_b = await _results_by_target(b)
    all_targets = list(dict.fromkeys(list(map_a.keys()) + list(map_b.keys())))

    cases: List[CompareItem] = []
    improved = regressed = unchanged = 0

    for key in all_targets:
        entry_a = map_a.get(key)
        entry_b = map_b.get(key)
        ra = entry_a[0] if entry_a else None
        rb = entry_b[0] if entry_b else None
        source = ra or rb
        target_type = (entry_a or entry_b)[1]
        target_id = (entry_a or entry_b)[2]
        path = source.target_path or source.target_name or ("执行流程" if target_type == "flow" else "")
        expected = source.target_expected or ""
        item = CompareItem(
            target_id=target_id,
            target_type=target_type,
            case_id=source.case_id,
            node_id=source.node_id,
            path=path,
            expected=expected,
            status_a=ra.status if ra else None,
            status_b=rb.status if rb else None,
            reason_a=ra.reason if ra else "",
            reason_b=rb.reason if rb else "",
            steps_a=ra.steps if ra else 0,
            steps_b=rb.steps if rb else 0,
        )
        cases.append(item)
        if ra and rb:
            if ra.status != "pass" and rb.status == "pass":
                improved += 1
            elif ra.status == "pass" and rb.status != "pass":
                regressed += 1
            else:
                unchanged += 1

    return CompareOut(
        run_a=await _run_out(run_a, db),
        run_b=await _run_out(run_b, db),
        cases=cases,
        summary={"improved": improved, "regressed": regressed, "unchanged": unchanged},
    )


@router.get("/recordings")
async def list_recordings(
    request: Request,
    q: str = "",
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=10, le=100),
    db: AsyncSession = Depends(get_db),
):
    """List account-owned recording metadata with search and pagination."""
    from db.models import Device

    stmt = select(TestRun).order_by(TestRun.created_at.desc())
    if request.state.account_id:
        stmt = stmt.where(TestRun.account_id == request.state.account_id)
    runs = (await db.execute(stmt)).scalars().all()
    items = []
    total_bytes = 0
    total = 0
    search = q.strip().lower()
    start = (page - 1) * page_size
    end = start + page_size
    suite_cache = {}
    device_cache = {}
    for run in runs:
        run_settings = await load_settings(run.account_id or "")
        path = recording_path(run.id, recording_directory(run_settings))
        if not path.is_file() or path.stat().st_size <= 0:
            continue
        stat = path.stat()
        total_bytes += stat.st_size
        suite = None
        device = None
        if search:
            if run.suite_id not in suite_cache:
                suite_cache[run.suite_id] = await db.get(TestSuite, run.suite_id)
            if run.device_id not in device_cache:
                device_cache[run.device_id] = await db.get(Device, run.device_id)
            suite = suite_cache[run.suite_id]
            device = device_cache[run.device_id]
            searchable = " ".join([
                run.id, run.device_id, path.name,
                suite.name if suite else "",
                device.name if device else "",
            ]).lower()
            if search not in searchable:
                continue
        total += 1
        if start <= total - 1 < end:
            if suite is None:
                suite = suite_cache.get(run.suite_id)
                if suite is None:
                    suite = await db.get(TestSuite, run.suite_id)
                    suite_cache[run.suite_id] = suite
            if device is None:
                device = device_cache.get(run.device_id)
                if device is None:
                    device = await db.get(Device, run.device_id)
                    device_cache[run.device_id] = device
            items.append({
                "run_id": run.id,
                "task_name": suite.name if suite else "测试任务",
                "device_id": run.device_id,
                "device_name": device.name if device else run.device_id,
                "created_at": run.created_at.isoformat() if run.created_at else None,
                "finished_at": run.finished_at.isoformat() if run.finished_at else None,
                "status": run.status,
                "file_name": path.name,
                "size_bytes": stat.st_size,
                "download_url": f"/api/runs/{run.id}/recording.mp4",
            })
    account_settings = await load_settings(request.state.account_id or "")
    account_recording_dir = recording_directory(account_settings)
    return {"items": items, "total": total, "total_bytes": total_bytes, "storage_dir": str(account_recording_dir)}


@router.delete("/recordings/{run_id}", status_code=204)
async def delete_recording(run_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    """Delete only the video file; keep the test run and its results."""
    run = await require_run(request, db, run_id)
    if run.status in ("queued", "preparing", "pending", "running"):
        raise HTTPException(status_code=409, detail="任务仍在执行，暂不能删除录像")
    run_settings = await load_settings(run.account_id or "")
    path = recording_path(run_id, recording_directory(run_settings))
    if not path.is_file():
        raise HTTPException(status_code=404, detail="录像文件不存在")
    path.unlink()
    return None


@router.get("/{run_id}", response_model=RunOut)
async def get_run(run_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    run = await db.get(TestRun, run_id)
    if not run:
        raise HTTPException(status_code=404, detail="Run not found")
    if request.state.account_id and run.account_id and run.account_id != request.state.account_id:
        raise HTTPException(status_code=404, detail="Run not found")
    return await _run_out(run, db)


@router.delete("/{run_id}", status_code=204)
async def delete_run(run_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    """Delete an entire run record and everything derived from it: its per-case
    results, their step logs, and the lessons distilled from this run (so the
    agent's memory is cleaned too). Active runs are cancelled first."""
    run = await db.get(TestRun, run_id)
    if not run:
        raise HTTPException(status_code=404, detail="Run not found")
    if request.state.account_id and run.account_id and run.account_id != request.state.account_id:
        raise HTTPException(status_code=404, detail="Run not found")

    # Stop the live task if this run is still in flight.
    if run_id in active_runs:
        state = active_runs.get(run_id)
        await cancel_run(run_id)
        if state is not None:
            await state.finish()
        active_runs.pop(run_id, None)

    result_ids = [
        r for (r,) in (
            await db.execute(select(TestResult.id).where(TestResult.run_id == run_id))
        ).all()
    ]
    # Lessons distilled from this run (keyed by source_run_id).
    await db.execute(delete(LessonLearned).where(LessonLearned.source_run_id == run_id))
    if result_ids:
        await db.execute(delete(TestStepLog).where(TestStepLog.result_id.in_(result_ids)))
    await db.execute(delete(TestResult).where(TestResult.run_id == run_id))
    await db.execute(delete(TestRun).where(TestRun.id == run_id))
    await db.commit()


@router.post("/{run_id}/cancel")
async def cancel_run_endpoint(run_id: str, db: AsyncSession = Depends(get_db)):
    """Cancel an active run. Always marks the DB as cancelled, even if the
    background task is no longer in memory (e.g. after a server restart)."""
    run = await db.get(TestRun, run_id)
    if not run:
        raise HTTPException(status_code=404, detail="Run not found")
    if run.status not in ("pending", "queued", "preparing", "running"):
        raise HTTPException(status_code=400, detail=f"Run is already {run.status}")

    # Kill the live task if it is still running (best-effort)
    state = active_runs.get(run_id)
    if state is not None:
        await cancel_run(run_id)
        # Notify any SSE consumers immediately
        await state.emit("⛔ Run cancelled by user")
        await state.finish()
        active_runs.pop(run_id, None)

    # Always write cancelled status to DB so the UI reflects the change
    await db.execute(
        update(TestRun).where(TestRun.id == run_id)
        .values(status="cancelled", finished_at=datetime.utcnow())
    )
    await db.commit()
    return {"ok": True}


@router.get("/{run_id}/logs")
async def stream_logs(run_id: str):
    """SSE endpoint: streams log lines while the run is active."""
    # If run is already done, fetch stored logs from DB and stream them
    async def _stream():
        if run_id in active_runs:
            async for chunk in run_log_stream(run_id):
                yield chunk
        else:
            async with AsyncSessionLocal() as session:
                run = await session.get(TestRun, run_id)
                if not run:
                    yield "data: Run not found\n\n"
                    return
                res = await session.execute(
                    select(TestResult).where(TestResult.run_id == run_id)
                )
                for r in res.scalars().all():
                    if r.log:
                        for line in r.log.splitlines():
                            yield f"data: {line}\n\n"
                yield "data: [done]\n\n"

    return StreamingResponse(
        _stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


@router.get("/{run_id}/recording.mp4")
async def get_recording(run_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    """Serve an account-owned ADB screen recording."""
    run = await require_run(request, db, run_id)
    run_settings = await load_settings(run.account_id or "")
    run_dir = recording_directory(run_settings)
    if not has_recording(run_id, run_dir):
        raise HTTPException(status_code=404, detail="No recording for this run")
    return FileResponse(str(recording_path(run_id, run_dir)), media_type="video/mp4", filename=f"run_{run_id[:8]}.mp4")


@router.get("/{run_id}/report", response_class=HTMLResponse)
async def get_report(
    run_id: str,
    download: bool = Query(False, description="Set true to trigger file download"),
):
    """Generate and return a self-contained HTML test report."""
    try:
        html = await generate_html_report(run_id)
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))

    headers = {}
    if download:
        headers["Content-Disposition"] = f'attachment; filename="report_{run_id[:8]}.html"'
    return HTMLResponse(content=html, headers=headers)


@router.post("/{run_id}/results/{result_id}/star")
async def toggle_star(run_id: str, result_id: str, db: AsyncSession = Depends(get_db)):
    """Toggle the starred (reference) flag on a test result."""
    result = await db.get(TestResult, result_id)
    if not result or result.run_id != run_id:
        raise HTTPException(status_code=404, detail="Result not found")
    result.is_starred = not result.is_starred
    await db.commit()
    return {"id": result_id, "is_starred": result.is_starred}


@router.get("/{run_id}/results", response_model=List[ResultOut])
async def get_results(run_id: str, db: AsyncSession = Depends(get_db)):
    run = await db.get(TestRun, run_id)
    if not run:
        raise HTTPException(status_code=404, detail="Run not found")

    results = (await db.execute(
        select(TestResult).where(TestResult.run_id == run_id)
    )).scalars().all()

    out = []
    for r in results:
        path = r.target_path or r.target_name or "执行流程"
        expected = r.target_expected
        out.append(ResultOut(
            id=r.id, case_id=r.case_id or "", node_id=r.node_id,
            target_name=r.target_name, target_path=r.target_path, target_expected=r.target_expected,
            path=path, expected=expected,
            status=r.status, reason=r.reason, steps=r.steps,
            screenshot_b64=r.screenshot_b64, log=r.log,
            started_at=r.started_at.isoformat() if r.started_at else None,
            finished_at=r.finished_at.isoformat() if r.finished_at else None,
            is_starred=r.is_starred or False, total_tokens=r.total_tokens or 0,
            input_snapshot=json.loads(r.input_snapshot_json or "{}"),
            expected_output_snapshot=json.loads(r.expected_output_snapshot_json or "{}"),
            actual_output_snapshot=json.loads(r.actual_output_snapshot_json or "{}"),
            result_capture_status=r.result_capture_status or "not_configured",
            result_capture_error=r.result_capture_error or "",
            result_capture_metadata=json.loads(r.result_capture_metadata_json or "{}"),
        ))
    return out


@router.get("/{run_id}/results/{result_id}/steps", response_model=List[StepOut])
async def get_result_steps(run_id: str, result_id: str, db: AsyncSession = Depends(get_db)):
    """Return the per-step replay log for a single test result."""
    result = await db.get(TestResult, result_id)
    if not result or result.run_id != run_id:
        raise HTTPException(status_code=404, detail="Result not found")
    res = await db.execute(
        select(TestStepLog)
        .where(TestStepLog.result_id == result_id)
        .order_by(TestStepLog.step)
    )
    return [
        StepOut(
            id=sl.id,
            step=sl.step,
            thought=sl.thought,
            action=sl.action,
            action_result=sl.action_result,
            screenshot_b64=sl.screenshot_b64,
            prompt_tokens=sl.prompt_tokens or 0,
            completion_tokens=sl.completion_tokens or 0,
            total_tokens=sl.total_tokens or 0,
            perception_ms=sl.perception_ms or 0,
            llm_ms=sl.llm_ms or 0,
            action_ms=sl.action_ms or 0,
            subgoal_index=sl.subgoal_index,
            subgoal_desc=sl.subgoal_desc or "",
        )
        for sl in res.scalars().all()
    ]
