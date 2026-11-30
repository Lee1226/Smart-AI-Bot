"""Account-scoped APIs for versioned AI rating rules.

This phase manages rules and explicit TestCase bindings only. Evaluation execution
is intentionally introduced after evidence extraction has been validated.
"""
import hashlib
import json
from datetime import datetime
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request, UploadFile, File, Form
from fastapi.responses import StreamingResponse
from io import BytesIO
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment
from openpyxl.utils import get_column_letter
from pydantic import BaseModel, Field, model_validator
from sqlalchemy import select, delete, func
from sqlalchemy.ext.asyncio import AsyncSession

from auth.access import require_account_id, require_role
from db.database import AsyncSessionLocal
from db.rating_models import (
    RatingRuleSet, RatingRuleVersion, RatingFunction, RatingIndicator,
    RatingDimension, RatingDimensionGrade, TestCaseRatingBinding, AIQualityEvaluation,
)
from db.models import TestCase, TestSuite
from core.rating_excel import (parse_rating_workbook, build_rating_workbook, RatingExcelError, SCENARIOS, SCENARIO_LABELS, EXPORT_HEADERS)

router = APIRouter(prefix="/api/ratings", tags=["AI ratings"])
GRADE_ORDER = {"D": 0, "C": 1, "B": 2, "A": 3, "S": 4}


async def get_db():
    async with AsyncSessionLocal() as db:
        yield db


class RuleSetCreate(BaseModel):
    name: str = Field(min_length=1, max_length=160)
    description: str = ""


class GradeInput(BaseModel):
    code: str = Field(pattern="^[SABCD]$")
    min_score: float = Field(ge=0, le=100)
    criteria: str = Field(min_length=1)
    sort_order: int = 0


class DimensionInput(BaseModel):
    name: str = Field(min_length=1, max_length=160)
    description: str = ""
    weight_percent: int = Field(ge=0, le=100)
    score_min: float = Field(default=0, ge=0, le=100)
    score_max: float = Field(default=100, gt=0, le=100)
    sort_order: int = 0
    grades: list[GradeInput] = Field(min_length=5, max_length=5)

    @model_validator(mode="after")
    def validate_grades(self):
        codes = [g.code for g in self.grades]
        if set(codes) != set(GRADE_ORDER) or len(codes) != 5:
            raise ValueError("每个维度必须且只能配置 S/A/B/C/D 五个等级")
        if self.score_min >= self.score_max:
            raise ValueError("维度最低分必须小于最高分")
        by_grade = {g.code: g for g in self.grades}
        ordered = [by_grade[code] for code in ("D", "C", "B", "A", "S")]
        if ordered[0].min_score != self.score_min:
            raise ValueError("D 等级最低分阈值必须等于维度最低分")
        if any(a.min_score >= b.min_score for a, b in zip(ordered, ordered[1:])):
            raise ValueError("等级阈值必须按 D、C、B、A、S 严格递增")
        if any(g.min_score > self.score_max or not g.criteria.strip() for g in ordered):
            raise ValueError("等级阈值不能超过维度最高分，且评分规则不能为空")
        return self


class IndicatorInput(BaseModel):
    level_code: str = Field(min_length=1, max_length=32)
    name: str = Field(min_length=1, max_length=160)
    description: str = ""
    sort_order: int = 0
    dimensions: list[DimensionInput] = Field(min_length=1)


class FunctionInput(BaseModel):
    scenario_code: str = Field(pattern="^(ai_learning|ai_office|ai_life|ai_imaging|ai_social)$")
    name: str = Field(min_length=1, max_length=160)
    description: str = ""
    sort_order: int = 0
    indicators: list[IndicatorInput] = Field(min_length=1)


class VersionContentInput(BaseModel):
    functions: list[FunctionInput] = Field(min_length=1)


def _version_out(version):
    return {
        "id": version.id, "rule_set_id": version.rule_set_id,
        "version": version.version, "status": version.status,
        "source_type": version.source_type, "source_filename": version.source_filename,
        "created_at": version.created_at.isoformat(),
        "published_at": version.published_at.isoformat() if version.published_at else None,
    }


async def _owned_rule_set(db, account_id: str, rule_set_id: str):
    row = (await db.execute(select(RatingRuleSet).where(
        RatingRuleSet.id == rule_set_id, RatingRuleSet.account_id == account_id
    ))).scalar_one_or_none()
    if not row:
        raise HTTPException(404, "评分规则集不存在")
    return row


async def _owned_version(db, account_id: str, version_id: str):
    row = (await db.execute(
        select(RatingRuleVersion).join(RatingRuleSet).where(
            RatingRuleVersion.id == version_id, RatingRuleSet.account_id == account_id
        )
    )).scalar_one_or_none()
    if not row:
        raise HTTPException(404, "评分规则版本不存在")
    return row


async def _require_active_rule_set_for_version(db, version):
    rule_set = (await db.execute(select(RatingRuleSet).where(
        RatingRuleSet.id == version.rule_set_id
    ))).scalar_one_or_none()
    if not rule_set:
        raise HTTPException(404, "评分规则集不存在")
    if rule_set.status != "active":
        raise HTTPException(409, "已归档的评分规则集不可修改或发布；请先恢复规则集")
    return rule_set


async def _version_detail(db, version):
    functions = (await db.execute(select(RatingFunction).where(
        RatingFunction.version_id == version.id
    ).order_by(RatingFunction.scenario_code, RatingFunction.sort_order, RatingFunction.name))).scalars().all()
    result = []
    for function in functions:
        indicators = (await db.execute(select(RatingIndicator).where(
            RatingIndicator.function_id == function.id
        ).order_by(RatingIndicator.sort_order, RatingIndicator.level_code, RatingIndicator.name))).scalars().all()
        indicator_rows = []
        for indicator in indicators:
            dimensions = (await db.execute(select(RatingDimension).where(
                RatingDimension.indicator_id == indicator.id
            ).order_by(RatingDimension.sort_order, RatingDimension.name))).scalars().all()
            dimension_rows = []
            for dimension in dimensions:
                grades = (await db.execute(select(RatingDimensionGrade).where(
                    RatingDimensionGrade.dimension_id == dimension.id
                ).order_by(RatingDimensionGrade.sort_order))).scalars().all()
                dimension_rows.append({
                    "id": dimension.id, "name": dimension.name, "description": dimension.description,
                    "weight_percent": dimension.weight_percent, "score_min": float(dimension.score_min),
                    "score_max": float(dimension.score_max), "sort_order": dimension.sort_order,
                    "grades": [{"code": g.grade_code, "min_score": float(g.min_score),
                                "criteria": g.criteria, "sort_order": g.sort_order} for g in grades],
                })
            indicator_rows.append({
                "id": indicator.id, "level_code": indicator.level_code, "name": indicator.name,
                "description": indicator.description, "sort_order": indicator.sort_order,
                "dimensions": dimension_rows,
            })
        result.append({"id": function.id, "scenario_code": function.scenario_code,
                       "scenario_name": SCENARIO_LABELS[function.scenario_code],
                       "name": function.name, "description": function.description,
                       "sort_order": function.sort_order, "indicators": indicator_rows})
    return {**_version_out(version), "functions": result}


