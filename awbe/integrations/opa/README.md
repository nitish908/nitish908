# OPA integration

AWBE uses the real `opa` binary (v1.23.0 verified) in two places:

* `opa check --strict` validates every generated Rego policy (`backend/app/policy/opa.py::OPA.check`).
* `opa eval --stdin-input` replays recorded events against a policy during simulation (`backend/app/simulation/engine.py`).

Try it by hand with a generated policy exported to `exports/`:

```bash
opa eval -d exports/<tenant>/<workload>/behaviour-contract-v1.audit.rego --stdin-input \
  'data.awbe.contract.decisions' <<< '{"events":[{"kind":"process_exec","key":"/bin/sh"}]}'
```
