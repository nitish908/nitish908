from __future__ import annotations

from typing import TypeVar

from fastapi import Depends, HTTPException
from sqlalchemy.orm import Session

from app.ai.ollama import OllamaClient
from app.core.config import Settings, get_settings
from app.core.security import Principal, current_principal, require_role
from app.database.session import get_db
from app.models.entities import Workload
from app.policy.opa import OPA

T = TypeVar("T")


def owned(db: Session, model: type[T], obj_id: str, p: Principal) -> T:
    """Tenant isolation choke point: foreign or missing ids are indistinguishable (404)."""
    obj = db.get(model, obj_id)
    if obj is None or getattr(obj, "tenant_id", None) != p.tenant_id:
        raise HTTPException(404, f"{model.__name__} not found")
    return obj


def workload_of(db: Session, wid: str, p: Principal) -> Workload:
    return owned(db, Workload, wid, p)


def ollama_client(s: Settings = Depends(get_settings)) -> OllamaClient | None:
    return OllamaClient(s.ollama_url, s.ollama_model, s.ollama_timeout_s) if s.ai_enabled else None


def opa_engine(s: Settings = Depends(get_settings)) -> OPA:
    return OPA(s.opa_bin, s.opa_timeout_s)


__all__ = ["owned", "workload_of", "ollama_client", "opa_engine", "Depends", "Principal", "current_principal", "require_role",
           "get_db", "get_settings", "Settings"]
