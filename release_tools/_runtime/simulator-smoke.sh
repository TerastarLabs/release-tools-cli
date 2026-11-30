#!/usr/bin/env bash
# New iOS apps get an isolated simulator; never uninstall another job's app.
set -euo pipefail
CONFIG="${APPLE_CONFIG:-apple/app.json}"
WORK="$PWD/build/apple-smoke"
mkdir -p "$WORK"
xcrun simctl list runtimes -j > "$WORK/runtimes.json"
xcrun simctl list devices available -j > "$WORK/devices.json"
_values="$(python3 - "$CONFIG" "$WORK" <<'PY'
import json,pathlib,shlex,sys
c=json.load(open(sys.argv[1]));p=pathlib.Path(sys.argv[2])
r=[r for r in json.loads((p/'runtimes.json').read_text())['runtimes'] if r.get('isAvailable') and '.iOS-' in r['identifier']]
runtimes={item['identifier']:item for item in r}
pairs=[(runtime,d['deviceTypeIdentifier']) for runtime,devices in json.loads((p/'devices.json').read_text())['devices'].items() if runtime in runtimes for d in devices if d.get('isAvailable') and 'iPhone' in d.get('deviceTypeIdentifier','')]
if not pairs:raise SystemExit('No installed compatible iPhone simulator; create one with Xcode first')
runtime,device_type=sorted(pairs,key=lambda pair:tuple(int(x) for x in runtimes[pair[0]]['version'].split('.')))[-1]
for k,v in dict(RUNTIME=runtime,TYPE=device_type,PROJECT=c['project'],SCHEME=c['scheme'],BUNDLE=c['bundleId']).items():print(k+'='+shlex.quote(v))
PY
)"
eval "$_values"
UDID="$(xcrun simctl create "apple-smoke-$$" "$TYPE" "$RUNTIME")"
cleanup() { xcrun simctl shutdown "$UDID" >/dev/null 2>&1 || true; xcrun simctl delete "$UDID" >/dev/null 2>&1 || true; }
trap cleanup EXIT
xcrun simctl boot "$UDID"
xcrun simctl bootstatus "$UDID" -b
xcodebuild build -project "$PROJECT" -scheme "$SCHEME" -configuration Debug -destination "id=$UDID" -derivedDataPath "$WORK/DerivedData" CODE_SIGNING_ALLOWED=NO
xcrun simctl install "$UDID" "$WORK/DerivedData/Build/Products/Debug-iphonesimulator/$SCHEME.app"
xcrun simctl launch "$UDID" "$BUNDLE"
xcrun simctl io "$UDID" screenshot --display=1 "$WORK/launch.png"
# This is a launch smoke check, not a gameplay/visual acceptance claim.
