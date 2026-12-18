"""Test suite management — upload XMind/MD files, list suites and cases."""
import json
from dataclasses import asdict
from typing import List, Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy import and_, delete, func, not_, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from auth.access import require_account_id, require_node as require_owned_node
from core.step_tree import ChainItem, NodeRow, chain_to_node, clone_chain, dfs_run_targets, flatten_chain, resolve_links
from core.test_parser import Step, TestCaseData, parse_file
from core.suite_organizer import ImportDraft, organize_suite, source_cases, validate_coverage
from db.database import AsyncSessionLocal
from db.audio_models import AudioCorpus
from db.rating_models import TestCaseRatingBinding, AIQualityEvaluation
from core.corpus_refs import parse_input_config
from db.models import (
    QUICK_SUITE_FORMAT,
    QUICK_SUITE_PREFIX,
    INDEPENDENT_TREE_FORMAT,
    LessonLearned,
    StepNode,
    TestCase,
    ExecutionPlan,
    TestResult,
    TestRun,
    TestStepLog,
    TestSuite,
)

router = APIRouter(prefix="/api/suites", tags=["suites"])


async def get_db():
    async with AsyncSessionLocal() as session:
        yield session


class SuiteOut(BaseModel):
    id: str
    name: str
    source_format: str
    case_count: int
    created_at: str
    app_package: str = ""
    project_id: str = ""
    tag: str = ""


class SuiteListPage(BaseModel):
    total: int
    items: List[SuiteOut]
    tags: List[str]  # distinct tags in use (for the grouping sidebar)


class IndependentTreeOut(BaseModel):
    id: str
    name: str
    created_at: str
    node_count: int = 0


class CaseOut(BaseModel):
    id: str
    order: int
    name: str
    path: str
    expected: str
    reference_answer: str = ""
    input_config_json: str = '{"version":1,"items":[]}'
    parameters: str = ""
    # JSON list of {action, expected}; empty when the case is legacy single-expected.
    checkpoints: str = ""
    loop_task: bool = False  # repetitive task (quiz/bulk) — skips the L4 stuck backstop


async def validate_case_input_config(raw: str, account_id: str, db: AsyncSession) -> str:
    """Validate account-owned references for every supported corpus media type."""
    try:
        parsed = json.loads(raw or '{"version":1,"items":[]}')
    except (TypeError, ValueError):
        raise HTTPException(status_code=422, detail="输入素材配置不是有效的 JSON")
    if not isinstance(parsed, dict) or not isinstance(parsed.get("items", []), list):
        raise HTTPException(status_code=422, detail="输入素材配置格式不正确")
    config = parse_input_config(parsed)
    instruction_text = config.get("instruction_text", "")
    if not isinstance(instruction_text, str) or len(instruction_text) > 20000:
        raise HTTPException(status_code=422, detail="文字指令必须是文本且不能超过 20000 个字符")
    instruction_items = [
        item for item in config["items"]
        if isinstance(item, dict) and str(item.get("role") or "").strip().lower() == "task_instruction"
    ]
    instruction_mode = str(config.get("instruction_mode") or "").strip().lower()
    if not instruction_mode:
        instruction_mode = "audio" if instruction_items else "text"
    if instruction_mode not in {"text", "audio"}:
        raise HTTPException(status_code=422, detail="指令输入方式必须是 text 或 audio")
    if instruction_mode == "text" and instruction_items:
        raise HTTPException(status_code=422, detail="文本指令模式不能同时引用语音指令，请切换输入方式")
    if instruction_mode == "audio":
        if instruction_text.strip():
            raise HTTPException(status_code=422, detail="语音指令模式不能同时填写文字指令")
        if len(instruction_items) > 1:
            raise HTTPException(status_code=422, detail="语音指令模式只能选择一条音频语料")
    config["instruction_mode"] = instruction_mode
    config["instruction_text"] = instruction_text if instruction_mode == "text" else ""

    ids_by_type: dict[str, set[str]] = {}
    supported_types = {"text", "image", "audio", "video", "file"}
    for index, item in enumerate(config["items"]):
        if not isinstance(item, dict):
            raise HTTPException(status_code=422, detail=f"第 {index + 1} 个输入素材格式不正确")
        media_type = str(item.get("media_type") or "").strip().lower()
        source = str(item.get("source") or "").strip().lower()
        role = str(item.get("role") or "").strip().lower()
        if media_type not in supported_types:
            raise HTTPException(status_code=422, detail=f"第 {index + 1} 个输入素材类型不受支持")
        expected_source = f"{media_type}_corpus"
        if source not in {expected_source, expected_source.replace("_", "-")}:
            raise HTTPException(status_code=422, detail=f"第 {index + 1} 个输入素材来源无效")
        if role not in {"task_instruction", "processing_content"}:
            raise HTTPException(status_code=422, detail=f"第 {index + 1} 个输入素材用途无效")
        if role == "task_instruction" and media_type != "audio":
            raise HTTPException(status_code=422, detail="只有音频语料可以作为语音指令")
        asset_id = str(item.get("asset_id") or item.get("corpus_id") or "").strip()
        if not asset_id:
            raise HTTPException(status_code=422, detail=f"第 {index + 1} 个输入素材缺少语料 ID")
        item["media_type"] = media_type
        item["source"] = expected_source
        item["asset_id"] = asset_id
        item.pop("corpus_id", None)
        item["role"] = role
        ids_by_type.setdefault(media_type, set()).add(asset_id)

    for media_type, ids in ids_by_type.items():
        if media_type == "audio":
            from_model = AudioCorpus
            statement = select(from_model.id).where(
                from_model.account_id == account_id, from_model.id.in_(ids)
            )
        else:
            from db.corpus_models import CorpusAsset
            statement = select(CorpusAsset.id).where(
                CorpusAsset.account_id == account_id,
                CorpusAsset.media_type == media_type,
                CorpusAsset.id.in_(ids),
            )
        owned_ids = set((await db.execute(statement)).scalars().all())
        if owned_ids != ids:
            label = {"text": "文字", "image": "图片", "audio": "音频", "video": "视频", "file": "文件"}[media_type]
            raise HTTPException(status_code=422, detail=f"部分{label}语料不存在或不属于当前账户，请重新选择")
    return json.dumps(config, ensure_ascii=False)


class CaseRenameIn(BaseModel):
    name: str


class CaseIn(BaseModel):
    name: Optional[str] = None
    path: str
    expected: str = ""
    reference_answer: Optional[str] = Field(default=None, max_length=20000)
    input_config_json: str = '{"version":1,"items":[]}'
    parameters: str = ""  # JSON array: [{"key": "val"}, ...]
    checkpoints: str = ""  # JSON array: [{"action": "...", "expected": "..."}, ...]
    # repetitive task (quiz/bulk) — skips the L4 stuck backstop. None = leave
    # unchanged on update (callers that send a partial body, e.g. rename, must
    # not silently reset it).
    loop_task: Optional[bool] = None


# ── Step-tree node schemas ─────────────────────────────────────────────────────

class NodeOut(BaseModel):
    id: str
    suite_id: str
    test_case_id: Optional[str] = None
    parent_id: Optional[str] = None
    action: str
    expected: str = ""
    order: int = 0
    reversible: bool = True
    loop_task: bool = False
    ref_id: Optional[str] = None   # set on a live-link node
    ref_path: str = ""             # the source's root→node path (for display)


class NodeIn(BaseModel):
    parent_id: Optional[str] = None
    action: str
    expected: str = ""
    loop_task: bool = False


class NodePatch(BaseModel):
    action: Optional[str] = None
    expected: Optional[str] = None
    loop_task: Optional[bool] = None
    reversible: Optional[bool] = None


class MoveIn(BaseModel):
    new_parent_id: Optional[str] = None


class NodeSearchHit(BaseModel):
    node_id: str
    suite_id: str
    suite_name: str
    path: str
    expected: str


class CopyIn(BaseModel):
    source_node_id: str
    parent_id: Optional[str] = None
    link: bool = False   # True = live link (one ref node); False = snapshot copy


def visible_suite_clause():
    """Exclude internal quick-run containers from the user's suite library.

    New quick tasks use a dedicated source format.  The name check also hides
    containers created by older releases, while leaving imported XMind/Markdown
    files with a similar title visible.
    """
    return not_(or_(
        TestSuite.source_format == QUICK_SUITE_FORMAT,
        and_(
            TestSuite.source_format == "manual",
            TestSuite.name.startswith(QUICK_SUITE_PREFIX),
        ),
    ))


@router.get("", response_model=SuiteListPage)
async def list_suites(
    request: Request,
    q: str = "",
    tag: str = "",
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=10, le=100),
    db: AsyncSession = Depends(get_db),
):
    """List suites with optional name search (q), tag filter, and pagination."""
    stmt = select(TestSuite).where(visible_suite_clause())
    if request.state.account_id:
        stmt = stmt.where(TestSuite.account_id == request.state.account_id)
    if q:
        stmt = stmt.where(TestSuite.name.ilike(f"%{q}%"))
    if tag:
        stmt = stmt.where(TestSuite.tag == tag)

    total = await db.scalar(select(func.count()).select_from(stmt.subquery())) or 0

    offset = (page - 1) * page_size
    result = await db.execute(
        stmt.order_by(TestSuite.created_at.desc()).offset(offset).limit(page_size)
    )
    suites = result.scalars().all()

    out = []
    for s in suites:
        count_res = await db.execute(
            select(TestCase).where(TestCase.suite_id == s.id)
        )
        count = len(count_res.scalars().all())
        if s.source_format == "manual":
            count = await manual_case_count(db, s.id)
        out.append(SuiteOut(
            id=s.id,
            name=s.name,
            source_format=s.source_format,
            case_count=count,
            created_at=s.created_at.isoformat(),
            app_package=s.app_package or "", project_id=s.project_id or "",
            tag=s.tag or "",
        ))

    # Distinct tags in use (for the grouping sidebar), scoped to the account.
    tags_stmt = select(TestSuite.tag).where(
        TestSuite.tag != "",
        visible_suite_clause(),
    )
    if request.state.account_id:
        tags_stmt = tags_stmt.where(TestSuite.account_id == request.state.account_id)
    tags = sorted({t for (t,) in (await db.execute(tags_stmt.distinct())).all()})

    return SuiteListPage(total=total, items=out, tags=tags)


