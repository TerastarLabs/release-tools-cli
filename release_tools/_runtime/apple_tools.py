#!/usr/bin/env python3
"""Shared Apple API authentication, inventory, and native archive verification."""
import argparse
import base64
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

APPLE = 'https://api.appstoreconnect.apple.com/v1/'
GITHUB = 'https://api.github.com/'


def token():
    def enc(b):
        return base64.urlsafe_b64encode(b).rstrip(b'=')
    now = int(time.time())
    message = enc(json.dumps({'alg': 'ES256', 'kid': os.environ['ASC_KEY_ID'], 'typ': 'JWT'}).encode()) + b'.' + enc(json.dumps({'iss': os.environ['ASC_ISSUER_ID'], 'iat': now, 'exp': now + 600, 'aud': 'appstoreconnect-v1'}).encode())
    with tempfile.NamedTemporaryFile(mode='w') as key:
        key.write(os.environ['ASC_PRIVATE_KEY']); key.flush()
        der = subprocess.run(['openssl', 'dgst', '-sha256', '-sign', key.name], input=message, capture_output=True, check=True).stdout
    if len(der) < 8 or der[:3] != b'\x30' + bytes([len(der) - 2]) + b'\x02':
        raise ValueError('Invalid ES256 signature')
    end = 4 + der[3]
    if der[end] != 2:
        raise ValueError('Invalid ES256 signature')
    sig = int.from_bytes(der[4:end], 'big').to_bytes(32, 'big') + int.from_bytes(der[end + 2:], 'big').to_bytes(32, 'big')
    return (message + b'.' + enc(sig)).decode()


class API:
    def __init__(self, base, credential):
        self.base, self.credential = base, credential

    def request(self, method, path, body=None):
        url = path if path.startswith('https://') else self.base + path.lstrip('/')
        if not url.startswith(self.base):
            raise ValueError('Unexpected API origin')
        for attempt in range(5):
            req = urllib.request.Request(url, method=method, data=json.dumps(body).encode() if body is not None else None, headers={'Authorization': 'Bearer ' + self.credential(), 'Content-Type': 'application/json', 'Accept': 'application/json', 'User-Agent': 'TerastarLabs/release-tools'})
            try:
                with urllib.request.urlopen(req, timeout=60) as response:
                    raw = response.read()
                    return json.loads(raw) if raw else {}
            except urllib.error.HTTPError as exc:
                # Never retry uncertain writes. Distribution recovery re-reads assignments.
                if method == 'GET' and exc.code in (429, 500, 502, 503, 504) and attempt < 4:
                    time.sleep(min(30, 2 ** attempt)); continue
                raise

    def all(self, path):
        result, seen = [], set()
        while path:
            if path in seen:
                raise ValueError('Pagination cycle')
            seen.add(path)
            page = self.request('GET', path)
            result.extend(page['data'])
            path = page.get('links', {}).get('next')
        return result


def testflight_marketing_version(project_text, build_number):
    """Keep the project major and split the full build into minor and patch."""
    if not re.fullmatch(r'[1-9][0-9]*', build_number):
        raise ValueError('BUILD_NUMBER must be a positive integer')
    majors = set(re.findall(r'\bMARKETING_VERSION\s*=\s*"?([0-9]+)(?:\.[0-9]+){0,2}"?\s*;', project_text))
    if len(majors) != 1:
        raise ValueError('Expected one consistent numeric marketing major in the Xcode project')
    build = int(build_number)
    return f'{int(majors.pop())}.{build // 1000}.{build % 1000}'


def verify_build(config, archive, sha):
    import plistlib
    archive = Path(archive)
    apps = list((archive / 'Products/Applications').glob('*.app'))
    if len(apps) != 1:
        raise ValueError('Expected one app in archive')
    app = apps[0]
    plist = app / ('Contents/Info.plist' if config['platform'] == 'macOS' else 'Info.plist')
    info = plistlib.loads(plist.read_bytes())
    if info['CFBundleIdentifier'] != config['bundleId']:
        raise ValueError('Archived bundle ID differs')
    if os.environ.get('BUILD_NUMBER') and str(info['CFBundleVersion']) != os.environ['BUILD_NUMBER']:
        raise ValueError('Archived build number differs from requested upload')
    if os.environ.get('MARKETING_VERSION') and info['CFBundleShortVersionString'] != os.environ['MARKETING_VERSION']:
        raise ValueError('Archived marketing version differs from requested upload')
    exe = app / ('Contents/MacOS' if config['platform'] == 'macOS' else '') / info['CFBundleExecutable']
    def uuids(path):
        result = subprocess.run(['dwarfdump', '--uuid', str(path)], capture_output=True, text=True, check=True)
        return set(re.findall(r'UUID: ([A-Fa-f0-9-]+)', result.stdout))
    binary = uuids(exe)
    symbols = set()
    for dsym in (archive / 'dSYMs').glob('*.dSYM'):
        symbols |= uuids(dsym)
    if not binary or not binary <= symbols:
        raise ValueError('Missing UUID-matched symbols for archived binary')
    actual = subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()
    if actual != sha:
        raise ValueError('Checkout differs from selected source SHA')
    return {'schemaVersion': 1, 'repository': config['repository'], 'bundleId': config['bundleId'], 'platform': config['platform'], 'buildNumber': info['CFBundleVersion'], 'marketingVersion': info['CFBundleShortVersionString'], 'commit': sha, 'uuids': sorted(binary)}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('command', choices=['verify-build', 'inventory'])
    p.add_argument('--config', required=True)
    p.add_argument('--archive'); p.add_argument('--sha'); p.add_argument('--output')
    args = p.parse_args(); config = json.loads(Path(args.config).read_text())
    if args.command == 'inventory':
        api = API(APPLE, token)
        apps = api.all('apps?limit=200')
        print(json.dumps([{'id': a['id'], 'name': a['attributes']['name'], 'bundleId': a['attributes']['bundleId']} for a in apps], sort_keys=True))
        return
    if args.command == 'verify-build':
        result = verify_build(config, args.archive, args.sha)
        Path(args.output).write_text(json.dumps(result, indent=2) + '\n'); return


if __name__ == '__main__':
    main()
