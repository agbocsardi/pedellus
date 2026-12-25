#!/usr/bin/env bash
# Compile and run host SwiftUI regression checks for the native Markdown table renderer.
set -euo pipefail

cd "$(dirname "$0")/.."
tmp="$(mktemp -d "${TMPDIR:-/tmp}/pedellus-mdtable.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

xcrun swiftc -j 1 -swift-version 6 \
  App/Features/Chat/MarkdownInline.swift \
  App/Features/Chat/MarkdownBlock.swift \
  App/Features/Chat/MarkdownTable.swift \
  scripts/MarkdownTableCheck.swift \
  -o "$tmp/markdown-table-check"

"$tmp/markdown-table-check"
