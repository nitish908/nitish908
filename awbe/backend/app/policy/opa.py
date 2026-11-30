"""Wrapper around the real `opa` binary (https://www.openpolicyagent.org/). No mocking: if OPA is missing, callers get an error."""
from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
from pathlib import Path


class OPAError(RuntimeError):
    pass


class OPA:
    def __init__(self, binary: str = "opa", timeout_s: float = 60.0):
        self.binary = binary
        self.timeout_s = timeout_s

    def available(self) -> bool:
        return shutil.which(self.binary) is not None or Path(self.binary).is_file()

    def version(self) -> str:
        try:
            r = subprocess.run([self.binary, "version"], capture_output=True, text=True, timeout=10)
            for line in r.stdout.splitlines():
                if line.startswith("Version:"):
                    return line.split(":", 1)[1].strip()
        except (OSError, subprocess.SubprocessError):
            pass
        return ""

    def check(self, rego: str) -> tuple[bool, str]:
        if not self.available():
            return False, "opa binary not found"
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "policy.rego"
            f.write_text(rego)
            r = subprocess.run([self.binary, "check", "--strict", str(f)], capture_output=True, text=True, timeout=self.timeout_s)
        return r.returncode == 0, (r.stderr or r.stdout).strip()[:2000]

    def eval(self, rego: str, input_doc: dict, query: str) -> object:
        if not self.available():
            raise OPAError("opa binary not found")
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "policy.rego"
            f.write_text(rego)
            r = subprocess.run([self.binary, "eval", "-d", str(f), "--stdin-input", "-f", "json", query],
                               input=json.dumps(input_doc), capture_output=True, text=True, timeout=self.timeout_s)
        if r.returncode != 0:
            raise OPAError((r.stderr or r.stdout)[:2000])
        res = json.loads(r.stdout)
        try:
            return res["result"][0]["expressions"][0]["value"]
        except (KeyError, IndexError):
            raise OPAError("policy produced no result")
