"""Minimal Ollama HTTP client (https://github.com/ollama/ollama/blob/main/docs/api.md).

Uses /api/tags for health and /api/chat with a JSON-schema `format` for structured output.
The model never receives tools and its output is only ever treated as data.
"""
from __future__ import annotations

import json
from dataclasses import dataclass

import httpx


class OllamaUnavailable(RuntimeError):
    pass


@dataclass
class OllamaStatus:
    reachable: bool
    model: str
    model_present: bool
    models: list[str]
    error: str = ""


class OllamaClient:
    def __init__(self, base_url: str, model: str, timeout_s: float = 120.0, transport: httpx.BaseTransport | None = None):
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.timeout_s = timeout_s
        self._transport = transport

    def _client(self, timeout: float) -> httpx.Client:
        return httpx.Client(timeout=timeout, transport=self._transport)

    def status(self) -> OllamaStatus:
        try:
            with self._client(3.0) as c:
                r = c.get(f"{self.base_url}/api/tags")
                r.raise_for_status()
            names = [m.get("name", "") for m in r.json().get("models", [])]
            present = any(n == self.model or n.split(":")[0] == self.model.split(":")[0] and ":" not in self.model for n in names)
            return OllamaStatus(True, self.model, present, names)
        except (httpx.HTTPError, ValueError) as exc:
            return OllamaStatus(False, self.model, False, [], str(exc)[:200])

    def chat_json(self, system: str, user: str, schema: dict) -> dict:
        body = {"model": self.model, "stream": False, "format": schema,
                "options": {"temperature": 0.1, "num_ctx": 8192},
                "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]}
        try:
            with self._client(self.timeout_s) as c:
                r = c.post(f"{self.base_url}/api/chat", json=body)
                r.raise_for_status()
            content = r.json()["message"]["content"]
            data = json.loads(content)
        except (httpx.HTTPError, KeyError, ValueError) as exc:
            raise OllamaUnavailable(str(exc)[:200]) from exc
        if not isinstance(data, dict):
            raise OllamaUnavailable("model returned non-object JSON")
        return data
