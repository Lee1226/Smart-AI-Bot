"""Unified, account-scoped read interface for corpus assets.

Media-specific management endpoints remain authoritative. This router exposes
a stable reference envelope for consumers such as test-case input selectors.
"""
from __future__ import annotations

import json

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from auth.access import require_account_id
from db.audio_models import AudioCorpus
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
    """List assets through a media-neutral response shape.

    Audio is the first registered adapter. Unsupported media types are rejected
    explicitly rather than silently returning an incomplete mixed-media list.
    """
    account_id = require_account_id(request)
    normalized_type = media_type.strip().lower()
    if normalized_type != "audio":
        raise HTTPException(status_code=422, detail=f"暂不支持查询 {normalized_type or '未知'} 类型语料")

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
        "supported_media_types": ["audio"],
        "items": [
            {
                "source": "audio_corpus",
                "asset_id": item.id,
                "media_type": "audio",
                "name": item.name,
                "mime_type": item.mime_type,
                "size_bytes": item.size_bytes,
                "duration_seconds": item.duration_seconds,
                "transcript": item.transcript or "",
                "language": item.language or "zh-CN",
                "category": item.category or "general",
                "tags": json.loads(item.tags_json or "[]"),
                "created_at": item.created_at.isoformat(),
            }
            for item in rows
        ],
    }
