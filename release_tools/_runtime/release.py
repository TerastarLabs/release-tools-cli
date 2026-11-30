#!/usr/bin/env python3
"""Shared channel selection, Apple preflight and distribution; no merge operations."""
import argparse
import json
import os
from pathlib import Path
import shlex
import time
import urllib.error
from apple_tools import API, APPLE, GITHUB, token


from deployment import shared_candidate as candidate


def guard(gh, config):
    selected = tuple(os.environ[k] for k in ['CHANNEL', 'SOURCE_SHA', 'PR_NUMBER'])
    if selected[0] not in ['Alpha', 'Beta'] or candidate(gh, config, os.environ) != selected:
        raise ValueError('Release candidate changed; refusing distribution')


def app_id(apple, config):
    if os.environ.get('APPLE_TEAM_ID') != config['teamId']:
        raise ValueError('Apple signing team differs from configuration')
    apps = apple.all('apps?filter[bundleId]=' + config['bundleId'])
    if len(apps) != 1:
        raise ValueError('Expected exactly one existing Apple app record for ' + config['bundleId'])
    identifier = apps[0]['id']
    if config.get('appStoreConnectAppId') and str(config['appStoreConnectAppId']) != identifier:
        raise ValueError('Configured Apple app ID differs from live identity')
    return identifier


def groups(apple, app, config, external=False):
    name = config['externalGroup'] if external else os.environ['CHANNEL']
    found = [g for g in apple.all(f'apps/{app}/betaGroups') if g['attributes']['name'] == name]
    if len(found) != 1:
        raise ValueError('Expected exactly one tester group named ' + name)
    a = found[0]['attributes']
    if bool(a['isInternalGroup']) == external or (not external and a.get('hasAccessToAllBuilds')):
        raise ValueError('Wrong tester group type or automatic distribution enabled')
    return found[0]['id']


def external():
    return os.environ.get('CI_PIPELINE_EVENT') == 'release' and os.environ['CHANNEL'] == 'Beta'


def inspect(apple, config):
    app = app_id(apple, config)
    return {'appId': app, 'bundleId': config['bundleId'],
            'groups': [{'name': g['attributes']['name'],
                        'internal': g['attributes']['isInternalGroup'],
                        'automatic': g['attributes'].get('hasAccessToAllBuilds', False)}
                       for g in apple.all(f'apps/{app}/betaGroups')]}


def preflight(apple, gh, config):
    guard(gh, config)
    app = app_id(apple, config)
    group = groups(apple, app, config)
    if external():
        groups(apple, app, config, True)
    return app, group


