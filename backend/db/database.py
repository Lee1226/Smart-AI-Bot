import json
import os
import uuid
from pathlib import Path
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine, AsyncSession, async_sessionmaker
from sqlalchemy.orm import DeclarativeBase

_DEFAULT_DATA_DIR = Path(__file__).parent.parent / "data"
DB_PATH = Path(os.getenv("SAB_DB_PATH", str(Path(os.getenv("SAB_DATA_DIR", str(_DEFAULT_DATA_DIR))) / "db.sqlite3")))
DB_PATH.parent.mkdir(exist_ok=True)

engine = create_async_engine(f"sqlite+aiosqlite:///{DB_PATH}", echo=False)
AsyncSessionLocal = async_sessionmaker(engine, expire_on_commit=False)


class Base(DeclarativeBase):
    pass


async def init_db():
    # Import models so every table is registered on Base.metadata before
    # create_all runs — independent of import order at the call site.
    from db import models  # noqa: F401
    from db import exploration_models  # noqa: F401
    from db import skill_models  # noqa: F401
    from db import skill_validation_models  # noqa: F401
    from db import audio_models  # noqa: F401
    from db import corpus_models  # noqa: F401
    from db import rating_models  # noqa: F401
    async with engine.begin() as conn:
        # The rating rules are an empty, newly introduced subsystem. When its
        # schema predates mandatory scenarios, reset only rating-owned tables
        # and let metadata create the canonical schema below.
        rating_table = (await conn.execute(text(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='rating_functions'"
        ))).scalar_one_or_none()
        rating_columns = {
            row[1] for row in (await conn.execute(text("PRAGMA table_info(rating_functions)"))).fetchall()
        }
        grade_table = (await conn.execute(text(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='rating_dimension_grades'"
        ))).scalar_one_or_none()
        grade_columns = {
            row[1] for row in (await conn.execute(text("PRAGMA table_info(rating_dimension_grades)"))).fetchall()
        }
        legacy_version_table = (await conn.execute(text(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='rating_rule_versions'"
        ))).scalar_one_or_none()
        if legacy_version_table or (rating_table and (
            "ck_rating_function_scenario" not in rating_table
            or "version_id" in rating_columns
        )) or (grade_table and "max_score" not in grade_columns):
            # The rating-rule subsystem is still being finalized and contains no user rules.
            # Recreate only its own tables using the rule-set/content schema.
            for table in (
                "ai_quality_evidence", "ai_quality_dimension_results",
                "ai_quality_evaluations", "test_case_rating_bindings",
                "rating_dimension_grades", "rating_dimensions",
                "rating_indicators", "rating_functions",
                "rating_rule_versions", "rating_rule_contents", "rating_rule_sets",
            ):
                await conn.exec_driver_sql(f'DROP TABLE IF EXISTS "{table}"')
        await conn.run_sync(Base.metadata.create_all)

        # ── Auto-migrate: add new columns to existing tables ─────────────
        # SQLite supports ADD COLUMN but not DROP/RENAME, so we just add
        # missing columns idempotently.

        async def _ensure_columns(table: str, columns: dict[str, str]):
            """Add missing columns to an existing table. columns = {name: DDL_type}"""
            existing = {
                row[1]
                for row in (await conn.execute(text(f"PRAGMA table_info({table})"))).fetchall()
            }
            for col, ddl in columns.items():
                if col not in existing:
                    await conn.exec_driver_sql(f"ALTER TABLE {table} ADD COLUMN {col} {ddl}")

        await _ensure_columns("accounts", {
            "is_operator": "BOOLEAN DEFAULT 0",
        })
        await _ensure_columns("llm_connections", {"provider_catalog_id": "VARCHAR"})
        await _ensure_columns("llm_models", {"fallback_model_ids_json": "TEXT DEFAULT '[]'"})
        await _ensure_columns("explore_sessions", {"model_id": "VARCHAR DEFAULT ''"})

        await _ensure_columns("project_test_accounts", {"verification_code_enc": "TEXT DEFAULT ''"})
        await _ensure_columns("test_results", {
            "is_starred": "BOOLEAN DEFAULT 0",
            "action_history_json": "TEXT DEFAULT ''",
            "total_tokens": "INTEGER DEFAULT 0",
            "node_id": "VARCHAR",
            "target_name": "VARCHAR DEFAULT ''",
            "target_path": "TEXT DEFAULT ''",
            "target_expected": "TEXT DEFAULT ''",
            "input_snapshot_json": "TEXT DEFAULT '{}'",
            "expected_output_snapshot_json": "TEXT DEFAULT '{}'",
            "actual_output_snapshot_json": "TEXT DEFAULT '{}'",
            "result_capture_status": "VARCHAR DEFAULT 'not_configured'",
            "result_capture_error": "TEXT DEFAULT ''",
            "result_capture_metadata_json": "TEXT DEFAULT '{}'",
        })

        await _ensure_columns("ai_quality_evaluations", {
            "input_snapshot_json": "TEXT DEFAULT '{}'",
            "expected_output_snapshot_json": "TEXT DEFAULT '{}'",
            "actual_output_snapshot_json": "TEXT DEFAULT '{}'",
        })

        await _ensure_columns("test_step_logs", {
            "prompt_tokens": "INTEGER DEFAULT 0",
            "completion_tokens": "INTEGER DEFAULT 0",
            "total_tokens": "INTEGER DEFAULT 0",
            "perception_ms": "INTEGER DEFAULT 0",
            "llm_ms": "INTEGER DEFAULT 0",
            "action_ms": "INTEGER DEFAULT 0",
            "subgoal_index": "INTEGER",
            "subgoal_desc": "TEXT DEFAULT ''",
        })

        await _ensure_columns("audio_corpus", {
            "tags_json": "TEXT DEFAULT '[]'",
        })

        # Audio corpus no longer stores an expected-response field. Drop it
        # from existing SQLite databases as well as omitting it from the ORM.
        audio_columns = {
            row[1] for row in (await conn.execute(text("PRAGMA table_info(audio_corpus)"))).fetchall()
        }
        if "expected_result" in audio_columns:
            await conn.exec_driver_sql("ALTER TABLE audio_corpus DROP COLUMN expected_result")

        await _ensure_columns("test_cases", {
            "name": "VARCHAR DEFAULT ''",
            "parameters": "TEXT DEFAULT ''",
            "checkpoints": "TEXT DEFAULT ''",
            "loop_task": "BOOLEAN DEFAULT 0",
            "input_config_json": "TEXT DEFAULT '{\"version\":1,\"items\":[]}'",
            "reference_answer": "TEXT DEFAULT ''",
        })

        # Backfill a user-facing name for existing cases without changing their
        # execution target (path) or verification data (expected).
        legacy_cases = (await conn.execute(text("""
            SELECT c.id, c.path, c.expected, c.checkpoints, s.source_format
            FROM test_cases c
            JOIN test_suites s ON s.id = c.suite_id
            WHERE c.name IS NULL OR c.name = ''
        """))).fetchall()
        for case_id, path, expected, checkpoints, source_format in legacy_cases:
            name = ""
            if source_format in {"xmind", "markdown"}:
                try:
                    steps = json.loads(checkpoints or "[]")
                except (TypeError, ValueError):
                    steps = []
                if len(steps) > 1:
                    name = (path or "").rsplit(" > ", 1)[-1]
                elif len(steps) == 1:
                    name = (steps[0].get("action") or "").strip()
                name = name or (expected or "").strip() or (path or "").strip()
            else:
                name = (path or "").strip() or (expected or "").strip()
            await conn.execute(
                text("UPDATE test_cases SET name = :name WHERE id = :id"),
                {"name": name, "id": case_id},
            )
        await _ensure_columns("test_cases", {
            "replay_steps": "TEXT DEFAULT ''",
            "recorder_events": "TEXT DEFAULT ''",
            "lifecycle_actions_json": "TEXT DEFAULT '{}'",
        })

        await _ensure_columns("step_nodes", {
            "source_id": "VARCHAR",
            "ref_id": "VARCHAR",
            "test_case_id": "VARCHAR REFERENCES test_cases(id)",
        })
        await _ensure_columns("test_runs", {"test_case_id": "VARCHAR REFERENCES test_cases(id)"})
        await conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_step_nodes_test_case_id ON step_nodes(test_case_id)"
        )
        await conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_test_runs_test_case_id ON test_runs(test_case_id)"
        )

        migrate_project_ids = "project_id" not in {
            row[1] for row in (await conn.execute(text("PRAGMA table_info(test_suites)"))).fetchall()
        }
        await _ensure_columns("test_suites", {
            "app_package": "VARCHAR DEFAULT ''",
            "project_id": "VARCHAR DEFAULT ''",
        })

        # suite_id + task_keyword were added to LessonLearned after the table
        # first shipped. Without these, the lesson load/save queries reference
        # non-existent columns and silently fail — i.e. NO cross-run lessons at
        # all on pre-existing databases.
        await _ensure_columns("lessons_learned", {
            "suite_id": "VARCHAR",
            "task_keyword": "VARCHAR DEFAULT ''",
            "account_id": "VARCHAR",
        })

        # ── Multi-tenancy: account_id on every resource table ──────────
        await _ensure_columns("devices", {"account_id": "VARCHAR", "connection_type": "VARCHAR DEFAULT 'portal'", "adb_serial": "VARCHAR", "adb_auto_connect": "BOOLEAN DEFAULT 1"})
        await _ensure_columns("test_suites", {"account_id": "VARCHAR"})
        await _ensure_columns("test_suites", {"tag": "VARCHAR DEFAULT ''"})
        await _ensure_columns("test_cases", {"account_id": "VARCHAR"})
        await _ensure_columns("step_nodes", {"account_id": "VARCHAR"})
        await _ensure_columns("test_runs", {"account_id": "VARCHAR", "model_id": "VARCHAR DEFAULT ''"})
        await _ensure_columns("test_runs", {
            "execution_plan_id": "VARCHAR",
            "execution_plan_version": "INTEGER",
            "execution_plan_snapshot_json": "TEXT DEFAULT '{}'",
        })
        await _ensure_columns("test_runs", {"webhook_url": "VARCHAR DEFAULT ''",
            "test_account_id": "VARCHAR DEFAULT ''", "test_account_name": "VARCHAR DEFAULT ''"})
        await _ensure_columns("test_results", {"account_id": "VARCHAR"})
        await _ensure_columns("test_step_logs", {"account_id": "VARCHAR"})

        # Give legacy suite-level step trees and execution plans one explicit
        # owning TestCase. Preserve every existing root and parent relationship:
        # the forest is moved as a whole, never split by root or flattened.
        legacy_asset_suites = (await conn.execute(text("""
            SELECT n.suite_id FROM step_nodes n
            JOIN test_suites s ON s.id = n.suite_id
            WHERE n.test_case_id IS NULL AND s.source_format != 'independent_tree'
            UNION
            SELECT ep.suite_id FROM execution_plans ep
            JOIN test_suites s ON s.id = ep.suite_id
            WHERE ep.test_case_id IS NULL AND s.source_format != 'independent_tree'
        """))).scalars().all()
        for legacy_suite_id in legacy_asset_suites:
            case_ids = (await conn.execute(text("""
                SELECT id FROM test_cases
                WHERE suite_id = :suite_id
                ORDER BY "order", id
            """), {"suite_id": legacy_suite_id})).scalars().all()

            if len(case_ids) == 1:
                owner_case_id = case_ids[0]
            else:
                # Zero existing cases: create the suite's first case.
                # Multiple existing cases: do not guess which one owns suite-level
                # assets; create one dedicated case for those assets instead.
                owner_case_id = str(uuid.uuid4())
                max_order = (await conn.execute(text("""
                    SELECT COALESCE(MAX("order"), -1)
                    FROM test_cases WHERE suite_id = :suite_id
                """), {"suite_id": legacy_suite_id})).scalar_one()
                suite_account = (await conn.execute(text("""
                    SELECT account_id FROM test_suites WHERE id = :suite_id
                """), {"suite_id": legacy_suite_id})).scalar_one_or_none()
                case_name = "默认测试用例" if not case_ids else "套件级资产用例"
                await conn.execute(text("""
                    INSERT INTO test_cases
                    (id, suite_id, name, path, expected, "order", parameters, checkpoints,
                     loop_task, account_id, replay_steps, recorder_events, lifecycle_actions_json)
                    VALUES (:id, :suite_id, :name, :path, '', :order, '', '', 0, :account_id, '', '', '{}')
                """), {
                    "id": owner_case_id,
                    "suite_id": legacy_suite_id,
                    "name": case_name,
                    "path": case_name,
                    "order": max_order + 1,
                    "account_id": suite_account,
                })

            await conn.execute(text("""
                UPDATE step_nodes SET test_case_id = :case_id
                WHERE suite_id = :suite_id AND test_case_id IS NULL
            """), {"case_id": owner_case_id, "suite_id": legacy_suite_id})
            await conn.execute(text("""
                UPDATE execution_plans SET test_case_id = :case_id
                WHERE suite_id = :suite_id AND test_case_id IS NULL
            """), {"case_id": owner_case_id, "suite_id": legacy_suite_id})

        # Historical plan runs can be linked unambiguously through their
        # immutable execution_plan_id. Do not infer ownership for ambiguous
        # historical tree runs; their result rows remain intact.
        await conn.execute(text("""
            UPDATE test_runs
            SET test_case_id = (
                SELECT ep.test_case_id FROM execution_plans ep
                WHERE ep.id = test_runs.execution_plan_id
            )
            WHERE test_case_id IS NULL
              AND execution_plan_id IS NOT NULL
        """))

    # SQLite cannot change NOT NULL in place. Rebuild only the two tables whose
    # nullable target columns are needed by suite-level execution plans.
    from sqlalchemy.schema import CreateTable, CreateIndex
    from db.models import ExecutionPlan, TestResult
    async with engine.connect() as conn:
        await conn.exec_driver_sql("PRAGMA foreign_keys=OFF")
        await conn.commit()
        async with conn.begin():
            async def _make_nullable(model, table_name: str, column_name: str):
                info = (await conn.execute(text(f"PRAGMA table_info({table_name})"))).fetchall()
                column = next((row for row in info if row[1] == column_name), None)
                if column is None or not column[3]:
                    return
                temporary = f"{table_name}_nullable_migration"
                await conn.exec_driver_sql(f'DROP TABLE IF EXISTS "{temporary}"')
                ddl = str(CreateTable(model.__table__).compile(dialect=conn.dialect))
                ddl = ddl.replace(f"CREATE TABLE {table_name}", f'CREATE TABLE "{temporary}"', 1)
                ddl = ddl.replace(f'"{column_name}" VARCHAR NOT NULL', f'"{column_name}" VARCHAR', 1)
                ddl = ddl.replace(f"{column_name} VARCHAR NOT NULL", f"{column_name} VARCHAR", 1)
                await conn.exec_driver_sql(ddl)
                names = [row[1] for row in info]
                quoted = ", ".join(f'"{name}"' for name in names)
                await conn.exec_driver_sql(
                    f'INSERT INTO "{temporary}" ({quoted}) SELECT {quoted} FROM "{table_name}"'
                )
                await conn.exec_driver_sql(f'DROP TABLE "{table_name}"')
                await conn.exec_driver_sql(f'ALTER TABLE "{temporary}" RENAME TO "{table_name}"')
                for index in model.__table__.indexes:
                    await conn.execute(CreateIndex(index))
            await _make_nullable(ExecutionPlan, "execution_plans", "test_case_id")
            await _make_nullable(TestResult, "test_results", "case_id")
        await conn.exec_driver_sql("PRAGMA foreign_keys=ON")
        await conn.commit()

    # ── Seed the account-scoped LLM provider catalog exactly once ───────────
    from db.models import Account, LLMProvider, LLMProviderCatalogState
    from db.seed_llm_providers import DEFAULT_LLM_PROVIDERS
    from sqlalchemy import select as _select
    async with AsyncSessionLocal() as provider_session:
        account_ids = (await provider_session.execute(_select(Account.id))).scalars().all()
        for account_id in account_ids:
            state = await provider_session.get(LLMProviderCatalogState, account_id)
            if state is None:
                existing_provider_ids = set((await provider_session.execute(_select(LLMProvider.provider_id).where(LLMProvider.account_id == account_id))).scalars().all())
                for item in DEFAULT_LLM_PROVIDERS:
                    if item["provider_id"] not in existing_provider_ids:
                        provider_session.add(LLMProvider(account_id=account_id, **item))
                provider_session.add(LLMProviderCatalogState(account_id=account_id))
                await provider_session.flush()
            catalog_rows = (await provider_session.execute(_select(LLMProvider).where(LLMProvider.account_id == account_id))).scalars().all()
            connections = (await provider_session.execute(_select(models.LLMConnection).where(models.LLMConnection.account_id == account_id, models.LLMConnection.provider_catalog_id.is_(None)))).scalars().all()
            for connection in connections:
                match = next((item for item in catalog_rows if item.provider_id == connection.provider or item.adapter_id == connection.provider), None)
                if match is not None:
                    connection.provider_catalog_id = match.id
                    connection.provider = match.adapter_id
        await provider_session.commit()


    from sqlalchemy import select as _select
    # ── Migrate legacy per-device app metadata into shared catalog tables ──
    # Safe to run on every startup; old rows remain available for rollback.
    from db.models import DeviceApp, AppCatalog, DeviceAppInstallation
    async with AsyncSessionLocal() as session:
        legacy_apps = (await session.execute(_select(DeviceApp))).scalars().all()
        for legacy in legacy_apps:
            catalog = (await session.execute(_select(AppCatalog).where(
                AppCatalog.account_id == legacy.account_id, AppCatalog.package_name == legacy.package_name
            ))).scalar_one_or_none()
            if not catalog:
                catalog = AppCatalog(account_id=legacy.account_id, package_name=legacy.package_name,
                    app_name=legacy.app_name or "", is_test_app=bool(legacy.is_test_app))
                session.add(catalog)
            else:
                if not catalog.app_name and legacy.app_name:
                    catalog.app_name = legacy.app_name
                catalog.is_test_app = bool(catalog.is_test_app or legacy.is_test_app)
            install = (await session.execute(_select(DeviceAppInstallation).where(
                DeviceAppInstallation.account_id == legacy.account_id,
                DeviceAppInstallation.device_id == legacy.device_id,
                DeviceAppInstallation.package_name == legacy.package_name
            ))).scalar_one_or_none()
            if not install:
                session.add(DeviceAppInstallation(account_id=legacy.account_id,
                    device_id=legacy.device_id, package_name=legacy.package_name,
                    installed=bool(legacy.installed), first_seen_at=legacy.first_seen_at,
                    last_seen_at=legacy.last_seen_at))
            else:
                install.installed = bool(install.installed or legacy.installed)
        await session.commit()

    # ── One-time migration: flat cases -> step-tree (idempotent per suite) ──
    from db.migrate_step_tree import migrate_suite_to_step_tree
    from db.models import TestSuite
    from sqlalchemy import select as _select
    async with AsyncSessionLocal() as _s:
        suite_ids = (await _s.execute(_select(TestSuite.id))).scalars().all()
        for sid in suite_ids:
            await migrate_suite_to_step_tree(_s, sid)

    if not migrate_project_ids:
        return

    # Backfill legacy suites only for the operator who owns these local profiles.
    from auth.access import operator_account_id
    from core.projects import match_project
    async with AsyncSessionLocal() as session:
        owner = await operator_account_id(session)
        suites = (await session.execute(_select(TestSuite).where(
            TestSuite.account_id == owner, TestSuite.project_id == ""
        ))).scalars().all()
        for suite in suites:
            project = match_project(suite.app_package)
            if project:
                suite.project_id = project["id"]
        await session.commit()
