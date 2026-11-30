"""Exercise both Firebase tester groups without Android tools or credentials."""
import base64
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

from tests import RUNTIME


class FirebaseTests(unittest.TestCase):
    def test_channels_build_guard_and_distribute_then_remove_credentials(self):
        for channel, group in [('Alpha', 'alpha'), ('Beta', 'beta')]:
            with self.subTest(channel=channel), tempfile.TemporaryDirectory() as directory:
                root=Path(directory); tools=root/'tools'; tools.mkdir()
                for name in ['firebase.sh','github-token.sh']:
                    shutil.copy(RUNTIME/name,tools/name)
                (tools/'deployment.py').write_text('''import os,pathlib,sys
with open('operations','a') as f:f.write(sys.argv[1]+'\\n')
if sys.argv[1]=='route':
 pathlib.Path('.testflight-route').write_text('export CHANNEL='+os.environ['FIXTURE_CHANNEL']+'\\nexport SOURCE_SHA=abc\\nexport PR_NUMBER=7\\n')
''')
                (root/'android/app').mkdir(parents=True)
                (root/'android/app/build.gradle').write_text('// fixture\n')
                for rel, body in {
                    'npm':'exit 0\n',
                    'npx':'''printf '%s\\n' "$*" >> operations
if [ "$1" = --yes ]; then
 test -f "$GOOGLE_APPLICATION_CREDENTIALS"
 test -f "$ANDROID_DEBUG_KEYSTORE"
fi
''',
                    'android/gradlew':'''mkdir -p app/build/outputs/apk/debug
touch app/build/outputs/apk/debug/app-debug.apk
'''
                }.items():
                    path=root/rel; path.write_text('#!/bin/sh\n'+body); path.chmod(0o755)
                private=root/'private'; private.mkdir()
                env=dict(os.environ,PATH=str(root)+os.pathsep+os.environ['PATH'],GH_TOKEN='fixture',
                         FIREBASE_APP_ID='fixture',FIREBASE_SERVICE_ACCOUNT='{}',
                         ANDROID_DEBUG_KEYSTORE_BASE64=base64.b64encode(b'fixture').decode(),
                         CI_PIPELINE_NUMBER='12',FIXTURE_CHANNEL=channel,TMPDIR=str(private))
                result=subprocess.run(['bash',str(tools/'firebase.sh')],cwd=root,env=env,capture_output=True,text=True)
                self.assertEqual(result.returncode,0,result.stderr)
                operations=(root/'operations').read_text()
                self.assertLess(operations.index('guard'),operations.index('appdistribution:distribute'))
                self.assertIn('--groups '+group,operations)
                self.assertEqual(list(private.iterdir()),[])
                self.assertIn('android.signingConfigs.debug', (root/'android/app/build.gradle').read_text())
