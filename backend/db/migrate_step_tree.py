"""One-time migration: legacy flat TestCase rows -> StepNode tree.

Idempotent per suite: a suite that already has StepNode rows is skipped.
"""
from __future__ import annotations

import json
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from core.step_tree import BuiltNode, LegacyCase, build_tree_from_cases
from db.models import StepNode, TestCase, TestSuite


def _checkpoints(raw: str) -> list[tuple]:
    if not raw:
        return []
    try:
        items = json.loads(raw)
    except Exception:
        return []
    out = []
    for it in items if isinstance(items, list) else []:
        if isinstance(it, dict):
            a = str(it.get("action", "")).strip()
            e = str(it.get("expected", "")).strip()
            if a and e:
                out.append((a, e))
    return out


async def migrate_suite_to_step_tree(session: AsyncSession, suite_id: str) -> int:
    """Materialize a suite's flat cases into StepNode rows. Returns nodes created.

    No-op (returns 0) if the suite already has StepNode rows.
    """
    suite = await session.get(TestSuite, suite_id)
    cases = (await session.execute(
        select(TestCase).where(TestCase.suite_id == suite_id).order_by(TestCase.order)
    )).scalars().all()

    # Recorded suites keep executable actions in replay_steps. Recording data
    # must never be materialized into the AI step tree, and reading a suite
    # must not delete existing user-authored nodes.
    if suite and suite.source_format == "recorded":
        return 0

    existing = (await session.execute(
        select(StepNode.id).where(StepNode.suite_id == suite_id).limit(1)
    )).first()
    if existing is not None:
        return 0
    if not cases:
        return 0

    created = 0

    async def _persist(node: BuiltNode, parent_id: str | None, case_id: str) -> None:
        nonlocal created
        row = StepNode(
            suite_id=suite_id, test_case_id=case_id, parent_id=parent_id,
            action=node.action, expected=node.expected, order=node.order,
            loop_task=node.loop_task,
        )
        session.add(row)
        await session.flush()
        created += 1
        for child in node.children:
            await _persist(child, row.id, case_id)

    # Each TestCase owns its own forest. Do not merge shared path prefixes
    # across different cases: ownership must remain unambiguous.
    for case in cases:
        legacy = LegacyCase(
            path=case.path, expected=case.expected or "", case_id=case.id,
            loop_task=bool(getattr(case, "loop_task", False)),
            checkpoints=_checkpoints(case.checkpoints or ""),
        )
        for root in build_tree_from_cases([legacy]):
            await _persist(root, None, case.id)

    await session.commit()
    return created
