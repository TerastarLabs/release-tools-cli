from tests import RUNTIME
"""Verify per-game credential isolation and temporary file permissions."""
import base64
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('play_secrets', RUNTIME / 'play-secrets.py')
secrets = importlib.util.module_from_spec(spec)
spec.loader.exec_module(secrets)


class SecretTests(unittest.TestCase):
    def run_fixture(self, entries):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root/'play').mkdir()
            (root/'play/app.json').write_text(json.dumps({'repository': 'TerastarLabs/game'}))
            previous = os.getcwd()
            try:
                os.chdir(root)
                with patch.dict(os.environ, ANDROID_KEYSTORE_PATH=str(root/'upload.p12'),
                                GOOGLE_APPLICATION_CREDENTIALS=str(root/'publisher.json')):
                    with patch.object(secrets.subprocess, 'check_output', return_value=json.dumps(entries).encode()):
                        secrets.main()
                return {f.name: (f.read_bytes(), f.stat().st_mode & 0o777)
                        for f in root.iterdir() if f.is_file()}
            finally:
                os.chdir(previous)

    def entries(self):
        return [{'key': 'PLAY_GAME_KEYSTORE', 'value': base64.b64encode(b'key').decode()},
                {'key': 'PLAY_GAME_PASSWORD', 'value': 'password'},
                {'key': 'PLAY_PUBLISHER_JSON', 'value': '{}'},
                {'key': 'ASC_PRIVATE_KEY', 'value': 'must not be materialized'},
                {'key': 'PLAY_OTHER_KEYSTORE', 'value': 'must not be materialized'}]

    def test_only_selected_game_and_publisher_written_privately(self):
        self.assertEqual(self.run_fixture(self.entries()), {
            'upload.p12': (b'key', 0o600), 'password': (b'password', 0o600),
            'publisher.json': (b'{}', 0o600)})

    def test_missing_or_duplicate_secret_stops(self):
        with self.assertRaisesRegex(ValueError, 'Missing Play secrets'):
            self.run_fixture(self.entries()[1:])
        with self.assertRaisesRegex(ValueError, 'Duplicate Bitwarden secret'):
            self.run_fixture(self.entries() + self.entries()[:1])
