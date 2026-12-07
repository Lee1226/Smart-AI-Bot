"""Account-scoped audio corpus upload, listing and playback-device APIs."""
from __future__ import annotations

import asyncio
import hashlib
import json
import uuid
from datetime import datetime
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from auth.access import require_account_id
from core.audio_player import list_output_devices
from db.audio_models import AudioCorpus
from db.models import ExecutionPlan, TestCase, TestSuite
from core.corpus_refs import audio_corpus_ids
from db.database import AsyncSessionLocal

router = APIRouter(prefix="/api/audio-corpus", tags=["audio-corpus"])

MAX_AUDIO_BYTES = 50 * 1024 * 1024
ALLOWED_EXTENSIONS = {".wav", ".mp3", ".flac", ".ogg"}
AUDIO_ROOT = Path(__file__).resolve().parent.parent / "data" / "audio_corpus"


async def get_db():
    async with AsyncSessionLocal() as session:
        yield session


class AudioCorpusOut(BaseModel):
    id: str
    name: str
    original_filename: str
    format: str
    mime_type: str
    size_bytes: int
    duration_seconds: float
    transcript: str
    expected_result: str
    category: str
    language: str
    created_at: str
    usage_count: int = 0
    tags: list[str] = []


def _normalize_tags(values) -> list[str]:
    if isinstance(values, str):
        try:
            values = json.loads(values)
        except (TypeError, ValueError):
            values = values.split(",")
    if not isinstance(values, list):
        return []
    result = []
    seen = set()
    for value in values:
        tag = str(value or "").strip()[:40]
        key = tag.casefold()
        if tag and key not in seen:
            result.append(tag)
            seen.add(key)
        if len(result) >= 20:
            break
    return result


def _out(item: AudioCorpus, usage_count: int = 0) -> AudioCorpusOut:
        id=item.id,
        name=item.name,
        original_filename=item.original_filename,
        format=item.format,
        mime_type=item.mime_type,
        size_bytes=item.size_bytes,
        duration_seconds=item.duration_seconds,
        transcript=item.transcript or "",
        expected_result=item.expected_result or "",
        category=item.category or "general",
        language=item.language or "zh-CN",
        created_at=item.created_at.isoformat(),
        usage_count=usage_count,
        tags=_normalize_tags(item.tags_json or "[]"),
    )


def _account_storage_dir(account_id: str) -> Path:
    account_key = hashlib.sha256(account_id.encode("utf-8")).hexdigest()[:24]
    return AUDIO_ROOT / account_key


class AudioCorpusPage(BaseModel):
    items: list[AudioCorpusOut]
    total: int
    page: int
    page_size: int
    total_pages: int
    categories: list[str]
    total_duration_seconds: float
    referenced_count: int


