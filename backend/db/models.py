import uuid
from datetime import datetime
from typing import Optional
from sqlalchemy import Boolean, Float, String, Text, Integer, DateTime, ForeignKey, UniqueConstraint, CheckConstraint
from sqlalchemy.orm import Mapped, mapped_column, relationship
from db.database import Base


def _uuid() -> str:
    return str(uuid.uuid4())


QUICK_SUITE_FORMAT = "quick"
QUICK_SUITE_PREFIX = "快速任务:"
INDEPENDENT_TREE_FORMAT = "independent_tree"


class Device(Base):
    __tablename__ = "devices"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    token: Mapped[str] = mapped_column(String, unique=True, index=True)
    name: Mapped[str] = mapped_column(String, default="Unknown")
    connection_type: Mapped[str] = mapped_column(String, default="portal")
    status: Mapped[str] = mapped_column(String, default="offline")  # online/offline
    last_seen: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    account_id: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    # Physical USB ADB serial; independent from the stable database UUID.
    adb_serial: Mapped[Optional[str]] = mapped_column(String, nullable=True, index=True)
    adb_auto_connect: Mapped[bool] = mapped_column(Boolean, default=True)



class DeviceApp(Base):
    """A discovered launcher app and its account-scoped testing metadata."""
    __tablename__ = "device_apps"
    __table_args__ = (UniqueConstraint("account_id", "device_id", "package_name", name="uq_device_app_account_device_package"),)

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    account_id: Mapped[str] = mapped_column(String, index=True)
    device_id: Mapped[str] = mapped_column(ForeignKey("devices.id", ondelete="CASCADE"), index=True)
    package_name: Mapped[str] = mapped_column(String)
    app_name: Mapped[str] = mapped_column(String, default="")
    is_test_app: Mapped[bool] = mapped_column(Boolean, default=False)
    installed: Mapped[bool] = mapped_column(Boolean, default=True)
    first_seen_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    last_seen_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)


class AppCatalog(Base):
    """Account-scoped app identity and testing metadata shared across devices."""
    __tablename__ = "app_catalog"
    __table_args__ = (UniqueConstraint("account_id", "package_name", name="uq_app_catalog_account_package"),)

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    account_id: Mapped[str] = mapped_column(String, index=True)
    package_name: Mapped[str] = mapped_column(String, index=True)
    app_name: Mapped[str] = mapped_column(String, default="")
    is_test_app: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)


class DeviceAppInstallation(Base):
    """Per-device installation state for an account catalog app."""
    __tablename__ = "device_app_installations"
    __table_args__ = (UniqueConstraint("account_id", "device_id", "package_name", name="uq_device_app_installation"),)

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    account_id: Mapped[str] = mapped_column(String, index=True)
    device_id: Mapped[str] = mapped_column(ForeignKey("devices.id", ondelete="CASCADE"), index=True)
    package_name: Mapped[str] = mapped_column(String, index=True)
    installed: Mapped[bool] = mapped_column(Boolean, default=True)
    first_seen_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    last_seen_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)


class IosHost(Base):
    """Account-scoped Mac helper; never stores the helper's bearer token."""
    __tablename__ = "ios_hosts"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    account_id: Mapped[str] = mapped_column(String, index=True)
    name: Mapped[str] = mapped_column(String)
    token_hash: Mapped[str] = mapped_column(String, unique=True)
    devices_json: Mapped[str] = mapped_column(Text, default='{}')


class TestSuite(Base):
    """A parsed test file (XMind or Markdown)."""
    __tablename__ = "test_suites"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    name: Mapped[str] = mapped_column(String)
    source_format: Mapped[str] = mapped_column(String)  # xmind / markdown
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    # Target app package — used to match an optional Project Profile (external
    # KB / skills / source) so the agent gets project-specific context.
    app_package: Mapped[str] = mapped_column(String, default="")
    project_id: Mapped[str] = mapped_column(String, default="")
    account_id: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    # User-defined grouping tag (e.g. "登录", "支付", "回归") — empty = ungrouped.
    tag: Mapped[str] = mapped_column(String, default="")

    cases: Mapped[list["TestCase"]] = relationship(back_populates="suite", cascade="all, delete-orphan")
    runs: Mapped[list["TestRun"]] = relationship(back_populates="suite", cascade="all, delete-orphan")


