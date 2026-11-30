# Architecture and implementation status

**Product thesis.** Most runtime-security tools alert on bad behaviour. AWBE works the other way round: it learns what each workload
*should* do, expresses that as a reviewable least-privilege contract, proves what a policy would break *before* enforcement, and keeps the
contract current under human control. AI interprets and explains; deterministic code decides and generates.

```
 Tetragon (eBPF)        collector process              API (FastAPI)                         PostgreSQL
 JSON export  ───────▶  parse + normalise  ──HTTPS──▶  ingest ─▶ workloads/events ───────▶  runtime_events
 (or replay)            app/collectors/                  │                                    workloads
                        (ingest key only,                ├─ behaviour: baseline + deviations  baseline_profiles
                         no DB access)                   │   app/services/behaviour.py        deviations
                                                         ├─ ai: facts(code) + hypotheses      ai_insights
 Kubernetes API ──────▶ discovery (read-only)            │   app/ai/ (Ollama, validated)      context_documents
                                                         ├─ policy: generate/validate         policies, simulations
                                                         │   app/policy/ (+ real OPA)         audit_log (hash chain)
 Humans (React) ◀─────▶ REST /api/v1 (JWT, RBAC) ◀──────┤─ simulation: OPA replay
                                                         └─ export approved files ─▶ GitOps / CD (outside AWBE)
```

## Module map (A–G)
| Module | Code | Notes |
|---|---|---|
| A Workload discovery | `collectors/tetragon.py`, `collectors/kubernetes.py`, `services/workloads.py` | Workload = `cluster/namespace/kind/name`; events without a pod map to a `Host` workload, so non-Kubernetes sources only need a different parser. |
| B Application intelligence | `services/context_docs.py`, `ai/analyst.py` | Manifest/Dockerfile/doc extraction (secrets redacted, injection flagged), purpose/behaviour hypotheses with evidence ids. |
| C Baseline engine | `services/behaviour.py`, `services/normalize.py` | Frequency profile, path normalisation, parent-process relations, hourly-rate z-scores, rule-based severity. No LLM. |
| D Policy generator | `policy/generator.py`, `policy/service.py` | Rego contract, Tetragon exec/network/file policies, Kubernetes NetworkPolicy and securityContext patch. Name, description, objective, evidence, risk, impact, confidence (explicit formula), validation status. |
| E Simulation | `simulation/engine.py` | Groups events by behaviour, evaluates with `opa eval`, reports allowed/blocked, legitimate behaviour at risk, deviations caught, affected dependencies, needs-testing. |
| F Assistant | `services/assistant.py` | Intent routing -> retrieval -> facts; optional model narrative shown as unverified. |
| G Continuous improvement | `behaviour.accept_deviation`, `policy/service.py::generate/approve` | Accepting a deviation extends the contract (approver + note); regeneration creates a new version with a diff and a `weakens` flag; the old version stays active until approval. |

## Key design decisions
1. **Event-time baselines.** Baseline = `[first_seen, first_seen + learning_window]` (default 48h), established only with enough events and
   window length. Later events are evaluated against it incrementally (`workloads.eval_cursor`). Out-of-order delivery can be fixed with *Rebuild baseline*.
2. **Rare behaviour is excluded from policy** (`rare_min_count`, default 3) but reported, so simulation can show "legitimate but infrequent" breakage (e.g. a daily `gzip`).
3. **Confidence** = 0.35·window(≤7d) + 0.25·sample size(≤2000 events) + 0.20·stability(1 − rare ratio) + 0.20·syntax valid, capped at 0.95. It measures evidence quality, not correctness.
4. **Validation is layered:** syntactic (`opa check --strict`, YAML structure) then behavioural (simulation). "Validated" never means "tested on a live data plane".
5. **Tenancy:** `tenant_id` on every table; one ownership choke point (`api/deps.py::owned`); ingest keys bind collectors to a tenant.

## Implementation status by phase
**Phase 1 - MVP: done and verified.** FastAPI + PostgreSQL + React console; Tetragon-format parsing and collector (live agent not runnable here); workload inventory; baselines; deviations; 11 console pages on real data.
**Phase 2 - AI: done except live model.** Ollama client, behaviour/deviation explanations with evidence, recommendations, output validation. The client is tested against a stub; no model ran in the sandbox.
**Phase 3 - Policy engineering: done.** Real-OPA validation and simulation, 6 policy types, impact analysis, approval workflow, export.
**Phase 4 - Enterprise readiness: partly done.** Done: auth, RBAC, audit chain, tenant scoping, security tests, deployment files (unbuilt). Not done: SSO/MFA, PostgreSQL RLS, migrations tool (Alembic; schema is created with `create_all`), Helm chart, HA/queue-based ingest, metrics/tracing, container scanning.

## Next steps that matter most
1. Run the stack on a real cluster with Tetragon and validate generated TracingPolicies in audit mode.
2. Pull a model (`ollama pull`) and evaluate explanation quality on real incidents; tune prompts against the validators.
3. FQDN-aware network contracts (DNS events) so SaaS dependencies behind rotating IPs do not look like deviations.
4. Alembic migrations, RLS, OIDC, and an external anchor for the audit chain head.