class ManualSuiteIn(BaseModel):
    name: str
    app_package: str = ""
    project_id: str = ""
    tag: str = ""


async def validate_project_assignment(project_id: str, request: Request, db):
    if project_id:
        from auth.access import require_operator
        from core.projects import get_project
        await require_operator(request, db)
        if not get_project(project_id):
            raise HTTPException(status_code=400, detail="Project not found")


async def manual_case_count(db: AsyncSession, suite_id: str) -> int:
    nodes = (await db.execute(select(StepNode).where(StepNode.suite_id == suite_id))).scalars().all()
    parents = {node.parent_id for node in nodes if node.parent_id}
    return sum(node.id not in parents for node in nodes)


@router.post("/manual", response_model=SuiteOut, status_code=201)
async def create_manual_suite(body: ManualSuiteIn, request: Request, db: AsyncSession = Depends(get_db)):
    name = body.name.strip()
    if not name or len(name) > 120 or name.startswith(QUICK_SUITE_PREFIX):
        raise HTTPException(status_code=422, detail="套件名称需为 1–120 个字符，且不能使用快速任务保留前缀")
    await validate_project_assignment(body.project_id.strip(), request, db)
    suite = TestSuite(project_id=body.project_id.strip(), name=name, source_format="manual", app_package=body.app_package.strip(),
                      tag=body.tag.strip(), account_id=request.state.account_id)
    db.add(suite)
    await db.commit()
    await db.refresh(suite)
    return SuiteOut(id=suite.id, name=suite.name, source_format=suite.source_format,
                    case_count=0, created_at=suite.created_at.isoformat(),
                    project_id=suite.project_id or "", app_package=suite.app_package, tag=suite.tag)


class StepTreeSuiteIn(BaseModel):
    name: str
    project_id: str = ""
    tag: str = ""


@router.post("/step-tree", response_model=SuiteOut, status_code=201)
async def create_step_tree_suite(body: StepTreeSuiteIn, request: Request, db: AsyncSession = Depends(get_db)):
    """Create a first-class suite whose content is the original multi-root step tree."""
    name = body.name.strip()
    if not name or len(name) > 120 or name.startswith(QUICK_SUITE_PREFIX):
        raise HTTPException(status_code=422, detail="套件名称需为 1–120 个字符")
    await validate_project_assignment(body.project_id.strip(), request, db)
    suite = TestSuite(
        project_id=body.project_id.strip(), name=name,
        source_format=INDEPENDENT_TREE_FORMAT, app_package="",
        tag=body.tag.strip(), account_id=request.state.account_id,
    )
    db.add(suite)
    await db.commit()
    await db.refresh(suite)
    return SuiteOut(
        id=suite.id, name=suite.name, source_format=suite.source_format,
        case_count=0, created_at=suite.created_at.isoformat(),
        project_id=suite.project_id or "", app_package=suite.app_package or "",
        tag=suite.tag or "",
    )


@router.post("", response_model=SuiteOut, status_code=201)
async def upload_suite(
    request: Request,
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
):
    filename = file.filename or "upload"
    content = await file.read()

    try:
        cases = parse_file(filename, content)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    if not cases:
        raise HTTPException(status_code=422, detail="No test cases found in file")

    ext = filename.rsplit(".", 1)[-1].lower()
    fmt = "xmind" if ext == "xmind" else "markdown"

    suite = TestSuite(name=filename, source_format=fmt, account_id=request.state.account_id)
    db.add(suite)
    await db.flush()  # get suite.id

    for i, c in enumerate(cases):
        checkpoints_json = ""
        if c.steps:
            checkpoints_json = json.dumps(
                [asdict(s) for s in c.steps], ensure_ascii=False
            )
        db.add(TestCase(
            suite_id=suite.id,
            name=c.name or c.expected or c.path,
            path=c.path,
            expected=c.expected,
            order=i,
            checkpoints=checkpoints_json,
            account_id=request.state.account_id,
        ))

    await db.commit()
    await db.refresh(suite)

    return SuiteOut(
        id=suite.id,
        name=suite.name,
        source_format=suite.source_format,
        case_count=len(cases),
        created_at=suite.created_at.isoformat(),
        project_id=suite.project_id or "", app_package=suite.app_package or "",
        tag=suite.tag or "",
    )


class SuitePatch(BaseModel):
    app_package: Optional[str] = None
    project_id: Optional[str] = None
    tag: Optional[str] = None


@router.patch("/{suite_id}", response_model=SuiteOut)
async def update_suite(suite_id: str, body: SuitePatch, request: Request, db: AsyncSession = Depends(get_db)):
    """Set the suite's target app package / grouping tag. Omitted fields are left unchanged."""
    suite = await db.get(TestSuite, suite_id)
    if not suite:
        raise HTTPException(status_code=404, detail="Suite not found")
    if body.project_id is not None:
        await validate_project_assignment(body.project_id.strip(), request, db)
        suite.project_id = body.project_id.strip()
    if body.app_package is not None:
        suite.app_package = body.app_package.strip()
    if body.tag is not None:
        suite.tag = body.tag.strip()
    await db.commit()
    await db.refresh(suite)
    count = len((await db.execute(
        select(TestCase).where(TestCase.suite_id == suite_id)
    )).scalars().all())
    if suite.source_format == "manual":
        count = await manual_case_count(db, suite_id)
    return SuiteOut(
        id=suite.id, name=suite.name, source_format=suite.source_format,
        case_count=count, created_at=suite.created_at.isoformat(),
        project_id=suite.project_id or "", app_package=suite.app_package or "", tag=suite.tag or "",
    )


@router.get("/{suite_id}", response_model=SuiteOut)
async def get_suite(suite_id: str, db: AsyncSession = Depends(get_db)):
    suite = await db.get(TestSuite, suite_id)
    if not suite:
        raise HTTPException(status_code=404, detail="Suite not found")
    count_res = await db.execute(
        select(TestCase).where(TestCase.suite_id == suite_id)
    )
    count = len(count_res.scalars().all())
    if suite.source_format == "manual":
        count = await manual_case_count(db, suite_id)
    return SuiteOut(
        id=suite.id,
        name=suite.name,
        source_format=suite.source_format,
        case_count=count,
        created_at=suite.created_at.isoformat(),
        project_id=suite.project_id or "", app_package=suite.app_package or "",
        tag=suite.tag or "",
    )


class SuiteDuplicateIn(BaseModel):
    name: Optional[str] = None