class TestCase(Base):
    """A single test case extracted from a suite."""
    __tablename__ = "test_cases"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    suite_id: Mapped[str] = mapped_column(ForeignKey("test_suites.id"))
    name: Mapped[str] = mapped_column(String, default="")  # user-facing test-case name
    path: Mapped[str] = mapped_column(Text)       # AI execution target / navigation path
    expected: Mapped[str] = mapped_column(Text, default="")   # execution verification expectation
    reference_answer: Mapped[str] = mapped_column(Text, default="")  # optional AI evaluation reference answer
    # Typed multimodal test inputs; stores metadata/references, never binary payloads.
    input_config_json: Mapped[str] = mapped_column(Text, default='{"version":1,"items":[]}')
    order: Mapped[int] = mapped_column(Integer, default=0)
    parameters: Mapped[str] = mapped_column(Text, default="")  # JSON: [{"key":"val"}, ...] for parameterized runs
    # JSON list of {action, expected} — when non-empty the runner verifies
    # each step in order and fails the case on the first miss.  Empty for
    # legacy single-expected cases.
    checkpoints: Mapped[str] = mapped_column(Text, default="")
    # Inherently repetitive task (e.g. a 100-question quiz): repeats the same
    # action while making real progress. Skips the L4 stuck-loop backstop and
    # relies on max_steps instead. See docs/agent-architecture.md.
    loop_task: Mapped[bool] = mapped_column(Boolean, default=False)
    account_id: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    # Deterministic replay: raw recorded actions (JSON list of
    # {kind, x, y, text, direction, action, package, delay_ms}) captured at
    # record time. When present, a run in "replay" mode executes these verbatim
    # (coordinates + timing) without per-step AI decisions.
    replay_steps: Mapped[str] = mapped_column(Text, default="")
    # Versioned recorder evidence: event-level targets, UI snapshots and verification metadata.
    recorder_events: Mapped[str] = mapped_column(Text, default="")
    # Optional actions executed before/after a saved execution plan.
    lifecycle_actions_json: Mapped[str] = mapped_column(Text, default="{}")

    suite: Mapped["TestSuite"] = relationship(back_populates="cases")


class StepNode(Base):
    """A node in a test case's single-root tree or an independent multi-root tree.

    Independent trees use a hidden owning suite and keep test_case_id NULL.
    """
    __tablename__ = "step_nodes"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    suite_id: Mapped[str] = mapped_column(ForeignKey("test_suites.id"), index=True)
    test_case_id: Mapped[Optional[str]] = mapped_column(ForeignKey("test_cases.id"), nullable=True, index=True)
    parent_id: Mapped[Optional[str]] = mapped_column(
        ForeignKey("step_nodes.id"), nullable=True, index=True
    )  # null = root step
    action: Mapped[str] = mapped_column(Text, default="")       # 行为: what this step does
    expected: Mapped[str] = mapped_column(Text, default="")     # 期望 (optional); "" = success-is-done
    order: Mapped[int] = mapped_column(Integer, default=0)      # sibling order
    reversible: Mapped[bool] = mapped_column(Boolean, default=True)   # Phase 2: back-navigable
    loop_task: Mapped[bool] = mapped_column(Boolean, default=False)   # repetitive task
    parameters: Mapped[str] = mapped_column(Text, default="")         # JSON preset test data
    # Case library (Phase 3):
    #   source_id — provenance for a SNAPSHOT copy (which node it was copied from)
    #   ref_id    — a LIVE LINK: this node resolves to ref_id's node + subtree
    source_id: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    ref_id: Mapped[Optional[str]] = mapped_column(String, nullable=True, index=True)
    account_id: Mapped[Optional[str]] = mapped_column(String, nullable=True)


