# Source with shell tracing disabled. Only the GitHub token is loaded here.
set +x
export PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"
if [ -z "${GH_TOKEN:-}" ]; then
  GH_TOKEN="$(bws secret list --output json | python3 -c '
import json,os,re,sys
secrets={x["key"]:x["value"] for x in json.load(sys.stdin)}
owner=os.environ.get("CI_REPO_OWNER") or os.environ.get("CI_REPO", "").split("/")[0]
key="GH_TOKEN_"+re.sub("[^A-Z0-9_]", "_", owner.upper())
print(secrets.get(key) or secrets["GH_TOKEN"])
')" || return 1
  export GH_TOKEN
fi
: "${GH_TOKEN:?Missing GitHub token}"
