#!/usr/bin/env bash
# Generate the Xcode project and build it for the iOS Simulator.
#
# The generated project is disposable (ios/.gitignore); ios/project.yml is the
# source of truth. The build uses Xcode's normal DerivedData location so this
# checkout does not accumulate a second copy of build products.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
IOS="$ROOT/ios"

if ! command -v xcodegen >/dev/null 2>&1; then
  echo "xcodegen is required: brew install xcodegen" >&2
  exit 1
fi

xcodegen generate --spec "$IOS/project.yml" --project "$IOS"

xcodebuild \
  -jobs 2 \
  -project "$IOS/Pedellus.xcodeproj" \
  -scheme Pedellus \
  -configuration Debug \
  -destination "generic/platform=iOS Simulator" \
  CODE_SIGNING_ALLOWED=NO \
  build