class TestRun(Base):
    """One execution of a suite or one explicitly selected test case against a device."""
    __tablename__ = "test_runs"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    suite_id: Mapped[str] = mapped_column(ForeignKey("test_suites.id"))
    test_case_id: Mapped[Optional[str]] = mapped_column(ForeignKey("test_cases.id"), nullable=True, index=True)
    device_id: Mapped[str] = mapped_column(String)
    status: Mapped[str] = mapped_column(String, default="pending")  # pending/running/done
    provider: Mapped[str] = mapped_column(String, default="")
    model: Mapped[str] = mapped_column(String, default="")
    model_id: Mapped[str] = mapped_column(String, default="", index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    finished_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    account_id: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    # Optional per-run webhook URL — if set, POST structured result here on completion.
    webhook_url: Mapped[str] = mapped_column(String, default="")
    test_account_id: Mapped[str] = mapped_column(String, default="")
    test_account_name: Mapped[str] = mapped_column(String, default="")
    # Execution-plan runs keep the exact plan revision that was queued.
    execution_plan_id: Mapped[Optional[str]] = mapped_column(String, nullable=True, index=True)
    execution_plan_version: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    execution_plan_snapshot_json: Mapped[str] = mapped_column(Text, default="{}")

    suite: Mapped["TestSuite"] = relationship(back_populates="runs")
    results: Mapped[list["TestResult"]] = relationship(back_populates="run", cascade="all, delete-orphan")


class TestResult(Base):
    """Outcome for one TestCase, one StepNode, or one flow-level execution."""
    __tablename__ = "test_results"
    __table_args__ = (
        CheckConstraint("case_id IS NULL OR node_id IS NULL", name="ck_test_result_single_target"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    run_id: Mapped[str] = mapped_column(ForeignKey("test_runs.id"))
    # Exactly one asset target may be set. Both null means a flow-level result
    # (for example, an ExecutionPlan run).
    case_id: Mapped[Optional[str]] = mapped_column(ForeignKey("test_cases.id"), nullable=True, index=True)
    node_id: Mapped[Optional[str]] = mapped_column(ForeignKey("step_nodes.id"), nullable=True, index=True)
    # Immutable execution-time identity, independent of later asset edits.
    target_name: Mapped[str] = mapped_column(String, default="")
    target_path: Mapped[str] = mapped_column(Text, default="")
    target_expected: Mapped[str] = mapped_column(Text, default="")
    # Immutable, typed snapshots used by the independent AI quality evaluation pipeline.
    input_snapshot_json: Mapped[str] = mapped_column(Text, default="{}")
    expected_output_snapshot_json: Mapped[str] = mapped_column(Text, default="{}")
    actual_output_snapshot_json: Mapped[str] = mapped_column(Text, default="{}")
    result_capture_status: Mapped[str] = mapped_column(String(20), default="not_configured")
    result_capture_error: Mapped[str] = mapped_column(Text, default="")
    result_capture_metadata_json: Mapped[str] = mapped_column(Text, default="{}")
    status: Mapped[str] = mapped_column(String, default="pending")  # pending/pass/fail/error/skip
    reason: Mapped[str] = mapped_column(Text, default="")
    steps: Mapped[int] = mapped_column(Integer, default=0)
    screenshot_b64: Mapped[str] = mapped_column(Text, default="")  # final screenshot
    log: Mapped[str] = mapped_column(Text, default="")
    started_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    finished_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    is_starred: Mapped[bool] = mapped_column(Boolean, default=False)
    action_history_json: Mapped[str] = mapped_column(Text, default="")  # JSON list of {step,fn_name,args,result}
    total_tokens: Mapped[int] = mapped_column(Integer, default=0)
    account_id: Mapped[Optional[str]] = mapped_column(String, nullable=True)

    run: Mapped["TestRun"] = relationship(back_populates="results")
    step_logs: Mapped[list["TestStepLog"]] = relationship(back_populates="result", cascade="all, delete-orphan")


class TestStepLog(Base):
    """One agent step within a test result — screenshot + action for replay."""
    __tablename__ = "test_step_logs"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    result_id: Mapped[str] = mapped_column(ForeignKey("test_results.id"), index=True)
    step: Mapped[int] = mapped_column(Integer)
    thought: Mapped[str] = mapped_column(Text, default="")   # AI reasoning before acting
    action: Mapped[str] = mapped_column(Text, default="")    # "tap_element({'index': 7})"
    action_result: Mapped[str] = mapped_column(Text, default="")  # "Tapped element 7 at (550,200)"
    screenshot_b64: Mapped[str] = mapped_column(Text, default="")  # annotated screenshot

    # Token usage
    prompt_tokens: Mapped[int] = mapped_column(Integer, default=0)
    completion_tokens: Mapped[int] = mapped_column(Integer, default=0)
    total_tokens: Mapped[int] = mapped_column(Integer, default=0)

    # Timing (milliseconds)
    perception_ms: Mapped[int] = mapped_column(Integer, default=0)  # screenshot + UI tree + annotate
    llm_ms: Mapped[int] = mapped_column(Integer, default=0)         # LLM call duration
    action_ms: Mapped[int] = mapped_column(Integer, default=0)      # tool dispatch duration

    # Subgoal context (null for single-agent runs)
    subgoal_index: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    subgoal_desc: Mapped[str] = mapped_column(Text, default="")
    account_id: Mapped[Optional[str]] = mapped_column(String, nullable=True)

    result: Mapped["TestResult"] = relationship(back_populates="step_logs")


class LessonLearned(Base):
    """Negative experience extracted from past runs — injected to avoid repeating mistakes."""
    __tablename__ = "lessons_learned"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    case_id: Mapped[Optional[str]] = mapped_column(String, nullable=True, index=True)  # specific case, or null for global
    suite_id: Mapped[Optional[str]] = mapped_column(String, nullable=True, index=True)  # for suite-level lessons
    app_package: Mapped[str] = mapped_column(String, default="")   # e.g. "com.example.app"
    task_keyword: Mapped[str] = mapped_column(String, default="")  # key part of path for fuzzy matching across quick runs
    screen_context: Mapped[str] = mapped_column(String, default="")  # e.g. "Settings detail page"
    lesson: Mapped[str] = mapped_column(Text, default="")  # e.g. "Do not tap the bottom chat input — it opens the keyboard"
    source_run_id: Mapped[str] = mapped_column(String, default="")
    source_step: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    account_id: Mapped[Optional[str]] = mapped_column(String, nullable=True)


# ── Multi-tenancy: Accounts & Users ──────────────────────────────────────────


class Account(Base):
    """A tenant / team — owns all resources (devices, suites, runs, …)."""
    __tablename__ = "accounts"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    name: Mapped[str] = mapped_column(String, unique=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    # Installation-level operator: owns global settings / releases / project profiles.
    # Only one account should have this set; auth resolves it (env pin → this flag → oldest).
    is_operator: Mapped[bool] = mapped_column(Boolean, default=False)

    users: Mapped[list["User"]] = relationship(back_populates="account", cascade="all, delete-orphan")
    api_keys: Mapped[list["ApiKey"]] = relationship(back_populates="account", cascade="all, delete-orphan")


class AccountSettings(Base):
    """Per-account settings (LLM keys / default model / language / webhook).

    Isolated from the operator's global secrets — each account configures and
    uses its own keys.  JSON blob mirrors the legacy global settings.json shape.
    """
    __tablename__ = "account_settings"

    account_id: Mapped[str] = mapped_column(ForeignKey("accounts.id"), primary_key=True)
    data: Mapped[str] = mapped_column(Text, default="{}")   # JSON-serialized settings dict
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)


class User(Base):
    """A login user belonging to exactly one account."""
    __tablename__ = "users"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    account_id: Mapped[str] = mapped_column(ForeignKey("accounts.id"), index=True)
    email: Mapped[str] = mapped_column(String, unique=True, index=True)
    password_hash: Mapped[str] = mapped_column(String)
    name: Mapped[str] = mapped_column(String, default="")
    role: Mapped[str] = mapped_column(String, default="member")  # owner / admin / member
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    last_login_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)

    account: Mapped["Account"] = relationship(back_populates="users")


class ApiKey(Base):
    """API key for programmatic access — belongs to an account, created by a user."""
    __tablename__ = "api_keys"

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    account_id: Mapped[str] = mapped_column(ForeignKey("accounts.id"), index=True)
    name: Mapped[str] = mapped_column(String, default="")          # human label
    key_hash: Mapped[str] = mapped_column(String, unique=True)     # sha256(full_key)
    key_prefix: Mapped[str] = mapped_column(String, default="")    # sk-XXXX… for UI display
    permissions: Mapped[str] = mapped_column(Text, default="[]")   # JSON list, reserved
    created_by: Mapped[Optional[str]] = mapped_column(ForeignKey("users.id"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    last_used_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)

    account: Mapped["Account"] = relationship(back_populates="api_keys")


class ProjectTestAccount(Base):
    __tablename__ = "project_test_accounts"
    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    account_id: Mapped[str] = mapped_column(String, index=True)
    project_id: Mapped[str] = mapped_column(String, index=True)
    name: Mapped[str] = mapped_column(String)
    environment: Mapped[str] = mapped_column(String, default="测试服")
    platforms: Mapped[str] = mapped_column(Text, default='["android", "harmony"]')
    login_mode: Mapped[str] = mapped_column(String, default="phone")
    username_enc: Mapped[str] = mapped_column(Text, default="")
    password_enc: Mapped[str] = mapped_column(Text, default="")
    verification_code_enc: Mapped[str] = mapped_column(Text, default="")
    notes: Mapped[str] = mapped_column(Text, default="")
    is_default: Mapped[bool] = mapped_column(Boolean, default=False)
    active: Mapped[bool] = mapped_column(Boolean, default=True)


class TestAccountLease(Base):
    __tablename__ = "test_account_leases"
    test_account_id: Mapped[str] = mapped_column(String, primary_key=True)
    run_id: Mapped[str] = mapped_column(String, index=True)


class ExecutionPlan(Base):
    """Versioned, reusable execution plan derived from exploration or legacy replay."""

    __tablename__ = "execution_plans"
    __table_args__ = (
        UniqueConstraint("test_case_id", "version", name="uq_execution_plan_case_version"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    # Owning test case. Nullable only while existing SQLite rows are backfilled at startup;
    # all newly created plans are required to reference a case.
    test_case_id: Mapped[Optional[str]] = mapped_column(ForeignKey("test_cases.id"), nullable=True, index=True)
    suite_id: Mapped[str] = mapped_column(ForeignKey("test_suites.id"), index=True)
    version: Mapped[int] = mapped_column(Integer, default=1)
    status: Mapped[str] = mapped_column(String, default="draft")  # draft/validated/deprecated
    source: Mapped[str] = mapped_column(String, default="legacy_import")  # exploration/legacy_import/manual
    platform: Mapped[str] = mapped_column(String, default="")
    app_package: Mapped[str] = mapped_column(String, default="")
    metadata_json: Mapped[str] = mapped_column(Text, default="{}")
    steps_json: Mapped[str] = mapped_column(Text, default="[]")
    warnings_json: Mapped[str] = mapped_column(Text, default="[]")
    previous_plan_id: Mapped[Optional[str]] = mapped_column(String, nullable=True)
    validated_run_id: Mapped[str] = mapped_column(String, default="")
    account_id: Mapped[Optional[str]] = mapped_column(String, nullable=True, index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)


class LLMConnection(Base):
    """Account-scoped reusable provider connection; credentials are encrypted."""
    __tablename__ = "llm_connections"
    __table_args__ = (UniqueConstraint("account_id", "name", name="uq_llm_connection_account_name"),)

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    account_id: Mapped[str] = mapped_column(ForeignKey("accounts.id"), index=True)
    name: Mapped[str] = mapped_column(String)
    provider: Mapped[str] = mapped_column(String, index=True)  # runtime protocol adapter ID
    provider_catalog_id: Mapped[Optional[str]] = mapped_column(ForeignKey("llm_providers.id"), nullable=True, index=True)
    base_url: Mapped[str] = mapped_column(Text, default="")
    api_key_enc: Mapped[str] = mapped_column(Text, default="")
    aws_access_key_id_enc: Mapped[str] = mapped_column(Text, default="")
    aws_secret_access_key_enc: Mapped[str] = mapped_column(Text, default="")
    aws_region_name: Mapped[str] = mapped_column(String, default="us-east-1")
    notes: Mapped[str] = mapped_column(Text, default="")
    last_test_status: Mapped[str] = mapped_column(String, default="untested")
    last_test_message: Mapped[str] = mapped_column(Text, default="")
    last_tested_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)


class LLMModel(Base):
    """A manually managed model exposed by an LLM connection."""
    __tablename__ = "llm_models"
    __table_args__ = (UniqueConstraint("account_id", "connection_id", "model_name", name="uq_llm_model_connection_name"),)

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    account_id: Mapped[str] = mapped_column(ForeignKey("accounts.id"), index=True)
    connection_id: Mapped[str] = mapped_column(ForeignKey("llm_connections.id", ondelete="CASCADE"), index=True)
    model_name: Mapped[str] = mapped_column(String)
    description: Mapped[str] = mapped_column(Text, default="")
    capabilities_json: Mapped[str] = mapped_column(Text, default='["text"]')
    fallback_model_ids_json: Mapped[str] = mapped_column(Text, default="[]")
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)

class LLMProvider(Base):
    """Account-scoped provider definition; UI options are loaded from this table."""
    __tablename__ = "llm_providers"
    __table_args__ = (UniqueConstraint("account_id", "provider_id", name="uq_llm_provider_account_id"),)

    id: Mapped[str] = mapped_column(String, primary_key=True, default=_uuid)
    account_id: Mapped[str] = mapped_column(ForeignKey("accounts.id"), index=True)
    provider_id: Mapped[str] = mapped_column(String, index=True)
    name: Mapped[str] = mapped_column(String)
    protocol_type: Mapped[str] = mapped_column(String, default="openai-compatible")
    adapter_id: Mapped[str] = mapped_column(String, default="openai-compatible")
    default_base_url: Mapped[str] = mapped_column(Text, default="")
    auth_type: Mapped[str] = mapped_column(String, default="api_key")
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    # Deprecated columns retained for compatibility with existing NOT NULL DB schema.
    legacy_api_key_field: Mapped[str] = mapped_column(String, default="")
    legacy_base_url_field: Mapped[str] = mapped_column(String, default="")
    model_presets_json: Mapped[str] = mapped_column(Text, default="[]")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)


class LLMProviderCatalogState(Base):
    """Records one-time provider seed completion so user deletions stay deleted."""
    __tablename__ = "llm_provider_catalog_states"

    account_id: Mapped[str] = mapped_column(ForeignKey("accounts.id"), primary_key=True)
    initialized_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)

