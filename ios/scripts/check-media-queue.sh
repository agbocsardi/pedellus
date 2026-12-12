#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d "${TMPDIR:-/tmp}/pedellus-media.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
xcrun swiftc -j 1 -swift-version 6 -module-name PedellusCore -emit-module -emit-library -static \
  Packages/PedellusCore/Sources/PedellusCore/Wire/*.swift -emit-module-path "$tmp/PedellusCore.swiftmodule" -o "$tmp/libPedellusCore.a"
xcrun swiftc -j 1 -swift-version 6 -I "$tmp" -L "$tmp" -lPedellusCore \
  Features/Media/Core/{MediaError,MediaLimits}.swift App/Media/MediaPickStore.swift \
  scripts/MediaQueueCheck.swift -o "$tmp/check"
"$tmp/check" "$tmp"
