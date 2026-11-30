from tests import RUNTIME
"""Exercise shared workflow boundaries without Apple/GitHub credentials."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


class CrowEntryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        shutil.copy(RUNTIME / 'crow.sh', self.root / 'crow.sh')
        (self.root / 'load-secrets.sh').write_text('# fixture: no credentials\n')
        (self.root / 'release.py').write_text('''import os,pathlib,sys
with open('operations','a') as f:f.write('release '+sys.argv[1]+'\\n')
if sys.argv[1]=='route':
 pathlib.Path('.testflight-route').write_text('export CHANNEL='+os.environ.get('FIXTURE_CHANNEL','Beta')+'\\nexport SOURCE_SHA=abc\\nexport PR_NUMBER=\\n')
''')
        for name in ['native-upload.sh', 'native-validate.sh']:
            (self.root / name).write_text('echo ' + name + ' >> operations\n')
        git = self.root / 'git'
        git.write_text('#!/bin/sh\necho git "$@" >> operations\n')
        git.chmod(0o755)

    def run_command(self, command, **extra):
        env = dict(os.environ, PATH=str(self.root)+os.pathsep+os.environ['PATH'], CI_PIPELINE_NUMBER='12')
        for key in ['CI_PIPELINE_EVENT', 'FIXTURE_CHANNEL']:
            env.pop(key, None)
        env.update(extra)
        result = subprocess.run(['bash', 'crow.sh', command], cwd=self.root, env=env,
                                capture_output=True, text=True)
        path = self.root / 'operations'
        return result, path.read_text() if path.exists() else ''

    def test_retired_feedback_command_is_rejected(self):
        result, operations = self.run_command('feedback', CI_PIPELINE_EVENT='cron')
        self.assertEqual(result.returncode, 2)
        self.assertEqual(operations, '')

    def test_upload_checks_out_selected_source_before_building(self):
        result, operations = self.run_command('upload')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertLess(operations.index('git checkout --quiet --detach abc'), operations.index('native-upload'))

    def test_no_candidate_never_builds(self):
        result, operations = self.run_command('upload', FIXTURE_CHANNEL='')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('git ', operations)
        self.assertNotIn('native-upload', operations)

    def test_recovery_distributes_without_building_or_checkout(self):
        result, operations = self.run_command('recover', DISTRIBUTE_BUILD='123')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('release distribute', operations)
        self.assertNotIn('native-upload', operations)
        self.assertNotIn('git ', operations)
