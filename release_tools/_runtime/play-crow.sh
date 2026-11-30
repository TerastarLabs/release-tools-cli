#!/usr/bin/env bash
# Android uses its own Crow workflow and the same live candidate as TestFlight.
set -euo pipefail
set +x
TOOLS="$(cd "$(dirname "$0")" && pwd)"
python3 "$TOOLS/play_release.py" route
. ./.play-route
if [ -z "$CHANNEL" ]; then
    echo 'No current Play release candidate'
    exit 0
fi
git checkout --quiet --detach "$SOURCE_SHA"
export VERSION_CODE=$((CI_PIPELINE_NUMBER + 1000))
npm ci --no-audit --no-fund
if node -e "process.exit(Object.hasOwn(require('./package.json').scripts, 'test:model') ? 0 : 1)"; then
    npm run test:model -- --testTimeout=180000 --maxWorkers=1
else
    npm test -- --testTimeout=180000 --maxWorkers=1
fi
npm run build:android
npx cap sync android
private_dir="$(mktemp -d)"
trap 'rm -rf "$private_dir"' EXIT
export ANDROID_KEYSTORE_PATH="$private_dir/upload.p12"
export GOOGLE_APPLICATION_CREDENTIALS="$private_dir/publisher.json"
python3 "$TOOLS/play-secrets.py"
unset BWS_ACCESS_TOKEN
export ANDROID_KEY_ALIAS=upload
export ANDROID_KEYSTORE_PASSWORD="$(cat "$private_dir/password")"
export ANDROID_KEY_PASSWORD="$ANDROID_KEYSTORE_PASSWORD"
rm "$private_dir/password"
(cd android && ./gradlew bundleRelease --no-daemon)
jarsigner -verify android/app/build/outputs/bundle/release/app-release.aab > "$private_dir/signature.txt"
grep -q 'jar verified' "$private_dir/signature.txt"
python3 "$TOOLS/play_release.py" upload
