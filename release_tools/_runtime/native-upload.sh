#!/usr/bin/env bash
# Shared Xcode upload. App-specific build/smoke commands remain in apple/app.json.
set -euo pipefail
set +x
TOOLS="$(cd "$(dirname "$0")" && pwd)"
CONFIG="${APPLE_CONFIG:-apple/app.json}"
: "${APPLE_TEAM_ID:?}" "${ASC_KEY_ID:?}" "${ASC_ISSUER_ID:?}" "${ASC_PRIVATE_KEY:?}"
: "${BUILD_NUMBER:?}" "${SOURCE_SHA:?}" "${CHANNEL:?}"
python3 "$TOOLS/release.py" preflight --config "$CONFIG"
# Parse reviewed repository configuration using shell-safe quoting.
_values="$(python3 - "$CONFIG" "$TOOLS" <<'PY'
import json,os,shlex,sys
from pathlib import Path
sys.path.insert(0,sys.argv[2])
from apple_tools import testflight_marketing_version
c=json.load(open(sys.argv[1]))
for key,field in [('PROJECT','project'),('SCHEME','scheme'),('PLATFORM','platform'),('INFO_PLIST','infoPlist')]:
 print(key+'='+shlex.quote(c[field]))
project = Path(c['project'])/'project.pbxproj'
print('MARKETING_VERSION='+shlex.quote(testflight_marketing_version(project.read_text(),os.environ['BUILD_NUMBER'])))
PY
)"
eval "$_values"
unset _values
export MARKETING_VERSION
actual="$(git rev-parse HEAD)"
[ "$actual" = "$SOURCE_SHA" ] || { echo 'Checkout differs from selected source' >&2; exit 1; }
python3 - "$CONFIG" <<'PY'
import json,subprocess,sys
for command in json.load(open(sys.argv[1]))['prepareCommands']:
 subprocess.run(command,check=True)
PY
WORK="$PWD/build/apple-upload"
ARCHIVE="$WORK/App.xcarchive"
mkdir -p "$WORK"
KEY="$WORK/AuthKey.p8"
trap 'rm -f "$KEY"' EXIT
(umask 077; printf '%s\n' "$ASC_PRIVATE_KEY" > "$KEY")
export EXPORT_PLIST="$WORK/ExportOptions.plist"
export APPLE_SOURCE_PLIST="$INFO_PLIST" APPLE_UPLOAD_PLIST="$WORK/Info.plist"
python3 - <<'PY'
import os,plistlib
with open(os.environ['APPLE_SOURCE_PLIST'],'rb') as f: info=plistlib.load(f)
info['CFBundleVersion']=os.environ['BUILD_NUMBER']
info['CFBundleShortVersionString']=os.environ['MARKETING_VERSION']
with open(os.environ['APPLE_UPLOAD_PLIST'],'wb') as f: plistlib.dump(info,f)
options=dict(method='app-store-connect',destination='upload',signingStyle='automatic',teamID=os.environ['APPLE_TEAM_ID'],manageAppVersionAndBuildNumber=False,uploadSymbols=True,testFlightInternalTestingOnly=os.environ['CHANNEL']=='Alpha')
with open(os.environ['EXPORT_PLIST'],'wb') as f:plistlib.dump(options,f)
PY
if [ "$PLATFORM" = macOS ]; then
  # Reuse each app's sandboxed archive shape; Xcode signs for upload at export.
  xcodebuild archive -project "$PROJECT" -scheme "$SCHEME" -configuration Release \
    -destination 'generic/platform=macOS' -archivePath "$ARCHIVE" -derivedDataPath "$WORK/DerivedData" \
    DEVELOPMENT_TEAM="$APPLE_TEAM_ID" CODE_SIGN_STYLE=Automatic CODE_SIGN_IDENTITY=- \
    AD_HOC_CODE_SIGNING_ALLOWED=YES PROVISIONING_PROFILE_REQUIRED=NO \
    INFOPLIST_FILE="$APPLE_UPLOAD_PLIST" CURRENT_PROJECT_VERSION="$BUILD_NUMBER" MARKETING_VERSION="$MARKETING_VERSION" ARCHS='arm64 x86_64' ONLY_ACTIVE_ARCH=NO
  "$ARCHIVE/Products/Applications/$SCHEME.app/Contents/MacOS/$SCHEME" --self-check
  chmod -R a+rX "$ARCHIVE/Products/Applications/$SCHEME.app"
else
  xcodebuild archive -project "$PROJECT" -scheme "$SCHEME" -configuration Release \
    -destination 'generic/platform=iOS' -archivePath "$ARCHIVE" -derivedDataPath "$WORK/DerivedData" \
    -allowProvisioningUpdates -authenticationKeyPath "$KEY" -authenticationKeyID "$ASC_KEY_ID" \
    -authenticationKeyIssuerID "$ASC_ISSUER_ID" DEVELOPMENT_TEAM="$APPLE_TEAM_ID" \
    CODE_SIGN_STYLE=Automatic CURRENT_PROJECT_VERSION="$BUILD_NUMBER" MARKETING_VERSION="$MARKETING_VERSION"
fi
APPLE_CONFIG="$CONFIG" APPLE_ARCHIVE="$ARCHIVE" bash "$TOOLS/archive-contract.sh"
python3 "$TOOLS/release.py" guard --config "$CONFIG"
xcodebuild -exportArchive -archivePath "$ARCHIVE" -exportOptionsPlist "$EXPORT_PLIST" \
  -exportPath "$WORK/export" -allowProvisioningUpdates -authenticationKeyPath "$KEY" \
  -authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$ASC_ISSUER_ID"
python3 "$TOOLS/release.py" distribute --config "$CONFIG"
