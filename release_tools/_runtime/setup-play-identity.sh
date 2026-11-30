#!/usr/bin/env bash
# Run as the owner in authenticated Cloud Shell. No billing account is attached.
# Import the resulting file into Bitwarden as PLAY_PUBLISHER_JSON, then remove it.
set -euo pipefail
set +x
project="${1:?Usage: bash setup-play-identity.sh <existing-project-id> <output-json>}"
destination="${2:?Specify the protected output credential file}"
[[ "$project" =~ ^[a-z][a-z0-9-]+[a-z0-9]$ ]] || exit 2
[ ! -e "$destination" ] || { echo 'Credential output already exists' >&2; exit 1; }
umask 077
account="play-publisher@$project.iam.gserviceaccount.com"
gcloud services enable androidpublisher.googleapis.com --project="$project" --quiet
if ! gcloud iam service-accounts describe "$account" --project="$project" >/dev/null 2>&1; then
    gcloud iam service-accounts create play-publisher --project="$project" --display-name='Terastar Play testing releases' --quiet
fi
gcloud iam service-accounts keys create "$destination" --iam-account="$account" --project="$project" --quiet
chmod 600 "$destination"
echo 'Import the credential into Bitwarden without displaying it. Play Console testing access is configured separately.'
