#!/usr/bin/env bash
# Package the iPhone build for local re-signing with AltStore Classic.
set -euo pipefail
cd "$(dirname "$0")/.."
xcodegen generate --spec project.yml --project .
build=(xcodebuild -jobs 2 -project Pedellus.xcodeproj -scheme Pedellus
       -configuration Release -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO)
"${build[@]}" build
products=$("${build[@]}" -showBuildSettings |
  awk '/Build settings for action build and target Pedellus:/{app=1; next}
       app == 1 && / TARGET_BUILD_DIR = /{sub(/^.* TARGET_BUILD_DIR = /,""); print; app=0}' )
app="$products/Pedellus.app"
[[ -x "$app/Pedellus" && "$(plutil -extract DTPlatformName raw "$app/Info.plist")" == iphoneos ]]
mkdir -p build
stage=$(mktemp -d build/package.XXXXXXXX)
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/Payload"
ditto "$app" "$stage/Payload/Pedellus.app"
(cd "$stage" && ditto -c -k --norsrc --keepParent Payload Pedellus.ipa)
unzip -tq "$stage/Pedellus.ipa"
mv "$stage/Pedellus.ipa" build/Pedellus.ipa
echo 'Unsigned iPhone package ready at ios/build/Pedellus.ipa'
