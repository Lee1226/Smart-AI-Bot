"""Account-scoped APIs for AI rating rule sets.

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
    RatingRuleSet, RatingRuleContent, RatingFunction, RatingIndicator,
    RatingDimension, RatingDimensionGrade, TestCaseRatingBinding, AIQualityEvaluation,
)
from db.models import TestCase, TestSuite
from core.rating_excel import (parse_rating_workbook, build_rating_workbook, RatingExcelError, SCENARIOS, SCENARIO_LABELS, EXPORT_HEADERS)

router = APIRouter(prefix="/api/ratings", tags=["AI ratings"])


async def get_db():
    async with AsyncSessionLocal() as db:
        yield db


class RuleSetCreate(BaseModel):
    name: str = Field(min_length=1, max_length=160)
    description: str = ""


class GradeInput(BaseModel):
    code: str = Field(min_length=1, max_length=64)
    min_score: float = Field(ge=0, le=100)
    max_score: float = Field(ge=0, le=100)
    criteria: str = Field(min_length=1)
    sort_order: int = 0

    @model_validator(mode="after")
    def normalize_code(self):
        self.code = self.code.strip()
        if not self.code:
            raise ValueError("等级名称不能为空")
        return self


class DimensionInput(BaseModel):
    name: str = Field(min_length=1, max_length=160)
    description: str = ""
    weight_percent: int = Field(ge=0, le=100)
    score_min: float = Field(default=0, ge=0, le=100)
    score_max: float = Field(default=100, gt=0, le=100)
    sort_order: int = 0
    grades: list[GradeInput] = Field(min_length=1)

    @model_validator(mode="after")
    def validate_grades(self):
        if self.score_min != 0 or self.score_max != 100:
            raise ValueError("评分等级必须覆盖完整的 0-100 分区间")
        names = [grade.code.strip().casefold() for grade in self.grades]
        if any(not name for name in names):
            raise ValueError("等级名称不能为空")
        if len(set(names)) != len(names):
            raise ValueError("同一维度下等级名称不能重复")
        ordered = sorted(self.grades, key=lambda grade: grade.min_score)
        if ordered[0].min_score != 0:
            raise ValueError("第一个等级的最低分必须为 0")
        if ordered[-1].max_score != 100:
            raise ValueError("最后一个等级的最高分必须为 100")
        for grade in ordered:
            if not grade.min_score.is_integer() or not grade.max_score.is_integer():
                raise ValueError("等级分数边界必须为整数")
            if grade.min_score > grade.max_score:
                raise ValueError(f"等级「{grade.code}」的最低分不能大于最高分")
        for previous, current in zip(ordered, ordered[1:]):
            if current.min_score <= previous.max_score:
                raise ValueError(f"等级「{previous.code}」与「{current.code}」的分数区间重叠")
            if current.min_score != previous.max_score + 1:
                raise ValueError(f"等级「{previous.code}」与「{current.code}」之间存在分数空档")
        if any(not grade.criteria.strip() for grade in ordered):
            raise ValueError("评分规则不能为空")
        self.grades = ordered
        for index, grade in enumerate(self.grades):
            grade.sort_order = index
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


class RuleContentInput(BaseModel):
    functions: list[FunctionInput] = Field(min_length=1)


def _content_out(content):
    # Internal content row; lifecycle metadata is not exposed.
    return {"id": content.id, "rule_set_id": content.rule_set_id,
            "source_type": content.source_type, "source_filename": content.source_filename,
            "created_at": content.created_at.isoformat()}


async def _owned_rule_set(db, account_id: str, rule_set_id: str):
    row = (await db.execute(select(RatingRuleSet).where(
        RatingRuleSet.id == rule_set_id, RatingRuleSet.account_id == account_id
    ))).scalar_one_or_none()
    if not row:
        raise HTTPException(404, "评分规则集不存在")
    return row


async def _owned_content(db, account_id: str, content_id: str):
    row = (await db.execute(
        select(RatingRuleContent).join(RatingRuleSet).where(
            RatingRuleContent.id == content_id, RatingRuleSet.account_id == account_id
        )
    )).scalar_one_or_none()
    if not row:
        raise HTTPException(404, "评分规则内容不存在")
    return row




async def _touch_rule_set(db, rule_set_id: str):
    rule_set = await db.get(RatingRuleSet, rule_set_id)
    if rule_set:
        rule_set.updated_at = datetime.utcnow()

async def _content_detail(db, content):
    functions = (await db.execute(select(RatingFunction).where(
        RatingFunction.content_id == content.id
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
                                "max_score": float(g.max_score), "criteria": g.criteria,
                                "sort_order": g.sort_order} for g in grades],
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
    return {**_content_out(content), "functions": result}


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
    if status == "active":
        base = base.where(RatingRuleSet.status == "active")
    elif status == "inactive":
        base = base.where(RatingRuleSet.status == "inactive")
    sort_column = RatingRuleSet.name if sort_by == "name" else RatingRuleSet.updated_at
    sort_expression = sort_column.asc() if sort_order == "asc" else sort_column.desc()
    total = (await db.execute(select(func.count()).select_from(base.subquery()))).scalar_one()
    rows = (await db.execute(base.order_by(sort_expression, RatingRuleSet.id)
        .offset((page - 1) * page_size).limit(page_size))).scalars().all()
    content_by_rule_set = {}
    for row in rows:
        content = (await db.execute(select(RatingRuleContent).where(
            RatingRuleContent.rule_set_id == row.id
        ).limit(1))).scalar_one_or_none()
        content_by_rule_set[row.id] = content.id if content else None

    case_names_by_rule_set = {}
    content_ids = [content_id for content_id in content_by_rule_set.values() if content_id]
    if content_ids:
        bindings = (await db.execute(
            select(RatingRuleContent.rule_set_id, TestCase.name, TestCase.path, TestCase.expected)
            .join(TestCaseRatingBinding, TestCaseRatingBinding.rule_content_id == RatingRuleContent.id)
            .join(TestCase, TestCase.id == TestCaseRatingBinding.test_case_id)
            .join(TestSuite, TestSuite.id == TestCase.suite_id)
            .where(
                RatingRuleContent.id.in_(content_ids),
                TestCaseRatingBinding.account_id == account_id,
                TestSuite.account_id == account_id,
            )
            .distinct()
            .order_by(RatingRuleContent.rule_set_id, TestCase.name)
        )).all()
        for rule_set_id, case_name, case_path, case_expected in bindings:
            case_names_by_rule_set.setdefault(rule_set_id, [])
            display_name = case_name or case_path or case_expected or "未命名用例"
            if display_name not in case_names_by_rule_set[rule_set_id]:
                case_names_by_rule_set[rule_set_id].append(display_name)

    output = []
    for row in rows:
        content_id = content_by_rule_set[row.id]
        output.append({
            "id": row.id, "name": row.name, "description": row.description,
            "status": row.status,
            "created_at": row.created_at.isoformat(), "updated_at": row.updated_at.isoformat(),
            "content_id": content_id,
            "case_names": case_names_by_rule_set.get(row.id, []),
        })
    return {"items": output, "page": page, "page_size": page_size, "total": total}


class RuleSetUpdate(BaseModel):
    name: str = Field(min_length=1, max_length=160)
    description: str = ""


@router.get("/rule-sets/{rule_set_id}")
async def get_rule_set(rule_set_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    rule_set = await _owned_rule_set(db, require_account_id(request), rule_set_id)
    content = (await db.execute(select(RatingRuleContent).where(
        RatingRuleContent.rule_set_id == rule_set.id
    ).limit(1))).scalar_one_or_none()
    return {
        "id": rule_set.id, "name": rule_set.name, "description": rule_set.description,
        "status": rule_set.status,
        "created_at": rule_set.created_at.isoformat(), "updated_at": rule_set.updated_at.isoformat(),
        "content_id": content.id if content else None,
    }


@router.patch("/rule-sets/{rule_set_id}")
async def update_rule_set(rule_set_id: str, body: RuleSetUpdate,
                          request: Request, db: AsyncSession = Depends(get_db)):
    require_role(request, "owner", "admin")
    account_id = require_account_id(request)
    rule_set = await _owned_rule_set(db, account_id, rule_set_id)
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


@router.patch("/rule-sets/{rule_set_id}/disable")
async def disable_rule_set(rule_set_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    """Disable a rule set for new evaluations without affecting existing tasks or historical evaluations."""
    require_role(request, "owner", "admin")
    rule_set = await _owned_rule_set(db, require_account_id(request), rule_set_id)
    if rule_set.status == "inactive":
        raise HTTPException(409, "该评分规则集已经停用")
    rule_set.status = "inactive"
    rule_set.updated_at = datetime.utcnow()
    await db.commit()
    return {"id": rule_set.id, "status": "inactive"}


@router.patch("/rule-sets/{rule_set_id}/enable")
async def enable_rule_set(rule_set_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    """Re-enable a rule set; the current rule content becomes selectable for new evaluations again."""
    require_role(request, "owner", "admin")
    rule_set = await _owned_rule_set(db, require_account_id(request), rule_set_id)
    if rule_set.status == "active":
        raise HTTPException(409, "该评分规则集当前已经启用")
    rule_set.status = "active"
    rule_set.updated_at = datetime.utcnow()
    await db.commit()
    return {"id": rule_set.id, "status": "active"}




class RuleSetCopy(BaseModel):
    name: str = Field(min_length=1, max_length=160)


@router.post("/rule-sets/{rule_set_id}/copy", status_code=201)
async def copy_rule_set(rule_set_id: str, body: RuleSetCopy, request: Request,
                        db: AsyncSession = Depends(get_db)):
    require_role(request, "owner", "admin")
    account_id = require_account_id(request)
    source = await _owned_rule_set(db, account_id, rule_set_id)
    name = body.name.strip()
    if not name:
        raise HTTPException(422, "评分规则集名称不能为空")
    duplicate = (await db.execute(select(RatingRuleSet.id).where(
        RatingRuleSet.account_id == account_id, RatingRuleSet.name == name
    ))).scalar_one_or_none()
    if duplicate:
        raise HTTPException(409, "同一账户下已存在同名评分规则集")
    source_content = (await db.execute(select(RatingRuleContent).where(
        RatingRuleContent.rule_set_id == source.id
    ).limit(1))).scalar_one_or_none()
    if not source_content:
        raise HTTPException(409, "原规则集没有可复制的规则内容")
    target = RatingRuleSet(account_id=account_id, name=name, description=source.description,
                           status=source.status)
    db.add(target)
    await db.flush()
    target_content = RatingRuleContent(rule_set_id=target.id, source_type="copy")
    db.add(target_content)
    await db.flush()
    old_functions = (await db.execute(select(RatingFunction).where(
        RatingFunction.content_id == source_content.id
    ).order_by(RatingFunction.sort_order))).scalars().all()
    for old_fn in old_functions:
        fn = RatingFunction(content_id=target_content.id, scenario_code=old_fn.scenario_code,
                            name=old_fn.name, description=old_fn.description,
                            sort_order=old_fn.sort_order)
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
                                      description=old_dim.description,
                                      weight_percent=old_dim.weight_percent,
                                      score_min=old_dim.score_min, score_max=old_dim.score_max,
                                      sort_order=old_dim.sort_order)
                db.add(dim); await db.flush()
                old_grades = (await db.execute(select(RatingDimensionGrade).where(
                    RatingDimensionGrade.dimension_id == old_dim.id
                ).order_by(RatingDimensionGrade.sort_order))).scalars().all()
                for grade in old_grades:
                    db.add(RatingDimensionGrade(
                        dimension_id=dim.id, grade_code=grade.grade_code,
                        min_score=grade.min_score, max_score=grade.max_score,
                        criteria=grade.criteria, sort_order=grade.sort_order,
                    ))
    await db.commit()
    return {"rule_set": {"id": target.id, "name": target.name,
                         "description": target.description, "status": target.status},
            "content_id": target_content.id}

@router.delete("/rule-sets/{rule_set_id}")
async def delete_rule_set(rule_set_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    require_role(request, "owner", "admin")
    account_id = require_account_id(request)
    rule_set = await _owned_rule_set(db, account_id, rule_set_id)
    content_ids = (await db.execute(select(RatingRuleContent.id).where(
        RatingRuleContent.rule_set_id == rule_set.id
    ))).scalars().all()
    if content_ids:
        binding_count = (await db.execute(select(func.count(TestCaseRatingBinding.id)).where(
            TestCaseRatingBinding.rule_content_id.in_(content_ids)
        ))).scalar_one()
        evaluation_count = (await db.execute(select(func.count(AIQualityEvaluation.id)).where(
            AIQualityEvaluation.rule_content_id.in_(content_ids)
        ))).scalar_one()
        if binding_count or evaluation_count:
            raise HTTPException(409, {
                "message": "该评分规则已被用例关联或已有评分记录，不能彻底删除。",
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
    content = RatingRuleContent(rule_set_id=rule_set.id)
    db.add(content)
    await db.commit()
    return {"rule_set": {"id": rule_set.id, "name": rule_set.name, "description": rule_set.description},
            "content_id": content.id}


@router.get("/content/{content_id}/export")
async def export_rating_content(content_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    """Export the current rule-set content using the canonical five-scenario workbook."""
    content = await _owned_content(db, require_account_id(request), content_id)
    detail = await _content_detail(db, content)
    try:
        data = build_rating_workbook({"functions": detail["functions"]})
    except RatingExcelError as exc:
        raise HTTPException(422, f"评分规则无法导出：{exc}") from exc
    filename = "ai_rating_rules.xlsx"
    return StreamingResponse(
        BytesIO(data),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.get("/content/{content_id}")
async def get_content(content_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    content = await _owned_content(db, require_account_id(request), content_id)
    return await _content_detail(db, content)


@router.get("/content/{content_id}/functions")
async def search_content_functions(
    content_id: str, request: Request, q: str = "", scenario_code: str = "",
    page: int = 1, page_size: int = 20, db: AsyncSession = Depends(get_db),
):
    content = await _owned_content(db, require_account_id(request), content_id)
    page, page_size = max(1, page), min(50, max(1, page_size))
    query = select(RatingFunction).where(RatingFunction.content_id == content.id)
    if scenario_code.strip():
        query = query.where(RatingFunction.scenario_code == scenario_code.strip())
    if q.strip():
        query = query.where(RatingFunction.name.ilike(f"%{q.strip()}%"))
    total = (await db.execute(select(func.count()).select_from(query.subquery()))).scalar_one()
    # Scenario badges count the search result across all scenarios, independent
    # of the currently selected scenario filter.
    scenario_query = select(RatingFunction).where(RatingFunction.content_id == content.id)
    if q.strip():
        scenario_query = scenario_query.where(RatingFunction.name.ilike(f"%{q.strip()}%"))
    scenario_rows = (await db.execute(
        select(RatingFunction.scenario_code, func.count(RatingFunction.id))
        .where(RatingFunction.id.in_(scenario_query.with_only_columns(RatingFunction.id).subquery()))
        .group_by(RatingFunction.scenario_code)
    )).all()
    scenario_counts = {code: count for code, count in scenario_rows}
    functions = (await db.execute(query.order_by(
        RatingFunction.scenario_code, RatingFunction.sort_order, RatingFunction.name, RatingFunction.id
    ).offset((page - 1) * page_size).limit(page_size))).scalars().all()
    level_rows = []
    if functions:
        level_rows = (await db.execute(
            select(RatingIndicator.function_id, RatingIndicator.level_code,
                   func.count(RatingIndicator.id))
            .where(RatingIndicator.function_id.in_([item.id for item in functions]))
            .group_by(RatingIndicator.function_id, RatingIndicator.level_code)
            .order_by(RatingIndicator.level_code)
        )).all()
    levels_by_function = {}
    for function_id, level_code, indicator_count in level_rows:
        levels_by_function.setdefault(function_id, []).append({
            "level_code": level_code, "indicator_count": indicator_count,
        })
    return {
        "items": [{
            "id": item.id, "name": item.name, "scenario_code": item.scenario_code,
            "scenario_name": SCENARIO_LABELS[item.scenario_code], "description": item.description,
            "sort_order": item.sort_order, "levels": levels_by_function.get(item.id, []),
        } for item in functions],
        "scenario_counts": scenario_counts,
        "all_count": sum(scenario_counts.values()),
        "page": page, "page_size": page_size, "total": total,
    }


@router.get("/content/{content_id}/indicators")
async def list_content_indicators(
    content_id: str,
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
    content = await _owned_content(db, require_account_id(request), content_id)
    page = max(1, page)
    page_size = min(100, max(1, page_size))

    base = select(RatingIndicator.id).join(
        RatingFunction, RatingIndicator.function_id == RatingFunction.id
    ).where(RatingFunction.content_id == content.id)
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
        select(func.count(RatingFunction.id)).where(RatingFunction.content_id == content.id)
    )).scalar_one()
    indicator_count = (await db.execute(
        select(func.count(RatingIndicator.id))
        .join(RatingFunction, RatingIndicator.function_id == RatingFunction.id)
        .where(RatingFunction.content_id == content.id)
    )).scalar_one()
    dimension_count = (await db.execute(
        select(func.count(RatingDimension.id))
        .join(RatingIndicator, RatingDimension.indicator_id == RatingIndicator.id)
        .join(RatingFunction, RatingIndicator.function_id == RatingFunction.id)
        .where(RatingFunction.content_id == content.id)
    )).scalar_one()
    level_count = (await db.execute(
        select(func.count(func.distinct(RatingIndicator.level_code)))
        .join(RatingFunction, RatingIndicator.function_id == RatingFunction.id)
        .where(RatingFunction.content_id == content.id)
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


@router.get("/content/{content_id}/indicators/{indicator_id}")
async def get_content_indicator(
    content_id: str,
    indicator_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    content = await _owned_content(db, require_account_id(request), content_id)
    row = (await db.execute(
        select(RatingIndicator, RatingFunction)
        .join(RatingFunction, RatingIndicator.function_id == RatingFunction.id)
        .where(RatingIndicator.id == indicator_id, RatingFunction.content_id == content.id)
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
                "max_score": float(grade.max_score), "criteria": grade.criteria,
                "sort_order": grade.sort_order,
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


@router.get("/content/{content_id}/compare")
async def compare_content_indicators(
    content_id: str,
    request: Request,
    function_id: str,
    indicator_name: str,
    db: AsyncSession = Depends(get_db),
):
    """Compare same-named indicators across levels within one function."""
    content = await _owned_content(db, require_account_id(request), content_id)
    rows = (await db.execute(
        select(RatingIndicator.id)
        .join(RatingFunction, RatingIndicator.function_id == RatingFunction.id)
        .where(
            RatingFunction.content_id == content.id,
            RatingFunction.id == function_id,
            RatingIndicator.name == indicator_name,
        )
        .order_by(RatingIndicator.level_code)
    )).scalars().all()
    comparisons = []
    for indicator_id in rows:
        # Reuse the same ownership and detail serialization path.
        indicator = await get_content_indicator(
            content_id, indicator_id, request, db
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


@router.post("/content/{content_id}/functions", status_code=201)
async def create_rating_function(
    content_id: str, body: FunctionCreateInput, request: Request,
    db: AsyncSession = Depends(get_db),
):
    require_role(request, "owner", "admin")
    content = await _owned_content(db, require_account_id(request), content_id)
    name = body.name.strip()
    duplicate = (await db.execute(select(RatingFunction.id).where(
        RatingFunction.content_id == content.id,
        RatingFunction.scenario_code == body.scenario_code,
        RatingFunction.name == name,
    ))).scalar_one_or_none()
    if duplicate:
        raise HTTPException(409, "该场景下已存在同名功能")
    function = RatingFunction(
        content_id=content.id, scenario_code=body.scenario_code,
        name=name, description=body.description.strip(), sort_order=body.sort_order,
    )
    db.add(function)
    await _touch_rule_set(db, content.rule_set_id)
    await db.commit()
    await db.refresh(function)
    return {"id": function.id, "scenario_code": function.scenario_code,
            "scenario_name": SCENARIO_LABELS[function.scenario_code],
            "name": function.name, "description": function.description,
            "sort_order": function.sort_order}


@router.post("/content/{content_id}/functions/{function_id}/indicators", status_code=201)
async def create_rating_indicator(
    content_id: str, function_id: str, body: IndicatorCreateInput,
    request: Request, db: AsyncSession = Depends(get_db),
):
    require_role(request, "owner", "admin")
    content = await _owned_content(db, require_account_id(request), content_id)
    function = (await db.execute(select(RatingFunction).where(
        RatingFunction.id == function_id, RatingFunction.content_id == content.id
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
    await _touch_rule_set(db, content.rule_set_id)
    await db.commit()
    await db.refresh(indicator)
    return {"id": indicator.id, "function_id": function.id,
            "level_code": indicator.level_code, "name": indicator.name,
            "description": indicator.description, "sort_order": indicator.sort_order}


@router.post("/content/{content_id}/indicators/{indicator_id}/dimensions", status_code=201)
async def create_rating_dimension(
    content_id: str, indicator_id: str, body: DimensionInput,
    request: Request, db: AsyncSession = Depends(get_db),
):
    require_role(request, "owner", "admin")
    content = await _owned_content(db, require_account_id(request), content_id)
    indicator = (await db.execute(select(RatingIndicator)
        .join(RatingFunction)
        .where(RatingIndicator.id == indicator_id, RatingFunction.content_id == content.id)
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
        min_score=grade.min_score, max_score=grade.max_score,
        criteria=grade.criteria.strip(), sort_order=grade.sort_order,
    ) for grade in body.grades])
    await _touch_rule_set(db, content.rule_set_id)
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


@router.patch("/content/{content_id}/functions/{function_id}")
async def update_rating_function(
    content_id: str, function_id: str, body: FunctionUpdateInput,
    request: Request, db: AsyncSession = Depends(get_db),
):
    require_role(request, "owner", "admin")
    content = await _owned_content(db, require_account_id(request), content_id)
    function = (await db.execute(select(RatingFunction).where(
        RatingFunction.id == function_id, RatingFunction.content_id == content.id
    ))).scalar_one_or_none()
    if not function:
        raise HTTPException(404, "功能不存在")
    duplicate = (await db.execute(select(RatingFunction.id).where(
        RatingFunction.content_id == content.id,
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
    await _touch_rule_set(db, content.rule_set_id)
    await db.commit()
    return {"id": function.id, "scenario_code": function.scenario_code,
            "scenario_name": SCENARIO_LABELS[function.scenario_code],
            "name": function.name, "description": function.description,
            "sort_order": function.sort_order}


@router.patch("/content/{content_id}/indicators/{indicator_id}")
async def update_rating_indicator(
    content_id: str, indicator_id: str, body: IndicatorUpdateInput,
    request: Request, db: AsyncSession = Depends(get_db),
):
    require_role(request, "owner", "admin")
    content = await _owned_content(db, require_account_id(request), content_id)
    row = (await db.execute(select(RatingIndicator, RatingFunction)
        .join(RatingFunction, RatingIndicator.function_id == RatingFunction.id)
        .where(RatingIndicator.id == indicator_id, RatingFunction.content_id == content.id)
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
    await _touch_rule_set(db, content.rule_set_id)
    await db.commit()
    return {"id": indicator.id, "function_id": function.id,
            "level_code": indicator.level_code, "name": indicator.name,
            "description": indicator.description, "sort_order": indicator.sort_order}


@router.put("/content/{content_id}/dimensions/{dimension_id}")
async def replace_rating_dimension(
    content_id: str, dimension_id: str, body: DimensionInput,
    request: Request, db: AsyncSession = Depends(get_db),
):
    """Update one dimension and its configurable grade criteria without replacing the content."""
    require_role(request, "owner", "admin")
    content = await _owned_content(db, require_account_id(request), content_id)
    row = (await db.execute(select(RatingDimension, RatingIndicator, RatingFunction)
        .join(RatingIndicator, RatingDimension.indicator_id == RatingIndicator.id)
        .join(RatingFunction, RatingIndicator.function_id == RatingFunction.id)
        .where(RatingDimension.id == dimension_id, RatingFunction.content_id == content.id)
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
        min_score=grade.min_score, max_score=grade.max_score,
        criteria=grade.criteria.strip(), sort_order=grade.sort_order,
    ) for grade in body.grades])
    await _touch_rule_set(db, content.rule_set_id)
    await db.commit()
    return {"id": dimension.id, "indicator_id": indicator.id,
            "name": dimension.name, "description": dimension.description,
            "weight_percent": dimension.weight_percent,
            "score_min": float(dimension.score_min), "score_max": float(dimension.score_max)}


@router.delete("/content/{content_id}/functions/{function_id}")
async def delete_rating_function(
    content_id: str, function_id: str, request: Request,
    db: AsyncSession = Depends(get_db),
):
    require_role(request, "owner", "admin")
    content = await _owned_content(db, require_account_id(request), content_id)
    function = (await db.execute(select(RatingFunction).where(
        RatingFunction.id == function_id, RatingFunction.content_id == content.id
    ))).scalar_one_or_none()
    if not function:
        raise HTTPException(404, "功能不存在")
    await db.delete(function)
    await _touch_rule_set(db, content.rule_set_id)
    await db.commit()
    return {"deleted": True}


@router.delete("/content/{content_id}/indicators/{indicator_id}")
async def delete_rating_indicator(
    content_id: str, indicator_id: str, request: Request,
    db: AsyncSession = Depends(get_db),
):
    require_role(request, "owner", "admin")
    content = await _owned_content(db, require_account_id(request), content_id)
    indicator = (await db.execute(select(RatingIndicator).join(RatingFunction)
        .where(RatingIndicator.id == indicator_id, RatingFunction.content_id == content.id)
    )).scalar_one_or_none()
    if not indicator:
        raise HTTPException(404, "评分指标不存在")
    await db.delete(indicator)
    await _touch_rule_set(db, content.rule_set_id)
    await db.commit()
    return {"deleted": True}


@router.delete("/content/{content_id}/dimensions/{dimension_id}")
async def delete_rating_dimension(
    content_id: str, dimension_id: str, request: Request,
    db: AsyncSession = Depends(get_db),
):
    require_role(request, "owner", "admin")
    content = await _owned_content(db, require_account_id(request), content_id)
    dimension = (await db.execute(select(RatingDimension)
        .join(RatingIndicator).join(RatingFunction)
        .where(RatingDimension.id == dimension_id, RatingFunction.content_id == content.id)
    )).scalar_one_or_none()
    if not dimension:
        raise HTTPException(404, "评分维度不存在")
    await db.delete(dimension)
    await _touch_rule_set(db, content.rule_set_id)
    await db.commit()
    return {"deleted": True}


@router.get("/test-cases")
async def list_rating_config_cases(
    request: Request, q: str = "", status: str = "",
    page: int = 1, page_size: int = 20,
    db: AsyncSession = Depends(get_db),
):
    """Paginated test-case catalog with its optional AI rating binding."""
    account_id = require_account_id(request)
    page, page_size = max(1, page), min(100, max(1, page_size))
    base = select(TestCase.id).join(TestSuite, TestCase.suite_id == TestSuite.id).where(
        TestSuite.account_id == account_id
    )
    if q.strip():
        term = f"%{q.strip()}%"
        base = base.where(
            (TestCase.name.ilike(term)) | (TestCase.path.ilike(term)) | (TestSuite.name.ilike(term))
        )
    if status == "configured":
        base = base.where(TestCase.id.in_(
            select(TestCaseRatingBinding.test_case_id).where(
                TestCaseRatingBinding.account_id == account_id,
                TestCaseRatingBinding.enabled.is_(True),
            )
        ))
    elif status == "unconfigured":
        base = base.where(~TestCase.id.in_(
            select(TestCaseRatingBinding.test_case_id).where(
                TestCaseRatingBinding.account_id == account_id,
                TestCaseRatingBinding.enabled.is_(True),
            )
        ))
    total = (await db.execute(select(func.count()).select_from(base.subquery()))).scalar_one()
    rows = (await db.execute(
        select(TestCase, TestSuite, TestCaseRatingBinding, RatingIndicator,
               RatingFunction, RatingRuleContent, RatingRuleSet)
        .join(TestSuite, TestCase.suite_id == TestSuite.id)
        .outerjoin(TestCaseRatingBinding, TestCaseRatingBinding.id == (
            select(TestCaseRatingBinding.id).where(
                TestCaseRatingBinding.test_case_id == TestCase.id,
                TestCaseRatingBinding.account_id == account_id,
            ).order_by(TestCaseRatingBinding.enabled.desc(), TestCaseRatingBinding.created_at.desc())
            .limit(1).correlate(TestCase).scalar_subquery()
        ))
        .outerjoin(RatingIndicator, TestCaseRatingBinding.indicator_id == RatingIndicator.id)
        .outerjoin(RatingFunction, RatingIndicator.function_id == RatingFunction.id)
        .outerjoin(RatingRuleContent, TestCaseRatingBinding.rule_content_id == RatingRuleContent.id)
        .outerjoin(RatingRuleSet, RatingRuleContent.rule_set_id == RatingRuleSet.id)
        .where(TestCase.id.in_(base))
        .order_by(TestSuite.created_at.desc(), TestCase.order, TestCase.id)
        .offset((page - 1) * page_size).limit(page_size)
    )).all()
    page_case_ids = [case.id for case, *_ in rows]
    selections_by_case = {}
    if page_case_ids:
        selection_rows = (await db.execute(
            select(TestCaseRatingBinding.test_case_id, RatingFunction.name,
                   RatingIndicator.level_code)
            .join(RatingIndicator, TestCaseRatingBinding.indicator_id == RatingIndicator.id)
            .join(RatingFunction, RatingIndicator.function_id == RatingFunction.id)
            .where(
                TestCaseRatingBinding.account_id == account_id,
                TestCaseRatingBinding.test_case_id.in_(page_case_ids),
                TestCaseRatingBinding.enabled.is_(True),
            )
            .order_by(RatingFunction.scenario_code, RatingFunction.sort_order,
                      RatingFunction.name, RatingIndicator.level_code)
        )).all()
        for case_id, function_name, level_code in selection_rows:
            selections_by_case.setdefault(case_id, [])
            label = f"{function_name} · {level_code}"
            if label not in selections_by_case[case_id]:
                selections_by_case[case_id].append(label)
    return {
        "items": [{
            "id": case.id, "suite_id": suite.id, "suite_name": suite.name,
            "name": case.name or case.path or case.expected,
            "path": case.path, "expected": case.expected, "order": case.order,
            "binding_id": binding.id if binding else None,
            "rule_content_id": binding.rule_content_id if binding else None,
            "rule_set_id": content.rule_set_id if content else None,
            "rule_set_name": rule_set.name if rule_set else None,
            "rule_set_status": rule_set.status if rule_set else None,
            "indicator_id": indicator.id if indicator else None,
            "scenario_code": function.scenario_code if function else None,
            "scenario_name": SCENARIO_LABELS[function.scenario_code] if function else None,
            "function_name": function.name if function else None,
            "level_code": indicator.level_code if indicator else None,
            "indicator_name": indicator.name if indicator else None,
            "rating_selections": selections_by_case.get(case.id, []),
            "enabled": binding.enabled if binding else False,
        } for case, suite, binding, indicator, function, content, rule_set in rows],
        "page": page, "page_size": page_size, "total": total,
    }


class BindingInput(BaseModel):
    rule_content_id: str
    function_id: str
    level_code: str = Field(min_length=1, max_length=32)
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
        "id": binding.id, "rule_content_id": binding.rule_content_id,
        "indicator_id": binding.indicator_id, "function_id": function.id,
        "is_primary": binding.is_primary, "enabled": binding.enabled,
        "scenario_code": function.scenario_code,
        "scenario_name": SCENARIO_LABELS[function.scenario_code],
        "function_name": function.name, "level_code": indicator.level_code,
        "indicator_name": indicator.name,
    } for binding, indicator, function in rows]


@router.put("/test-cases/{test_case_id}/bindings")
async def replace_case_bindings(test_case_id: str, bindings: list[BindingInput],
                                request: Request, db: AsyncSession = Depends(get_db)):
    """Bind whole function-level groups; each group expands to all its indicators."""
    require_role(request, "owner", "admin")
    account_id = require_account_id(request)
    case = (await db.execute(select(TestCase).join(TestSuite).where(
        TestCase.id == test_case_id, TestSuite.account_id == account_id
    ))).scalar_one_or_none()
    if not case:
        raise HTTPException(404, "测试用例不存在")
    if len(bindings) > 1:
        raise HTTPException(422, "一个测试用例只能选择一个功能和一个智能等级")
    if len({b.rule_content_id for b in bindings}) > 1:
        raise HTTPException(422, "同一个用例的功能等级必须来自同一个评分规则集")
    group_keys = [(b.function_id, b.level_code.strip()) for b in bindings]
    if len(set(group_keys)) != len(group_keys):
        raise HTTPException(422, "同一个功能等级不能重复配置")
    expanded_rows = []
    for binding in bindings:
        content = await _owned_content(db, account_id, binding.rule_content_id)
        rule_set = await _owned_rule_set(db, account_id, content.rule_set_id)
        if rule_set.status != "active":
            raise HTTPException(422, "已停用的评分规则集不能新增或修改用例关联；历史关联不受影响")
        function = (await db.execute(select(RatingFunction).where(
            RatingFunction.id == binding.function_id,
            RatingFunction.content_id == content.id,
        ))).scalar_one_or_none()
        if not function:
            raise HTTPException(422, "所选功能不属于指定的评分规则集")
        indicators = (await db.execute(select(RatingIndicator).where(
            RatingIndicator.function_id == function.id,
            RatingIndicator.level_code == binding.level_code.strip(),
        ).order_by(RatingIndicator.sort_order, RatingIndicator.name))).scalars().all()
        if not indicators:
            raise HTTPException(422, f"功能「{function.name}」没有配置等级「{binding.level_code}」的评分指标")
        expanded_rows.extend(
            TestCaseRatingBinding(
                account_id=account_id, test_case_id=case.id,
                rule_content_id=content.id, indicator_id=indicator.id,
                is_primary=False, enabled=binding.enabled,
            )
            for indicator in indicators
        )
    await db.execute(delete(TestCaseRatingBinding).where(
        TestCaseRatingBinding.account_id == account_id,
        TestCaseRatingBinding.test_case_id == case.id
    ))
    db.add_all(expanded_rows)
    await db.commit()
    saved = (await db.execute(
        select(TestCaseRatingBinding, RatingIndicator, RatingFunction)
        .join(RatingIndicator, TestCaseRatingBinding.indicator_id == RatingIndicator.id)
        .join(RatingFunction, RatingIndicator.function_id == RatingFunction.id)
        .where(TestCaseRatingBinding.account_id == account_id,
               TestCaseRatingBinding.test_case_id == case.id)
        .order_by(RatingFunction.scenario_code, RatingFunction.sort_order,
                  RatingFunction.name, RatingIndicator.level_code, RatingIndicator.sort_order)
    )).all()
    return [{
        "id": binding.id, "rule_content_id": binding.rule_content_id,
        "indicator_id": binding.indicator_id, "function_id": function.id,
        "is_primary": binding.is_primary, "enabled": binding.enabled,
        "scenario_code": function.scenario_code,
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
        RuleContentInput.model_validate(parsed["content"])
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
        ["评分规则", "必填，每个维度可自定义等级数量和名称；每档填写分数区间与评分描述。分数区间必须连续覆盖 0-100 分，不能重叠或留空档。"],
        ["评分规则示例", "一般（0-59）：大面积错误，偏离原始内容，无法理解\n良好（60-79）：少量常见字错误但不影响整体理解\n优秀（80-100）：无错字漏字"],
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
        # workbook, while the rule browser uses server-side pagination.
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
    content = RatingRuleContent(
        rule_set_id=rule_set.id,
        source_type="excel", source_filename=(file.filename or "")[:255],
        content_hash=hashlib.sha256(data).hexdigest(),
    )
    db.add(content)
    await db.flush()

    for f in parsed["content"]["functions"]:
        function = RatingFunction(
            content_id=content.id, scenario_code=f["scenario_code"], name=f["name"], description=f["description"],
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
                        min_score=g["min_score"], max_score=g["max_score"],
                        criteria=g["criteria"], sort_order=g["sort_order"],
                    ))
    await db.commit()
    await db.refresh(content)
    return {
        "rule_set": {"id": rule_set.id, "name": rule_set.name, "description": rule_set.description},
        "content_id": content.id,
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
