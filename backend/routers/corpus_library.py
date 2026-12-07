"""Management API for text, image, video and document corpus assets."""
from __future__ import annotations

import json
import uuid
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from auth.access import require_account_id
from db.audio_models import AudioCorpus
from db.corpus_models import CorpusAsset
from db.database import AsyncSessionLocal
from db.models import TestCase, TestSuite
from core.corpus_refs import parse_input_config

router = APIRouter(prefix="/api/corpus-library", tags=["corpus-library"])
MEDIA_TYPES = {"text", "image", "video", "file"}
ROOT = Path(__file__).resolve().parent.parent / "data" / "corpus_assets"
MAX_FILE_BYTES = 200 * 1024 * 1024
ALLOWED = {
    "image": {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"},
    "video": {".mp4", ".mov", ".webm", ".mkv"},
    "file": {".pdf", ".txt", ".md", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".csv", ".json"},
}


async def get_db():
    async with AsyncSessionLocal() as session:
        yield session


def _tags(raw) -> list[str]:
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except (TypeError, ValueError):
            raw = raw.split(",")
    if not isinstance(raw, list):
        return []
    result, seen = [], set()
    for value in raw:
        tag = str(value or "").strip()[:40]
        key = tag.casefold()
        if tag and key not in seen:
            result.append(tag)
            seen.add(key)
        if len(result) == 20:
            break
    return result


def _account_dir(account_id: str) -> Path:
    import hashlib
    key = hashlib.sha256(account_id.encode("utf-8")).hexdigest()[:24]
    return ROOT / key


def _safe_path(raw: Optional[str]) -> Path:
    if not raw:
        raise HTTPException(status_code=404, detail="语料文件不存在")
    path = Path(raw).resolve()
    if not path.is_relative_to(ROOT.resolve()):
        raise HTTPException(status_code=500, detail="语料文件存储路径异常，已阻止文件操作")
    return path


def _out(item: CorpusAsset, usage_count: int = 0) -> dict:
    return {
        "id": item.id, "media_type": item.media_type, "name": item.name,
        "content": item.content or "", "original_filename": item.original_filename or "",
        "mime_type": item.mime_type, "size_bytes": item.size_bytes,
        "category": item.category or "general", "tags": _tags(item.tags_json),
        "created_at": item.created_at.isoformat(), "usage_count": usage_count,
    }


async def _reference_cases(
    db: AsyncSession, account_id: str, media_type: str, ids: set[str]
) -> dict[str, list[dict]]:
    if not ids:
        return {}
    rows = (await db.execute(
        select(
            TestCase.id, TestCase.name, TestCase.path,
            TestSuite.id, TestSuite.name, TestCase.input_config_json,
        )
        .outerjoin(TestSuite, TestSuite.id == TestCase.suite_id)
        .where((TestCase.account_id == account_id) | (TestSuite.account_id == account_id))
    )).all()
    expected_source = f"{media_type}_corpus"
    references: dict[str, dict[str, dict]] = {asset_id: {} for asset_id in ids}
    for case_id, case_name, case_path, suite_id, suite_name, raw in rows:
        for item in parse_input_config(raw)["items"]:
            if not isinstance(item, dict) or item.get("media_type") != media_type:
                continue
            source = str(item.get("source") or "").strip().lower()
            if source not in {expected_source, expected_source.replace("_", "-")}:
                continue
            asset_id = str(item.get("asset_id") or "").strip()
            if asset_id not in references:
                continue
            references[asset_id][case_id] = {
                "test_case_id": case_id,
                "test_case_name": (case_name or case_path or "未命名测试用例").strip(),
                "suite_id": suite_id or "",
                "suite_name": suite_name or "未命名套件",
            }
    return {
        asset_id: sorted(items.values(), key=lambda item: (item["suite_name"], item["test_case_name"]))
        for asset_id, items in references.items()
    }


async def _usage_counts(db: AsyncSession, account_id: str, media_type: str, ids: set[str]) -> dict[str, int]:
    references = await _reference_cases(db, account_id, media_type, ids)
    return {asset_id: len(items) for asset_id, items in references.items()}


def _validate_type(media_type: str):
    value = media_type.strip().lower()
    if value not in MEDIA_TYPES:
        raise HTTPException(status_code=404, detail="不支持的语料类型")
    return value


class AssetUpdate(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    content: str = ""
    category: str = "general"
    tags: list[str] = Field(default_factory=list)


class CategoryRename(BaseModel):
    old_name: str
    new_name: str

class AssetBatchDelete(BaseModel):
    ids: list[str] = Field(default_factory=list)


@router.get("/{media_type}")
async def list_assets(
    media_type: str, request: Request, q: str = Query(default="", max_length=200),
    category: str = "", page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    db: AsyncSession = Depends(get_db),
):
    kind = _validate_type(media_type)
    account_id = require_account_id(request)
    query = select(CorpusAsset).where(
        CorpusAsset.account_id == account_id, CorpusAsset.media_type == kind
    )
    if q.strip():
        keyword = f"%{q.strip()}%"
        query = query.where(
            CorpusAsset.name.ilike(keyword) | CorpusAsset.content.ilike(keyword)
            | CorpusAsset.original_filename.ilike(keyword) | CorpusAsset.tags_json.ilike(keyword)
        )
    if category.strip() and category != "all":
        query = query.where(CorpusAsset.category == category.strip())
    total = int((await db.execute(select(func.count()).select_from(query.subquery()))).scalar_one())
    categories = (await db.execute(
        select(CorpusAsset.category).where(
            CorpusAsset.account_id == account_id, CorpusAsset.media_type == kind
        ).distinct().order_by(CorpusAsset.category)
    )).scalars().all()
    rows = (await db.execute(query.order_by(
        CorpusAsset.created_at.desc(), CorpusAsset.id.desc()
    ).offset((page - 1) * page_size).limit(page_size))).scalars().all()
    usage = await _usage_counts(db, account_id, kind, {row.id for row in rows})
    all_ids = set((await db.execute(select(CorpusAsset.id).where(
        CorpusAsset.account_id == account_id, CorpusAsset.media_type == kind
    ))).scalars().all())
    all_usage = await _usage_counts(db, account_id, kind, all_ids)
    return {
        "items": [_out(row, usage.get(row.id, 0)) for row in rows],
        "total": total, "page": page, "page_size": page_size,
        "total_pages": max(1, (total + page_size - 1) // page_size),
        "categories": sorted({value or "general" for value in categories}),
        "referenced_count": sum(1 for value in all_usage.values() if value > 0),
    }


@router.post("/{media_type}", status_code=201)
async def create_asset(
    media_type: str, request: Request, name: str = Form(""),
    content: str = Form(""), category: str = Form("general"),
    tags: str = Form("[]"), file: Optional[UploadFile] = File(None),
    db: AsyncSession = Depends(get_db),
):
    kind = _validate_type(media_type)
    account_id = require_account_id(request)
    display_name = name.strip()
    filename, mime_type, size, storage_path = "", "text/plain", 0, None
    body = content
    if kind == "text":
        if not body.strip():
            raise HTTPException(status_code=422, detail="文字内容不能为空")
        if len(body.encode("utf-8")) > 2 * 1024 * 1024:
            raise HTTPException(status_code=413, detail="单条文字语料不能超过 2 MB")
        size = len(body.encode("utf-8"))
        mime_type = "text/plain"
    else:
        if file is None:
            raise HTTPException(status_code=422, detail="请选择要上传的文件")
        filename = Path(file.filename or "upload").name
        extension = Path(filename).suffix.lower()
        if extension not in ALLOWED[kind]:
            raise HTTPException(status_code=415, detail=f"不支持的{kind}文件格式：{extension or '无扩展名'}")
        payload = await file.read(MAX_FILE_BYTES + 1)
        if not payload:
            raise HTTPException(status_code=400, detail="上传文件为空")
        if len(payload) > MAX_FILE_BYTES:
            raise HTTPException(status_code=413, detail="单个文件不能超过 200 MB")
        directory = _account_dir(account_id)
        directory.mkdir(parents=True, exist_ok=True)
        target = directory / f"{uuid.uuid4().hex}{extension}"
        target.write_bytes(payload)
        storage_path, size = str(target), len(payload)
        mime_type = file.content_type or "application/octet-stream"
        if not display_name:
            display_name = filename.rsplit(".", 1)[0]
    if not display_name:
        display_name = "未命名文字语料"
    item = CorpusAsset(
        account_id=account_id, media_type=kind, name=display_name[:200],
        content=body if kind == "text" else "", original_filename=filename,
        storage_path=storage_path, mime_type=mime_type, size_bytes=size,
        category=(category or "general").strip()[:80],
        tags_json=json.dumps(_tags(tags), ensure_ascii=False),
    )
    db.add(item)
    try:
        await db.commit()
        await db.refresh(item)
    except Exception:
        await db.rollback()
        if storage_path:
            Path(storage_path).unlink(missing_ok=True)
        raise
    return _out(item)


@router.get("/{media_type}/{asset_id}/references")
async def get_asset_references(
    media_type: str, asset_id: str, request: Request, db: AsyncSession = Depends(get_db)
):
    kind = _validate_type(media_type)
    account_id = require_account_id(request)
    item = (await db.execute(select(CorpusAsset.id).where(
        CorpusAsset.id == asset_id, CorpusAsset.account_id == account_id,
        CorpusAsset.media_type == kind,
    ))).scalar_one_or_none()
    if item is None:
        raise HTTPException(status_code=404, detail="语料不存在")
    references = await _reference_cases(db, account_id, kind, {asset_id})
    return {"items": references.get(asset_id, [])}


@router.get("/{media_type}/{asset_id}")
async def get_asset(media_type: str, asset_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    kind = _validate_type(media_type)
    account_id = require_account_id(request)
    item = (await db.execute(select(CorpusAsset).where(
        CorpusAsset.id == asset_id, CorpusAsset.account_id == account_id,
        CorpusAsset.media_type == kind,
    ))).scalar_one_or_none()
    if item is None:
        raise HTTPException(status_code=404, detail="语料不存在")
    usage = await _usage_counts(db, account_id, kind, {asset_id})
    return _out(item, usage.get(asset_id, 0))


@router.put("/{media_type}/{asset_id}")
async def update_asset(
    media_type: str, asset_id: str, body: AssetUpdate, request: Request,
    db: AsyncSession = Depends(get_db),
):
    kind = _validate_type(media_type)
    account_id = require_account_id(request)
    item = (await db.execute(select(CorpusAsset).where(
        CorpusAsset.id == asset_id, CorpusAsset.account_id == account_id,
        CorpusAsset.media_type == kind,
    ))).scalar_one_or_none()
    if item is None:
        raise HTTPException(status_code=404, detail="语料不存在")
    if not body.name.strip():
        raise HTTPException(status_code=422, detail="语料名称不能为空")
    item.name = body.name.strip()
    if kind == "text":
        if not body.content.strip():
            raise HTTPException(status_code=422, detail="文字内容不能为空")
        content_size = len(body.content.encode("utf-8"))
        if content_size > 2 * 1024 * 1024:
            raise HTTPException(status_code=413, detail="单条文字语料不能超过 2 MB")
        item.content = body.content
        item.size_bytes = content_size
    item.category = (body.category or "general").strip()[:80]
    item.tags_json = json.dumps(_tags(body.tags), ensure_ascii=False)
    await db.commit()
    await db.refresh(item)
    usage = await _usage_counts(db, account_id, kind, {asset_id})
    return _out(item, usage.get(asset_id, 0))


@router.put("/{media_type}/{asset_id}/file")
async def replace_asset_file(
    media_type: str, asset_id: str, request: Request, file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
):
    kind = _validate_type(media_type)
    if kind == "text":
        raise HTTPException(status_code=422, detail="文字语料不支持文件替换")
    account_id = require_account_id(request)
    item = (await db.execute(select(CorpusAsset).where(
        CorpusAsset.id == asset_id, CorpusAsset.account_id == account_id,
        CorpusAsset.media_type == kind,
    ))).scalar_one_or_none()
    if item is None:
        raise HTTPException(status_code=404, detail="语料不存在")
    filename = Path(file.filename or "upload").name
    extension = Path(filename).suffix.lower()
    if extension not in ALLOWED[kind]:
        raise HTTPException(status_code=415, detail="文件格式不受支持")
    old_path = _safe_path(item.storage_path)
    payload = await file.read(MAX_FILE_BYTES + 1)
    if not payload or len(payload) > MAX_FILE_BYTES:
        raise HTTPException(status_code=413, detail="文件为空或超过 200 MB")
    directory = _account_dir(account_id)
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / f"{uuid.uuid4().hex}{extension}"
    target.write_bytes(payload)
    item.original_filename, item.mime_type = filename[:255], file.content_type or "application/octet-stream"
    item.size_bytes, item.storage_path = len(payload), str(target)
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


@router.get("/{media_type}/{asset_id}/file")
async def get_asset_file(media_type: str, asset_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    kind = _validate_type(media_type)
    account_id = require_account_id(request)
    item = (await db.execute(select(CorpusAsset).where(
        CorpusAsset.id == asset_id, CorpusAsset.account_id == account_id,
        CorpusAsset.media_type == kind,
    ))).scalar_one_or_none()
    if item is None:
        raise HTTPException(status_code=404, detail="语料不存在")
    path = _safe_path(item.storage_path)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="语料文件不存在")
    return FileResponse(path, media_type=item.mime_type, filename=item.original_filename)


@router.delete("/{media_type}/{asset_id}", status_code=204)
async def delete_asset(media_type: str, asset_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    kind = _validate_type(media_type)
    account_id = require_account_id(request)
    item = (await db.execute(select(CorpusAsset).where(
        CorpusAsset.id == asset_id, CorpusAsset.account_id == account_id,
        CorpusAsset.media_type == kind,
    ))).scalar_one_or_none()
    if item is None:
        raise HTTPException(status_code=404, detail="语料不存在")
    usage = await _usage_counts(db, account_id, kind, {asset_id})
    if usage.get(asset_id, 0):
        raise HTTPException(status_code=409, detail="该语料仍被测试用例引用，请先解除引用")
    path = _safe_path(item.storage_path) if item.storage_path else None
    await db.delete(item)
    await db.commit()
    if path:
        path.unlink(missing_ok=True)


@router.post("/{media_type}/batch-delete", status_code=204)
async def batch_delete_assets(
    media_type: str, body: AssetBatchDelete, request: Request,
    db: AsyncSession = Depends(get_db),
):
    kind = _validate_type(media_type)
    account_id = require_account_id(request)
    ids = {str(value).strip() for value in body.ids if str(value).strip()}
    if not ids:
        raise HTTPException(status_code=422, detail="请至少选择一条语料")
    if len(ids) > 100:
        raise HTTPException(status_code=422, detail="单次最多删除 100 条语料")

    rows = (await db.execute(select(CorpusAsset).where(
        CorpusAsset.account_id == account_id,
        CorpusAsset.media_type == kind,
        CorpusAsset.id.in_(ids),
    ))).scalars().all()
    if len(rows) != len(ids):
        raise HTTPException(status_code=404, detail="部分语料不存在或无权访问")

    usage = await _usage_counts(db, account_id, kind, ids)
    referenced = [row for row in rows if usage.get(row.id, 0) > 0]
    if referenced:
        details = "、".join(
            f"{row.name}（引用 {usage[row.id]} 次）" for row in referenced[:8]
        )
        if len(referenced) > 8:
            details += f"等另外 {len(referenced) - 8} 条"
        raise HTTPException(
            status_code=409,
            detail=f"以下语料仍被测试用例引用，本次批量删除已取消：{details}",
        )

    paths = [_safe_path(row.storage_path) for row in rows if row.storage_path]
    for row in rows:
        await db.delete(row)
    await db.commit()
    for path in paths:
        path.unlink(missing_ok=True)


@router.put("/categories/{media_type}/rename")
async def rename_category(
    media_type: str, body: CategoryRename, request: Request,
    db: AsyncSession = Depends(get_db),
):
    kind = _validate_type(media_type)
    account_id = require_account_id(request)
    old_name, new_name = body.old_name.strip(), body.new_name.strip()
    if not old_name or not new_name or len(new_name) > 80:
        raise HTTPException(status_code=422, detail="分类名称不能为空且不能超过 80 个字符")
    rows = (await db.execute(select(CorpusAsset).where(
        CorpusAsset.account_id == account_id, CorpusAsset.media_type == kind,
        CorpusAsset.category == old_name,
    ))).scalars().all()
    for row in rows:
        row.category = new_name
    await db.commit()
    return {"updated": len(rows), "category": new_name}