@router.get("", response_model=AudioCorpusPage)
async def list_audio_corpus(
    request: Request,
    q: str = "",
    category: str = "",
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    db: AsyncSession = Depends(get_db),
):
    account_id = require_account_id(request)
    base = select(AudioCorpus).where(AudioCorpus.account_id == account_id)
    keyword_text = q.strip()
    if keyword_text:
        keyword = f"%{keyword_text}%"
        base = base.where(
            AudioCorpus.name.ilike(keyword)
            | AudioCorpus.original_filename.ilike(keyword)
            | AudioCorpus.transcript.ilike(keyword)
            | AudioCorpus.expected_result.ilike(keyword)
            | AudioCorpus.tags_json.ilike(keyword)
        )
    category_text = category.strip()
    if category_text and category_text != "all":
        base = base.where(AudioCorpus.category == category_text)

    total = int((await db.execute(
        select(func.count()).select_from(base.subquery())
    )).scalar_one())
    category_rows = (await db.execute(
        select(AudioCorpus.category)
        .where(AudioCorpus.account_id == account_id)
        .distinct()
        .order_by(AudioCorpus.category.asc())
    )).scalars().all()
    categories = sorted({(value or "general") for value in category_rows})
    rows = (await db.execute(
        base.order_by(AudioCorpus.created_at.desc(), AudioCorpus.id.desc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    )).scalars().all()

    # Count references across plans and test-case input configurations. The
    # count is a reference count, not merely the number of plans containing it.
    plans = (await db.execute(select(ExecutionPlan.steps_json).where(
        ExecutionPlan.account_id == account_id
    ))).scalars().all()
    usage: dict[str, int] = {}
    for raw_steps in plans:
        try:
            steps = json.loads(raw_steps or "[]")
        except (TypeError, json.JSONDecodeError):
            continue
        if not isinstance(steps, list):
            continue
        for step in steps:
            args = step.get("args") if isinstance(step, dict) else None
            turns = args.get("turns") if isinstance(args, dict) else None
            if isinstance(turns, list):
                for turn in turns:
                    corpus_id = str(turn.get("corpus_id") or "") if isinstance(turn, dict) else ""
                    if corpus_id:
                        usage[corpus_id] = usage.get(corpus_id, 0) + 1

    cases = (await db.execute(
        select(TestCase.input_config_json)
        .outerjoin(TestSuite, TestSuite.id == TestCase.suite_id)
        .where((TestCase.account_id == account_id) | (TestSuite.account_id == account_id))
    )).scalars().all()
    for raw_config in cases:
        for corpus_id in audio_corpus_ids(raw_config):
            usage[corpus_id] = usage.get(corpus_id, 0) + 1

    total_duration = float((await db.execute(
        select(func.coalesce(func.sum(AudioCorpus.duration_seconds), 0.0))
        .where(AudioCorpus.account_id == account_id)
    )).scalar_one())
    referenced_count = 0
    if usage:
        referenced_count = int((await db.execute(
            select(func.count()).select_from(AudioCorpus).where(
                AudioCorpus.account_id == account_id,
                AudioCorpus.id.in_(list(usage.keys())),
            )
        )).scalar_one())

    return AudioCorpusPage(
        items=[_out(row, usage.get(row.id, 0)) for row in rows],
        total=total,
        page=page,
        page_size=page_size,
        total_pages=max(1, (total + page_size - 1) // page_size),
        categories=categories,
        total_duration_seconds=total_duration,
        referenced_count=referenced_count,
    )

@router.get("/output-devices")
async def audio_output_devices(request: Request):
    require_account_id(request)
    try:
        devices = await asyncio.to_thread(list_output_devices)
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return {"devices": devices}


@router.post("", response_model=AudioCorpusOut, status_code=201)
async def upload_audio_corpus(
    request: Request,
    file: UploadFile = File(...),
    name: str = Form(""),
    transcript: str = Form(""),
    expected_result: str = Form(""),
    category: str = Form("general"),
    language: str = Form("zh-CN"),
    tags: str = Form("[]"),
    db: AsyncSession = Depends(get_db),
):
    account_id = require_account_id(request)
    original_filename = Path(file.filename or "audio").name
    extension = Path(original_filename).suffix.lower()
    if extension not in ALLOWED_EXTENSIONS:
        raise HTTPException(status_code=415, detail="仅支持 WAV、MP3、FLAC、OGG 音频文件")

    content = await file.read(MAX_AUDIO_BYTES + 1)
    if not content:
        raise HTTPException(status_code=400, detail="音频文件为空")
    if len(content) > MAX_AUDIO_BYTES:
        raise HTTPException(status_code=413, detail="音频文件不能超过 50 MB")

    item_id = __import__("uuid").uuid4().hex
    directory = _account_storage_dir(account_id)
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / f"{item_id}{extension}"
    target.write_bytes(content)

    try:
        import soundfile as sf
        info = await asyncio.to_thread(sf.info, str(target))
        duration = float(info.duration)
        if duration <= 0:
            raise ValueError("音频时长无效")
    except Exception as exc:
        target.unlink(missing_ok=True)
        raise HTTPException(status_code=415, detail=f"音频格式无法解码或文件已损坏：{exc}") from exc

    item = AudioCorpus(
        id=item_id,
        account_id=account_id,
        name=(name or original_filename).strip()[:200],
        original_filename=original_filename[:255],
        storage_path=str(target),
        format=extension.lstrip("."),
        mime_type=file.content_type or "application/octet-stream",
        size_bytes=len(content),
        duration_seconds=round(duration, 3),
        transcript=transcript.strip(),
        expected_result=expected_result.strip(),
        category=(category or "general").strip()[:80],
        language=(language or "zh-CN").strip()[:32],
        tags_json=json.dumps(_normalize_tags(tags), ensure_ascii=False),
    )
    db.add(item)
    try:
        await db.commit()
        await db.refresh(item)
    except Exception:
        await db.rollback()
        target.unlink(missing_ok=True)
        raise
    return _out(item)


class AudioCorpusUpdate(BaseModel):
    name: str
    transcript: str = ""
    expected_result: str = ""
    category: str = "general"
    language: str = "zh-CN"
    tags: list[str] = []


@router.put("/{audio_id}", response_model=AudioCorpusOut)
async def update_audio_corpus(
    audio_id: str, body: AudioCorpusUpdate, request: Request, db: AsyncSession = Depends(get_db)
):
    account_id = require_account_id(request)
    item = (await db.execute(select(AudioCorpus).where(
        AudioCorpus.id == audio_id, AudioCorpus.account_id == account_id
    ))).scalar_one_or_none()
    if not item:
        raise HTTPException(status_code=404, detail="音频语料不存在")
    name = body.name.strip()
    if not name:
        raise HTTPException(status_code=422, detail="音频名称不能为空")
    item.name = name[:200]
    item.transcript = body.transcript.strip()
    item.expected_result = body.expected_result.strip()
    item.category = (body.category or "general").strip()[:80]
    item.language = (body.language or "zh-CN").strip()[:32]
    item.tags_json = json.dumps(_normalize_tags(body.tags), ensure_ascii=False)
    await db.commit()
    await db.refresh(item)
    return _out(item)


@router.get("/{audio_id}/file")
async def download_audio_corpus(audio_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    account_id = require_account_id(request)
    item = (await db.execute(select(AudioCorpus).where(
        AudioCorpus.id == audio_id, AudioCorpus.account_id == account_id
    ))).scalar_one_or_none()
    if not item:
        raise HTTPException(status_code=404, detail="音频语料不存在")
    path = Path(item.storage_path).resolve()
    if not path.is_file() or not path.is_relative_to(AUDIO_ROOT.resolve()):
        raise HTTPException(status_code=404, detail="音频文件不存在")
    return FileResponse(path, media_type=item.mime_type, filename=item.original_filename)


@router.delete("/{audio_id}", status_code=204)
async def delete_audio_corpus(audio_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    account_id = require_account_id(request)
    item = (await db.execute(select(AudioCorpus).where(
        AudioCorpus.id == audio_id, AudioCorpus.account_id == account_id
    ))).scalar_one_or_none()
    if not item:
        raise HTTPException(status_code=404, detail="音频语料不存在")
    plans = (await db.execute(select(ExecutionPlan.steps_json).where(
        ExecutionPlan.account_id == account_id
    ))).scalars().all()
    for raw_steps in plans:
        try:
            steps = json.loads(raw_steps or "[]")
        except (TypeError, json.JSONDecodeError):
            continue
        for step in steps if isinstance(steps, list) else []:
            args = step.get("args") if isinstance(step, dict) else None
            turns = args.get("turns") if isinstance(args, dict) else None
            if isinstance(turns, list) and any(
                isinstance(turn, dict) and str(turn.get("corpus_id") or "") == audio_id
                for turn in turns
            ):
                raise HTTPException(status_code=409, detail="该音频语料仍被执行计划引用，请先从相关执行计划中移除后再删除")

    # Prevent deleting assets selected as test-case inputs. Keep this check
    # account-scoped and independent of execution-plan audio_play references.
    case_configs = (await db.execute(
        select(TestCase.input_config_json)
        .outerjoin(TestSuite, TestSuite.id == TestCase.suite_id)
        .where((TestCase.account_id == account_id) | (TestSuite.account_id == account_id))
    )).scalars().all()
    if any(audio_id in audio_corpus_ids(raw_config) for raw_config in case_configs):
        raise HTTPException(
            status_code=409,
            detail="该音频语料仍被测试用例输入配置引用，请先从相关测试用例中移除后再删除",
        )

    path = Path(item.storage_path).resolve()
    if not path.is_relative_to(AUDIO_ROOT.resolve()):
        raise HTTPException(status_code=500, detail="音频文件存储路径异常，已阻止删除")
    await db.delete(item)
    await db.commit()
    path.unlink(missing_ok=True)


class AudioCorpusBatchDelete(BaseModel):
    ids: list[str]


class AudioCorpusCategoryRename(BaseModel):
    new_name: str


def _safe_audio_path(raw_path: str) -> Path:
    path = Path(raw_path).resolve()
    if not path.is_relative_to(AUDIO_ROOT.resolve()):
        raise HTTPException(status_code=500, detail="音频文件存储路径异常，已阻止文件操作")
    return path


async def _assert_audio_not_referenced(db: AsyncSession, account_id: str, audio_ids: set[str]):
    if not audio_ids:
        return
    plans = (await db.execute(select(ExecutionPlan.steps_json).where(
        ExecutionPlan.account_id == account_id
    ))).scalars().all()
    for raw_steps in plans:
        try:
            steps = json.loads(raw_steps or "[]")
        except (TypeError, ValueError):
            continue
        for step in steps if isinstance(steps, list) else []:
            args = step.get("args") if isinstance(step, dict) else None
            turns = args.get("turns") if isinstance(args, dict) else None
            if isinstance(turns, list) and any(
                isinstance(turn, dict) and str(turn.get("corpus_id") or "") in audio_ids
                for turn in turns
            ):
                raise HTTPException(status_code=409, detail="所选音频语料仍被执行计划引用，请先解除引用")

    case_configs = (await db.execute(
        select(TestCase.input_config_json)
        .outerjoin(TestSuite, TestSuite.id == TestCase.suite_id)
        .where((TestCase.account_id == account_id) | (TestSuite.account_id == account_id))
    )).scalars().all()
    for raw_config in case_configs:
        if audio_ids.intersection(audio_corpus_ids(raw_config)):
            raise HTTPException(status_code=409, detail="所选音频语料仍被测试用例输入配置引用，请先解除引用")


def _inspect_audio_file(path: Path) -> float:
    import soundfile as sf
    info = sf.info(str(path))
    duration = float(info.duration)
    if duration <= 0:
        raise ValueError("音频时长无效")
    return duration


@router.put("/categories/{category_name}")
async def rename_audio_corpus_category(
    category_name: str, body: AudioCorpusCategoryRename, request: Request,
    db: AsyncSession = Depends(get_db),
):
    account_id = require_account_id(request)
    old_name = category_name.strip()
    new_name = body.new_name.strip()
    if not old_name or not new_name or len(new_name) > 80:
        raise HTTPException(status_code=422, detail="分类名称不能为空且不能超过 80 个字符")
    if old_name == new_name:
        return {"updated": 0, "category": new_name}
    rows = (await db.execute(select(AudioCorpus).where(
        AudioCorpus.account_id == account_id, AudioCorpus.category == old_name
    ))).scalars().all()
    for row in rows:
        row.category = new_name
    await db.commit()
    return {"updated": len(rows), "category": new_name}


@router.post("/batch", response_model=list[AudioCorpusOut], status_code=201)
async def batch_upload_audio_corpus(
    request: Request,
    files: list[UploadFile] = File(...),
    category: str = Form("general"),
    language: str = Form("zh-CN"),
    db: AsyncSession = Depends(get_db),
):
    account_id = require_account_id(request)
    if not files or len(files) > 20:
        raise HTTPException(status_code=422, detail="一次最多上传 20 个音频文件")
    staged_paths: list[Path] = []
    items: list[AudioCorpus] = []
    total_bytes = 0
    try:
        for upload in files:
            filename = Path(upload.filename or "audio").name
            extension = Path(filename).suffix.lower()
            if extension not in ALLOWED_EXTENSIONS:
                raise HTTPException(status_code=415, detail=f"{filename}：仅支持 WAV、MP3、FLAC、OGG")
            content = await upload.read(MAX_AUDIO_BYTES + 1)
            if not content:
                raise HTTPException(status_code=400, detail=f"{filename}：音频文件为空")
            if len(content) > MAX_AUDIO_BYTES:
                raise HTTPException(status_code=413, detail=f"{filename}：单个文件不能超过 50 MB")
            total_bytes += len(content)
            if total_bytes > 200 * 1024 * 1024:
                raise HTTPException(status_code=413, detail="单次批量上传总大小不能超过 200 MB")
            item_id = uuid.uuid4().hex
            directory = _account_storage_dir(account_id)
            directory.mkdir(parents=True, exist_ok=True)
            target = directory / f"{item_id}{extension}"
            target.write_bytes(content)
            staged_paths.append(target)
            try:
                duration = await asyncio.to_thread(_inspect_audio_file, target)
            except Exception as exc:
                raise HTTPException(status_code=415, detail=f"{filename}：音频格式无法解码或文件已损坏") from exc
            items.append(AudioCorpus(
                id=item_id, account_id=account_id,
                name=filename.rsplit(".", 1)[0][:200],
                original_filename=filename[:255], storage_path=str(target),
                format=extension.lstrip("."), mime_type=upload.content_type or "application/octet-stream",
                size_bytes=len(content), duration_seconds=round(duration, 3),
                transcript="", expected_result="", category=(category or "general").strip()[:80],
                language=(language or "zh-CN").strip()[:32], tags_json="[]",
            ))
        db.add_all(items)
        await db.commit()
        for item in items:
            await db.refresh(item)
        return [_out(item) for item in items]
    except Exception:
        await db.rollback()
        for path in staged_paths:
            path.unlink(missing_ok=True)
        raise


@router.post("/batch-delete", status_code=204)
async def batch_delete_audio_corpus(
    body: AudioCorpusBatchDelete, request: Request, db: AsyncSession = Depends(get_db)
):
    account_id = require_account_id(request)
    ids = {str(value).strip() for value in body.ids if str(value).strip()}
    if not ids:
        raise HTTPException(status_code=422, detail="请至少选择一条音频语料")
    if len(ids) > 100:
        raise HTTPException(status_code=422, detail="单次最多删除 100 条音频语料")
    rows = (await db.execute(select(AudioCorpus).where(
        AudioCorpus.account_id == account_id, AudioCorpus.id.in_(ids)
    ))).scalars().all()
    if len(rows) != len(ids):
        raise HTTPException(status_code=404, detail="部分音频语料不存在或无权访问")
    await _assert_audio_not_referenced(db, account_id, ids)
    paths = [_safe_audio_path(row.storage_path) for row in rows]
    for row in rows:
        await db.delete(row)
    await db.commit()
    for path in paths:
        path.unlink(missing_ok=True)


@router.get("/{audio_id}", response_model=AudioCorpusOut)
async def get_audio_corpus(audio_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    account_id = require_account_id(request)
    item = (await db.execute(select(AudioCorpus).where(
        AudioCorpus.id == audio_id, AudioCorpus.account_id == account_id
    ))).scalar_one_or_none()
    if item is None:
        raise HTTPException(status_code=404, detail="音频语料不存在")
    return _out(item)


@router.put("/{audio_id}/file", response_model=AudioCorpusOut)
async def replace_audio_corpus_file(
    audio_id: str, request: Request, file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
):
    account_id = require_account_id(request)
    item = (await db.execute(select(AudioCorpus).where(
        AudioCorpus.id == audio_id, AudioCorpus.account_id == account_id
    ))).scalar_one_or_none()
    if item is None:
        raise HTTPException(status_code=404, detail="音频语料不存在")
    filename = Path(file.filename or "audio").name
    extension = Path(filename).suffix.lower()
    if extension not in ALLOWED_EXTENSIONS:
        raise HTTPException(status_code=415, detail="仅支持 WAV、MP3、FLAC、OGG 音频文件")
    content = await file.read(MAX_AUDIO_BYTES + 1)
    if not content:
        raise HTTPException(status_code=400, detail="音频文件为空")
    if len(content) > MAX_AUDIO_BYTES:
        raise HTTPException(status_code=413, detail="音频文件不能超过 50 MB")
    directory = _account_storage_dir(account_id)
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / f"{uuid.uuid4().hex}{extension}"
    target.write_bytes(content)
    try:
        duration = await asyncio.to_thread(_inspect_audio_file, target)
    except Exception as exc:
        target.unlink(missing_ok=True)
        raise HTTPException(status_code=415, detail="音频格式无法解码或文件已损坏") from exc
    old_path = _safe_audio_path(item.storage_path)
    item.storage_path = str(target)
    item.original_filename = filename[:255]
    item.format = extension.lstrip(".")
    item.mime_type = file.content_type or "application/octet-stream"
    item.size_bytes = len(content)
    item.duration_seconds = round(duration, 3)
    try:
        await db.commit()
        await db.refresh(item)
    except Exception:
        await db.rollback()
        target.unlink(missing_ok=True)
        raise
    if old_path != target:
        old_path.unlink(missing_ok=True)
    return _out(item)
