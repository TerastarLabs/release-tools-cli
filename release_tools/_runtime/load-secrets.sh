#!/usr/bin/env bash
# Source from a trusted Crow workflow. Never enable tracing around this file.
set +x
export PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"
: "${BWS_ACCESS_TOKEN:?Crow bws_access_token is required}"
_apple_exports="$(bws secret list --output json | python3 -c '
import json,os,re,shlex,sys
required={"ASC_KEY_ID","ASC_ISSUER_ID","ASC_PRIVATE_KEY"}
owner=os.environ.get("CI_REPO_OWNER") or os.environ.get("CI_REPO", "").split("/")[0]
owner_key="GH_TOKEN_"+re.sub("[^A-Z0-9_]", "_", owner.upper())
wanted=required|{owner_key,"GH_TOKEN","APPLE_TEAM_ID"}
found={}
for item in json.load(sys.stdin):
 if item["key"] in wanted:
  if item["key"] in found: raise SystemExit("Duplicate secret name")
  found[item["key"]]=item["value"]
if required-found.keys(): raise SystemExit("Required Apple API secret missing")
found["GH_TOKEN"]=found.get(owner_key) or found.get("GH_TOKEN","")
if not found["GH_TOKEN"]: raise SystemExit("GitHub credential missing")
for k,v in found.items(): print("export "+k+"="+shlex.quote(v))
')" || return 1
eval "$_apple_exports"
unset _apple_exports BWS_ACCESS_TOKEN
