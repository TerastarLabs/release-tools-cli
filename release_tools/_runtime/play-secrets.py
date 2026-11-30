#!/usr/bin/env python3
"""Materialize only this game's Play credentials; never print secret values."""
import base64
import json
import os
from pathlib import Path
import subprocess


def main():
    config = json.loads(Path('play/app.json').read_text())
    prefix = 'PLAY_' + config['repository'].split('/')[1].upper().replace('-', '_')
    items = json.loads(subprocess.check_output(['bws', 'secret', 'list', '--output', 'json']))
    wanted = {prefix + '_KEYSTORE', prefix + '_PASSWORD', 'PLAY_PUBLISHER_JSON'}
    values = {}
    for item in items:
        key = item['key']
        if key in wanted:
            if key in values:
                raise ValueError('Duplicate Bitwarden secret: ' + key)
            values[key] = item['value']
    if set(values) != wanted:
        raise ValueError('Missing Play secrets: ' + ', '.join(sorted(wanted - set(values))))
    key_path = Path(os.environ['ANDROID_KEYSTORE_PATH'])
    files = {key_path: base64.b64decode(values[prefix + '_KEYSTORE'], validate=True),
             key_path.parent / 'password': values[prefix + '_PASSWORD'].encode(),
             Path(os.environ['GOOGLE_APPLICATION_CREDENTIALS']): values['PLAY_PUBLISHER_JSON'].encode()}
    for path, content in files.items():
        with open(path, 'xb', opener=lambda p, flags: os.open(p, flags, 0o600)) as output:
            output.write(content)


if __name__ == '__main__':
    main()
