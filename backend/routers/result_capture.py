"""Configuration and normalized business-result ingestion for AI quality rating.

This module deliberately does not execute device navigation itself. It defines the
stable contract used by future UI-tree, visual and file capture adapters.
"""
import json
from datetime import datetime
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from auth.access import require_account_id
from db.database import AsyncSessionLocal
from db.models import TestResult, TestRun

router = APIRouter(prefix="/api/result-capture", tags=["result-capture"])


async def get_db():
    async with AsyncSessionLocal() as session:
        yield session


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
