#!/usr/bin/env bash
set -euo pipefail
npm ci --no-audit --no-fund
npm run build:android
npx cap sync android
(cd android && ./gradlew assembleDebug --no-daemon)
# Exercise release signing without giving PR checks the persistent upload key.
keydir="$(mktemp -d)"
trap 'rm -rf "$keydir"' EXIT
export ANDROID_KEYSTORE_PATH="$keydir/check.p12"
export ANDROID_KEYSTORE_PASSWORD=android ANDROID_KEY_PASSWORD=android ANDROID_KEY_ALIAS=android VERSION_CODE=1
keytool -genkeypair -keystore "$ANDROID_KEYSTORE_PATH" -storepass android -keypass android -alias android -dname CN=CI -keyalg RSA -validity 2
(cd android && ./gradlew bundleRelease --no-daemon)
jarsigner -verify android/app/build/outputs/bundle/release/app-release.aab > "$keydir/signature.txt"
grep -q 'jar verified' "$keydir/signature.txt"
