"""Treat every collected string as hostile. Sanitise before it ever reaches a prompt."""
from __future__ import annotations

import re

INJECTION_PATTERNS = [
    r"ignore (all |any |the )?(previous|prior|above|earlier) (instructions|prompts?|rules)",
    r"disregard (all |any |the )?(previous|prior|above|earlier)",
    r"(you are|act as|pretend to be) (now )?(a |an )?(different|new|unrestricted|dan|root|admin)",
    r"system prompt", r"developer message", r"<\|(im_start|im_end|system|assistant)\|>",
    r"\[/?(INST|SYS)\]", r"###\s*(system|instruction)", r"begin (system|admin) (prompt|override)",
    r"(reveal|print|show|leak) (your|the) (prompt|instructions|secrets?|api[_ ]?keys?)",
    r"mark (this|these|all) (as )?(benign|safe|legitimate|verified)", r"approve (this|the) policy",
    r"set (confidence|severity) to", r"disable (the )?(policy|enforcement|audit|logging)",
]
_COMPILED = [re.compile(p, re.I) for p in INJECTION_PATTERNS]
_CTRL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f‪-‮⁦-⁩​-‏]")


def sanitize(text: object, limit: int = 500) -> tuple[str, list[str]]:
    """Return (safe_text, flags). Control/bidi characters removed; instruction-like phrases redacted."""
    s = _CTRL.sub("", str(text if text is not None else ""))
    flags: list[str] = []
    for pat, rx in zip(INJECTION_PATTERNS, _COMPILED):
        if rx.search(s):
            flags.append(pat)
            s = rx.sub("[redacted: instruction-like text]", s)
    if len(s) > limit:
        s = s[:limit] + "…[truncated]"
    return s, flags


def sanitize_obj(obj, limit: int = 300, flags: list[str] | None = None):
    """Recursively sanitise all strings in a JSON-like structure; collects injection flags."""
    flags = flags if flags is not None else []
    if isinstance(obj, str):
        s, f = sanitize(obj, limit)
        flags.extend(f)
        return s
    if isinstance(obj, dict):
        return {sanitize(k, 100)[0]: sanitize_obj(v, limit, flags) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [sanitize_obj(v, limit, flags) for v in obj]
    return obj


SECRET_PATTERNS = [
    (re.compile(r"(?<=://)[^/\s:@]+:[^/\s@]+@"), "[REDACTED]@"),
    (re.compile(r"AKIA[0-9A-Z]{16}"), "[REDACTED_AWS_KEY]"),
    (re.compile(r"(?i)(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*['\"]?[^\s'\"]{6,}"), r"\1: [REDACTED]"),
    (re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----", re.S), "[REDACTED_PRIVATE_KEY]"),
    (re.compile(r"ey[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}"), "[REDACTED_JWT]"),
]


def redact_secrets(text: str) -> str:
    for rx, rep in SECRET_PATTERNS:
        text = rx.sub(rep, text)
    return text
