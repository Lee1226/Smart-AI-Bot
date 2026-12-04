"""Shared parsing helpers for typed test-case corpus references.

The storage models remain media-specific (AudioCorpus today); this module only
normalizes the reference envelope used by test cases and future corpus adapters.
"""
from __future__ import annotations

import json
from typing import Any


def parse_input_config(raw: str | dict[str, Any] | None) -> dict[str, Any]:
    """Return a safe, versioned input-config object without mutating its caller."""
    if isinstance(raw, dict):
        value = dict(raw)
    else:
        try:
            value = json.loads(raw or "{}")
        except (TypeError, ValueError):
            value = {}
    if not isinstance(value, dict):
        value = {}
    value.setdefault("version", 1)
    items = value.get("items")
    value["items"] = items if isinstance(items, list) else []
    return value


def audio_corpus_ids(raw: str | dict[str, Any] | None) -> set[str]:
    """Collect explicit audio-corpus asset references from a test-case config.

    Canonical references use media_type='audio', source='audio_corpus', and
    asset_id. corpus_id is accepted as a transitional alias for audio items.
    """
    result: set[str] = set()
    for item in parse_input_config(raw)["items"]:
        if not isinstance(item, dict):
            continue
        media_type = str(item.get("media_type") or "").strip().lower()
        source = str(item.get("source") or "").strip().lower()
        if media_type != "audio":
            continue
        if source not in {"audio_corpus", "audio-corpus"}:
            continue
        asset_id = str(item.get("asset_id") or item.get("corpus_id") or "").strip()
        if asset_id:
            result.add(asset_id)
    return result