@router.post("/{suite_id}/duplicate", response_model=SuiteOut, status_code=201)
async def duplicate_suite(
    suite_id: str,
    body: SuiteDuplicateIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    """Create a fully independent snapshot of a suite's current assets.

    Execution history and rating bindings are not copied. Live step-tree links
    are expanded into local snapshot nodes so the duplicate never executes
    against another suite's mutable nodes.
    """
    account_id = require_account_id(request)
    source = (await db.execute(
        select(TestSuite).where(
            TestSuite.id == suite_id,
            TestSuite.account_id == account_id,
        )
    )).scalar_one_or_none()
    if not source:
        raise HTTPException(status_code=404, detail="Test suite not found")

    name = (body.name if body.name is not None else f"{source.name} - 副本").strip()
    if not name or len(name) > 120:
        raise HTTPException(status_code=422, detail="副本名称需为 1–120 个字符")

    duplicate = TestSuite(
        name=name,
        source_format=source.source_format,
        app_package=source.app_package or "",
        project_id=source.project_id or "",
        tag=source.tag or "",
        account_id=account_id,
    )
    db.add(duplicate)
    await db.flush()

    source_cases = (await db.execute(
        select(TestCase).where(TestCase.suite_id == source.id).order_by(TestCase.order)
    )).scalars().all()
    case_id_map: dict[str, str] = {}
    copied_cases: dict[str, TestCase] = {}
    for case in source_cases:
        copied_case = TestCase(
            suite_id=duplicate.id,
            name=case.name or case.path or case.expected,
            path=case.path,
            expected=case.expected or "",
            reference_answer=case.reference_answer or "",
            input_config_json=case.input_config_json or '{"version":1,"items":[]}',
            order=case.order,
            parameters=case.parameters or "",
            checkpoints=case.checkpoints or "",
            loop_task=case.loop_task,
            replay_steps=case.replay_steps or "",
            recorder_events=case.recorder_events or "",
            lifecycle_actions_json=case.lifecycle_actions_json or "{}",
            account_id=account_id,
        )
        db.add(copied_case)
        await db.flush()
        case_id_map[case.id] = copied_case.id
        copied_cases[case.id] = copied_case

    source_nodes = (await db.execute(
        select(StepNode).where(StepNode.suite_id == source.id).order_by(StepNode.order)
    )).scalars().all()
    all_account_nodes = (await db.execute(
        select(StepNode)
        .join(TestSuite, TestSuite.id == StepNode.suite_id)
        .where(TestSuite.account_id == account_id)
    )).scalars().all()
    all_nodes_by_id = {node.id: node for node in all_account_nodes}
    all_node_rows = [
        NodeRow(
            id=node.id, parent_id=node.parent_id, action=node.action,
            expected=node.expected or "", order=node.order,
        )
        for node in all_account_nodes
    ]
    children_by_parent: dict[Optional[str], list[StepNode]] = {}
    for node in source_nodes:
        children_by_parent.setdefault(node.parent_id, []).append(node)
    for children in children_by_parent.values():
        children.sort(key=lambda item: item.order)

    node_id_map: dict[str, str] = {}
    copied_nodes: dict[str, StepNode] = {}

    def expand_reference_chain(target_id: str, seen: Optional[set[str]] = None) -> list[StepNode]:
        """Resolve a linked target to a localizable root→target snapshot chain."""
        seen = set(seen or ())
        chain = chain_to_node(all_node_rows, target_id)
        expanded: list[StepNode] = []
        for item in chain:
            row = all_nodes_by_id.get(item.node_id)
            if row is None:
                continue
            if row.ref_id:
                if row.id in seen:
                    continue
                expanded.extend(expand_reference_chain(row.ref_id, seen | {row.id}))
            else:
                expanded.append(row)
        return expanded

    async def clone_branch(node: StepNode, new_parent_id: Optional[str], new_order: int) -> Optional[str]:
        """Clone one node into the duplicate of its original owning test case."""
        target_case_id = case_id_map.get(node.test_case_id or "") if node.test_case_id else None
        if node.test_case_id and not target_case_id:
            raise HTTPException(status_code=409, detail="源步骤树节点缺少有效的测试用例归属，无法复制套件")
        if not node.test_case_id and duplicate.source_format != INDEPENDENT_TREE_FORMAT:
            raise HTTPException(status_code=409, detail="常规用例套件不能复制无测试用例归属的步骤树节点")
        if node.ref_id:
            reference_chain = expand_reference_chain(node.ref_id)
            if not reference_chain:
                snapshot = StepNode(
                    suite_id=duplicate.id, test_case_id=target_case_id, parent_id=new_parent_id,
                    action="（链接目标不存在，已保留为失效快照）", expected="",
                    order=new_order, reversible=node.reversible,
                    loop_task=node.loop_task, parameters=node.parameters or "",
                    source_id=node.ref_id, ref_id=None, account_id=account_id,
                )
                db.add(snapshot)
                await db.flush()
                tail_id = snapshot.id
            else:
                tail_id = new_parent_id
                for index, referenced in enumerate(reference_chain):
                    snapshot = StepNode(
                        suite_id=duplicate.id,
                        test_case_id=target_case_id,
                        parent_id=tail_id,
                        action=referenced.action,
                        expected=referenced.expected or "",
                        order=new_order if index == 0 else 0,
                        reversible=referenced.reversible,
                        loop_task=referenced.loop_task,
                        parameters=referenced.parameters or "",
                        source_id=referenced.id,
                        ref_id=None,
                        account_id=account_id,
                    )
                    db.add(snapshot)
                    await db.flush()
                    tail_id = snapshot.id
            # A plan step that referenced the link node must now target
            # the terminal node of the expanded snapshot chain.
            node_id_map[node.id] = tail_id
            for child in children_by_parent.get(node.id, []):
                await clone_branch(child, tail_id, child.order)
            return tail_id

        copied_node = StepNode(
            suite_id=duplicate.id,
            test_case_id=target_case_id,
            parent_id=new_parent_id,
            action=node.action,
            expected=node.expected or "",
            order=new_order,
            reversible=node.reversible,
            loop_task=node.loop_task,
            parameters=node.parameters or "",
            source_id=node.source_id,
            ref_id=None,
            account_id=account_id,
        )
        db.add(copied_node)
        await db.flush()
        node_id_map[node.id] = copied_node.id
        copied_nodes[node.id] = copied_node
        for child in children_by_parent.get(node.id, []):
            await clone_branch(child, copied_node.id, child.order)
        return copied_node.id

    for root in children_by_parent.get(None, []):
        await clone_branch(root, None, root.order)

    # Preserve snapshot provenance for ordinary copied nodes, but remap
    # references that point to another node within the source suite.
    for original_id, copied_node in copied_nodes.items():
        original = next((node for node in source_nodes if node.id == original_id), None)
        if original and original.source_id:
            copied_node.source_id = node_id_map.get(original.source_id, original.source_id)

    id_map = {source.id: duplicate.id, **case_id_map, **node_id_map}

    def remap_json_ids(raw: str) -> str:
        if not raw:
            return raw
        try:
            value = json.loads(raw)
        except (TypeError, json.JSONDecodeError):
            return raw

        def visit(item):
            if isinstance(item, str):
                return id_map.get(item, item)
            if isinstance(item, list):
                return [visit(child) for child in item]
            if isinstance(item, dict):
                return {key: visit(child) for key, child in item.items()}
            return item

        return json.dumps(visit(value), ensure_ascii=False)

    for copied_case in copied_cases.values():
        copied_case.parameters = remap_json_ids(copied_case.parameters or "")
        copied_case.checkpoints = remap_json_ids(copied_case.checkpoints or "")
        copied_case.replay_steps = remap_json_ids(copied_case.replay_steps or "")
        copied_case.recorder_events = remap_json_ids(copied_case.recorder_events or "")
        copied_case.lifecycle_actions_json = remap_json_ids(copied_case.lifecycle_actions_json or "{}")

    # Copy the current execution flow of each test case independently.
    source_plans = (await db.execute(
        select(ExecutionPlan).where(
            ExecutionPlan.suite_id == source.id,
            ExecutionPlan.account_id == account_id,
        ).order_by(ExecutionPlan.updated_at.desc(), ExecutionPlan.version.desc())
    )).scalars().all()
    copied_plan_cases: set[str] = set()
    for source_plan in source_plans:
        target_case_id = case_id_map.get(source_plan.test_case_id or "")
        if not target_case_id or target_case_id in copied_plan_cases:
            continue
        copied_plan_cases.add(target_case_id)
        db.add(ExecutionPlan(
            test_case_id=target_case_id,
            suite_id=duplicate.id,
            version=1,
            status="draft",
            source=source_plan.source,
            platform=source_plan.platform or "",
            app_package=source_plan.app_package or duplicate.app_package or "",
            metadata_json=remap_json_ids(source_plan.metadata_json or "{}"),
            steps_json=remap_json_ids(source_plan.steps_json or "[]"),
            warnings_json=remap_json_ids(source_plan.warnings_json or "[]"),
            previous_plan_id=None,
            validated_run_id="",
            account_id=account_id,
        ))

    await db.commit()

    case_count = len(source_cases)
    if duplicate.source_format == "manual":
        case_count = await manual_case_count(db, duplicate.id)
    return SuiteOut(
        id=duplicate.id,
        name=duplicate.name,
        source_format=duplicate.source_format,
        case_count=case_count,
        created_at=duplicate.created_at.isoformat(),
        app_package=duplicate.app_package or "",
        project_id=duplicate.project_id or "",
        tag=duplicate.tag or "",
    )


@router.get("/{suite_id}/cases", response_model=List[CaseOut])
async def list_cases(suite_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    account_id = require_account_id(request)
    suite = (await db.execute(select(TestSuite).where(TestSuite.id == suite_id, TestSuite.account_id == account_id))).scalar_one_or_none()
    if not suite:
        raise HTTPException(status_code=404, detail="Suite not found")
    result = await db.execute(
        select(TestCase)
        .where(TestCase.suite_id == suite_id)
        .order_by(TestCase.order)
    )
    cases = result.scalars().all()
    return [
        CaseOut(
            id=c.id, order=c.order, name=c.name or c.path or c.expected,
            path=c.path, expected=c.expected, reference_answer=c.reference_answer or "",
            input_config_json=c.input_config_json or '{"version":1,"items":[]}',
            parameters=c.parameters or "", checkpoints=c.checkpoints or "",
            loop_task=c.loop_task,
        )
        for c in cases
    ]


@router.get("/{suite_id}/export")
async def export_suite(suite_id: str, db: AsyncSession = Depends(get_db)):
    """导出测试套件为 JSON 文件（suite + cases + step-tree）。"""
    from fastapi.responses import Response

    suite = await db.get(TestSuite, suite_id)
    if not suite:
        raise HTTPException(status_code=404, detail="Suite not found")

    cases = (await db.execute(
        select(TestCase).where(TestCase.suite_id == suite_id).order_by(TestCase.order)
    )).scalars().all()
    nodes = (await db.execute(
        select(StepNode).where(StepNode.suite_id == suite_id).order_by(StepNode.order)
    )).scalars().all()

    payload = {
        "version": 1,
        "name": suite.name,
        "source_format": suite.source_format,
        "app_package": suite.app_package or "",
        "project_id": suite.project_id or "",
        "tag": suite.tag or "",
        "cases": [
            {
                "name": c.name or c.path or c.expected,
                "path": c.path, "expected": c.expected,
                "reference_answer": c.reference_answer or "",
                "input_config_json": c.input_config_json or '{"version":1,"items":[]}',
                "parameters": c.parameters or "", "checkpoints": c.checkpoints or "",
                "loop_task": c.loop_task, "replay_steps": c.replay_steps or "",
                "recorder_events": c.recorder_events or "",
            }
            for c in cases
        ],
        "nodes": [
            {
                "id": n.id, "parent_id": n.parent_id,
                "action": n.action, "expected": n.expected, "order": n.order,
                "reversible": n.reversible, "loop_task": n.loop_task,
                "parameters": n.parameters or "", "source_id": n.source_id, "ref_id": n.ref_id,
            }
            for n in nodes
        ],
    }
    content = json.dumps(payload, ensure_ascii=False, indent=2)
    # 文件名用 ASCII（中文名会触发 latin-1 编码错误），内容仍是完整 JSON
    filename = f"suite_{suite_id[:8]}.json"
    return Response(
        content=content,
        media_type="application/json",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


class ImportSuiteBody(BaseModel):
    name: str
    source_format: str = "markdown"
    app_package: str = ""
    project_id: str = ""
    tag: str = ""
    cases: List[dict] = []
    nodes: List[dict] = []


@router.post("/import/ai-preview", response_model=ImportDraft)
async def preview_organized_suite(request: Request, file: UploadFile = File(...), platform: str = Form("android"), db: AsyncSession = Depends(get_db)):
    """Generate a reviewable draft without creating or changing a suite."""
    if platform not in {"android", "ios", "harmony"}:
        raise HTTPException(status_code=422, detail="不支持的平台")
    content = await file.read(10 * 1024 * 1024 + 1)
    if len(content) > 10 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="文件过大，AI 整理支持不超过 10MB 的文件")
    try:
        sources = source_cases(parse_file(file.filename or "upload.xmind", content))
    except Exception as exc:
        raise HTTPException(status_code=422, detail=f"文件无法解析：{exc}") from exc
    try:
        return await organize_suite(db, request.state.account_id, file.filename or "AI 整理用例", platform, sources)
    except ValueError as exc:
        # Pydantic/JSON validation failures should not echo model output.
        if type(exc) is ValueError:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        raise HTTPException(status_code=422, detail="AI 整理结果不完整或格式不正确，请重试；原文件未导入") from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail="AI 整理调用失败，请检查当前模型配置或重试；也可原样导入") from exc


@router.post("/import/ai-confirm", response_model=SuiteOut, status_code=201)
async def confirm_organized_suite(body: ImportDraft, request: Request, db: AsyncSession = Depends(get_db)):
    try:
        validate_coverage(body)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    await validate_project_assignment(body.project_id.strip(), request, db)
    suite = TestSuite(project_id=body.project_id.strip(), name=body.name, source_format="ai_organized", app_package=body.app_package,
                      account_id=request.state.account_id)
    db.add(suite)
    await db.flush()
    for order, case in enumerate(body.cases):
        def expected(step):
            return "\n".join(f"• {a.text}" for a in step.assertions)
        metadata = json.dumps({"platform": body.platform, "preconditions": case.preconditions,
                               "review_notes": body.review_notes, "changes": body.changes,
                               "source_cases": [s.model_dump() for s in body.sources],
                               "organized_case": case.model_dump(), "model": body.model}, ensure_ascii=False)
        case_row = TestCase(suite_id=suite.id, name=case.title, path=case.title,
                            expected=expected(case.steps[-1]), order=order,
                            input_config_json='{"version":1,"items":[]}',
                            checkpoints=json.dumps([{"action": s.action, "expected": expected(s)} for s in case.steps], ensure_ascii=False),
                            parameters=metadata, account_id=request.state.account_id)
        db.add(case_row)
        await db.flush()
        label = case.title
        if case.preconditions:
            label += "\n前置条件：" + "；".join(case.preconditions)
        root = StepNode(suite_id=suite.id, test_case_id=case_row.id, action=label, order=order, parameters=metadata,
                        reversible=False, account_id=request.state.account_id)
        db.add(root)
        await db.flush()
        parent_id = root.id
        for index, step in enumerate(case.steps):
            node = StepNode(suite_id=suite.id, test_case_id=case_row.id, parent_id=parent_id, action=step.action,
                            expected=expected(step), order=index, reversible=False,
                            parameters=json.dumps({"assertions": [a.model_dump() for a in step.assertions]}, ensure_ascii=False),
                            account_id=request.state.account_id)
            db.add(node)
            await db.flush()
            parent_id = node.id
    await db.commit()
    return SuiteOut(id=suite.id, name=suite.name, source_format=suite.source_format,
                    case_count=len(body.cases), created_at=suite.created_at.isoformat(),
                    project_id=suite.project_id or "", app_package=suite.app_package or "", tag=suite.tag or "")


class OrganizeOptions(BaseModel):
    platform: str = "android"


@router.post("/{suite_id}/organize/preview", response_model=ImportDraft)
async def preview_existing_suite(suite_id: str, body: OrganizeOptions, request: Request, db: AsyncSession = Depends(get_db)):
    suite = (await db.execute(select(TestSuite).where(TestSuite.id == suite_id,
                          TestSuite.account_id == request.state.account_id))).scalar_one_or_none()
    if not suite:
        raise HTTPException(status_code=404, detail="Suite not found")
    if body.platform not in {"android", "ios", "harmony"}:
        raise HTTPException(status_code=422, detail="不支持的平台")
    rows = (await db.execute(select(StepNode).where(StepNode.suite_id == suite_id))).scalars().all()
    if rows:
        def node_row(row):
            return NodeRow(id=row.id, parent_id=row.parent_id, action=row.action, expected=row.expected or "",
                           order=row.order, ref_id=row.ref_id or "")
        nodes = [node_row(row) for row in rows]
        if any(n.ref_id for n in nodes):
            all_rows = (await db.execute(select(StepNode).join(TestSuite, TestSuite.id == StepNode.suite_id)
                                        .where(TestSuite.account_id == request.state.account_id))).scalars().all()
            nodes = resolve_links(nodes, {row.id: node_row(row) for row in all_rows})
        original = [flatten_chain(target.chain) for target in dfs_run_targets(nodes)]
    else:
        rows = (await db.execute(select(TestCase).where(TestCase.suite_id == suite_id).order_by(TestCase.order))).scalars().all()
        original = [TestCaseData(path=row.path, expected=row.expected, name=row.name or row.path or row.expected,
                    steps=[Step(**s) for s in json.loads(row.checkpoints or "[]")]) for row in rows]
    try:
        sources = source_cases(original)
        draft = await organize_suite(db, request.state.account_id, suite.name + " · AI 整理", body.platform, sources)
        draft.app_package = suite.app_package or ""
        draft.project_id = suite.project_id or ""
        return draft
    except ValueError as exc:
        if type(exc) is ValueError:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        raise HTTPException(status_code=422, detail="AI 整理结果不完整或格式不正确，请重试") from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail="AI 整理调用失败，请检查当前模型配置或重试") from exc


