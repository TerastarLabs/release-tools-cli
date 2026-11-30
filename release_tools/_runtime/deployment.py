"""Live Alpha/Beta selection and GitHub deployment creation. No build/upload logic."""
import argparse
import json
import os
from pathlib import Path
import shlex
import urllib.parse
import urllib.request

EMPTY = ('', '', '')


def select(get, env):
    repo = env['CI_REPO']
    prefix = f'repos/{repo}/'
    prs, page = [], 1
    while True:
        batch = get(prefix + f'pulls?state=open&per_page=100&page={page}')
        prs.extend(batch)
        if len(batch) < 100:
            break
        page += 1
    # Every active Alpha PR blocks Beta, including drafts and forks.
    alpha = [p for p in prs if any(label['name'] == 'alpha' for label in p['labels'])]
    event, sha = env.get('CI_PIPELINE_EVENT', ''), env['CI_COMMIT_SHA']
    target = env.get('CI_PIPELINE_DEPLOY_TARGET', '')
    if event == 'deployment' and target not in ('alpha', 'beta'):
        return EMPTY
    beta = (event == 'deployment' and target == 'beta') or (
        event in ('push', 'manual') and env.get('CI_COMMIT_BRANCH') == 'main')
    if beta:
        head = get(prefix + 'git/ref/heads/main')['object']['sha']
        return ('Beta', sha, '') if not alpha and sha == head else EMPTY
    if event in ('pull_request', 'pull_request_edited', 'manual') or (event == 'deployment' and target == 'alpha'):
        for pr in alpha:
            head = pr['head']
            matches = (event == 'deployment' or str(pr['number']) == env.get('CI_COMMIT_PULL_REQUEST') or
                       (event == 'manual' and head['ref'] == env.get('CI_COMMIT_BRANCH')))
            if matches and head['sha'] == sha and (head.get('repo') or {}).get('full_name') == repo:
                return 'Alpha', sha, str(pr['number'])
    return EMPTY


def shared_candidate(gh, config, env):
    if config['repository'] != env['CI_REPO']:
        raise ValueError('Release repository differs from CI repository')
    return select(lambda path: gh.request('GET', path), env)


def request(method, path, body=None):
    req = urllib.request.Request('https://api.github.com/' + path, method=method,
        data=None if body is None else json.dumps(body).encode(), headers={
            'Authorization': 'Bearer ' + os.environ['GH_TOKEN'],
            'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=60) as response:
        return json.load(response)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['alpha', 'beta', 'route', 'guard'])
    args = parser.parse_args()
    selected = select(lambda path: request('GET', path), os.environ)
    if args.command == 'guard':
        if not selected[0] or selected != tuple(os.environ[k] for k in ('CHANNEL', 'SOURCE_SHA', 'PR_NUMBER')):
            raise RuntimeError('Release candidate changed; refusing distribution')
    elif args.command == 'route':
        if not selected[0]:
            raise RuntimeError('No current deployment candidate')
        Path('.testflight-route').write_text(''.join('export ' + k + '=' + shlex.quote(v) + '\n'
            for k, v in zip(('CHANNEL', 'SOURCE_SHA', 'PR_NUMBER'), selected)))
    else:
        channel, sha, pr = selected
        if channel.lower() != args.command:
            print('No eligible ' + args.command + ' deployment')
            return
        repo = os.environ['CI_REPO']
        # A SHA, not a branch, prevents GitHub auto-merging main into a PR.
        deployment = request('POST', f'repos/{repo}/deployments', {
            'ref': sha, 'environment': args.command, 'auto_merge': False,
            'required_contexts': [], 'production_environment': False,
            'description': f'{channel} from ' + (f'PR #{pr}' if pr else 'main'),
            'payload': {'pr_number': pr, 'source_pipeline': os.environ.get('CI_PIPELINE_NUMBER', '')}})
        if deployment.get('sha') != sha or 'id' not in deployment:
            raise RuntimeError('GitHub did not create the requested deployment')
        print(f'Created {channel} deployment {deployment["id"]} for {sha}')


if __name__ == '__main__':
    main()
