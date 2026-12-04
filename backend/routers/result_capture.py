"""Configuration and normalized business-result ingestion for AI quality rating.

This module deliberately does not execute device navigation itself. It defines the
stable contract used by future UI-tree, visual and file capture adapters.
"""
import json
from datetime import datetime
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field, model_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from auth.access import require_account_id
from db.database import AsyncSessionLocal
from db.models import TestCase, TestResult, TestRun, TestSuite

router = APIRouter(prefix="/api/result-capture", tags=["result-capture"])


async def get_db():
    async with AsyncSessionLocal() as session:
        yield session


class CaptureField(BaseModel):
    key: str = Field(min_length=1, max_length=100)
    label: str = Field(min_length=1, max_length=120)
    selector: str = ""
    required: bool = True
    semantic_role: str = ""


class ResultCaptureConfig(BaseModel):
    enabled: bool = False
    strategy: Literal["current_screen", "navigate_then_capture", "manual"] = "current_screen"
    source: Literal["ui_tree", "visual", "file", "manual"] = "ui_tree"
    target_description: str = ""
    navigation_steps: list[dict[str, Any]] = Field(default_factory=list)
    result_kind: Literal[
        "text", "conversation", "translation_records", "structured", "image", "audio", "document", "video"
    ] = "text"
    fields: list[CaptureField] = Field(default_factory=list)
    record_identity: Literal["new_since_baseline", "latest", "content_match", "manual"] = "new_since_baseline"
    completion_wait_ms: int = Field(default=1500, ge=0, le=60000)
    stability_checks: int = Field(default=2, ge=1, le=10)
    input_type: Literal["text", "image", "audio", "video", "structured", "mixed"] = "text"
    input_content: str = ""
    expected_output_type: Literal["text", "image", "audio", "document", "structured", "mixed"] = "text"
    expected_output_content: str = ""

    @model_validator(mode="after")
    def validate_config(self):
        keys = [item.key.strip() for item in self.fields]
        if len(keys) != len(set(keys)):
            raise ValueError("采集字段 key 不能重复")
        if self.enabled and self.source == "ui_tree" and not self.fields:
            raise ValueError("启用 UI Tree 自动采集时，至少需要配置一个结果字段")
        if self.enabled and any(item.required and not item.selector.strip() for item in self.fields):
            raise ValueError("必需采集字段必须配置 UI Tree 选择器")
        if self.strategy == "navigate_then_capture" and not self.navigation_steps:
            raise ValueError("选择进入指定页面采集时，必须配置导航步骤")
        if self.result_kind == "translation_records":
            required = {"original_text", "translated_text"}
            if not required.issubset(set(keys)):
                raise ValueError("翻译记录至少需要配置 original_text 和 translated_text 字段")
            if self.enabled and self.record_identity == "content_match" and not self.input_content.strip():
                raise ValueError("按 Input 内容匹配翻译记录时，必须填写 Input 内容")
        return self


class CaptureConfigEnvelope(BaseModel):
    config: ResultCaptureConfig


class CaptureFailureIn(BaseModel):
    message: str = Field(min_length=1, max_length=2000)
    capture_metadata: dict[str, Any] = Field(default_factory=dict)


class ActualOutputIn(BaseModel):
    actual_output: dict[str, Any]
    source: Literal["ui_tree", "visual", "file", "manual"]
    captured_at: datetime | None = None
    evidence: list[dict[str, Any]] = Field(default_factory=list)
    capture_metadata: dict[str, Any] = Field(default_factory=dict)