def distribute(apple, gh, config):
    app, group = preflight(apple, gh, config)
    number = os.environ['BUILD_NUMBER']; build = None
    for _ in range(80):
        builds = apple.all(f'builds?filter[app]={app}&filter[version]={number}')
        if len(builds) > 1:
            raise ValueError('Build number is ambiguous')
        if builds:
            b = builds[0]
            state = b['attributes']['processingState']
            if state in ('FAILED', 'INVALID'):
                raise ValueError('Apple rejected uploaded build')
            if state == 'VALID':
                build = b; break
        time.sleep(15)
    if not build:
        raise TimeoutError('Apple processing timed out; use distribute-only, never reupload')
    identifier = build['id']
    for _ in range(80):
        state = apple.request('GET', f'builds/{identifier}/buildBetaDetail')['data']['attributes']['internalBuildState']
        if state in ('READY_FOR_BETA_TESTING', 'IN_BETA_TESTING'):
            break
        # Encryption declarations are app-specific; never invent a compliance answer.
        if state == 'MISSING_EXPORT_COMPLIANCE':
            raise ValueError('Apple requires export compliance; resolve on the app before distribution')
        time.sleep(15)
    else:
        raise TimeoutError('Beta readiness timed out; rerun distribute-only')
    sha = os.environ['SOURCE_SHA']; pr = os.environ.get('PR_NUMBER', '')
    import re
    notes = [f'{os.environ["CHANNEL"]} · {"PR #" + pr if pr else "main"} · {sha}']
    prefix = 'repos/' + config['repository'] + '/'
    if pr:
        pull = gh.request('GET', prefix + 'pulls/' + pr)
    else:
        pulls = gh.request('GET', prefix + 'commits/' + sha + '/pulls')
        pull = next((p for p in pulls if p.get('merged_at') and p['base']['ref'] == 'main'), None)
    requested = ''
    if pull:
        notes.append(pull['title'])
        section = re.search(r'^## (?:What to test|Please test)[ \t]*\r?\n(.*?)(?=^##? |\Z)', pull.get('body') or '', re.I | re.M | re.S)
        if section:
            requested = re.sub(r'<!--.*?-->', '', section.group(1), flags=re.S).strip()
    notes.append(requested or config['testingNotes'])
    payload = {'whatsNew': '\n\n'.join(notes)[:4000]}
    localizations = apple.all(f'builds/{identifier}/betaBuildLocalizations')
    en = next((l for l in localizations if l['attributes']['locale'] == 'en-US'), None)
    if en:
        apple.request('PATCH', 'betaBuildLocalizations/' + en['id'], {'data': {'type': 'betaBuildLocalizations', 'id': en['id'], 'attributes': payload}})
    else:
        apple.request('POST', 'betaBuildLocalizations', {'data': {'type': 'betaBuildLocalizations', 'attributes': dict(payload, locale='en-US'), 'relationships': {'build': {'data': {'type': 'builds', 'id': identifier}}}}})
    for _ in range(20):
        guard(gh, config)
        # A previous successful assignment makes retries no-ops.
        if any(b['id'] == identifier for b in apple.all(f'betaGroups/{group}/builds')):
            break
        try:
            apple.request('POST', f'betaGroups/{group}/relationships/builds', {'data': [{'type': 'builds', 'id': identifier}]})
        except urllib.error.HTTPError as e:
            if e.code not in (404, 409):
                raise
        time.sleep(15)
    else:
        raise TimeoutError('Group assignment timed out; rerun distribute-only')
    if external():
        guard(gh, config)
        ext = groups(apple, app, config, True)
        if not any(b['id'] == identifier for b in apple.all(f'betaGroups/{ext}/builds')):
            apple.request('POST', f'betaGroups/{ext}/relationships/builds', {'data': [{'type': 'builds', 'id': identifier}]})
        try:
            reviews = apple.request('GET', f'builds/{identifier}/betaAppReviewSubmission').get('data')
        except urllib.error.HTTPError as e:
            if e.code != 404:
                raise
            reviews = None
        if not reviews:
            apple.request('POST', 'betaAppReviewSubmissions', {'data': {'type': 'betaAppReviewSubmissions', 'relationships': {'build': {'data': {'type': 'builds', 'id': identifier}}}}})
    print(json.dumps({'appId': app, 'buildId': identifier, 'buildNumber': number, 'channel': os.environ['CHANNEL'], 'source': sha, 'assigned': True}))


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('command', choices=['route', 'guard', 'preflight', 'distribute', 'inspect'])
    p.add_argument('--config', default='apple/app.json'); args = p.parse_args()
    config = json.loads(Path(args.config).read_text())
    gh = API(GITHUB, lambda: os.environ['GH_TOKEN'])
    if args.command == 'route':
        choice = candidate(gh, config, os.environ)
        Path('.testflight-route').write_text(''.join('export ' + k + '=' + shlex.quote(v) + '\n' for k, v in zip(['CHANNEL','SOURCE_SHA','PR_NUMBER'], choice)))
    elif args.command == 'guard':
        guard(gh, config)
    elif args.command == 'inspect':
        print(json.dumps(inspect(API(APPLE, token), config), sort_keys=True))
    elif args.command == 'preflight':
        preflight(API(APPLE, token), gh, config)
    else:
        manifest_path = Path.home() / 'crow-artifacts/apple' / config['repository'].split('/')[1] / os.environ['BUILD_NUMBER'] / 'manifest.json'
        manifest = json.loads(manifest_path.read_text())
        if manifest['commit'] != os.environ['SOURCE_SHA'] or str(manifest['buildNumber']) != os.environ['BUILD_NUMBER']:
            raise ValueError('Retained build manifest differs; refusing to relabel an older build')
        distribute(API(APPLE, token), gh, config)


if __name__ == '__main__':
    main()