@router.get("/rule-sets")
async def list_rule_sets(
    request: Request, q: str = "", status: str = "", sort_by: str = "updated_at",
    sort_order: str = "desc", page: int = 1, page_size: int = 20,
    db: AsyncSession = Depends(get_db),
):
    account_id = require_account_id(request)
    page, page_size = max(1, page), min(50, max(1, page_size))
    base = select(RatingRuleSet).where(RatingRuleSet.account_id == account_id)
    if q.strip():
        term = f"%{q.strip()}%"
        base = base.where((RatingRuleSet.name.ilike(term)) | (RatingRuleSet.description.ilike(term)))
    if status in {"active", "archived"}:
        base = base.where(RatingRuleSet.status == status)
    sort_column = RatingRuleSet.name if sort_by == "name" else RatingRuleSet.updated_at
    sort_expression = sort_column.asc() if sort_order == "asc" else sort_column.desc()
    total = (await db.execute(select(func.count()).select_from(base.subquery()))).scalar_one()
    rows = (await db.execute(base.order_by(sort_expression, RatingRuleSet.id)
        .offset((page - 1) * page_size).limit(page_size))).scalars().all()
    output = []
    for row in rows:
        latest = (await db.execute(select(RatingRuleVersion).where(
            RatingRuleVersion.rule_set_id == row.id
        ).order_by(RatingRuleVersion.version.desc()).limit(1))).scalar_one_or_none()
        output.append({
            "id": row.id, "name": row.name, "description": row.description, "status": row.status,
            "created_at": row.created_at.isoformat(), "updated_at": row.updated_at.isoformat(),
            "latest_version": _version_out(latest) if latest else None,
        })
    return {"items": output, "page": page, "page_size": page_size, "total": total}


class RuleSetUpdate(BaseModel):
    name: str = Field(min_length=1, max_length=160)
    description: str = ""