@router.post("/import", response_model=SuiteOut, status_code=201)
async def import_suite(body: ImportSuiteBody, request: Request, db: AsyncSession = Depends(get_db)):
    """从 JSON 导入测试套件（suite + cases + step-tree）。"""
    await validate_project_assignment(body.project_id.strip(), request, db)
    suite = TestSuite(
        project_id=body.project_id.strip(),
        name=body.name,
        source_format=body.source_format,
        app_package=body.app_package,
        tag=body.tag,
        account_id=request.state.account_id,
    )
    db.add(suite)
    await db.flush()

    imported_cases = []
    for c in body.cases:
        case_row = TestCase(
            suite_id=suite.id,
            name=c.get("name") or c.get("path") or c.get("expected", ""),
            path=c.get("path", ""),
            expected=c.get("expected", ""),
            reference_answer=str(c.get("reference_answer") or "")[:20000],
            input_config_json=c.get("input_config_json") or '{"version":1,"items":[]}',
            order=int(c.get("order", 0) or 0),
            parameters=c.get("parameters", ""),
            checkpoints=c.get("checkpoints", ""),
            loop_task=bool(c.get("loop_task", False)),
            replay_steps=c.get("replay_steps", ""),
            recorder_events=c.get("recorder_events", ""),
            account_id=request.state.account_id,
        )
        db.add(case_row)
        await db.flush()
        imported_cases.append(case_row)

    # Imported legacy node payloads have no case-owner field. Attach the
    # complete imported forest to a dedicated case rather than guessing from
    # root order which test case a branch represents.
    if body.nodes:
        # The import format does not identify the owning test case for each node.
        # Keep the imported forest intact in its own case instead of assigning it
        # arbitrarily to the first imported case.
        imported_case = TestCase(
            suite_id=suite.id, name="导入步骤树用例", path="导入步骤树用例",
            expected="", order=(max((case.order for case in imported_cases), default=-1) + 1),
            input_config_json='{"version":1,"items":[]}',
            account_id=request.state.account_id,
        )
        db.add(imported_case)
        await db.flush()
        tree_owner = imported_case
    else:
        tree_owner = None

    # Imported node forests are placed below one owning test-case root.
    import_root = None
    if tree_owner:
        import_root = StepNode(suite_id=suite.id, test_case_id=tree_owner.id, parent_id=None,
            action=tree_owner.name, expected="", order=0, account_id=request.state.account_id)
        db.add(import_root)
        await db.flush()

    # nodes：先全部创建（记录旧 id → 新 id），再回填 parent_id / ref_id
    id_map: dict = {}
    node_objs: list = []
    for n in body.nodes:
        node = StepNode(
            suite_id=suite.id,
            test_case_id=tree_owner.id if tree_owner else None,
            action=n.get("action", ""),
            expected=n.get("expected", ""),
            order=int(n.get("order", 0) or 0),
            reversible=bool(n.get("reversible", True)),
            loop_task=bool(n.get("loop_task", False)),
            parameters=n.get("parameters", ""),
            account_id=request.state.account_id,
        )
        db.add(node)
        await db.flush()
        if n.get("id"):
            id_map[n["id"]] = node.id
        node_objs.append((n, node))

    for n, node in node_objs:
        old_parent = n.get("parent_id")
        if old_parent and old_parent in id_map:
            node.parent_id = id_map[old_parent]
        elif import_root is not None:
            node.parent_id = import_root.id
        old_ref = n.get("ref_id")
        if old_ref and old_ref in id_map:
            node.ref_id = id_map[old_ref]

    await db.commit()

    return SuiteOut(
        id=suite.id, name=suite.name, source_format=suite.source_format,
        case_count=len(body.cases), created_at=suite.created_at.isoformat(),
        project_id=suite.project_id or "", app_package=suite.app_package or "", tag=suite.tag or "",
    )


@router.delete("/{suite_id}", status_code=204)
async def delete_suite(suite_id: str, db: AsyncSession = Depends(get_db)):
    suite = await db.get(TestSuite, suite_id)
    if not suite:
        raise HTTPException(status_code=404, detail="Suite not found")

    # The step-tree nodes (case library) live in a separate table with NO
    # cascade from TestSuite, so they'd leak if we only deleted the suite.
    # Collect this suite's node ids, clean cross-suite references, then delete.
    node_ids = [
        nid for (nid,) in (
            await db.execute(select(StepNode.id).where(StepNode.suite_id == suite_id))
        ).all()
    ]

    if node_ids:
        # Live-link nodes in OTHER suites that point at a deleted node are now
        # dangling — remove them.
        await db.execute(delete(StepNode).where(StepNode.ref_id.in_(node_ids)))
        # Snapshot-copy provenance pointing at a deleted node loses its source —
        # clear it (the copy itself stays usable, just untraceable).
        await db.execute(
            update(StepNode).where(StepNode.source_id.in_(node_ids)).values(source_id=None)
        )

    # Delete this suite's step-tree nodes.
    await db.execute(delete(StepNode).where(StepNode.suite_id == suite_id))

    # Delete the suite (cascade deletes its TestCases, TestRuns, results, step logs).
    await db.delete(suite)
    await db.commit()


# ── Test case CRUD ────────────────────────────────────────────────────────────

