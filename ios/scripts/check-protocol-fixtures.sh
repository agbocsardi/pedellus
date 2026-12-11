#!/bin/bash
set -euo pipefail

ios_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
wire_root="${1:-$ios_root/Packages/PedellusCore/Sources/PedellusCore/Wire}"
check_directory="$(mktemp -d "${TMPDIR:-/tmp}/pedellus-wire.XXXXXX")"
trap 'rm -rf "$check_directory"' EXIT

xcrun swiftc -swift-version 6 \
  "$wire_root"/*.swift \
  "$ios_root/scripts/ProtocolFixtureCheck.swift" \
  -o "$check_directory/protocol-check"
"$check_directory/protocol-check" "$ios_root/Fixtures/protocol-v2.json"
