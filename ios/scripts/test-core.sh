#!/usr/bin/env bash
# Build and test PedellusCore on this Mac (no simulator needed).
set -euo pipefail
cd "$(dirname "$0")/../Packages/PedellusCore"
exec swift test "$@"
