#!/usr/bin/env bash
# Exercise the shared preparation/archive/UUID contract without signing or upload.
set -euo pipefail
TOOLS="$(cd "$(dirname "$0")" && pwd)"
CONFIG="${APPLE_CONFIG:-apple/app.json}"
export SOURCE_SHA="${SOURCE_SHA:-${CI_COMMIT_SHA:?}}"
export BUILD_NUMBER="${BUILD_NUMBER:-$(( ${CI_PIPELINE_NUMBER:-0} + 100 ))}"
python3 - "$CONFIG" <<'PY'
import json,subprocess,sys
for cmd in json.load(open(sys.argv[1]))['prepareCommands']:subprocess.run(cmd,check=True)
PY
_values="$(python3 - "$CONFIG" <<'PY'
import json,shlex,sys
c=json.load(open(sys.argv[1]))
for k,f in [('PROJECT','project'),('SCHEME','scheme'),('PLATFORM','platform'),('PLIST','infoPlist')]:print(k+'='+shlex.quote(c[f]))
PY
)"
eval "$_values"
WORK="$PWD/build/apple-validate"
mkdir -p "$WORK"
export APPLE_SOURCE_PLIST="$PLIST" APPLE_VALIDATE_PLIST="$WORK/Info.plist"
python3 - <<'PY'
import os,plistlib
with open(os.environ['APPLE_SOURCE_PLIST'],'rb') as f:info=plistlib.load(f)
info['CFBundleVersion']=os.environ['BUILD_NUMBER']
with open(os.environ['APPLE_VALIDATE_PLIST'],'wb') as f:plistlib.dump(info,f)
PY
if [ "$PLATFORM" = macOS ]; then
  xcodebuild archive -project "$PROJECT" -scheme "$SCHEME" -configuration Release -destination generic/platform=macOS \
    -archivePath "$WORK/App.xcarchive" -derivedDataPath "$WORK/DerivedData" INFOPLIST_FILE="$APPLE_VALIDATE_PLIST" \
    CODE_SIGN_IDENTITY=- AD_HOC_CODE_SIGNING_ALLOWED=YES PROVISIONING_PROFILE_REQUIRED=NO \
    CURRENT_PROJECT_VERSION="$BUILD_NUMBER" ARCHS='arm64 x86_64' ONLY_ACTIVE_ARCH=NO
  "$WORK/App.xcarchive/Products/Applications/$SCHEME.app/Contents/MacOS/$SCHEME" --self-check
else
  xcodebuild archive -project "$PROJECT" -scheme "$SCHEME" -configuration Release -destination generic/platform=iOS \
    -archivePath "$WORK/App.xcarchive" -derivedDataPath "$WORK/DerivedData" \
    CURRENT_PROJECT_VERSION="$BUILD_NUMBER" CODE_SIGNING_ALLOWED=NO
fi
python3 "$TOOLS/apple_tools.py" verify-build --config "$CONFIG" --archive "$WORK/App.xcarchive" --sha "$SOURCE_SHA" --output "$WORK/manifest.json"
