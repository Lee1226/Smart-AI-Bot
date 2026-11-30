"""Relational models for versioned AI quality rating rules and evaluations.

Scoring is deliberately independent from TestResult pass/fail. Grade bands belong
to individual dimensions; evaluations store only a weighted numeric total.
"""
import uuid
from datetime import datetime
from typing import Optional

from sqlalchemy import (
    Boolean, CheckConstraint, DateTime, Float, ForeignKey, Index, Integer,
    Numeric, String, Text, UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column

from db.database import Base


def _uuid() -> str:
    return str(uuid.uuid4())


class RatingRuleSet(Base):
    __tablename__ = "rating_rule_sets"
    __table_args__ = (UniqueConstraint("account_id", "name", name="uq_rating_rule_set_account_name"),)

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    account_id: Mapped[str] = mapped_column(ForeignKey("accounts.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(160))
    description: Mapped[str] = mapped_column(Text, default="")
    status: Mapped[str] = mapped_column(String(20), default="active")  # active/archived
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)


class RatingRuleVersion(Base):
    __tablename__ = "rating_rule_versions"
    __table_args__ = (
        UniqueConstraint("rule_set_id", "version", name="uq_rating_rule_version_number"),
        CheckConstraint("version >= 1", name="ck_rating_rule_version_positive"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    rule_set_id: Mapped[str] = mapped_column(ForeignKey("rating_rule_sets.id", ondelete="CASCADE"), index=True)
    version: Mapped[int] = mapped_column(Integer)
    status: Mapped[str] = mapped_column(String(20), default="draft")  # draft/published/archived
    source_type: Mapped[str] = mapped_column(String(20), default="manual")  # manual/excel
    source_filename: Mapped[str] = mapped_column(String(255), default="")
    content_hash: Mapped[str] = mapped_column(String(64), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    published_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)


class RatingFunction(Base):
    __tablename__ = "rating_functions"
    __table_args__ = (
        UniqueConstraint("version_id", "scenario_code", "name", name="uq_rating_function_version_scenario_name"),
        CheckConstraint("scenario_code IN ('ai_learning','ai_office','ai_life','ai_imaging','ai_social')",
                        name="ck_rating_function_scenario"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    version_id: Mapped[str] = mapped_column(ForeignKey("rating_rule_versions.id", ondelete="CASCADE"), index=True)
    scenario_code: Mapped[str] = mapped_column(String(32), nullable=False)
    name: Mapped[str] = mapped_column(String(160))
    description: Mapped[str] = mapped_column(Text, default="")
    sort_order: Mapped[int] = mapped_column(Integer, default=0)


class RatingIndicator(Base):
    __tablename__ = "rating_indicators"
    __table_args__ = (
        UniqueConstraint("function_id", "level_code", "name", name="uq_rating_indicator_function_level_name"),
        CheckConstraint("length(trim(level_code)) > 0", name="ck_rating_indicator_level_not_empty"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    function_id: Mapped[str] = mapped_column(ForeignKey("rating_functions.id", ondelete="CASCADE"), index=True)
    level_code: Mapped[str] = mapped_column(String(32))  # L1/L2/L3/...; intentionally not an enum
    name: Mapped[str] = mapped_column(String(160))
    description: Mapped[str] = mapped_column(Text, default="")
    sort_order: Mapped[int] = mapped_column(Integer, default=0)


class RatingDimension(Base):
    __tablename__ = "rating_dimensions"
    __table_args__ = (
        UniqueConstraint("indicator_id", "name", name="uq_rating_dimension_indicator_name"),
        CheckConstraint("weight_percent >= 0 AND weight_percent <= 100", name="ck_rating_dimension_weight"),
        CheckConstraint("score_min < score_max", name="ck_rating_dimension_score_range"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    indicator_id: Mapped[str] = mapped_column(ForeignKey("rating_indicators.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(160))
    description: Mapped[str] = mapped_column(Text, default="")
    weight_percent: Mapped[int] = mapped_column(Integer)
    score_min: Mapped[float] = mapped_column(Numeric(7, 2), default=0)
    score_max: Mapped[float] = mapped_column(Numeric(7, 2), default=100)
    sort_order: Mapped[int] = mapped_column(Integer, default=0)


class RatingDimensionGrade(Base):
    __tablename__ = "rating_dimension_grades"
    __table_args__ = (
        UniqueConstraint("dimension_id", "grade_code", name="uq_rating_dimension_grade_code"),
        CheckConstraint("grade_code IN ('S','A','B','C','D')", name="ck_rating_grade_code"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    dimension_id: Mapped[str] = mapped_column(ForeignKey("rating_dimensions.id", ondelete="CASCADE"), index=True)
    grade_code: Mapped[str] = mapped_column(String(1))
    min_score: Mapped[float] = mapped_column(Numeric(7, 2))
    criteria: Mapped[str] = mapped_column(Text)
    sort_order: Mapped[int] = mapped_column(Integer, default=0)


class TestCaseRatingBinding(Base):
    __tablename__ = "test_case_rating_bindings"
    __table_args__ = (
        UniqueConstraint("test_case_id", "indicator_id", name="uq_test_case_rating_indicator"),
        Index("ix_rating_binding_account_case", "account_id", "test_case_id"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    account_id: Mapped[str] = mapped_column(String, index=True)
    test_case_id: Mapped[str] = mapped_column(ForeignKey("test_cases.id", ondelete="CASCADE"), index=True)
    rule_version_id: Mapped[str] = mapped_column(ForeignKey("rating_rule_versions.id"), index=True)
    indicator_id: Mapped[str] = mapped_column(ForeignKey("rating_indicators.id"), index=True)
    is_primary: Mapped[bool] = mapped_column(Boolean, default=False)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)


class AIQualityEvaluation(Base):
    __tablename__ = "ai_quality_evaluations"
    __table_args__ = (
        Index("ix_ai_quality_evaluation_account_result", "account_id", "test_result_id"),
        CheckConstraint(
            "status IN ('pending','running','completed','partial','failed')",
            name="ck_ai_quality_evaluation_status",
        ),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    account_id: Mapped[str] = mapped_column(String, index=True)
    test_result_id: Mapped[str] = mapped_column(ForeignKey("test_results.id", ondelete="CASCADE"), index=True)
    binding_id: Mapped[Optional[str]] = mapped_column(ForeignKey("test_case_rating_bindings.id", ondelete="SET NULL"), nullable=True)
    rule_version_id: Mapped[str] = mapped_column(ForeignKey("rating_rule_versions.id"), index=True)
    model_id: Mapped[Optional[str]] = mapped_column(ForeignKey("llm_models.id", ondelete="SET NULL"), nullable=True, index=True)
    status: Mapped[str] = mapped_column(String(20), default="pending")
    total_score: Mapped[Optional[float]] = mapped_column(Numeric(8, 3), nullable=True)
    indicator_snapshot_json: Mapped[str] = mapped_column(Text, default="{}")
    model_snapshot_json: Mapped[str] = mapped_column(Text, default="{}")
    evidence_snapshot_json: Mapped[str] = mapped_column(Text, default="[]")
    evaluation_summary: Mapped[str] = mapped_column(Text, default="")
    error_message: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    started_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    finished_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)


class AIQualityDimensionResult(Base):
    __tablename__ = "ai_quality_dimension_results"
    __table_args__ = (
        UniqueConstraint("evaluation_id", "dimension_id", name="uq_ai_quality_evaluation_dimension"),
        CheckConstraint("status IN ('completed','failed','skipped')", name="ck_ai_quality_dimension_status"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    evaluation_id: Mapped[str] = mapped_column(ForeignKey("ai_quality_evaluations.id", ondelete="CASCADE"), index=True)
    dimension_id: Mapped[Optional[str]] = mapped_column(ForeignKey("rating_dimensions.id", ondelete="SET NULL"), nullable=True, index=True)
    dimension_snapshot_json: Mapped[str] = mapped_column(Text, default="{}")
    weight_percent: Mapped[int] = mapped_column(Integer, default=0)
    score: Mapped[Optional[float]] = mapped_column(Numeric(7, 2), nullable=True)
    grade_code: Mapped[str] = mapped_column(String(1), default="")
    reasoning: Mapped[str] = mapped_column(Text, default="")
    evidence_json: Mapped[str] = mapped_column(Text, default="[]")
    confidence: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    status: Mapped[str] = mapped_column(String(20), default="completed")


class AIQualityEvidence(Base):
    __tablename__ = "ai_quality_evidence"
    __table_args__ = (Index("ix_ai_quality_evidence_evaluation", "evaluation_id"),)

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    evaluation_id: Mapped[str] = mapped_column(ForeignKey("ai_quality_evaluations.id", ondelete="CASCADE"), index=True)
    evidence_type: Mapped[str] = mapped_column(String(32))  # text/image/video_frame/audio/document
    source_type: Mapped[str] = mapped_column(String(32), default="")
    source_id: Mapped[str] = mapped_column(String, default="")
    content_snapshot: Mapped[str] = mapped_column(Text, default="")
    storage_uri: Mapped[str] = mapped_column(Text, default="")
    metadata_json: Mapped[str] = mapped_column(Text, default="{}")
    content_hash: Mapped[str] = mapped_column(String(64), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
