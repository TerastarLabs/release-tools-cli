#!/usr/bin/env bash
# Build a tester APK; keep the signing identity stable across CI containers.
set -euo pipefail
set +x
TOOLS="$(cd "$(dirname "$0")" && pwd)"
. "$TOOLS/github-token.sh"
python3 "$TOOLS/deployment.py" route
. ./.testflight-route
: "${FIREBASE_APP_ID:?Missing Crow secret firebase_app_id}"
: "${FIREBASE_SERVICE_ACCOUNT:?Missing Crow secret firebase_service_account}"
: "${ANDROID_DEBUG_KEYSTORE_BASE64:?Missing persistent tester keystore}"
private_dir="$(mktemp -d)"
trap 'rm -rf "$private_dir"' EXIT
export GOOGLE_APPLICATION_CREDENTIALS="$private_dir/firebase.json"
export ANDROID_DEBUG_KEYSTORE="$private_dir/debug.keystore"
umask 077
printf '%s' "$FIREBASE_SERVICE_ACCOUNT" > "$GOOGLE_APPLICATION_CREDENTIALS"
printf '%s' "$ANDROID_DEBUG_KEYSTORE_BASE64" | base64 --decode > "$ANDROID_DEBUG_KEYSTORE"
unset FIREBASE_SERVICE_ACCOUNT ANDROID_DEBUG_KEYSTORE_BASE64
npm ci --no-audit --no-fund
npm run build
if [ ! -f android/app/build.gradle ]; then
  echo 'The committed Android shell is required for Firebase distribution.' >&2
  exit 1
fi
npx --no-install cap sync android
# Only affects this disposable CI checkout, never the store signing configuration.
cat >> android/app/build.gradle <<'GRADLE'
android.defaultConfig.versionCode = Integer.parseInt(System.getenv('CI_PIPELINE_NUMBER')) + 1000
android.signingConfigs.debug.storeFile = file(System.getenv('ANDROID_DEBUG_KEYSTORE'))
android.signingConfigs.debug.storePassword = 'android'
android.signingConfigs.debug.keyAlias = 'androiddebugkey'
android.signingConfigs.debug.keyPassword = 'android'
GRADLE
(cd android && ./gradlew assembleDebug --no-daemon)
python3 "$TOOLS/deployment.py" guard
case "$CHANNEL" in
  Alpha) group=alpha ;;
  Beta) group=beta ;;
  *) echo 'Unknown deployment channel' >&2; exit 1 ;;
esac
npx --yes firebase-tools@15.37.0 appdistribution:distribute \
  android/app/build/outputs/apk/debug/app-debug.apk \
  --app "$FIREBASE_APP_ID" --groups "$group" \
  --release-notes "$CHANNEL · $SOURCE_SHA${PR_NUMBER:+ · PR #$PR_NUMBER}" --non-interactive
