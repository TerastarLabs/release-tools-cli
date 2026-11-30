#!/usr/bin/env bash
# Call after archive verification and BEFORE export/distribution.
set -euo pipefail
: "${SOURCE_SHA:?}" "${BUILD_NUMBER:?}"
APPLE_CONFIG="${APPLE_CONFIG:-apple/app.json}"
APPLE_ARCHIVE="${APPLE_ARCHIVE:?}"
APPLE_TOOLS_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
_name="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["repository"].split("/")[1])' "$APPLE_CONFIG")"
_dest="${APPLE_DIAGNOSTICS_ROOT:-$HOME/crow-artifacts/apple}/$_name/$BUILD_NUMBER"
# Prune only numeric build directories older than 120 days in this app's store.
export APPLE_ARCHIVE_ROOT="$(dirname "$_dest")" APPLE_ARCHIVE_SOURCE="$APPLE_ARCHIVE"
python3 - <<'RETENTION'
import os,pathlib,shutil,time
root=pathlib.Path(os.environ['APPLE_ARCHIVE_ROOT']);root.mkdir(parents=True,exist_ok=True)
for p in root.iterdir():
 if p.name.isdigit() and p.is_dir() and not p.is_symlink() and p.stat().st_mtime < time.time()-120*86400:shutil.rmtree(p)
source=pathlib.Path(os.environ['APPLE_ARCHIVE_SOURCE'])
size=sum(p.stat().st_size for p in source.rglob('*') if p.is_file())
if shutil.disk_usage(root).free < size*2 + 1024**3:raise SystemExit('Insufficient space to retain diagnosable build; upload stopped')
RETENTION
mkdir -p "$_dest"
python3 "$APPLE_TOOLS_ROOT/apple_tools.py" verify-build --config "$APPLE_CONFIG" --archive "$APPLE_ARCHIVE" --sha "$SOURCE_SHA" --output "$_dest/manifest.json"
# Preserve the exact executable + dSYMs for symbolication. No signing keys copied.
ditto -c -k --sequesterRsrc --keepParent "$APPLE_ARCHIVE" "$_dest/archive.xcarchive.zip"
echo "Build manifest and UUID-matched archive retained at $_dest"
