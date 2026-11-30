"""Application settings. Secrets may be supplied as AWBE_<NAME> or AWBE_<NAME>_FILE (mounted secret)."""
from __future__ import annotations

import os
import secrets
from functools import lru_cache
from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


def _file_secret(name: str) -> str | None:
    path = os.environ.get(f"AWBE_{name}_FILE")
    if path and Path(path).is_file():
        return Path(path).read_text().strip()
    return None


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="AWBE_", env_file=None, extra="ignore")

    env: str = "development"  # development | production
    database_url: str = "postgresql+psycopg://awbe:awbe@localhost:5432/awbe"
    jwt_secret: str = ""
    jwt_ttl_minutes: int = 60
    bootstrap_tenant: str = "default"
    bootstrap_admin_email: str = "admin@example.com"
    bootstrap_admin_password: str = ""
    cors_origins: str = "http://localhost:5173"
    max_body_bytes: int = 5_000_000

    # Ollama (local model). AI features degrade to deterministic analysis when unreachable.
    ollama_url: str = "http://localhost:11434"
    ollama_model: str = "llama3.1:8b"
    ollama_timeout_s: float = 120.0
    ai_enabled: bool = True

    # OPA: path to the real `opa` binary (used for `opa check` and `opa eval`).
    opa_bin: str = "opa"
    opa_timeout_s: float = 60.0

    # Baseline thresholds.
    learning_window_hours: int = 48  # baseline = [first_seen, first_seen + learning window]
    baseline_min_events: int = 40
    baseline_min_window_minutes: int = 60 * 12
    rare_min_count: int = 3  # items seen fewer times are excluded from policies and flagged "rare"

    # Enforcement is export-only: approved policies are written here for GitOps/CD to apply.
    export_dir: str = "./exports"

    ingest_batch_max: int = 2000
    login_rate_limit_per_min: int = 10
    extra: dict = Field(default_factory=dict)

    def model_post_init(self, _ctx) -> None:
        for name in ("jwt_secret", "bootstrap_admin_password"):
            if not getattr(self, name):
                val = _file_secret(name.upper())
                if val:
                    object.__setattr__(self, name, val)
        if not self.jwt_secret:
            if self.env == "production":
                raise RuntimeError("AWBE_JWT_SECRET (or AWBE_JWT_SECRET_FILE) is required in production")
            # Ephemeral per-process secret in development: tokens do not survive restarts.
            object.__setattr__(self, "jwt_secret", secrets.token_urlsafe(48))
        if self.env == "production" and len(self.jwt_secret) < 32:
            raise RuntimeError("JWT secret too short")


@lru_cache
def get_settings() -> Settings:
    return Settings()