@router.post("/{suite_id}/cases", response_model=CaseOut, status_code=201)
async def add_case(suite_id: str, body: CaseIn, request: Request, db: AsyncSession = Depends(get_db)):
    account_id = require_account_id(request)
    suite = (await db.execute(select(TestSuite).where(TestSuite.id == suite_id, TestSuite.account_id == account_id))).scalar_one_or_none()
    if not suite:
        raise HTTPException(status_code=404, detail="Suite not found")
    input_config_json = await validate_case_input_config(body.input_config_json, account_id, db)
    res = await db.execute(
        select(func.max(TestCase.order)).where(TestCase.suite_id == suite_id)
    )
    max_order = res.scalar() or 0
    case = TestCase(
        suite_id=suite_id, name=(body.name or body.path or body.expected).strip(),
        path=body.path, expected=body.expected,
        reference_answer=(body.reference_answer or "").strip(),
        input_config_json=input_config_json,
        order=max_order + 1, parameters=body.parameters,
        checkpoints=body.checkpoints or "",
        loop_task=bool(body.loop_task),
        account_id=suite.account_id,
    )
    db.add(case)
    await db.commit()
    await db.refresh(case)
    return CaseOut(
        id=case.id, order=case.order, name=case.name or case.path or case.expected,
        path=case.path, expected=case.expected, reference_answer=case.reference_answer or "",
        input_config_json=case.input_config_json or '{"version":1,"items":[]}',
        parameters=case.parameters or "", checkpoints=case.checkpoints or "",
        loop_task=case.loop_task,
    )


@router.put("/{suite_id}/cases/{case_id}", response_model=CaseOut)
async def update_case(
    suite_id: str, case_id: str, body: CaseIn, request: Request, db: AsyncSession = Depends(get_db)
):
    account_id = require_account_id(request)
    case = (await db.execute(
        select(TestCase).join(TestSuite, TestSuite.id == TestCase.suite_id).where(
            TestCase.id == case_id, TestCase.suite_id == suite_id,
            TestSuite.account_id == account_id,
        )
    )).scalar_one_or_none()
    if not case:
        raise HTTPException(status_code=404, detail="Case not found")
    input_config_json = await validate_case_input_config(body.input_config_json, account_id, db)
    if body.name is not None:
        case.name = body.name.strip()
    case.path = body.path
    case.expected = body.expected
    if body.reference_answer is not None:
        case.reference_answer = body.reference_answer.strip()
    case.input_config_json = input_config_json
    case.parameters = body.parameters
    case.checkpoints = body.checkpoints or ""
    if body.loop_task is not None:
        case.loop_task = body.loop_task
    await db.commit()
    return CaseOut(
        id=case.id, order=case.order, name=case.name or case.path or case.expected,
        path=case.path, expected=case.expected, reference_answer=case.reference_answer or "",
        input_config_json=case.input_config_json or '{"version":1,"items":[]}',
        parameters=case.parameters or "", checkpoints=case.checkpoints or "",
        loop_task=case.loop_task,
    )


@router.patch("/{suite_id}/cases/{case_id}/name", response_model=CaseOut)
async def rename_case(
    suite_id: str, case_id: str, body: CaseRenameIn,
    request: Request, db: AsyncSession = Depends(get_db)
):
    """Rename a test case without changing its path, expectations, or configuration."""
    name = body.name.strip()
    if not name or len(name) > 200:
        raise HTTPException(status_code=422, detail="用例名称需为 1–200 个字符")
    case = (await db.execute(
        select(TestCase)
        .join(TestSuite, TestSuite.id == TestCase.suite_id)
        .where(
            TestCase.id == case_id,
            TestCase.suite_id == suite_id,
            TestSuite.account_id == request.state.account_id,
        )
    )).scalar_one_or_none()
    if not case:
        raise HTTPException(status_code=404, detail="Case not found")
    case.name = name
    await db.commit()
    await db.refresh(case)
    return CaseOut(
        id=case.id, order=case.order, name=case.name,
        path=case.path, expected=case.expected, reference_answer=case.reference_answer or "",
        input_config_json=case.input_config_json or '{"version":1,"items":[]}',
        parameters=case.parameters or "", checkpoints=case.checkpoints or "",
        loop_task=case.loop_task,
    )


@router.delete("/{suite_id}/cases/{case_id}", status_code=204)
async def delete_case(
    suite_id: str, case_id: str, request: Request, db: AsyncSession = Depends(get_db)
):
    account_id = require_account_id(request)
    case = (await db.execute(
        select(TestCase)
        .join(TestSuite, TestSuite.id == TestCase.suite_id)
        .where(TestCase.id == case_id, TestCase.suite_id == suite_id, TestSuite.account_id == account_id)
    )).scalar_one_or_none()
    if not case:
        raise HTTPException(status_code=404, detail="Case not found")

    # Remove case-owned execution assets, while retaining immutable historical snapshots.
    node_ids = select(StepNode.id).where(StepNode.test_case_id == case.id)
    owned_node_ids = list((await db.execute(node_ids)).scalars().all())
    if owned_node_ids:
        # Remove live links to deleted nodes; snapshot copies remain usable.
        await db.execute(delete(StepNode).where(StepNode.ref_id.in_(owned_node_ids)))
        await db.execute(update(StepNode).where(StepNode.source_id.in_(owned_node_ids)).values(source_id=None))
        await db.execute(update(TestResult).where(TestResult.node_id.in_(owned_node_ids)).values(node_id=None))

    await db.execute(delete(StepNode).where(StepNode.test_case_id == case.id))
    await db.execute(delete(ExecutionPlan).where(ExecutionPlan.test_case_id == case.id))

    # Remove rating bindings but keep completed evaluation snapshots.
    binding_ids = select(TestCaseRatingBinding.id).where(
        TestCaseRatingBinding.test_case_id == case.id, TestCaseRatingBinding.account_id == account_id
    )
    await db.execute(update(AIQualityEvaluation).where(AIQualityEvaluation.binding_id.in_(binding_ids)).values(binding_id=None))
    await db.execute(delete(TestCaseRatingBinding).where(
        TestCaseRatingBinding.test_case_id == case.id, TestCaseRatingBinding.account_id == account_id
    ))

    # Preserve historical runs/results and detach their optional asset pointers.
    await db.execute(update(TestRun).where(TestRun.test_case_id == case.id).values(test_case_id=None))
    await db.execute(update(TestResult).where(TestResult.case_id == case.id).values(case_id=None))
    await db.delete(case)
    await db.commit()

# ── Independent step trees ─────────────────────────────────────────────────────

class IndependentTreeIn(BaseModel):
    name: str


async def _require_suite_tree_owner(tree_id: str, request: Request, db: AsyncSession):
    tree = (await db.execute(select(TestSuite).where(TestSuite.id == tree_id, TestSuite.account_id == request.state.account_id))).scalar_one_or_none()
    if not tree:
        raise HTTPException(status_code=404, detail="用例套件不存在")
    return tree


