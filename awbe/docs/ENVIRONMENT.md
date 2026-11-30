# What is real, what is a test double, and what could not be run

This file exists so nothing is mistaken for something it is not. Verified in the authoring sandbox on 2026-11-30
(Linux 6.18, no Docker daemon, no Kubernetes, root, 16 GB RAM).

| Component | Status here | Evidence |
|---|---|---|
| PostgreSQL 16 | **Real.** Used by the API, the tests and the demo. | `scripts/dev_postgres.sh`; 45 tests run against it |
| OPA | **Real.** Official v1.23.0 binary runs `opa check --strict` on every generated Rego policy and `opa eval` for simulation. | `integrations/opa`, `backend/tests/test_ai_policy_assistant.py` |
| Tetragon (agent) | **Could not run.** The official v1.8.0 agent starts and loads its BPF base, then fails attaching probes: this kernel has `CONFIG_KPROBES` unset. | agent log: `failed prog bpf_exit_v511.o ... attaching 'event_exit_acct_process' failed` |
| Tetragon (data) | **Parser is real; the demo events are synthetic.** `app/collectors/tetragon.py` parses Tetragon's JSON export schema. The bundled generator writes events in that schema, flagged `awbe_synthetic: true`; the UI shows a banner and `/platform/status` counts them separately. Nothing was captured from a live agent. | `scripts/generate_sample_events.py` |
| Tetragon TracingPolicies (generated and collection policies) | **Structurally validated only** (YAML + required fields). Never loaded into a live Tetragon. Operators such as `NotEqual` on `linux_binprm` and `NotDAddr` follow Tetragon's documented matchArgs model but are unverified here. Test in audit mode in staging. | `policy/service.py::validate` |
| Ollama | **Client is real; no model ran here.** Ollama could not be downloaded in the sandbox (release asset 404). The client (`/api/tags`, `/api/chat` with JSON-schema `format`) is tested against an in-process HTTP stub (`httpx.MockTransport`), including hostile output. Without Ollama the platform uses deterministic analysis and labels it `deterministic`. | `app/ai/ollama.py`, tests |
| Kubernetes discovery | **Parser tested on a recorded pod list; the REST fetch was not run against a cluster.** Tetragon events already carry namespace/pod/workload identity, which is the primary discovery path. | `app/collectors/kubernetes.py` |
| Docker Compose / Dockerfiles | **Written, not built or run** (no Docker daemon). | `deployment/docker` |
| Enforcement | **Export-only by design.** Approved policies are written to files for GitOps. No code applies anything to a cluster. | `policy/service.py::export` |
| Authentication, RBAC, tenant isolation, hash-chained audit log | **Real and tested.** | `tests/test_pipeline_and_security.py` |
| Web console | **Real.** Built with Vite; driven end to end in headless Chromium against the live API (no console or HTTP errors). | `docs/QUICKSTART.md` |

## Safe local alternative for Kubernetes/Linux privileges
Real Tetragon needs a Linux host with kprobes + BTF and `CAP_SYS_ADMIN`/`CAP_BPF` (privileged container or DaemonSet). On a laptop or
CI without that, replay recorded or synthetic Tetragon-format events through the same collector and API:
`python scripts/seed_demo.py --password ... --regenerate`. The ingestion path (collector -> API -> baseline -> deviations) is identical.