@router.get("/rule-sets/{rule_set_id}")
async def get_rule_set(rule_set_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    rule_set = await _owned_rule_set(db, require_account_id(request), rule_set_id)
    latest = (await db.execute(select(RatingRuleVersion).where(
        RatingRuleVersion.rule_set_id == rule_set.id
    ).order_by(RatingRuleVersion.version.desc()).limit(1))).scalar_one_or_none()
    return {
        "id": rule_set.id, "name": rule_set.name, "description": rule_set.description,
        "status": rule_set.status, "created_at": rule_set.created_at.isoformat(),
        "updated_at": rule_set.updated_at.isoformat(),
        "latest_version": _version_out(latest) if latest else None,
    }


@router.patch("/rule-sets/{rule_set_id}")
async def update_rule_set(rule_set_id: str, body: RuleSetUpdate,
                          request: Request, db: AsyncSession = Depends(get_db)):
    require_role(request, "owner", "admin")
    account_id = require_account_id(request)
    rule_set = await _owned_rule_set(db, account_id, rule_set_id)
    if rule_set.status != "active":
        raise HTTPException(409, "已归档的评分规则集不可编辑，请先恢复规则集")
    name = body.name.strip()
    if not name:
        raise HTTPException(422, "评分规则集名称不能为空")
    duplicate = (await db.execute(select(RatingRuleSet.id).where(
        RatingRuleSet.account_id == account_id, RatingRuleSet.name == name,
        RatingRuleSet.id != rule_set.id
    ))).scalar_one_or_none()
    if duplicate:
        raise HTTPException(409, "同一账户下已存在同名评分规则集")
    rule_set.name = name
    rule_set.description = body.description.strip()
    rule_set.updated_at = datetime.utcnow()
    await db.commit()
    return {"id": rule_set.id, "name": rule_set.name, "description": rule_set.description}


@router.patch("/rule-sets/{rule_set_id}/archive")
async def archive_rule_set(rule_set_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    require_role(request, "owner", "admin")
    rule_set = await _owned_rule_set(db, require_account_id(request), rule_set_id)
    if rule_set.status == "archived":
        raise HTTPException(409, "该评分规则集已经归档")
    running_evaluations = (await db.execute(
        select(func.count(AIQualityEvaluation.id))
        .join(RatingRuleVersion, AIQualityEvaluation.rule_version_id == RatingRuleVersion.id)
        .where(
            RatingRuleVersion.rule_set_id == rule_set.id,
            AIQualityEvaluation.status.in_(("pending", "running")),
        )
    )).scalar_one()
    if running_evaluations:
        raise HTTPException(409, {
            "message": "该规则集仍有待执行或正在执行的评分任务，请等待任务结束后再归档。",
            "active_evaluation_count": running_evaluations,
        })
    rule_set.status = "archived"
    rule_set.updated_at = datetime.utcnow()
    await db.commit()
    return {"id": rule_set.id, "status": rule_set.status}


@router.patch("/rule-sets/{rule_set_id}/restore")
async def restore_rule_set(rule_set_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    require_role(request, "owner", "admin")
    rule_set = await _owned_rule_set(db, require_account_id(request), rule_set_id)
    if rule_set.status == "active":
        raise HTTPException(409, "该评分规则集当前未归档")
    rule_set.status = "active"
    rule_set.updated_at = datetime.utcnow()
    await db.commit()
    return {"id": rule_set.id, "status": rule_set.status}


@router.delete("/rule-sets/{rule_set_id}")
async def delete_rule_set(rule_set_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    require_role(request, "owner", "admin")
    account_id = require_account_id(request)
    rule_set = await _owned_rule_set(db, account_id, rule_set_id)
    version_ids = (await db.execute(select(RatingRuleVersion.id).where(
        RatingRuleVersion.rule_set_id == rule_set.id
    ))).scalars().all()
    if version_ids:
        binding_count = (await db.execute(select(func.count(TestCaseRatingBinding.id)).where(
            TestCaseRatingBinding.rule_version_id.in_(version_ids)
        ))).scalar_one()
        evaluation_count = (await db.execute(select(func.count(AIQualityEvaluation.id)).where(
            AIQualityEvaluation.rule_version_id.in_(version_ids)
        ))).scalar_one()
        if binding_count or evaluation_count:
            raise HTTPException(409, {
                "message": "该评分规则已被用例关联或已有评分记录，不能彻底删除，请归档规则集。",
                "binding_count": binding_count,
                "evaluation_count": evaluation_count,
            })
    await db.delete(rule_set)
    await db.commit()
    return {"id": rule_set_id, "deleted": True}


@router.post("/rule-sets", status_code=201)
async def create_rule_set(body: RuleSetCreate, request: Request, db: AsyncSession = Depends(get_db)):
    require_role(request, "owner", "admin")
    account_id = require_account_id(request)
    name = body.name.strip()
    exists = (await db.execute(select(RatingRuleSet.id).where(
        RatingRuleSet.account_id == account_id, RatingRuleSet.name == name
    ))).scalar_one_or_none()
    if exists:
        raise HTTPException(409, "同一账户下已存在同名评分规则集")
    rule_set = RatingRuleSet(account_id=account_id, name=name, description=body.description.strip())
    db.add(rule_set)
    await db.flush()
    version = RatingRuleVersion(rule_set_id=rule_set.id, version=1, status="draft")
    db.add(version)
    await db.commit()
    return {"rule_set": {"id": rule_set.id, "name": rule_set.name, "description": rule_set.description},
            "version": _version_out(version)}


@router.post("/rule-sets/{rule_set_id}/versions", status_code=201)
async def create_version(rule_set_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    require_role(request, "owner", "admin")
    rule_set = await _owned_rule_set(db, require_account_id(request), rule_set_id)
    if rule_set.status != "active":
        raise HTTPException(409, "已归档的评分规则集不能创建新版本，请先恢复规则集")
    existing_draft = (await db.execute(select(RatingRuleVersion.id).where(
        RatingRuleVersion.rule_set_id == rule_set.id,
        RatingRuleVersion.status == "draft",
    ).limit(1))).scalar_one_or_none()
    if existing_draft:
        raise HTTPException(409, "当前已有草稿版本，请先完成发布或删除草稿")
    latest = (await db.execute(select(RatingRuleVersion).where(
        RatingRuleVersion.rule_set_id == rule_set.id
    ).order_by(RatingRuleVersion.version.desc()).limit(1))).scalar_one_or_none()
    if not latest or latest.status not in {"published", "withdrawn"}:
        raise HTTPException(409, "只有已发布版本可以作为新版本的复制来源")
    new_version = RatingRuleVersion(
        rule_set_id=rule_set.id, version=latest.version + 1,
        status="draft", source_type="manual",
    )
    db.add(new_version)
    await db.flush()
    # Copy the latest immutable hierarchy into an editable draft with new identities.
    old_functions = (await db.execute(select(RatingFunction).where(
        RatingFunction.version_id == latest.id
    ).order_by(RatingFunction.sort_order))).scalars().all()
    for old_fn in old_functions:
        fn = RatingFunction(version_id=new_version.id, scenario_code=old_fn.scenario_code, name=old_fn.name,
                            description=old_fn.description, sort_order=old_fn.sort_order)
        db.add(fn); await db.flush()
        old_inds = (await db.execute(select(RatingIndicator).where(
            RatingIndicator.function_id == old_fn.id
        ).order_by(RatingIndicator.sort_order))).scalars().all()
        for old_ind in old_inds:
            ind = RatingIndicator(function_id=fn.id, level_code=old_ind.level_code,
                                  name=old_ind.name, description=old_ind.description,
                                  sort_order=old_ind.sort_order)
            db.add(ind); await db.flush()
            old_dims = (await db.execute(select(RatingDimension).where(
                RatingDimension.indicator_id == old_ind.id
            ).order_by(RatingDimension.sort_order))).scalars().all()
            for old_dim in old_dims:
                dim = RatingDimension(indicator_id=ind.id, name=old_dim.name,
                                      description=old_dim.description, weight_percent=old_dim.weight_percent,
                                      score_min=old_dim.score_min, score_max=old_dim.score_max,
                                      sort_order=old_dim.sort_order)
                db.add(dim); await db.flush()
                old_grades = (await db.execute(select(RatingDimensionGrade).where(
                    RatingDimensionGrade.dimension_id == old_dim.id
                ).order_by(RatingDimensionGrade.sort_order))).scalars().all()
                for grade in old_grades:
                    db.add(RatingDimensionGrade(dimension_id=dim.id, grade_code=grade.grade_code,
                                                min_score=grade.min_score, criteria=grade.criteria,
                                                sort_order=grade.sort_order))
    await db.commit()
    return _version_out(new_version)



@router.get("/versions/{version_id}/export")
async def export_rating_version(version_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    """Export one immutable rule version using the canonical five-scenario workbook."""
    version = await _owned_version(db, require_account_id(request), version_id)
    detail = await _version_detail(db, version)
    try:
        data = build_rating_workbook({"functions": detail["functions"]})
    except RatingExcelError as exc:
        raise HTTPException(422, f"评分规则无法导出：{exc}") from exc
    filename = f"ai_rating_rules_v{version.version}.xlsx"
    return StreamingResponse(
        BytesIO(data),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.patch("/versions/{version_id}/withdraw")
async def withdraw_published_version(version_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    """Return an unused published or legacy-withdrawn version to draft."""
    require_role(request, "owner", "admin")
    version = await _owned_version(db, require_account_id(request), version_id)
    if version.status not in {"published", "withdrawn"}:
        raise HTTPException(409, "只有已发布或旧版已撤回的版本可以恢复为草稿")
    rule_set = (await db.execute(select(RatingRuleSet).where(
        RatingRuleSet.id == version.rule_set_id
    ))).scalar_one_or_none()
    if not rule_set:
        raise HTTPException(404, "评分规则集不存在")
    if rule_set.status != "active":
        raise HTTPException(409, "已归档的评分规则集不能撤回发布，请先恢复规则集")
    latest = (await db.execute(select(RatingRuleVersion).where(
        RatingRuleVersion.rule_set_id == rule_set.id
    ).order_by(RatingRuleVersion.version.desc()).limit(1))).scalar_one_or_none()
    if not latest or latest.id != version.id:
        raise HTTPException(409, "只能撤回该规则集最新的已发布版本")
    other_draft = (await db.execute(select(RatingRuleVersion.id).where(
        RatingRuleVersion.rule_set_id == rule_set.id,
        RatingRuleVersion.status == "draft",
        RatingRuleVersion.id != version.id,
    ).limit(1))).scalar_one_or_none()
    if other_draft:
        raise HTTPException(409, "该规则集已有其他草稿版本，请先完成处理")

    # A version already referenced by test cases or evaluations must remain immutable.
    # The user can create a new draft from it instead of rewriting referenced criteria.
    binding_count = (await db.execute(select(func.count(TestCaseRatingBinding.id)).where(
        TestCaseRatingBinding.rule_version_id == version.id
    ))).scalar_one()
    evaluation_count = (await db.execute(select(func.count(AIQualityEvaluation.id)).where(
        AIQualityEvaluation.rule_version_id == version.id
    ))).scalar_one()
    if binding_count or evaluation_count:
        raise HTTPException(409, {
            "message": "该版本已被测试用例关联或已有评分记录，不能恢复为草稿后直接修改。请新建版本，在新草稿中调整评分规则。",
            "binding_count": binding_count,
            "evaluation_count": evaluation_count,
        })

    version.status = "draft"
    version.published_at = None
    rule_set.updated_at = datetime.utcnow()
    await db.commit()
    return _version_out(version)


@router.get("/rule-sets/{rule_set_id}/versions")
async def list_rule_set_versions(rule_set_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    rule_set = await _owned_rule_set(db, require_account_id(request), rule_set_id)
    versions = (await db.execute(
        select(RatingRuleVersion).where(RatingRuleVersion.rule_set_id == rule_set.id)
        .order_by(RatingRuleVersion.version.desc())
    )).scalars().all()
    return {"items": [_version_out(version) for version in versions]}


@router.get("/versions/{version_id}/summary")
async def get_version_summary(version_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    version = await _owned_version(db, require_account_id(request), version_id)
    return _version_out(version)


@router.get("/versions/{version_id}")
async def get_version(version_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    version = await _owned_version(db, require_account_id(request), version_id)
    return await _version_detail(db, version)


@router.put("/versions/{version_id}")
async def replace_version_content(version_id: str, body: VersionContentInput,
                                  request: Request, db: AsyncSession = Depends(get_db)):
    require_role(request, "owner", "admin")
    version = await _owned_version(db, require_account_id(request), version_id)
    if version.status != "draft":
        raise HTTPException(409, "非草稿版本不可修改，请创建新版本")
    await _require_active_rule_set_for_version(db, version)
    # Validate normalized names before touching the current draft.
    function_keys = [(f.scenario_code.strip(), f.name.strip()) for f in body.functions]
    allowed_scenarios = set(SCENARIOS.values())
    if any(not name or scenario not in allowed_scenarios for scenario, name in function_keys):
        raise HTTPException(422, "功能名称不能为空，且必须选择有效的评分场景")
    if len(function_keys) != len(set(function_keys)):
        raise HTTPException(422, "同一评分场景下功能名称不能重复")
    for function in body.functions:
        indicator_keys = [(i.level_code.strip(), i.name.strip()) for i in function.indicators]
        if any(not level or not name for level, name in indicator_keys) or len(indicator_keys) != len(set(indicator_keys)):
            raise HTTPException(422, f"功能「{function.name}」中的智能等级和评分指标名称不能为空且组合不能重复")
        for indicator in function.indicators:
            dimension_names = [d.name.strip() for d in indicator.dimensions]
            if any(not name for name in dimension_names) or len(dimension_names) != len(set(dimension_names)):
                raise HTTPException(422, f"评分指标「{indicator.name}」中的维度名称不能为空且不能重复")
    # Replace the complete draft hierarchy atomically; IDs are regenerated.
    old_function_ids = (await db.execute(select(RatingFunction.id).where(
        RatingFunction.version_id == version.id
    ))).scalars().all()
    if old_function_ids:
        old_indicator_ids = (await db.execute(select(RatingIndicator.id).where(
            RatingIndicator.function_id.in_(old_function_ids)
        ))).scalars().all()
        if old_indicator_ids:
            old_dimension_ids = (await db.execute(select(RatingDimension.id).where(
                RatingDimension.indicator_id.in_(old_indicator_ids)
            ))).scalars().all()
            if old_dimension_ids:
                await db.execute(delete(RatingDimensionGrade).where(
                    RatingDimensionGrade.dimension_id.in_(old_dimension_ids)
                ))
                await db.execute(delete(RatingDimension).where(
                    RatingDimension.id.in_(old_dimension_ids)
                ))
            await db.execute(delete(RatingIndicator).where(
                RatingIndicator.id.in_(old_indicator_ids)
            ))
        await db.execute(delete(RatingFunction).where(RatingFunction.id.in_(old_function_ids)))
    for f in body.functions:
        fn = RatingFunction(version_id=version.id, scenario_code=f.scenario_code.strip(), name=f.name.strip(),
                            description=f.description.strip(), sort_order=f.sort_order)
        db.add(fn); await db.flush()
        for i in f.indicators:
            ind = RatingIndicator(function_id=fn.id, level_code=i.level_code.strip(),
                                  name=i.name.strip(), description=i.description.strip(),
                                  sort_order=i.sort_order)
            db.add(ind); await db.flush()
            for d in i.dimensions:
                dim = RatingDimension(indicator_id=ind.id, name=d.name.strip(),
                                      description=d.description.strip(), weight_percent=d.weight_percent,
                                      score_min=d.score_min, score_max=d.score_max, sort_order=d.sort_order)
                db.add(dim); await db.flush()
                for g in d.grades:
                    db.add(RatingDimensionGrade(dimension_id=dim.id, grade_code=g.code,
                                                min_score=g.min_score, criteria=g.criteria.strip(),
                                                sort_order=g.sort_order))
    payload = body.model_dump(mode="json")
    version.content_hash = hashlib.sha256(json.dumps(payload, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
    await db.commit()
    return await _version_detail(db, version)


@router.post("/versions/{version_id}/publish")
async def publish_version(version_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    require_role(request, "owner", "admin")
    version = await _owned_version(db, require_account_id(request), version_id)
    if version.status != "draft":
        raise HTTPException(409, "只有草稿版本可以发布")
    rule_set = await _require_active_rule_set_for_version(db, version)
    detail = await _version_detail(db, version)
    if not detail["functions"]:
        raise HTTPException(422, "评分规则至少需要一个功能")
    indicator_count = 0
    for function in detail["functions"]:
        if not function["indicators"]:
            raise HTTPException(422, f"功能「{function['name']}」没有评分指标")
        for indicator in function["indicators"]:
            indicator_count += 1
            dims = indicator["dimensions"]
            if not dims:
                raise HTTPException(422, f"评分指标「{indicator['name']}」没有评分维度")
            total_weight = sum(d["weight_percent"] for d in dims)
            if total_weight != 100:
                raise HTTPException(422, f"评分指标「{indicator['name']}」的维度权重合计为 {total_weight}%，必须为 100%")
            for dim in dims:
                grades = dim["grades"]
                if len(grades) != 5 or {g["code"] for g in grades} != set(GRADE_ORDER):
                    raise HTTPException(422, f"维度「{dim['name']}」必须完整配置 S/A/B/C/D 五个等级")
                by_grade = {g["code"]: g for g in grades}
                ordered = [by_grade[code] for code in ("D", "C", "B", "A", "S")]
                if ordered[0]["min_score"] != dim["score_min"]:
                    raise HTTPException(422, f"维度「{dim['name']}」的 D 等级阈值必须等于最低分")
                if any(a["min_score"] >= b["min_score"] for a, b in zip(ordered, ordered[1:])):
                    raise HTTPException(422, f"维度「{dim['name']}」的等级阈值必须按 D、C、B、A、S 严格递增")
                if any(g["min_score"] > dim["score_max"] or not g["criteria"].strip() for g in grades):
                    raise HTTPException(422, f"维度「{dim['name']}」的等级规则不完整或阈值越界")
    if indicator_count == 0:
        raise HTTPException(422, "评分规则至少需要一个评分指标")
    version.status = "published"
    version.published_at = datetime.utcnow()
    rule_set.updated_at = datetime.utcnow()
    await db.commit()
    return _version_out(version)


@router.get("/versions/{version_id}/functions")
async def search_version_functions(
    version_id: str, request: Request, q: str = "", scenario_code: str = "",
    page: int = 1, page_size: int = 20, db: AsyncSession = Depends(get_db),
):
    version = await _owned_version(db, require_account_id(request), version_id)
    page, page_size = max(1, page), min(50, max(1, page_size))
    query = select(RatingFunction).where(RatingFunction.version_id == version.id)
    if scenario_code.strip():
        query = query.where(RatingFunction.scenario_code == scenario_code.strip())
    if q.strip():
        query = query.where(RatingFunction.name.ilike(f"%{q.strip()}%"))
    total = (await db.execute(select(func.count()).select_from(query.subquery()))).scalar_one()
    functions = (await db.execute(query.order_by(RatingFunction.sort_order, RatingFunction.name)
        .offset((page - 1) * page_size).limit(page_size))).scalars().all()
    return {"items": [{"id": item.id, "name": item.name, "scenario_code": item.scenario_code,
        "scenario_name": SCENARIO_LABELS[item.scenario_code], "description": item.description,
        "sort_order": item.sort_order} for item in functions],
        "page": page, "page_size": page_size, "total": total}


@router.get("/versions/{version_id}/indicators")
async def list_version_indicators(
    version_id: str,
    request: Request,
    q: str = "",
    function_name: str = "",
    function_id: str = "",
    scenario_code: str = "",
    level_code: str = "",
    page: int = 1,
    page_size: int = 20,
    db: AsyncSession = Depends(get_db),
):
    """Paginated indicator browser; dimensions and grade criteria are loaded on demand."""
    version = await _owned_version(db, require_account_id(request), version_id)
    page = max(1, page)
    page_size = min(100, max(1, page_size))

    base = select(RatingIndicator.id).join(
        RatingFunction, RatingIndicator.function_id == RatingFunction.id
    ).where(RatingFunction.version_id == version.id)
    if q.strip():
        term = f"%{q.strip()}%"
        base = base.where(
            (RatingIndicator.name.ilike(term))
            | (RatingIndicator.level_code.ilike(term))
            | (RatingFunction.name.ilike(term))
            | (RatingIndicator.description.ilike(term))
        )
    if scenario_code.strip():
        base = base.where(RatingFunction.scenario_code == scenario_code.strip())
    if function_id.strip():
        base = base.where(RatingFunction.id == function_id.strip())
    elif function_name.strip():
        base = base.where(RatingFunction.name == function_name.strip())
    if level_code.strip():
        base = base.where(RatingIndicator.level_code == level_code.strip())

    total = (await db.execute(
        select(func.count()).select_from(base.subquery())
    )).scalar_one()
    rows = (await db.execute(
        select(RatingIndicator, RatingFunction.name.label("function_name"), RatingFunction.id.label("function_id"), RatingFunction.scenario_code.label("scenario_code"))
        .join(RatingFunction, RatingIndicator.function_id == RatingFunction.id)
        .where(RatingIndicator.id.in_(base))
        .order_by(RatingFunction.scenario_code, RatingFunction.sort_order, RatingFunction.name,
                  RatingIndicator.sort_order, RatingIndicator.level_code,
                  RatingIndicator.name)
        .offset((page - 1) * page_size).limit(page_size)
    )).all()

    indicator_ids = [row[0].id for row in rows]
    aggregates = {}
    if indicator_ids:
        aggregate_rows = (await db.execute(
            select(
                RatingDimension.indicator_id,
                func.count(RatingDimension.id),
                func.coalesce(func.sum(RatingDimension.weight_percent), 0),
            ).where(RatingDimension.indicator_id.in_(indicator_ids))
            .group_by(RatingDimension.indicator_id)
        )).all()
        aggregates = {row[0]: {"dimension_count": row[1], "weight_total": int(row[2])}
                      for row in aggregate_rows}

    function_count = (await db.execute(
        select(func.count(RatingFunction.id)).where(RatingFunction.version_id == version.id)
    )).scalar_one()
    indicator_count = (await db.execute(
        select(func.count(RatingIndicator.id))
        .join(RatingFunction, RatingIndicator.function_id == RatingFunction.id)
        .where(RatingFunction.version_id == version.id)
    )).scalar_one()
    dimension_count = (await db.execute(
        select(func.count(RatingDimension.id))
        .join(RatingIndicator, RatingDimension.indicator_id == RatingIndicator.id)
        .join(RatingFunction, RatingIndicator.function_id == RatingFunction.id)
        .where(RatingFunction.version_id == version.id)
    )).scalar_one()
    level_count = (await db.execute(
        select(func.count(func.distinct(RatingIndicator.level_code)))
        .join(RatingFunction, RatingIndicator.function_id == RatingFunction.id)
        .where(RatingFunction.version_id == version.id)
    )).scalar_one()
    return {
        "items": [{
            "id": indicator.id,
            "function_name": function_name_value, "function_id": function_id_value,
            "scenario_code": scenario_code_value,
            "scenario_name": SCENARIO_LABELS[scenario_code_value],
            "level_code": indicator.level_code,
            "name": indicator.name,
            "description": indicator.description,
            "dimension_count": aggregates.get(indicator.id, {}).get("dimension_count", 0),
            "weight_total": aggregates.get(indicator.id, {}).get("weight_total", 0),
            "weight_valid": aggregates.get(indicator.id, {}).get("weight_total", 0) == 100,
        } for indicator, function_name_value, function_id_value, scenario_code_value in rows],
        "page": page,
        "page_size": page_size,
        "total": total,
        "summary": {
            "function_count": function_count,
            "level_count": level_count,
            "indicator_count": indicator_count,
            "dimension_count": dimension_count,
        },
    }


@router.get("/versions/{version_id}/indicators/{indicator_id}")
async def get_version_indicator(
    version_id: str,
    indicator_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    version = await _owned_version(db, require_account_id(request), version_id)
    row = (await db.execute(
        select(RatingIndicator, RatingFunction)
        .join(RatingFunction, RatingIndicator.function_id == RatingFunction.id)
        .where(RatingIndicator.id == indicator_id, RatingFunction.version_id == version.id)
    )).one_or_none()
    if not row:
        raise HTTPException(404, "评分指标不存在")
    indicator, function = row
    dimensions = (await db.execute(
        select(RatingDimension).where(RatingDimension.indicator_id == indicator.id)
        .order_by(RatingDimension.sort_order, RatingDimension.name)
    )).scalars().all()
    dimension_rows = []
    for dimension in dimensions:
        grades = (await db.execute(
            select(RatingDimensionGrade).where(
                RatingDimensionGrade.dimension_id == dimension.id
            ).order_by(RatingDimensionGrade.sort_order)
        )).scalars().all()
        dimension_rows.append({
            "id": dimension.id, "name": dimension.name, "description": dimension.description,
            "weight_percent": dimension.weight_percent,
            "score_min": float(dimension.score_min), "score_max": float(dimension.score_max),
            "grades": [{
                "code": grade.grade_code, "min_score": float(grade.min_score),
                "criteria": grade.criteria, "sort_order": grade.sort_order,
            } for grade in grades],
        })
    return {
        "id": indicator.id, "function_id": function.id, "function_name": function.name,
        "scenario_code": function.scenario_code,
        "scenario_name": SCENARIO_LABELS[function.scenario_code],
        "level_code": indicator.level_code, "name": indicator.name,
        "description": indicator.description, "dimensions": dimension_rows,
        "weight_total": sum(dimension.weight_percent for dimension in dimensions),
    }


@router.get("/versions/{version_id}/compare")
async def compare_version_indicators(
    version_id: str,
    request: Request,
    function_id: str,
    indicator_name: str,
    db: AsyncSession = Depends(get_db),
):
    """Compare same-named indicators across levels within one function."""
    version = await _owned_version(db, require_account_id(request), version_id)
    rows = (await db.execute(
        select(RatingIndicator.id)
        .join(RatingFunction, RatingIndicator.function_id == RatingFunction.id)
        .where(
            RatingFunction.version_id == version.id,
            RatingFunction.id == function_id,
            RatingIndicator.name == indicator_name,
        )
        .order_by(RatingIndicator.level_code)
    )).scalars().all()
    comparisons = []
    for indicator_id in rows:
        # Reuse the same ownership and detail serialization path.
        indicator = await get_version_indicator(
            version_id, indicator_id, request, db
        )
        comparisons.append(indicator)
    return {
        "function_id": function_id,
        "indicator_name": indicator_name,
        "levels": comparisons,
    }



class FunctionCreateInput(BaseModel):
    scenario_code: str = Field(pattern="^(ai_learning|ai_office|ai_life|ai_imaging|ai_social)$")
    name: str = Field(min_length=1, max_length=160)
    description: str = ""
    sort_order: int = 0


class IndicatorCreateInput(BaseModel):
    level_code: str = Field(min_length=1, max_length=32)
    name: str = Field(min_length=1, max_length=160)
    description: str = ""
    sort_order: int = 0


@router.post("/versions/{version_id}/functions", status_code=201)
async def create_rating_function(
    version_id: str, body: FunctionCreateInput, request: Request,
    db: AsyncSession = Depends(get_db),
):
    require_role(request, "owner", "admin")
    version = await _owned_version(db, require_account_id(request), version_id)
    if version.status != "draft":
        raise HTTPException(409, "已发布版本不可修改，请先创建新草稿")
    await _require_active_rule_set_for_version(db, version)
    name = body.name.strip()
    duplicate = (await db.execute(select(RatingFunction.id).where(
        RatingFunction.version_id == version.id,
        RatingFunction.scenario_code == body.scenario_code,
        RatingFunction.name == name,
    ))).scalar_one_or_none()
    if duplicate:
        raise HTTPException(409, "该场景下已存在同名功能")
    function = RatingFunction(
        version_id=version.id, scenario_code=body.scenario_code,
        name=name, description=body.description.strip(), sort_order=body.sort_order,
    )
    db.add(function)
    await db.commit()
    await db.refresh(function)
    return {"id": function.id, "scenario_code": function.scenario_code,
            "scenario_name": SCENARIO_LABELS[function.scenario_code],
            "name": function.name, "description": function.description,
            "sort_order": function.sort_order}


@router.post("/versions/{version_id}/functions/{function_id}/indicators", status_code=201)
async def create_rating_indicator(
    version_id: str, function_id: str, body: IndicatorCreateInput,
    request: Request, db: AsyncSession = Depends(get_db),
):
    require_role(request, "owner", "admin")
    version = await _owned_version(db, require_account_id(request), version_id)
    if version.status != "draft":
        raise HTTPException(409, "已发布版本不可修改，请先创建新草稿")
    await _require_active_rule_set_for_version(db, version)
    function = (await db.execute(select(RatingFunction).where(
        RatingFunction.id == function_id, RatingFunction.version_id == version.id
    ))).scalar_one_or_none()
    if not function:
        raise HTTPException(404, "功能不存在")
    name, level = body.name.strip(), body.level_code.strip()
    duplicate = (await db.execute(select(RatingIndicator.id).where(
        RatingIndicator.function_id == function.id,
        RatingIndicator.level_code == level, RatingIndicator.name == name,
    ))).scalar_one_or_none()
    if duplicate:
        raise HTTPException(409, "该功能和智能等级下已存在同名指标")
    indicator = RatingIndicator(
        function_id=function.id, level_code=level, name=name,
        description=body.description.strip(), sort_order=body.sort_order,
    )
    db.add(indicator)
    await db.commit()
    await db.refresh(indicator)
    return {"id": indicator.id, "function_id": function.id,
            "level_code": indicator.level_code, "name": indicator.name,
            "description": indicator.description, "sort_order": indicator.sort_order}


@router.post("/versions/{version_id}/indicators/{indicator_id}/dimensions", status_code=201)
async def create_rating_dimension(
    version_id: str, indicator_id: str, body: DimensionInput,
    request: Request, db: AsyncSession = Depends(get_db),
):
    require_role(request, "owner", "admin")
    version = await _owned_version(db, require_account_id(request), version_id)
    if version.status != "draft":
        raise HTTPException(409, "已发布版本不可修改，请先创建新草稿")
    await _require_active_rule_set_for_version(db, version)
    indicator = (await db.execute(select(RatingIndicator)
        .join(RatingFunction)
        .where(RatingIndicator.id == indicator_id, RatingFunction.version_id == version.id)
    )).scalar_one_or_none()
    if not indicator:
        raise HTTPException(404, "评分指标不存在")
    name = body.name.strip()
    duplicate = (await db.execute(select(RatingDimension.id).where(
        RatingDimension.indicator_id == indicator.id, RatingDimension.name == name
    ))).scalar_one_or_none()
    if duplicate:
        raise HTTPException(409, "该指标下已存在同名评分维度")
    dimension = RatingDimension(
        indicator_id=indicator.id, name=name, description=body.description.strip(),
        weight_percent=body.weight_percent, score_min=body.score_min,
        score_max=body.score_max, sort_order=body.sort_order,
    )
    db.add(dimension)
    await db.flush()
    db.add_all([RatingDimensionGrade(
        dimension_id=dimension.id, grade_code=grade.code,
        min_score=grade.min_score, criteria=grade.criteria.strip(),
        sort_order=grade.sort_order,
    ) for grade in body.grades])
    await db.commit()
    await db.refresh(dimension)
    return {"id": dimension.id, "indicator_id": indicator.id,
            "name": dimension.name, "description": dimension.description,
            "weight_percent": dimension.weight_percent,
            "score_min": float(dimension.score_min), "score_max": float(dimension.score_max)}


class FunctionUpdateInput(BaseModel):
    scenario_code: str = Field(pattern="^(ai_learning|ai_office|ai_life|ai_imaging|ai_social)$")
    name: str = Field(min_length=1, max_length=160)
    description: str = ""
    sort_order: int = 0


class IndicatorUpdateInput(BaseModel):
    level_code: str = Field(min_length=1, max_length=32)
    name: str = Field(min_length=1, max_length=160)
    description: str = ""
    sort_order: int = 0


@router.patch("/versions/{version_id}/functions/{function_id}")
async def update_rating_function(
    version_id: str, function_id: str, body: FunctionUpdateInput,
    request: Request, db: AsyncSession = Depends(get_db),
):
    require_role(request, "owner", "admin")
    version = await _owned_version(db, require_account_id(request), version_id)
    if version.status != "draft":
        raise HTTPException(409, "已发布版本不可修改，请先创建新草稿")
    await _require_active_rule_set_for_version(db, version)
    function = (await db.execute(select(RatingFunction).where(
        RatingFunction.id == function_id, RatingFunction.version_id == version.id
    ))).scalar_one_or_none()
    if not function:
        raise HTTPException(404, "功能不存在")
    duplicate = (await db.execute(select(RatingFunction.id).where(
        RatingFunction.version_id == version.id,
        RatingFunction.scenario_code == body.scenario_code,
        RatingFunction.name == body.name.strip(),
        RatingFunction.id != function.id,
    ))).scalar_one_or_none()
    if duplicate:
        raise HTTPException(409, "该场景下已存在同名功能")
    function.scenario_code = body.scenario_code
    function.name = body.name.strip()
    function.description = body.description.strip()
    function.sort_order = body.sort_order
    await db.commit()
    return {"id": function.id, "scenario_code": function.scenario_code,
            "scenario_name": SCENARIO_LABELS[function.scenario_code],
            "name": function.name, "description": function.description,
            "sort_order": function.sort_order}


@router.patch("/versions/{version_id}/indicators/{indicator_id}")
async def update_rating_indicator(
    version_id: str, indicator_id: str, body: IndicatorUpdateInput,
    request: Request, db: AsyncSession = Depends(get_db),
):
    require_role(request, "owner", "admin")
    version = await _owned_version(db, require_account_id(request), version_id)
    if version.status != "draft":
        raise HTTPException(409, "已发布版本不可修改，请先创建新草稿")
    await _require_active_rule_set_for_version(db, version)
    row = (await db.execute(select(RatingIndicator, RatingFunction)
        .join(RatingFunction, RatingIndicator.function_id == RatingFunction.id)
        .where(RatingIndicator.id == indicator_id, RatingFunction.version_id == version.id)
    )).one_or_none()
    if not row:
        raise HTTPException(404, "评分指标不存在")
    indicator, function = row
    duplicate = (await db.execute(select(RatingIndicator.id).where(
        RatingIndicator.function_id == function.id,
        RatingIndicator.level_code == body.level_code.strip(),
        RatingIndicator.name == body.name.strip(),
        RatingIndicator.id != indicator.id,
    ))).scalar_one_or_none()
    if duplicate:
        raise HTTPException(409, "该功能和智能等级下已存在同名指标")
    indicator.level_code = body.level_code.strip()
    indicator.name = body.name.strip()
    indicator.description = body.description.strip()
    indicator.sort_order = body.sort_order
    await db.commit()
    return {"id": indicator.id, "function_id": function.id,
            "level_code": indicator.level_code, "name": indicator.name,
            "description": indicator.description, "sort_order": indicator.sort_order}


@router.put("/versions/{version_id}/dimensions/{dimension_id}")
async def replace_rating_dimension(
    version_id: str, dimension_id: str, body: DimensionInput,
    request: Request, db: AsyncSession = Depends(get_db),
):
    """Update one dimension and its five grade criteria without replacing the version."""
    require_role(request, "owner", "admin")
    version = await _owned_version(db, require_account_id(request), version_id)
    if version.status != "draft":
        raise HTTPException(409, "已发布版本不可修改，请先创建新草稿")
    await _require_active_rule_set_for_version(db, version)
    row = (await db.execute(select(RatingDimension, RatingIndicator, RatingFunction)
        .join(RatingIndicator, RatingDimension.indicator_id == RatingIndicator.id)
        .join(RatingFunction, RatingIndicator.function_id == RatingFunction.id)
        .where(RatingDimension.id == dimension_id, RatingFunction.version_id == version.id)
    )).one_or_none()
    if not row:
        raise HTTPException(404, "评分维度不存在")
    dimension, indicator, function = row
    duplicate = (await db.execute(select(RatingDimension.id).where(
        RatingDimension.indicator_id == indicator.id,
        RatingDimension.name == body.name.strip(),
        RatingDimension.id != dimension.id,
    ))).scalar_one_or_none()
    if duplicate:
        raise HTTPException(409, "该指标下已存在同名评分维度")
    dimension.name = body.name.strip()
    dimension.description = body.description.strip()
    dimension.weight_percent = body.weight_percent
    dimension.score_min = body.score_min
    dimension.score_max = body.score_max
    dimension.sort_order = body.sort_order
    await db.execute(delete(RatingDimensionGrade).where(
        RatingDimensionGrade.dimension_id == dimension.id
    ))
    db.add_all([RatingDimensionGrade(
        dimension_id=dimension.id, grade_code=grade.code,
        min_score=grade.min_score, criteria=grade.criteria.strip(),
        sort_order=grade.sort_order,
    ) for grade in body.grades])
    await db.commit()
    return {"id": dimension.id, "indicator_id": indicator.id,
            "name": dimension.name, "description": dimension.description,
            "weight_percent": dimension.weight_percent,
            "score_min": float(dimension.score_min), "score_max": float(dimension.score_max)}


@router.delete("/versions/{version_id}/functions/{function_id}")
async def delete_rating_function(
    version_id: str, function_id: str, request: Request,
    db: AsyncSession = Depends(get_db),
):
    require_role(request, "owner", "admin")
    version = await _owned_version(db, require_account_id(request), version_id)
    if version.status != "draft":
        raise HTTPException(409, "已发布版本不可修改，请先创建新草稿")
    await _require_active_rule_set_for_version(db, version)
    function = (await db.execute(select(RatingFunction).where(
        RatingFunction.id == function_id, RatingFunction.version_id == version.id
    ))).scalar_one_or_none()
    if not function:
        raise HTTPException(404, "功能不存在")
    await db.delete(function)
    await db.commit()
    return {"deleted": True}


@router.delete("/versions/{version_id}/indicators/{indicator_id}")
async def delete_rating_indicator(
    version_id: str, indicator_id: str, request: Request,
    db: AsyncSession = Depends(get_db),
):
    require_role(request, "owner", "admin")
    version = await _owned_version(db, require_account_id(request), version_id)
    if version.status != "draft":
        raise HTTPException(409, "已发布版本不可修改，请先创建新草稿")
    await _require_active_rule_set_for_version(db, version)
    indicator = (await db.execute(select(RatingIndicator).join(RatingFunction)
        .where(RatingIndicator.id == indicator_id, RatingFunction.version_id == version.id)
    )).scalar_one_or_none()
    if not indicator:
        raise HTTPException(404, "评分指标不存在")
    await db.delete(indicator)
    await db.commit()
    return {"deleted": True}


@router.delete("/versions/{version_id}/dimensions/{dimension_id}")
async def delete_rating_dimension(
    version_id: str, dimension_id: str, request: Request,
    db: AsyncSession = Depends(get_db),
):
    require_role(request, "owner", "admin")
    version = await _owned_version(db, require_account_id(request), version_id)
    if version.status != "draft":
        raise HTTPException(409, "已发布版本不可修改，请先创建新草稿")
    await _require_active_rule_set_for_version(db, version)
    dimension = (await db.execute(select(RatingDimension)
        .join(RatingIndicator).join(RatingFunction)
        .where(RatingDimension.id == dimension_id, RatingFunction.version_id == version.id)
    )).scalar_one_or_none()
    if not dimension:
        raise HTTPException(404, "评分维度不存在")
    await db.delete(dimension)
    await db.commit()
    return {"deleted": True}


class BindingInput(BaseModel):
    rule_version_id: str
    indicator_id: str
    is_primary: bool = False
    enabled: bool = True


@router.get("/test-cases/{test_case_id}/bindings")
async def list_case_bindings(test_case_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    account_id = require_account_id(request)
    case = (await db.execute(select(TestCase).join(TestSuite).where(
        TestCase.id == test_case_id, TestSuite.account_id == account_id
    ))).scalar_one_or_none()
    if not case:
        raise HTTPException(404, "测试用例不存在")
    rows = (await db.execute(
        select(TestCaseRatingBinding, RatingIndicator, RatingFunction)
        .join(RatingIndicator, TestCaseRatingBinding.indicator_id == RatingIndicator.id)
        .join(RatingFunction, RatingIndicator.function_id == RatingFunction.id)
        .where(TestCaseRatingBinding.account_id == account_id,
               TestCaseRatingBinding.test_case_id == case.id)
    )).all()
    return [{
        "id": binding.id, "rule_version_id": binding.rule_version_id,
        "indicator_id": binding.indicator_id, "is_primary": binding.is_primary,
        "enabled": binding.enabled, "scenario_code": function.scenario_code,
        "scenario_name": SCENARIO_LABELS[function.scenario_code],
        "function_name": function.name, "level_code": indicator.level_code,
        "indicator_name": indicator.name,
    } for binding, indicator, function in rows]


@router.put("/test-cases/{test_case_id}/bindings")
async def replace_case_bindings(test_case_id: str, bindings: list[BindingInput],
                                request: Request, db: AsyncSession = Depends(get_db)):
    require_role(request, "owner", "admin")
    account_id = require_account_id(request)
    case = (await db.execute(select(TestCase).join(TestSuite).where(
        TestCase.id == test_case_id, TestSuite.account_id == account_id
    ))).scalar_one_or_none()
    if not case:
        raise HTTPException(404, "测试用例不存在")
    if len({b.indicator_id for b in bindings}) != len(bindings):
        raise HTTPException(422, "同一用例不能重复关联相同评分指标")
    if len({b.rule_version_id for b in bindings}) > 1:
        raise HTTPException(422, "同一个用例的评分指标必须来自同一个规则版本")
    if sum(1 for b in bindings if b.is_primary) > 1:
        raise HTTPException(422, "一个用例最多只能有一个主评分指标")
    for binding in bindings:
        version = await _owned_version(db, account_id, binding.rule_version_id)
        if version.status != "published":
            raise HTTPException(422, "测试用例只能关联已发布的评分规则版本")
        rule_set = await _owned_rule_set(db, account_id, version.rule_set_id)
        if rule_set.status != "active":
            raise HTTPException(422, "已归档的评分规则集不能新增或修改用例关联；历史关联不受影响")
        indicator = (await db.execute(select(RatingIndicator).join(RatingFunction).where(
            RatingIndicator.id == binding.indicator_id,
            RatingFunction.version_id == version.id
        ))).scalar_one_or_none()
        if not indicator:
            raise HTTPException(422, "评分指标不属于指定的评分规则版本")
    await db.execute(delete(TestCaseRatingBinding).where(
        TestCaseRatingBinding.account_id == account_id,
        TestCaseRatingBinding.test_case_id == case.id
    ))
    rows = [TestCaseRatingBinding(account_id=account_id, test_case_id=case.id,
                                  rule_version_id=b.rule_version_id, indicator_id=b.indicator_id,
                                  is_primary=b.is_primary, enabled=b.enabled) for b in bindings]
    db.add_all(rows)
    await db.commit()
    saved = (await db.execute(
        select(TestCaseRatingBinding, RatingIndicator, RatingFunction)
        .join(RatingIndicator, TestCaseRatingBinding.indicator_id == RatingIndicator.id)
        .join(RatingFunction, RatingIndicator.function_id == RatingFunction.id)
        .where(TestCaseRatingBinding.account_id == account_id,
               TestCaseRatingBinding.test_case_id == case.id)
    )).all()
    return [{
        "id": binding.id, "rule_version_id": binding.rule_version_id,
        "indicator_id": binding.indicator_id, "is_primary": binding.is_primary,
        "enabled": binding.enabled, "scenario_code": function.scenario_code,
        "scenario_name": SCENARIO_LABELS[function.scenario_code],
        "function_name": function.name, "level_code": indicator.level_code,
        "indicator_name": indicator.name,
    } for binding, indicator, function in saved]



MAX_RATING_EXCEL_BYTES = 10 * 1024 * 1024


async def _read_rating_excel(file: UploadFile) -> tuple[bytes, dict]:
    filename = (file.filename or "").strip()
    if not filename.lower().endswith((".xlsx", ".xlsm")):
        raise HTTPException(415, "仅支持 .xlsx 或 .xlsm 格式的 Excel 文件")
    data = await file.read(MAX_RATING_EXCEL_BYTES + 1)
    if not data:
        raise HTTPException(400, "Excel 文件为空")
    if len(data) > MAX_RATING_EXCEL_BYTES:
        raise HTTPException(413, "Excel 文件不能超过 10 MB")
    try:
        parsed = parse_rating_workbook(data)
    except RatingExcelError as exc:
        raise HTTPException(422, str(exc)) from exc
    try:
        VersionContentInput.model_validate(parsed["content"])
    except Exception as exc:
        raise HTTPException(422, f"Excel 结构校验失败：{exc}") from exc
    return data, parsed


@router.get("/excel/template")
async def download_rating_excel_template(request: Request):
    require_account_id(request)
    workbook = Workbook()
    headers = EXPORT_HEADERS
    widths = [8, 22, 30, 12, 22, 30, 24, 30, 12, 76]
    for index, scene_name in enumerate(SCENARIOS):
        ws = workbook.active if index == 0 else workbook.create_sheet()
        ws.title = scene_name
        ws.append(headers)
        ws.freeze_panes = "A2"
        ws.auto_filter.ref = "A1:J1"
        for column, width in enumerate(widths, start=1):
            ws.column_dimensions[get_column_letter(column)].width = width
        for cell in ws[1]:
            cell.font = Font(bold=True, color="FFFFFF")
            cell.fill = PatternFill("solid", fgColor="24476B")
            cell.alignment = Alignment(horizontal="center", vertical="center")
        ws.row_dimensions[1].height = 26

    guide = workbook.create_sheet("填写说明")
    guide.append(["字段", "填写要求"])
    guidance = [
        ["序号", "可选，用于排序；同一评分指标的多条评分维度记录可留空后续行"],
        ["场景", "每个场景对应独立工作表：AI学习、AI办公、AI生活、AI影像、AI社交；请在对应工作表填写。"],
        ["功能 / 功能说明", "功能名称必填，说明选填；同名功能可分别存在于不同场景。"],
        ["智能等级", "必填，例如：L1、L2、L3；不同智能等级分别配置独立的评分指标和维度"],
        ["评分指标 / 指标说明", "指标名称必填，说明选填；同名指标在不同智能等级下独立存在。"],
        ["评分维度 / 维度说明", "维度名称必填，说明选填；每个维度单独占一行。"],
        ["权重", "必填，同一功能、智能等级、评分指标下所有维度权重合计必须为100%"],
        ["评分规则", "必填，每个维度分别填写S/A/B/C/D五档，格式见下方示例"],
        ["评分规则示例", "S（90-100分）：完全符合\nA（75-89分）：基本符合\nB（60-74分）：部分符合\nC（30-59分）：明显不足\nD（0-29分）：未完成"],
        ["注意", "不要添加小计或合计行；每个评分维度独立一行；可合并功能、智能等级、评分指标单元格，也可重复填写相同内容。五个场景工作表均使用相同列结构，场景由工作表名称确定。"],
    ]
    for row in guidance:
        guide.append(row)
    guide.column_dimensions["A"].width = 20
    guide.column_dimensions["B"].width = 100
    for cell in guide[1]:
        cell.font = Font(bold=True, color="FFFFFF")
        cell.fill = PatternFill("solid", fgColor="24476B")
    for row in guide.iter_rows(min_row=2):
        for cell in row:
            cell.alignment = Alignment(vertical="top", wrap_text=True)
    guide.row_dimensions[10].height = 80

    output = BytesIO()
    workbook.save(output)
    output.seek(0)
    return StreamingResponse(
        output,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": "attachment; filename=ai_rating_rule_template.xlsx"},
    )


@router.post("/excel/preview")
async def preview_rating_excel(
    request: Request,
    file: UploadFile = File(...),
):
    require_account_id(request)
    _, parsed = await _read_rating_excel(file)
    return {
        "filename": file.filename or "",
        "sheet_names": parsed["sheet_names"],
        "scenario_summary": parsed["scenario_summary"],
        "source_rows": parsed["source_rows"],
        "function_count": parsed["function_count"],
        "level_count": parsed["level_count"],
        "indicator_count": parsed["indicator_count"],
        "dimension_count": parsed["dimension_count"],
        "weight_errors": parsed["weight_errors"],
        "can_import": not parsed["weight_errors"],
        # Preview is intentionally bounded. The import endpoint reparses the original
        # workbook, while the published rule browser uses server-side pagination.
        "indicators_preview": [
            {
                "scenario_code": function["scenario_code"],
                "scenario_name": SCENARIO_LABELS[function["scenario_code"]],
                "function_name": function["name"],
                "level_code": indicator["level_code"],
                "name": indicator["name"],
                "dimension_count": len(indicator["dimensions"]),
                "weight_total": sum(dimension["weight_percent"] for dimension in indicator["dimensions"]),
            }
            for function in parsed["content"]["functions"]
            for indicator in function["indicators"]
        ][:100],
        "preview_limit": 100,
    }


@router.post("/excel/import", status_code=201)
async def import_rating_excel(
    request: Request,
    file: UploadFile = File(...),
    name: str = Form(...),
    description: str = Form(""),
    db: AsyncSession = Depends(get_db),
):
    require_role(request, "owner", "admin")
    account_id = require_account_id(request)
    normalized_name = name.strip()
    if not normalized_name or len(normalized_name) > 160:
        raise HTTPException(422, "评分规则集名称不能为空且不能超过 160 个字符")
    data, parsed = await _read_rating_excel(file)
    if parsed["weight_errors"]:
        raise HTTPException(422, {
            "message": "评分维度权重合计不为 100%，请修正 Excel 后重新导入",
            "weight_errors": parsed["weight_errors"],
        })
    exists = (await db.execute(select(RatingRuleSet.id).where(
        RatingRuleSet.account_id == account_id, RatingRuleSet.name == normalized_name
    ))).scalar_one_or_none()
    if exists:
        raise HTTPException(409, "同一账户下已存在同名评分规则集")

    import hashlib
    rule_set = RatingRuleSet(
        account_id=account_id, name=normalized_name, description=description.strip()
    )
    db.add(rule_set)
    await db.flush()
    version = RatingRuleVersion(
        rule_set_id=rule_set.id, version=1, status="draft",
        source_type="excel", source_filename=(file.filename or "")[:255],
        content_hash=hashlib.sha256(data).hexdigest(),
    )
    db.add(version)
    await db.flush()

    for f in parsed["content"]["functions"]:
        function = RatingFunction(
            version_id=version.id, scenario_code=f["scenario_code"], name=f["name"], description=f["description"],
            sort_order=f["sort_order"],
        )
        db.add(function)
        await db.flush()
        for i in f["indicators"]:
            indicator = RatingIndicator(
                function_id=function.id, level_code=i["level_code"], name=i["name"],
                description=i["description"], sort_order=i["sort_order"],
            )
            db.add(indicator)
            await db.flush()
            for d in i["dimensions"]:
                dimension = RatingDimension(
                    indicator_id=indicator.id, name=d["name"], description=d["description"],
                    weight_percent=d["weight_percent"], score_min=d["score_min"],
                    score_max=d["score_max"], sort_order=d["sort_order"],
                )
                db.add(dimension)
                await db.flush()
                for g in d["grades"]:
                    db.add(RatingDimensionGrade(
                        dimension_id=dimension.id, grade_code=g["code"],
                        min_score=g["min_score"], criteria=g["criteria"],
                        sort_order=g["sort_order"],
                    ))
    await db.commit()
    await db.refresh(version)
    return {
        "rule_set": {"id": rule_set.id, "name": rule_set.name, "description": rule_set.description},
        "version": _version_out(version),
        "import_summary": {
            "sheet_names": parsed["sheet_names"],
            "scenario_summary": parsed["scenario_summary"],
            "source_rows": parsed["source_rows"],
            "function_count": parsed["function_count"],
            "level_count": parsed["level_count"],
            "indicator_count": parsed["indicator_count"],
            "dimension_count": parsed["dimension_count"],
        },
    }
