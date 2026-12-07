"""Account-scoped read adapter for all corpus asset types."""
from __future__ import annotations

import json

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from auth.access import require_account_id
from db.audio_models import AudioCorpus
from db.corpus_models import CorpusAsset
from db.database import AsyncSessionLocal

router = APIRouter(prefix="/api/corpus", tags=["corpus"])


async def get_db():
    async with AsyncSessionLocal() as session:
        yield session


@router.get("/assets")
async def list_corpus_assets(
    request: Request,
    media_type: str = Query(default="audio"),
    q: str = Query(default="", max_length=200),
    limit: int = Query(default=100, ge=1, le=500),
    db: AsyncSession = Depends(get_db),
):
    account_id = require_account_id(request)
    normalized_type = media_type.strip().lower()
    if normalized_type == "audio":
        statement = select(AudioCorpus).where(AudioCorpus.account_id == account_id)
        keyword_text = q.strip()
        if keyword_text:
            keyword = f"%{keyword_text}%"
            statement = statement.where(
                AudioCorpus.name.ilike(keyword)
                | AudioCorpus.original_filename.ilike(keyword)
                | AudioCorpus.transcript.ilike(keyword)
                | AudioCorpus.tags_json.ilike(keyword)
            )
        rows = (await db.execute(
            statement.order_by(AudioCorpus.created_at.desc()).limit(limit)
        )).scalars().all()
        return {
            "media_type": "audio",
            "supported_media_types": ["text", "image", "audio", "video", "file"],
            "items": [{
                "source": "audio_corpus", "asset_id": item.id, "media_type": "audio",
                "name": item.name, "mime_type": item.mime_type, "size_bytes": item.size_bytes,
                "duration_seconds": item.duration_seconds, "transcript": item.transcript or "",
                "language": item.language or "zh-CN", "category": item.category or "general",
                "tags": json.loads(item.tags_json or "[]"), "created_at": item.created_at.isoformat(),
            } for item in rows],
        }
    if normalized_type not in {"text", "image", "video", "file"}:
        raise HTTPException(status_code=422, detail=f"暂不支持查询 {normalized_type or '未知'} 类型语料")
    statement = select(CorpusAsset).where(
        CorpusAsset.account_id == account_id, CorpusAsset.media_type == normalized_type
    )
    if q.strip():
        keyword = f"%{q.strip()}%"
        statement = statement.where(
            CorpusAsset.name.ilike(keyword) | CorpusAsset.content.ilike(keyword)
            | CorpusAsset.original_filename.ilike(keyword) | CorpusAsset.tags_json.ilike(keyword)
        )
    rows = (await db.execute(
        statement.order_by(CorpusAsset.created_at.desc()).limit(limit)
    )).scalars().all()
    return {
        "media_type": normalized_type,
        "supported_media_types": ["text", "image", "audio", "video", "file"],
        "items": [{
            "source": f"{normalized_type}_corpus", "asset_id": item.id,
            "media_type": normalized_type, "name": item.name, "content": item.content or "",
            "mime_type": item.mime_type, "size_bytes": item.size_bytes,
            "category": item.category or "general", "tags": json.loads(item.tags_json or "[]"),
            "created_at": item.created_at.isoformat(),
        } for item in rows],
    }
