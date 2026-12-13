#!/usr/bin/env bash
# Build (optional) and publish Pedellus.ipa + AltStore Classic source.json to a private host.
# Configure host details via env vars or gitignored ios/.altstore.local:
#   ALTSTORE_SSH_HOST    SSH host alias (e.g. my-host)
#   ALTSTORE_REMOTE_DIR  Remote public directory serving source.json, icon.png, and IPAs
#   ALTSTORE_BASE_URL    HTTPS base URL without trailing slash
set -euo pipefail

cd "$(dirname "$0")/.."

if [[ -f .altstore.local ]]; then
  # shellcheck disable=SC1091
  source .altstore.local
fi

SKIP_BUILD=0
BUMP_BUILD=0
NOTES=""
KEEP_VERSIONS=5

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-build) SKIP_BUILD=1; shift ;;
    --bump) BUMP_BUILD=1; shift ;;
    --notes) NOTES="${2:?--notes requires text}"; shift 2 ;;
    --keep) KEEP_VERSIONS="${2:?--keep requires a number}"; shift 2 ;;
    -h|--help)
      echo "Usage: $0 [--bump] [--skip-build] [--notes \"Release notes\"] [--keep N]"
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

: "${ALTSTORE_SSH_HOST:?Set ALTSTORE_SSH_HOST in environment or ios/.altstore.local}"
: "${ALTSTORE_REMOTE_DIR:?Set ALTSTORE_REMOTE_DIR in environment or ios/.altstore.local}"
: "${ALTSTORE_BASE_URL:?Set ALTSTORE_BASE_URL in environment or ios/.altstore.local}"
ALTSTORE_BASE_URL="${ALTSTORE_BASE_URL%/}"

if [[ "$BUMP_BUILD" -eq 1 ]]; then
  if [[ "$SKIP_BUILD" -eq 1 ]]; then
    echo "Cannot combine --bump and --skip-build" >&2
    exit 2
  fi
  python3 - <<'PY'
import re
from pathlib import Path

path = Path("project.yml")
text = path.read_text(encoding="utf-8")
m = re.search(r'(CURRENT_PROJECT_VERSION:\s*")(\d+)(")', text)
if not m:
    raise SystemExit("CURRENT_PROJECT_VERSION not found in project.yml")
next_build = int(m.group(2)) + 1
updated = text[:m.start()] + f"{m.group(1)}{next_build}{m.group(3)}" + text[m.end():]
path.write_text(updated, encoding="utf-8")
print(f"Bumped CURRENT_PROJECT_VERSION to {next_build}")
PY
fi

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  ./scripts/build-ipa.sh
fi

IPA_PATH="build/Pedellus.ipa"
ICON_PATH="App/Assets.xcassets/AppIcon.appiconset/AppIcon.png"
[[ -f "$IPA_PATH" ]] || { echo "Missing $IPA_PATH (run without --skip-build first)" >&2; exit 1; }
[[ -f "$ICON_PATH" ]] || { echo "Missing $ICON_PATH" >&2; exit 1; }

STAGE=$(mktemp -d build/altstore.XXXXXXXX)
trap 'rm -rf "$STAGE"' EXIT

unzip -p "$IPA_PATH" "Payload/Pedellus.app/Info.plist" > "$STAGE/Info.plist"
IPA_SIZE=$(stat -f%z "$IPA_PATH")

# Fetch existing source.json if present so prior versions remain listed.
ssh "$ALTSTORE_SSH_HOST" "cat '$ALTSTORE_REMOTE_DIR/source.json' 2>/dev/null || true" > "$STAGE/existing.json"

