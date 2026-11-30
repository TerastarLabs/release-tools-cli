#!/usr/bin/env python3
"""Google Play closed-track distribution, sharing Apple's exact source routing."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import zipfile
from urllib.parse import quote

from apple_tools import API, GITHUB
from release import candidate

BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3/'
UPLOAD = 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3/'


def selection(config, env):
    gh = API(GITHUB, lambda: env['GH_TOKEN'])
    return candidate(gh, config, env)


def check_config(config):
    if not re.fullmatch(r'[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+', config['package']):
        raise ValueError('Invalid Android package')
    if set(config['tracks']) != {'Alpha', 'Beta'}:
        raise ValueError('Configure exactly Alpha and Beta')
    # beta is Google's OPEN track; never use it to emulate a private Beta group.
    tracks = list(config['tracks'].values())
    if len(set(tracks)) != 2 or any(t.lower() in ('production', 'beta', 'internal', 'qa') for t in tracks):
        raise ValueError('Alpha and Beta require distinct closed tracks')


class PlayError(RuntimeError):
    def __init__(self, status, message, operation):
        self.status = status
        self.message = message
        super().__init__(f'Google Play {operation} returned HTTP {status}: {message}')


class Play:
    def __init__(self):
        import google.auth
        from google.auth.transport.requests import AuthorizedSession
        # Crow materializes the Publisher credential from Bitwarden temporarily.
        credentials, _ = google.auth.default(
            scopes=['https://www.googleapis.com/auth/androidpublisher'])
        self.session = AuthorizedSession(credentials)

    def request(self, method, path, body=None, bundle=None):
        url = (UPLOAD if bundle else BASE) + path
        if bundle:
            with open(bundle, 'rb') as data:
                r = self.session.request(method, url, data=data,
                    headers={'Content-Type': 'application/octet-stream'}, timeout=600)
        else:
            r = self.session.request(method, url, json=body, timeout=120)
        # Report the human-readable API error, excluding headers and raw bodies.
        if not r.ok:
            try:
                detail = r.json().get('error', {}).get('message', '')
            except ValueError:
                detail = ''
            raise PlayError(r.status_code, detail, f'{method} {path.split("?")[0]}')
        return r.json() if r.content else {}


def publish(play, config, channel, source, number, bundle, guard):
    check_config(config)
    if channel not in config['tracks'] or not re.fullmatch('[0-9a-f]{40}', source):
        raise ValueError('Invalid release selection')
    if not 0 < int(number) <= 2100000000:
        raise ValueError('Invalid version code')
    track = config['tracks'][channel]
    expected = sorted(set(config.get('googleGroups', {}).get(channel, [])))
    if not expected or any(not re.fullmatch(r'[^\s,@/]+@[^\s,@/]+\.[^\s,@/]+', x) for x in expected):
        raise ValueError('Configure approved Google Group addresses in play/app.json')
    digest = hashlib.sha256(Path(bundle).read_bytes()).hexdigest()
    root = 'applications/' + quote(config['package'], safe='') + '/edits'
    guard()
    edit = play.request('POST', root, {})['id']
    path = root + '/' + quote(edit, safe='')
    # Check existing track and audience before uploading. Membership is managed
    # in Google Groups/Console; uploads must never silently expand the audience.
    current = play.request('GET', path + '/tracks/' + quote(track, safe=''))
    if any(int(v) > int(number) for r in current.get('releases', []) for v in r.get('versionCodes', [])):
        raise ValueError('A newer release already exists on this track')
    actual = play.request('GET', path + '/testers/' + quote(track, safe=''))
    if sorted(actual.get('googleGroups', [])) != expected:
        raise ValueError('Play tester groups differ from approved configuration')
    existing = play.request('GET', path + '/bundles').get('bundles', [])
    prior = next((b for b in existing if str(b['versionCode']) == str(number)), None)
    if prior:
        if prior.get('sha256') != digest:
            raise ValueError('Version code already belongs to a different bundle; preserve original artifact')
        result = prior
    else:
        result = play.request('POST', path + '/bundles?uploadType=media', bundle=bundle)
    if str(result['versionCode']) != str(number) or result.get('sha256') != digest:
        raise ValueError('Google returned a different bundle identity')
    guard()
    payload = {'track': track, 'releases': [{'name': f'{channel} {source[:12]}',
        'versionCodes': [str(number)], 'status': 'completed',
        'releaseNotes': [{'language': 'en-US', 'text': f'{channel} · {source}'}]}]}
    play.request('PUT', path + '/tracks/' + quote(track, safe=''), payload)
    release_status = 'completed'
    try:
        play.request('POST', path + ':validate', {})
    except PlayError as error:
        if error.status != 400 or error.message != 'Only releases with status draft may be created on draft app.':
            raise
        # First submission requires a draft in Console. Later uploads complete normally.
        guard()
        payload = dict(payload, releases=[dict(payload['releases'][0], status='draft')])
        play.request('PUT', path + '/tracks/' + quote(track, safe=''), payload)
        play.request('POST', path + ':validate', {})
        release_status = 'draft'
    guard()
    # No automatic retry after an ambiguous commit: inspect Console and rerun
    # with the retained AAB; matching version/hash makes that safe.
    play.request('POST', path + ':commit', {})
    return {'package': config['package'], 'track': track, 'channel': channel,
            'source': source, 'versionCode': int(number), 'sha256': digest,
            'releaseStatus': release_status}


def inspect(play, config):
    """Check package, tracks and audiences in a temporary uncommitted edit."""
    check_config(config)
    root = 'applications/' + quote(config['package'], safe='') + '/edits'
    edit = play.request('POST', root, {})['id']
    path = root + '/' + quote(edit, safe='')
    found = {}
    try:
        for channel, track in config['tracks'].items():
            play.request('GET', path + '/tracks/' + quote(track, safe=''))
            audience = play.request('GET', path + '/testers/' + quote(track, safe=''))
            actual = sorted(audience.get('googleGroups', []))
            expected = sorted(set(config.get('googleGroups', {}).get(channel, [])))
            if not expected or actual != expected:
                raise ValueError('Unexpected ' + channel + ' tester groups')
            found[channel] = {'track': track, 'googleGroups': actual}
    finally:
        play.request('DELETE', path)
    return {'package': config['package'], 'tracks': found, 'published': False}


def verify_bundle(bundle, package):
    """Ensure the release contains this web build, not stale/dev web assets."""
    with zipfile.ZipFile(bundle) as archive:
        for file in Path('dist').rglob('*'):
            if file.is_file():
                name = 'base/assets/public/' + file.relative_to('dist').as_posix()
                if archive.read(name) != file.read_bytes():
                    raise ValueError('AAB web assets differ from selected build')
        config = json.loads(archive.read('base/assets/capacitor.config.json'))
        if config.get('appId') != package:
            raise ValueError('AAB Capacitor identity differs from Play package')
        if config.get('server', {}).get('url'):
            raise ValueError('Release points at a development server')
        if not Path('dist/index.html').is_file():
            raise ValueError('Missing built index.html')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['route', 'upload', 'inspect'])
    parser.add_argument('--config', default='play/app.json')
    parser.add_argument('--bundle', default='android/app/build/outputs/bundle/release/app-release.aab')
    args = parser.parse_args()
    config = json.loads(Path(args.config).read_text())
    check_config(config)
    if args.command == 'inspect':
        print(json.dumps(inspect(Play(), config)))
        return
    chosen = selection(config, os.environ)
    if args.command == 'route':
        with open('.play-route', 'w') as output:
            for k, v in zip(('CHANNEL', 'SOURCE_SHA', 'PR_NUMBER'), chosen):
                if '\n' in v or '\r' in v:
                    raise ValueError('Invalid routing output')
                output.write('export ' + k + '=' + shlex.quote(v) + '\n')
        return
    expected = (os.environ['CHANNEL'], os.environ['SOURCE_SHA'], os.environ.get('PR_NUMBER', ''))
    def guard():
        if selection(config, os.environ) != expected or not expected[0]:
            raise ValueError('Release candidate changed; refusing Play distribution')
    guard()
    import subprocess
    if subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip() != expected[1]:
        raise ValueError('Checkout differs from selected source')
    verify_bundle(args.bundle, config['package'])
    Path('play-manifest.json').write_text(json.dumps({
        'package': config['package'], 'channel': expected[0], 'source': expected[1],
        'versionCode': int(os.environ['VERSION_CODE']), 'committed': False,
        'sha256': hashlib.sha256(Path(args.bundle).read_bytes()).hexdigest()}, indent=2) + '\n')
    result = publish(Play(), config, *expected[:2], os.environ['VERSION_CODE'], args.bundle, guard)
    result['committed'] = True
    Path('play-manifest.json').write_text(json.dumps(result, indent=2) + '\n')
    print(json.dumps(result))


if __name__ == '__main__':
    main()
