#!/usr/bin/env bash
# Crow entry points shared by every app. Repository YAML owns event/secret bindings.
set -euo pipefail
set +x
TOOLS="$(cd "$(dirname "$0")" && pwd)"
. "$TOOLS/load-secrets.sh"
case "$1" in
  upload|recover)
    operation="$1"
    python3 "$TOOLS/release.py" route
    . ./.testflight-route
    if [ -z "$CHANNEL" ]; then
      [ "$operation" = upload ] && exit 0
      echo 'No current release candidate' >&2; exit 1
    fi
    if [ "$operation" = upload ]; then
      git fetch --quiet origin "$SOURCE_SHA"
      git checkout --quiet --detach "$SOURCE_SHA"
      export BUILD_NUMBER=$((CI_PIPELINE_NUMBER + 100))
      bash "$TOOLS/native-upload.sh"
    else
      export BUILD_NUMBER="${DISTRIBUTE_BUILD:?}"
      python3 "$TOOLS/release.py" distribute
    fi
    ;;
  native-validate) bash "$TOOLS/native-validate.sh" ;;
  inspect) python3 "$TOOLS/release.py" inspect ;;
  *) echo 'Expected upload, recover, native-validate or inspect' >&2; exit 2 ;;
esac
