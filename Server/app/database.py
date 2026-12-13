from __future__ import annotations

from sqlalchemy import create_engine, event, inspect, text
from sqlalchemy.engine import Engine
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker
from sqlalchemy.pool import StaticPool


class Base(DeclarativeBase):
    pass


def create_db_engine(
    database_url: str,
    pool_size: int = 10,
    max_overflow: int = 20,
    pool_recycle: int = 3600,
    pool_pre_ping: bool = True,
) -> Engine:
    """
    Crea l'engine SQLAlchemy con connection pooling production-ready.

    Per PostgreSQL: Usa QueuePool con pool_size, max_overflow, pool_recycle
    Per SQLite: Usa StaticPool per in-memory, default per file-based
    """
    connect_args = {}
    pool_args = {}

    if database_url.startswith("sqlite"):
        connect_args["check_same_thread"] = False
        if database_url.endswith(":memory:"):
            pool_args["poolclass"] = StaticPool
        # SQLite file-based usa il default (QueuePool) con parametri di default
    else:
        # PostgreSQL e altri database - usa pool production-ready
        connect_args["connect_timeout"] = 10
        pool_args["pool_size"] = pool_size
        pool_args["max_overflow"] = max_overflow
        pool_args["pool_recycle"] = pool_recycle
        pool_args["pool_pre_ping"] = pool_pre_ping

    engine = create_engine(database_url, connect_args=connect_args, **pool_args)
    if database_url.startswith("sqlite"):

        @event.listens_for(engine, "connect")
        def enable_foreign_keys(connection, _):
            connection.execute("PRAGMA foreign_keys=ON")

    elif engine.dialect.name == "postgresql":

        @event.listens_for(engine, "connect")
        def set_utc(connection, _):
            # utc_now() returns naive UTC. Set the session after libpq applies
            # PGTZ and outside a transaction so pool rollbacks preserve UTC.
            previous = connection.autocommit
            connection.autocommit = True
            try:
                with connection.cursor() as cursor:
                    cursor.execute("SET SESSION TIME ZONE 'UTC'")
            finally:
                connection.autocommit = previous

    return engine


def create_session_factory(engine: Engine) -> sessionmaker[Session]:
    """Crea il factory per le sessioni SQLAlchemy."""
    return sessionmaker(
        bind=engine,
        autoflush=False,
        autocommit=False,
        expire_on_commit=False,
    )


def init_db(engine: Engine) -> None:
    """Create the current schema on a fresh database; restarts preserve its data."""
    from app import models

    with engine.begin() as connection:
        inspector = inspect(connection)
        existing = set(inspector.get_table_names())
        if existing:
            # Inspect before any DDL: never partially upgrade a previous database.
            additions = {
                "connection_mode",
                "wake_key_encrypted",
                "deleted_at",
                "removal_digest",
            }
            missing_device_columns = set()
            add_verification_time = False
            add_registration_flag = False
            protection_tables = {
                "login_protection_budgets",
                "login_protection_attempts",
                "login_protection_state",
                "login_protection_alerts",
            }
            for table in Base.metadata.sorted_tables:
                if table.name in protection_tables and table.name not in existing:
                    continue
                columns = (
                    {column["name"] for column in inspector.get_columns(table.name)}
                    if table.name in existing
                    else set()
                )
                missing = set(table.columns.keys()) - columns
                if table.name == "devices":
                    missing_device_columns = missing & additions
                    missing -= additions
                if table.name == "email_verifications" and "issued_at" in missing:
                    add_verification_time = True
                    missing.remove("issued_at")
                if table.name == "users" and "registration_pending" in missing:
                    add_registration_flag = True
                    missing.remove("registration_pending")
                if table.name not in existing or missing:
                    raise RuntimeError(
                        "Schema precedente o incompleto: la fase 3 richiede un database nuovo. Nessun dato modificato."
                    )
            # Apply known additive upgrades only after validating every table.
            if add_registration_flag:
                connection.execute(
                    text(
                        "ALTER TABLE users ADD COLUMN registration_pending BOOLEAN NOT NULL DEFAULT FALSE"
                    )
                )
                models.pending_signup_index.create(connection, checkfirst=True)
            if add_verification_time:
                # Match DateTime(timezone=True) on both supported databases.
                # Leave existing rows NULL so legacy links cannot be reused.
                if engine.dialect.name == "postgresql":
                    connection.execute(
                        text(
                            "ALTER TABLE email_verifications ADD COLUMN issued_at "
                            "TIMESTAMP WITH TIME ZONE"
                        )
                    )
                else:
                    connection.execute(
                        text(
                            "ALTER TABLE email_verifications ADD COLUMN issued_at DATETIME"
                        )
                    )
            if "connection_mode" in missing_device_columns:
                connection.execute(
                    text(
                        "ALTER TABLE devices ADD COLUMN connection_mode VARCHAR(20) "
                        "NOT NULL DEFAULT 'persistent'"
                    )
                )
            if "wake_key_encrypted" in missing_device_columns:
                connection.execute(
                    text("ALTER TABLE devices ADD COLUMN wake_key_encrypted TEXT")
                )
            if "deleted_at" in missing_device_columns:
                connection.execute(
                    text(
                        "ALTER TABLE devices ADD COLUMN deleted_at TIMESTAMP WITH TIME ZONE"
                    )
                    if engine.dialect.name == "postgresql"
                    else text("ALTER TABLE devices ADD COLUMN deleted_at DATETIME")
                )
            if "removal_digest" in missing_device_columns:
                connection.execute(
                    text("ALTER TABLE devices ADD COLUMN removal_digest VARCHAR(64)")
                )
        Base.metadata.create_all(connection)
        connection.execute(
            text(
                "INSERT INTO bootstrap_lock (id) VALUES (1) ON CONFLICT (id) DO NOTHING"
            )
        )
        connection.execute(
            text(
                "INSERT INTO login_protection_state (id, alerts_queued) VALUES (1, 0) "
                "ON CONFLICT (id) DO NOTHING"
            )
        )


def check_db_connection(engine: Engine) -> bool:
    """Verifica che la connessione al database sia attiva."""
    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
        return True
    except Exception:
        return False