PUBLISHED_IPA_NAME=$(
  PLIST_PATH="$STAGE/Info.plist" \
  EXISTING_PATH="$STAGE/existing.json" \
  OUT_PATH="$STAGE/source.json" \
  IPA_SIZE="$IPA_SIZE" \
  BASE_URL="$ALTSTORE_BASE_URL" \
  NOTES="$NOTES" \
  KEEP_VERSIONS="$KEEP_VERSIONS" \
  python3 - <<'PY'
import datetime
import json
import os
import plistlib
from pathlib import Path

with open(os.environ["PLIST_PATH"], "rb") as f:
    plist = plistlib.load(f)

bundle_id = plist["CFBundleIdentifier"]
app_name = plist.get("CFBundleDisplayName") or plist.get("CFBundleName") or "Pedellus"
version = str(plist["CFBundleShortVersionString"])
build_version = str(plist["CFBundleVersion"])
min_os = str(plist.get("MinimumOSVersion", "26.0"))
size = int(os.environ["IPA_SIZE"])
base_url = os.environ["BASE_URL"]
keep = max(1, int(os.environ["KEEP_VERSIONS"]))
notes = os.environ["NOTES"].strip() or f"Build {build_version}."

ipa_filename = f"Pedellus-{version}-{build_version}.ipa"
now_iso = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

privacy = {}
for key, val in sorted(plist.items()):
    if key.startswith("NS") and key.endswith("UsageDescription") and isinstance(val, str):
        privacy[key] = val

new_entry = {
    "version": version,
    "buildVersion": build_version,
    "date": now_iso,
    "localizedDescription": notes,
    "downloadURL": f"{base_url}/{ipa_filename}",
    "size": size,
    "minOSVersion": min_os,
}

prev_versions = []
existing_text = Path(os.environ["EXISTING_PATH"]).read_text(encoding="utf-8").strip()
if existing_text:
    try:
        existing = json.loads(existing_text)
        for app in existing.get("apps", []):
            if app.get("bundleIdentifier") == bundle_id:
                for v in app.get("versions", []):
                    if (str(v.get("version")), str(v.get("buildVersion", ""))) != (version, build_version):
                        prev_versions.append(v)
    except json.JSONDecodeError:
        pass

versions = [new_entry] + prev_versions[: keep - 1]

source = {
    "name": "Pedellus",
    "identifier": f"{bundle_id}.source",
    "sourceURL": f"{base_url}/source.json",
    "subtitle": "Personal Pedellus iOS builds",
    "description": "Private tailnet AltStore Classic source for the Pedellus native iOS companion.",
    "iconURL": f"{base_url}/icon.png",
    "tintColor": "#48683D",
    "featuredApps": [bundle_id],
    "apps": [
        {
            "name": app_name,
            "bundleIdentifier": bundle_id,
            "developerName": "Pedellus",
            "subtitle": "Native iOS companion for Pedellus",
            "localizedDescription": "Native SwiftUI client for your personal Pedellus gateway over Tailscale.",
            "iconURL": f"{base_url}/icon.png",
            "tintColor": "#48683D",
            "appPermissions": {
                "entitlements": [],
                "privacy": privacy,
            },
            "versions": versions,
        }
    ],
    "news": [],
}

Path(os.environ["OUT_PATH"]).write_text(json.dumps(source, indent=2) + "\n", encoding="utf-8")
print(ipa_filename)
PY
)

KEEP_LIST=$(python3 - "$STAGE/source.json" <<'PY'
import json, sys
from urllib.parse import urlparse
data = json.load(open(sys.argv[1], encoding="utf-8"))
names = []
for app in data.get("apps", []):
    for v in app.get("versions", []):
        names.append(urlparse(v["downloadURL"]).path.lstrip("/"))
print("\n".join(names))
PY
)

ssh "$ALTSTORE_SSH_HOST" "mkdir -p '$ALTSTORE_REMOTE_DIR'"
# Upload binary assets before swapping source.json atomically.
scp -q "$IPA_PATH" "$ALTSTORE_SSH_HOST:$ALTSTORE_REMOTE_DIR/$PUBLISHED_IPA_NAME.tmp"
scp -q "$ICON_PATH" "$ALTSTORE_SSH_HOST:$ALTSTORE_REMOTE_DIR/icon.png.tmp"
scp -q "$STAGE/source.json" "$ALTSTORE_SSH_HOST:$ALTSTORE_REMOTE_DIR/source.json.tmp"

ssh "$ALTSTORE_SSH_HOST" "
  set -euo pipefail
  cd '$ALTSTORE_REMOTE_DIR'
  mv '$PUBLISHED_IPA_NAME.tmp' '$PUBLISHED_IPA_NAME'
  mv icon.png.tmp icon.png
  mv source.json.tmp source.json
"

# Prune older IPAs no longer referenced in source.json.
ssh "$ALTSTORE_SSH_HOST" "
  set -euo pipefail
  cd '$ALTSTORE_REMOTE_DIR'
  keep=\$(cat)
  for f in Pedellus-*.ipa; do
    [ -e \"\$f\" ] || continue
    if ! printf '%s\n' \"\$keep\" | grep -Fxq \"\$f\"; then
      rm -f \"\$f\"
    fi
  done
" <<< "$KEEP_LIST"

echo "Published $PUBLISHED_IPA_NAME"
echo "Source URL: $ALTSTORE_BASE_URL/source.json"