def _dump(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


async def _owned_case(db: AsyncSession, account_id: str, case_id: str):
    row = (await db.execute(
        select(TestCase, TestSuite)
        .join(TestSuite, TestSuite.id == TestCase.suite_id)
        .where(TestCase.id == case_id, TestSuite.account_id == account_id)
    )).first()
    if not row:
        raise HTTPException(status_code=404, detail="测试用例不存在")
    return row[0], row[1]


@router.get("/cases/{case_id}")
async def get_capture_config(case_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    account_id = require_account_id(request)
    case, _suite = await _owned_case(db, account_id, case_id)
    try:
        config = json.loads(case.result_capture_config_json or "{}")
    except (TypeError, ValueError):
        config = {}
    return {"test_case_id": case.id, "config": config}


@router.put("/cases/{case_id}")
async def put_capture_config(
    case_id: str, body: CaptureConfigEnvelope, request: Request,
    db: AsyncSession = Depends(get_db),
):
    account_id = require_account_id(request)
    case, _suite = await _owned_case(db, account_id, case_id)
    case.result_capture_config_json = _dump(body.config.model_dump())
    await db.commit()
    return {"test_case_id": case.id, "config": body.config.model_dump()}


@router.get("/results/{result_id}")
async def get_result_snapshot(result_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    account_id = require_account_id(request)
    row = (await db.execute(
        select(TestResult, TestRun)
        .join(TestRun, TestRun.id == TestResult.run_id)
        .where(TestResult.id == result_id, TestRun.account_id == account_id)
    )).first()
    if not row:
        raise HTTPException(status_code=404, detail="任务结果不存在")
    result, run = row
    return {
        "id": result.id,
        "run_id": run.id,
        "input": json.loads(result.input_snapshot_json or "{}"),
        "expected_output": json.loads(result.expected_output_snapshot_json or "{}"),
        "actual_output": json.loads(result.actual_output_snapshot_json or "{}"),
        "capture_status": result.result_capture_status,
        "capture_error": result.result_capture_error,
        "capture_metadata": json.loads(result.result_capture_metadata_json or "{}"),
    }


@router.put("/results/{result_id}/actual-output")
async def save_actual_output(
    result_id: str, body: ActualOutputIn, request: Request,
    db: AsyncSession = Depends(get_db),
):
    """Persist a normalized capture adapter result; repeated captures replace only
    the task's current capture snapshot. AI evaluations keep their own immutable copy.
    """
    account_id = require_account_id(request)
    row = (await db.execute(
        select(TestResult, TestRun)
        .join(TestRun, TestRun.id == TestResult.run_id)
        .where(TestResult.id == result_id, TestRun.account_id == account_id)
    )).first()
    if not row:
        raise HTTPException(status_code=404, detail="任务结果不存在")
    result, run = row
    if run.status in {"pending", "queued", "preparing", "running"}:
        raise HTTPException(status_code=409, detail="任务尚未结束，暂不能确认最终业务结果")
    if not body.actual_output:
        raise HTTPException(status_code=422, detail="实际业务结果不能为空")
    captured_at = body.captured_at or datetime.utcnow()
    result.actual_output_snapshot_json = _dump(body.actual_output)
    result.result_capture_status = "captured"
    result.result_capture_error = ""
    result.result_capture_metadata_json = _dump({
        **body.capture_metadata,
        "source": body.source,
        "captured_at": captured_at.isoformat(),
        "evidence": body.evidence,
    })
    await db.commit()
    return {
        "result_id": result.id,
        "capture_status": result.result_capture_status,
        "actual_output": body.actual_output,
        "capture_metadata": json.loads(result.result_capture_metadata_json),
    }

@router.post("/results/{result_id}/capture-failure")
async def save_capture_failure(
    result_id: str, body: CaptureFailureIn, request: Request,
    db: AsyncSession = Depends(get_db),
):
    account_id = require_account_id(request)
    row = (await db.execute(
        select(TestResult, TestRun)
        .join(TestRun, TestRun.id == TestResult.run_id)
        .where(TestResult.id == result_id, TestRun.account_id == account_id)
    )).first()
    if not row:
        raise HTTPException(status_code=404, detail="任务结果不存在")
    result, run = row
    if run.status in {"pending", "queued", "preparing", "running"}:
        raise HTTPException(status_code=409, detail="任务尚未结束，暂不能确认结果采集状态")
    result.result_capture_status = "failed"
    result.result_capture_error = body.message.strip()
    result.result_capture_metadata_json = _dump(body.capture_metadata)
    await db.commit()
    return {"result_id": result.id, "capture_status": "failed", "error": result.result_capture_error}
