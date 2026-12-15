#!/usr/bin/env bash
# Copy to tools/release/install.sh in each consumer. A checked-in checksum pins a rollback.
set -euo pipefail
unset BWS_ACCESS_TOKEN
cd "$(dirname "$0")"
base=https://github.com/TerastarLabs/release-tools-cli/releases
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
download() { curl -fsSL --proto '=https' --retry 3 --max-time 90 "$1" -o "$2"; }

if [[ -f release-tools.sha256 ]]; then
    checksum=$(cat release-tools.sha256)
else
    download "$base/latest/download/release-tools.sha256" "$work/checksum"
    checksum=$(cat "$work/checksum")
fi
pattern='^([a-f0-9]{64})  (release-tools-([0-9]+\.[0-9]+\.[0-9]+)\.tgz)$'
[[ $checksum =~ $pattern ]] || { echo "Invalid release-tools checksum" >&2; exit 1; }
asset=${BASH_REMATCH[2]}
version=${BASH_REMATCH[3]}
download "$base/download/v$version/$asset" "$work/$asset"
(cd "$work" && printf '%s\n' "$checksum" | shasum -a 256 -c -)
npm install --prefix . --offline --ignore-scripts --no-save --no-package-lock --no-audit --no-fund "$work/$asset"
installed=$(node_modules/.bin/release-tools --version)
[[ $installed == "release-tools $version" ]] || { echo "Unexpected CLI version" >&2; exit 1; }
echo "$installed"
