#!/usr/bin/env bash
# Download the pinned OPA release binary (Apache-2.0) to ./bin/opa.
set -euo pipefail
V=${OPA_VERSION:-1.23.0}
mkdir -p "$(dirname "$0")/../bin"
curl -fsSL -o "$(dirname "$0")/../bin/opa" "https://github.com/open-policy-agent/opa/releases/download/v${V}/opa_linux_amd64_static"
chmod +x "$(dirname "$0")/../bin/opa" && "$(dirname "$0")/../bin/opa" version | head -1