@router.get("/{tree_id}/suite-tree-nodes", response_model=List[NodeOut])
async def list_independent_tree_nodes(tree_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    await _require_suite_tree_owner(tree_id, request, db)
    rows = (await db.execute(select(StepNode).where(StepNode.suite_id == tree_id, StepNode.test_case_id.is_(None)).order_by(StepNode.order))).scalars().all()
    return [_node_out(row) for row in rows]


@router.post("/{tree_id}/suite-tree-nodes", response_model=NodeOut, status_code=201)
async def add_independent_tree_node(tree_id: str, body: NodeIn, request: Request, db: AsyncSession = Depends(get_db)):
    tree = await _require_suite_tree_owner(tree_id, request, db)
    if body.parent_id:
        parent = await require_owned_node(request, db, body.parent_id)
        if parent.suite_id != tree_id or parent.test_case_id is not None:
            raise HTTPException(status_code=400, detail="父节点必须属于当前独立步骤树")
    max_order = await db.scalar(select(func.max(StepNode.order)).where(StepNode.suite_id == tree_id, StepNode.test_case_id.is_(None), StepNode.parent_id == body.parent_id))
    node = StepNode(suite_id=tree_id, test_case_id=None, parent_id=body.parent_id, action=body.action, expected=body.expected or "", loop_task=body.loop_task, order=(max_order + 1) if max_order is not None else 0, account_id=tree.account_id)
    db.add(node)
    await db.commit()
    await db.refresh(node)
    return _node_out(node)


@router.put("/{tree_id}/suite-tree-nodes/{node_id}", response_model=NodeOut)
async def update_independent_tree_node(tree_id: str, node_id: str, body: NodePatch, request: Request, db: AsyncSession = Depends(get_db)):
    await _require_suite_tree_owner(tree_id, request, db)
    node = await db.get(StepNode, node_id)
    if not node or node.suite_id != tree_id or node.test_case_id is not None:
        raise HTTPException(status_code=404, detail="节点不存在")
    if body.action is not None: node.action = body.action
    if body.expected is not None: node.expected = body.expected
    if body.loop_task is not None: node.loop_task = body.loop_task
    if body.reversible is not None: node.reversible = body.reversible
    await db.commit()
    return _node_out(node)


@router.post("/{tree_id}/suite-tree-nodes/{node_id}/move", response_model=NodeOut)
async def move_independent_tree_node(tree_id: str, node_id: str, body: MoveIn, request: Request, db: AsyncSession = Depends(get_db)):
    await _require_suite_tree_owner(tree_id, request, db)
    node = await db.get(StepNode, node_id)
    if not node or node.suite_id != tree_id or node.test_case_id is not None:
        raise HTTPException(status_code=404, detail="节点不存在")
    descendants = await _descendant_ids(db, node_id, None)
    if body.new_parent_id == node_id or body.new_parent_id in descendants:
        raise HTTPException(status_code=400, detail="不能将节点移动到自身或其子节点下")
    if body.new_parent_id:
        parent = await require_owned_node(request, db, body.new_parent_id)
        if parent.suite_id != tree_id or parent.test_case_id is not None:
            raise HTTPException(status_code=400, detail="目标父节点必须属于当前独立步骤树")
    max_order = await db.scalar(select(func.max(StepNode.order)).where(StepNode.suite_id == tree_id, StepNode.test_case_id.is_(None), StepNode.parent_id == body.new_parent_id))
    node.parent_id = body.new_parent_id
    node.order = (max_order + 1) if max_order is not None else 0
    await db.commit()
    return _node_out(node)


@router.delete("/{tree_id}/suite-tree-nodes/{node_id}", status_code=204)
async def delete_independent_tree_node(tree_id: str, node_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    await _require_suite_tree_owner(tree_id, request, db)
    node = await db.get(StepNode, node_id)
    if not node or node.suite_id != tree_id or node.test_case_id is not None:
        raise HTTPException(status_code=404, detail="节点不存在")
    if node.parent_id is None:
        descendants = await _descendant_ids(db, node_id, None)
        subtree_ids = {node_id, *descendants}
        await db.execute(delete(StepNode).where(StepNode.ref_id.in_(subtree_ids)))
        await db.execute(update(StepNode).where(StepNode.source_id.in_(subtree_ids)).values(source_id=None))
        await db.execute(delete(StepNode).where(StepNode.id.in_(subtree_ids)))
    else:
        await db.execute(update(StepNode).where(
            StepNode.parent_id == node_id, StepNode.suite_id == tree_id,
            StepNode.test_case_id.is_(None)
        ).values(parent_id=node.parent_id))
        await db.delete(node)
    await db.commit()


# ── Step-tree node CRUD ────────────────────────────────────────────────────────

def _node_out(n: StepNode, ref_path: str = "") -> NodeOut:
    return NodeOut(
        id=n.id, suite_id=n.suite_id, test_case_id=n.test_case_id, parent_id=n.parent_id, action=n.action,
        expected=n.expected or "", order=n.order, reversible=n.reversible,
        loop_task=n.loop_task, ref_id=n.ref_id, ref_path=ref_path,
    )


@router.post("/{tree_id}/suite-tree-nodes/copy", response_model=List[NodeOut])
async def copy_suite_tree_nodes(tree_id: str, body: CopyIn, request: Request, db: AsyncSession = Depends(get_db)):
    target_suite = await _require_suite_tree_owner(tree_id, request, db)
    src = await require_owned_node(request, db, body.source_node_id)
    if body.parent_id:
        parent = await require_owned_node(request, db, body.parent_id)
        if parent.suite_id != tree_id or parent.test_case_id is not None:
            raise HTTPException(status_code=400, detail="目标父节点必须属于当前套件级步骤树")
    base_order = (await db.execute(
        select(func.max(StepNode.order)).where(
            StepNode.suite_id == tree_id, StepNode.test_case_id.is_(None),
            StepNode.parent_id == body.parent_id,
        )
    )).scalar() or -1
    base_order += 1
    if body.link:
        node = StepNode(
            suite_id=tree_id, test_case_id=None, parent_id=body.parent_id,
            action="🔗 链接", order=base_order, ref_id=body.source_node_id,
            account_id=target_suite.account_id,
        )
        db.add(node)
        await db.commit()
        await db.refresh(node)
        all_rows = (await db.execute(select(StepNode))).scalars().all()
        node_rows = [NodeRow(id=row.id, parent_id=row.parent_id, action=row.action,
                             expected=row.expected or "", order=row.order) for row in all_rows]
        ref_path = " > ".join(item.action for item in chain_to_node(node_rows, body.source_node_id))
        return [_node_out(node, ref_path)]
    src_rows = (await db.execute(select(StepNode).where(
        StepNode.suite_id == src.suite_id, StepNode.test_case_id == src.test_case_id
    ))).scalars().all()
    node_rows = [NodeRow(id=row.id, parent_id=row.parent_id, action=row.action,
                         expected=row.expected or "", order=row.order) for row in src_rows]
    chain = chain_to_node(node_rows, body.source_node_id)
    head = clone_chain([ChainItem(item.action, item.expected) for item in chain])
    if head is None:
        raise HTTPException(status_code=400, detail="Source chain is empty")
    created = []
    async def persist(branch_node, parent_id, order, source_id=None):
        row = StepNode(
            suite_id=tree_id, test_case_id=None, parent_id=parent_id,
            action=branch_node.action, expected=branch_node.expected, order=order,
            source_id=source_id, account_id=target_suite.account_id,
        )
        db.add(row)
        await db.flush()
        created.append(row)
        for index, child in enumerate(branch_node.children):
            await persist(child, row.id, index)
    await persist(head, body.parent_id, base_order, source_id=body.source_node_id)
    await db.commit()
    return [_node_out(row) for row in created]


@router.get("/{suite_id}/cases/{case_id}/nodes", response_model=List[NodeOut])
async def list_nodes(suite_id: str, case_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    case = await _require_case(suite_id, case_id, db)
    rows = (await db.execute(
        select(StepNode).where(
            StepNode.suite_id == suite_id, StepNode.test_case_id == case.id
        ).order_by(StepNode.order)
    )).scalars().all()
    ref_paths: dict = {}
    if any(row.ref_id for row in rows):
        all_rows = (await db.execute(
            select(StepNode).join(TestSuite, TestSuite.id == StepNode.suite_id)
            .where(TestSuite.account_id == request.state.account_id)
        )).scalars().all()
        node_rows = [NodeRow(id=row.id, parent_id=row.parent_id, action=row.action,
                             expected=row.expected or "", order=row.order) for row in all_rows]
        for row in rows:
            if row.ref_id:
                ref_paths[row.id] = " > ".join(
                    item.action for item in chain_to_node(node_rows, row.ref_id)
                )
    return [_node_out(row, ref_paths.get(row.id, "")) for row in rows]


@router.post("/{suite_id}/cases/{case_id}/nodes", response_model=NodeOut, status_code=201)
async def add_node(suite_id: str, case_id: str, body: NodeIn, request: Request, db: AsyncSession = Depends(get_db)):
    case = await _require_case(suite_id, case_id, db)
    if body.parent_id:
        parent = await require_owned_node(request, db, body.parent_id)
        if parent.suite_id != suite_id or parent.test_case_id != case.id:
            raise HTTPException(status_code=400, detail="Parent node must belong to the target test case")
    else:
        root_exists = await db.scalar(select(func.count()).select_from(StepNode).where(StepNode.suite_id == suite_id, StepNode.test_case_id == case.id, StepNode.parent_id.is_(None)))
        if root_exists:
            raise HTTPException(status_code=400, detail="每个测试用例只能有一个根节点，请在现有根节点下添加步骤")
    max_order = (await db.execute(
        select(func.max(StepNode.order)).where(
            StepNode.suite_id == suite_id, StepNode.test_case_id == case.id,
            StepNode.parent_id == body.parent_id,
        )
    )).scalar()
    node = StepNode(
        suite_id=suite_id, test_case_id=case.id, parent_id=body.parent_id,
        action=body.action, expected=body.expected or "", loop_task=body.loop_task,
        order=(max_order + 1) if max_order is not None else 0, account_id=case.account_id,
    )
    db.add(node)
    await db.commit()
    await db.refresh(node)
    return _node_out(node)


@router.put("/{suite_id}/cases/{case_id}/nodes/{node_id}", response_model=NodeOut)
async def update_node(suite_id: str, case_id: str, node_id: str, body: NodePatch,
                      db: AsyncSession = Depends(get_db)):
    await _require_case(suite_id, case_id, db)
    node = await db.get(StepNode, node_id)
    if not node or node.suite_id != suite_id or node.test_case_id != case_id:
        raise HTTPException(status_code=404, detail="Node not found")
    if body.action is not None: node.action = body.action
    if body.expected is not None: node.expected = body.expected
    if body.loop_task is not None: node.loop_task = body.loop_task
    if body.reversible is not None: node.reversible = body.reversible
    await db.commit()
    return _node_out(node)


async def _descendant_ids(db: AsyncSession, node_id: str, case_id: Optional[str]) -> set:
    out, frontier = set(), [node_id]
    while frontier:
        kids = (await db.execute(
            select(StepNode.id).where(
                StepNode.parent_id.in_(frontier), StepNode.test_case_id == case_id
            )
        )).scalars().all()
        kids = [kid for kid in kids if kid not in out]
        out.update(kids)
        frontier = kids
    return out


@router.post("/{suite_id}/cases/{case_id}/nodes/{node_id}/move", response_model=NodeOut)
async def move_node(suite_id: str, case_id: str, node_id: str, body: MoveIn,
                    request: Request, db: AsyncSession = Depends(get_db)):
    await _require_case(suite_id, case_id, db)
    node = await db.get(StepNode, node_id)
    if not node or node.suite_id != suite_id or node.test_case_id != case_id:
        raise HTTPException(status_code=404, detail="Node not found")
    descendants = await _descendant_ids(db, node_id, case_id)
    if body.new_parent_id == node_id or body.new_parent_id in descendants:
        raise HTTPException(status_code=400, detail="Cannot move a node under itself")
    if body.new_parent_id is None:
        raise HTTPException(status_code=400, detail="测试用例步骤树只能保留一个根节点")
    if body.new_parent_id:
        parent = await require_owned_node(request, db, body.new_parent_id)
        if parent.suite_id != suite_id or parent.test_case_id != case_id:
            raise HTTPException(status_code=400, detail="Parent node must belong to the target test case")
    max_order = (await db.execute(
        select(func.max(StepNode.order)).where(
            StepNode.suite_id == suite_id, StepNode.test_case_id == case_id,
            StepNode.parent_id == body.new_parent_id,
        )
    )).scalar()
    node.parent_id = body.new_parent_id
    node.order = (max_order + 1) if max_order is not None else 0
    await db.commit()
    return _node_out(node)


@router.delete("/{suite_id}/cases/{case_id}/nodes/{node_id}", status_code=204)
async def delete_node(suite_id: str, case_id: str, node_id: str, db: AsyncSession = Depends(get_db)):
    await _require_case(suite_id, case_id, db)
    node = await db.get(StepNode, node_id)
    if not node or node.suite_id != suite_id or node.test_case_id != case_id:
        raise HTTPException(status_code=404, detail="Node not found")
    if node.parent_id is None:
        descendants = await _descendant_ids(db, node_id, case_id)
        subtree_ids = {node_id, *descendants}
        await db.execute(delete(StepNode).where(StepNode.ref_id.in_(subtree_ids)))
        await db.execute(update(StepNode).where(StepNode.source_id.in_(subtree_ids)).values(source_id=None))
        await db.execute(delete(StepNode).where(StepNode.id.in_(subtree_ids)))
    else:
        await db.execute(update(StepNode).where(StepNode.parent_id == node_id, StepNode.test_case_id == case_id).values(parent_id=node.parent_id))
        await db.delete(node)
    await db.commit()


@router.post("/{suite_id}/cases/{case_id}/nodes/copy", response_model=List[NodeOut])
async def copy_nodes(suite_id: str, case_id: str, body: CopyIn, request: Request,
                     db: AsyncSession = Depends(get_db)):
    target_case = await _require_case(suite_id, case_id, db)
    if body.parent_id is None:
        root_exists = await db.scalar(select(func.count()).select_from(StepNode).where(
            StepNode.suite_id == suite_id, StepNode.test_case_id == case_id,
            StepNode.parent_id.is_(None)
        ))
        if root_exists:
            raise HTTPException(status_code=400, detail="测试用例步骤树只能有一个根节点")
    src = await require_owned_node(request, db, body.source_node_id)
    if body.parent_id:
        parent = await require_owned_node(request, db, body.parent_id)
        if parent.suite_id != suite_id or parent.test_case_id != case_id:
            raise HTTPException(status_code=400, detail="Parent node must belong to the target test case")
    base_order = (await db.execute(
        select(func.max(StepNode.order)).where(
            StepNode.suite_id == suite_id, StepNode.test_case_id == case_id,
            StepNode.parent_id == body.parent_id,
        )
    )).scalar() or -1
    base_order += 1

    if body.link:
        node = StepNode(
            suite_id=suite_id, test_case_id=case_id, parent_id=body.parent_id,
            action="🔗 链接", order=base_order, ref_id=body.source_node_id,
            account_id=target_case.account_id,
        )
        db.add(node)
        await db.commit()
        await db.refresh(node)
        all_rows = (await db.execute(select(StepNode))).scalars().all()
        node_rows = [NodeRow(id=row.id, parent_id=row.parent_id, action=row.action,
                             expected=row.expected or "", order=row.order) for row in all_rows]
        ref_path = " > ".join(item.action for item in chain_to_node(node_rows, body.source_node_id))
        return [_node_out(node, ref_path)]

    src_rows = (await db.execute(
        select(StepNode).where(
            StepNode.suite_id == src.suite_id, StepNode.test_case_id == src.test_case_id
        )
    )).scalars().all()
    node_rows = [NodeRow(id=row.id, parent_id=row.parent_id, action=row.action,
                         expected=row.expected or "", order=row.order) for row in src_rows]
    chain = chain_to_node(node_rows, body.source_node_id)
    head = clone_chain([ChainItem(item.action, item.expected) for item in chain])
    if head is None:
        raise HTTPException(status_code=400, detail="Source chain is empty")
    created: list = []
    async def _persist(bn, parent_id, order, src_id=None):
        row = StepNode(
            suite_id=suite_id, test_case_id=case_id, parent_id=parent_id,
            action=bn.action, expected=bn.expected, order=order, source_id=src_id,
            account_id=target_case.account_id,
        )
        db.add(row)
        await db.flush()
        created.append(row)
        for index, child in enumerate(bn.children):
            await _persist(child, row.id, index)
    await _persist(head, body.parent_id, base_order, src_id=body.source_node_id)
    await db.commit()
    return [_node_out(row) for row in created]


# ── Cross-suite node search (case library) ─────────────────────────────────────

nodes_router = APIRouter(prefix="/api/nodes", tags=["nodes"])


@nodes_router.get("/search", response_model=List[NodeSearchHit])
async def search_nodes(request: Request, q: str, limit: int = 20, db: AsyncSession = Depends(get_db)):
    """Search every suite's step-tree for nodes whose root→node path or expected
    contains `q` (case-insensitive substring)."""
    ql = q.strip().lower()
    if not ql:
        return []
    rows = (await db.execute(
        select(StepNode).join(TestSuite, TestSuite.id == StepNode.suite_id)
        .where(
            TestSuite.account_id == request.state.account_id,
            TestSuite.source_format != INDEPENDENT_TREE_FORMAT,
        )
    )).scalars().all()
    suites = {s.id: s.name for s in (await db.execute(
        select(TestSuite).where(
            TestSuite.account_id == request.state.account_id,
            TestSuite.source_format != INDEPENDENT_TREE_FORMAT,
        )
    )).scalars().all()}
    by_suite: dict = {}
    for r in rows:
        by_suite.setdefault(r.suite_id, []).append(
            NodeRow(id=r.id, parent_id=r.parent_id, action=r.action,
                    expected=r.expected or "", order=r.order)
        )
    hits: list = []
    for r in rows:
        chain = chain_to_node(by_suite[r.suite_id], r.id)
        path = " > ".join(c.action for c in chain)
        if ql in (path + " " + (r.expected or "")).lower():
            hits.append(NodeSearchHit(
                node_id=r.id, suite_id=r.suite_id,
                suite_name=suites.get(r.suite_id, ""), path=path, expected=r.expected or "",
            ))
        if len(hits) >= limit:
            break
    return hits


# ── Trends ───────────────────────────────────────────────────────────────────

class TrendPoint(BaseModel):
    run_id: str
    created_at: str
    provider: str
    model: str
    passed: int
    failed: int
    errored: int
    total: int
    pass_rate: float  # 0.0 - 100.0


@router.get("/{suite_id}/trends", response_model=List[TrendPoint])
async def get_trends(suite_id: str, limit: int = 20, db: AsyncSession = Depends(get_db)):
    """Return pass rate trend for the last N runs of a suite."""
    suite = await db.get(TestSuite, suite_id)
    if not suite:
        raise HTTPException(status_code=404, detail="Suite not found")

    runs_res = await db.execute(
        select(TestRun)
        .where(TestRun.suite_id == suite_id, TestRun.status == "done")
        .order_by(TestRun.created_at.desc())
        .limit(limit)
    )
    runs = list(reversed(runs_res.scalars().all()))  # oldest first for chart

    points = []
    for run in runs:
        res = await db.execute(
            select(TestResult).where(TestResult.run_id == run.id)
        )
        results = res.scalars().all()
        counts = {"pass": 0, "fail": 0, "error": 0}
        for r in results:
            if r.status in counts:
                counts[r.status] += 1
        total = len(results)
        points.append(TrendPoint(
            run_id=run.id,
            created_at=run.created_at.isoformat(),
            provider=run.provider,
            model=run.model,
            passed=counts["pass"],
            failed=counts["fail"],
            errored=counts["error"],
            total=total,
            pass_rate=round(counts["pass"] / total * 100, 1) if total > 0 else 0.0,
        ))

    return points


# ── Per-case run history (memory hygiene) ─────────────────────────────────────
# A case's reference example (starred / last-pass action history) and its
# lessons learned all derive from TestResult rows. Listing and pruning those
# rows lets the user curate what the agent "remembers" for the next run.

class CaseResultOut(BaseModel):
    id: str            # result id
    run_id: str
    status: str        # pass / fail / error / skip
    reason: str
    steps: int
    total_tokens: int
    is_starred: bool
    provider: str
    model: str
    created_at: str    # the run's start time
    finished_at: Optional[str] = None


async def _require_case(suite_id: str, case_id: str, db: AsyncSession) -> TestCase:
    case = await db.get(TestCase, case_id)
    if not case or case.suite_id != suite_id:
        raise HTTPException(status_code=404, detail="Case not found")
    return case


@router.get("/{suite_id}/cases/{case_id}/results", response_model=List[CaseResultOut])
async def list_case_results(suite_id: str, case_id: str, db: AsyncSession = Depends(get_db)):
    """All run records for one case, newest first — the raw material of memory."""
    await _require_case(suite_id, case_id, db)
    rows = await db.execute(
        select(TestResult, TestRun)
        .join(TestRun, TestResult.run_id == TestRun.id)
        .where(TestResult.case_id == case_id)
        .order_by(TestRun.created_at.desc())
    )
    out: List[CaseResultOut] = []
    for result, run in rows.all():
        out.append(CaseResultOut(
            id=result.id,
            run_id=result.run_id,
            status=result.status,
            reason=result.reason,
            steps=result.steps,
            total_tokens=result.total_tokens,
            is_starred=result.is_starred,
            provider=run.provider,
            model=run.model,
            created_at=run.created_at.isoformat(),
            finished_at=result.finished_at.isoformat() if result.finished_at else None,
        ))
    return out


async def _purge_results(results: List[TestResult], db: AsyncSession) -> int:
    """Delete results + their step logs (cascade) + lessons distilled from them.

    Lessons are matched by (case_id, source_run_id) so the agent stops being
    primed by experience the user just discarded.
    """
    for r in results:
        if r.case_id:
            await db.execute(
                delete(LessonLearned).where(
                    LessonLearned.case_id == r.case_id,
                    LessonLearned.source_run_id == r.run_id,
                )
            )
        await db.execute(delete(TestStepLog).where(TestStepLog.result_id == r.id))
        await db.execute(delete(TestResult).where(TestResult.id == r.id))
    await db.commit()
    return len(results)


@router.delete("/{suite_id}/cases/{case_id}/results/{result_id}", status_code=204)
async def delete_case_result(
    suite_id: str, case_id: str, result_id: str, db: AsyncSession = Depends(get_db)
):
    """Delete a single run record for a case (and the memory derived from it)."""
    await _require_case(suite_id, case_id, db)
    result = await db.get(TestResult, result_id)
    if not result or result.case_id != case_id:
        raise HTTPException(status_code=404, detail="Result not found")
    await _purge_results([result], db)


class PurgeOut(BaseModel):
    deleted: int


@router.delete("/{suite_id}/cases/{case_id}/results", response_model=PurgeOut)
async def delete_case_results(
    suite_id: str, case_id: str, scope: str = "all", db: AsyncSession = Depends(get_db)
):
    """Bulk-delete a case's run records. scope=all clears everything; scope=failed
    keeps only passing/skipped records (drops fail + error)."""
    await _require_case(suite_id, case_id, db)
    if scope not in ("all", "failed"):
        raise HTTPException(status_code=400, detail="scope must be 'all' or 'failed'")
    stmt = select(TestResult).where(TestResult.case_id == case_id)
    if scope == "failed":
        stmt = stmt.where(TestResult.status.in_(["fail", "error"]))
    rows = (await db.execute(stmt)).scalars().all()
    n = await _purge_results(list(rows), db)
    return PurgeOut(deleted=n)


# ── Per-node run history (same TestResult table, keyed by node id) ─────────────
# Defined here (end of file) so CaseResultOut / PurgeOut / _purge_results exist.

async def _require_node(node_id: str, db: AsyncSession) -> StepNode:
    node = await db.get(StepNode, node_id)
    if not node:
        raise HTTPException(status_code=404, detail="Node not found")
    return node


@nodes_router.get("/{node_id}/results", response_model=List[CaseResultOut])
async def list_node_results(node_id: str, db: AsyncSession = Depends(get_db)):
    """All run records for one step-tree node, newest first."""
    await _require_node(node_id, db)
    rows = await db.execute(
        select(TestResult, TestRun)
        .join(TestRun, TestResult.run_id == TestRun.id)
        .where(TestResult.node_id == node_id)
        .order_by(TestRun.created_at.desc())
    )
    out: List[CaseResultOut] = []
    for result, run in rows.all():
        out.append(CaseResultOut(
            id=result.id, run_id=result.run_id, status=result.status, reason=result.reason,
            steps=result.steps, total_tokens=result.total_tokens, is_starred=result.is_starred,
            provider=run.provider, model=run.model, created_at=run.created_at.isoformat(),
            finished_at=result.finished_at.isoformat() if result.finished_at else None,
        ))
    return out


@nodes_router.delete("/{node_id}/results/{result_id}", status_code=204)
async def delete_node_result(node_id: str, result_id: str, db: AsyncSession = Depends(get_db)):
    await _require_node(node_id, db)
    result = await db.get(TestResult, result_id)
    if not result or result.node_id != node_id:
        raise HTTPException(status_code=404, detail="Result not found")
    await _purge_results([result], db)


@nodes_router.delete("/{node_id}/results", response_model=PurgeOut)
async def delete_node_results(node_id: str, scope: str = "all", db: AsyncSession = Depends(get_db)):
    await _require_node(node_id, db)
    if scope not in ("all", "failed"):
        raise HTTPException(status_code=400, detail="scope must be 'all' or 'failed'")
    stmt = select(TestResult).where(TestResult.node_id == node_id)
    if scope == "failed":
        stmt = stmt.where(TestResult.status.in_(["fail", "error"]))
    rows = (await db.execute(stmt)).scalars().all()
    return PurgeOut(deleted=await _purge_results(list(rows), db))


# ── Reuse stats (case library) ────────────────────────────────────────────────

class NodeUsageRef(BaseModel):
    node_id: str
    suite_id: str
    suite_name: str
    path: str
    kind: str   # "link" | "copy"


@nodes_router.get("/usage")
async def nodes_usage(request: Request, db: AsyncSession = Depends(get_db)):
    """Map node_id -> {links, copies}: how many nodes reference it (live link)
    or were snapshot-copied from it. The de-facto reusable components."""
    rows = (await db.execute(
        select(StepNode.ref_id, StepNode.source_id)
        .join(TestSuite, TestSuite.id == StepNode.suite_id)
        .where(TestSuite.account_id == request.state.account_id)
    )).all()
    counts: dict = {}
    for ref_id, source_id in rows:
        if ref_id:
            counts.setdefault(ref_id, {"links": 0, "copies": 0})["links"] += 1
        if source_id:
            counts.setdefault(source_id, {"links": 0, "copies": 0})["copies"] += 1
    return counts


class NodeListItem(BaseModel):
    node_id: str
    suite_id: str
    suite_name: str
    action: str
    expected: str
    path: str
    reuse_count: int
    child_count: int
    is_link: bool


class NodeListPage(BaseModel):
    total: int
    items: List[NodeListItem]


@nodes_router.get("/all", response_model=NodeListPage)
async def list_all_nodes(request: Request, q: str = "", suite_id: str = "", include_derived: bool = False,
                         offset: int = 0, limit: int = 50, db: AsyncSession = Depends(get_db)):
    """Flat, searchable, paginated list of step nodes (the library catalog).
    Sorted most-reused first. q matches the node's path or expected; suite_id filters.
    By default DERIVED nodes (snapshot copies / live-link placeholders) are hidden so a
    reused flow isn't listed twice — set include_derived=true to show them."""
    rows = (await db.execute(
        select(StepNode).join(TestSuite, TestSuite.id == StepNode.suite_id)
        .where(
            TestSuite.account_id == request.state.account_id,
            TestSuite.source_format != INDEPENDENT_TREE_FORMAT,
        )
    )).scalars().all()
    suites = {s.id: s.name for s in (await db.execute(
        select(TestSuite).where(
            TestSuite.account_id == request.state.account_id,
            TestSuite.source_format != INDEPENDENT_TREE_FORMAT,
        )
    )).scalars().all()}
    reuse: dict = {}
    child: dict = {}
    by_suite: dict = {}
    for r in rows:
        if r.ref_id:
            reuse[r.ref_id] = reuse.get(r.ref_id, 0) + 1
        if r.source_id:
            reuse[r.source_id] = reuse.get(r.source_id, 0) + 1
        if r.parent_id:
            child[r.parent_id] = child.get(r.parent_id, 0) + 1
        by_suite.setdefault(r.suite_id, []).append(
            NodeRow(id=r.id, parent_id=r.parent_id, action=r.action,
                    expected=r.expected or "", order=r.order))
    ql = q.strip().lower()
    items: list = []
    for r in rows:
        if suite_id and r.suite_id != suite_id:
            continue
        if not include_derived and (r.ref_id or r.source_id):
            continue  # hide snapshot copies / link placeholders by default
        path = " > ".join(c.action for c in chain_to_node(by_suite[r.suite_id], r.id))
        if ql and ql not in (path + " " + (r.expected or "")).lower():
            continue
        items.append(NodeListItem(
            node_id=r.id, suite_id=r.suite_id, suite_name=suites.get(r.suite_id, ""),
            action=r.action, expected=r.expected or "", path=path,
            reuse_count=reuse.get(r.id, 0), child_count=child.get(r.id, 0),
            is_link=bool(r.ref_id),
        ))
    items.sort(key=lambda x: (-x.reuse_count, x.path))
    return NodeListPage(total=len(items), items=items[offset:offset + limit])


class NodeBrief(BaseModel):
    node_id: str
    action: str
    expected: str


class NodeContextOut(BaseModel):
    node_id: str
    suite_id: str
    suite_name: str
    path: str
    parent: Optional[NodeBrief] = None
    children: List[NodeBrief]
    referrers: List[NodeUsageRef]   # who reuses THIS node (incoming)
    reuses: Optional[NodeUsageRef] = None  # what THIS node reuses (outgoing source)


@nodes_router.get("/{node_id}/context", response_model=NodeContextOut)
async def node_context(node_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    """A selected node's neighbourhood: its parent, its children, and every node
    that reuses it (live link / snapshot copy)."""
    node = await _require_node(node_id, db)
    all_rows = (await db.execute(
        select(StepNode).join(TestSuite, TestSuite.id == StepNode.suite_id)
        .where(TestSuite.account_id == request.state.account_id)
    )).scalars().all()
    by_id = {a.id: a for a in all_rows}
    node_rows = [NodeRow(id=a.id, parent_id=a.parent_id, action=a.action,
                         expected=a.expected or "", order=a.order) for a in all_rows]
    suites = {s.id: s.name for s in (await db.execute(
        select(TestSuite).where(TestSuite.account_id == request.state.account_id)
    )).scalars().all()}
    path = " > ".join(c.action for c in chain_to_node(node_rows, node_id))
    parent = by_id.get(node.parent_id)
    children = [NodeBrief(node_id=a.id, action=a.action, expected=a.expected or "")
                for a in all_rows if a.parent_id == node_id]
    referrers = [
        NodeUsageRef(
            node_id=a.id, suite_id=a.suite_id, suite_name=suites.get(a.suite_id, ""),
            path=" > ".join(c.action for c in chain_to_node(node_rows, a.id)),
            kind="link" if a.ref_id == node_id else "copy",
        )
        for a in all_rows if a.ref_id == node_id or a.source_id == node_id
    ]
    # What THIS node reuses (its own outgoing source): live link (ref_id) or copy (source_id).
    reuses = None
    src_id = node.ref_id or node.source_id
    if src_id and src_id in by_id:
        s = by_id[src_id]
        reuses = NodeUsageRef(
            node_id=s.id, suite_id=s.suite_id, suite_name=suites.get(s.suite_id, ""),
            path=" > ".join(c.action for c in chain_to_node(node_rows, s.id)),
            kind="link" if node.ref_id else "copy",
        )
    return NodeContextOut(
        node_id=node.id, suite_id=node.suite_id, suite_name=suites.get(node.suite_id, ""),
        path=path,
        parent=NodeBrief(node_id=parent.id, action=parent.action, expected=parent.expected or "") if parent else None,
        children=children, referrers=referrers, reuses=reuses,
    )


@nodes_router.get("/{node_id}/usage", response_model=List[NodeUsageRef])
async def node_usage(node_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    """Where a node is reused: nodes that live-link to it or were copied from it."""
    refs = (await db.execute(
        select(StepNode).join(TestSuite, TestSuite.id == StepNode.suite_id).where(
            or_(StepNode.ref_id == node_id, StepNode.source_id == node_id),
            TestSuite.account_id == request.state.account_id,
        )
    )).scalars().all()
    if not refs:
        return []
    all_rows = (await db.execute(
        select(StepNode).join(TestSuite, TestSuite.id == StepNode.suite_id)
        .where(TestSuite.account_id == request.state.account_id)
    )).scalars().all()
    node_rows = [NodeRow(id=a.id, parent_id=a.parent_id, action=a.action,
                         expected=a.expected or "", order=a.order) for a in all_rows]
    suites = {s.id: s.name for s in (await db.execute(
        select(TestSuite).where(TestSuite.account_id == request.state.account_id)
    )).scalars().all()}
    out: List[NodeUsageRef] = []
    for r in refs:
        path = " > ".join(c.action for c in chain_to_node(node_rows, r.id))
        out.append(NodeUsageRef(
            node_id=r.id, suite_id=r.suite_id, suite_name=suites.get(r.suite_id, ""),
            path=path, kind="link" if r.ref_id == node_id else "copy",
        ))
    return out
