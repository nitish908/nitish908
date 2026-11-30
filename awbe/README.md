# AI Workload Behaviour Engineer (AWBE)

Understands what each workload *should* do, turns observed behaviour into reviewable least-privilege policies, simulates them against
history with OPA before anything is enforced, and keeps the contract current under human approval. AI explains and interprets; deterministic code detects and generates; humans decide.

* Stack: Python/FastAPI, PostgreSQL 16, React + TypeScript + Tailwind, OPA, Tetragon (event source), Ollama (local model).
* Start here: [docs/QUICKSTART.md](docs/QUICKSTART.md) · [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/SECURITY.md](docs/SECURITY.md)
* **Read [docs/ENVIRONMENT.md](docs/ENVIRONMENT.md)**: it states exactly which integrations were run for real and which were not
  (notably: the demo events are synthetic Tetragon-format fixtures; no live Tetragon agent or Ollama model ran in the authoring sandbox).

```
backend/app/{api,core,models,services,collectors,ai,policy,simulation,database}   frontend/src/{pages,components,services,hooks,layouts}
integrations/{tetragon,kubernetes,opa}   deployment/{docker,kubernetes}   scripts/   docs/
```
