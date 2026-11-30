from tests import RUNTIME
"""Version boundaries and the native iOS/macOS upload handoff, without credentials."""
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import tempfile
import unittest

from apple_tools import testflight_marketing_version


class MarketingVersionTests(unittest.TestCase):
    def test_thousands_boundaries_preserve_project_major(self):
        for major in (0, 1, 7):
            project = f'MARKETING_VERSION = {major}.1.1000;'
            for build, suffix in [(1, '0.1'), (999, '0.999'), (1000, '1.0'),
                                  (1001, '1.1'), (1999, '1.999'), (2000, '2.0')]:
                with self.subTest(major=major, build=build):
                    self.assertEqual(testflight_marketing_version(project, str(build)), f'{major}.{suffix}')

    def test_multiple_configurations_can_share_the_major(self):
        self.assertEqual(testflight_marketing_version(
            'MARKETING_VERSION = 2.0; MARKETING_VERSION = "2.1.3";', '1234'), '2.1.234')

    def test_invalid_build_numbers_fail(self):
        for build in ('', '0', '-1', '1.2', 'abc', '001', '1000\n'):
            with self.subTest(build=build), self.assertRaises(ValueError):
                testflight_marketing_version('MARKETING_VERSION = 1.0;', build)

    def test_missing_variable_or_conflicting_majors_fail(self):
        for project in ('', 'MARKETING_VERSION = $(VERSION);',
                        'MARKETING_VERSION = 1.0; MARKETING_VERSION = 2.0;'):
            with self.subTest(project=project), self.assertRaises(ValueError):
                testflight_marketing_version(project, '1001')

    def test_archive_contract_rejects_wrong_marketing_version(self):
        from test_apple_tools import BuildContractTests, CONFIG
        from unittest.mock import patch
        import apple_tools
        with tempfile.TemporaryDirectory() as tmp:
            archive = Path(tmp)
            BuildContractTests().archive(archive)
            with patch.dict(os.environ, BUILD_NUMBER='101', MARKETING_VERSION='1.0.101'):
                with self.assertRaisesRegex(ValueError, 'marketing version'):
                    apple_tools.verify_build(CONFIG, archive, 'source')


class NativeUploadVersionTests(unittest.TestCase):
    def test_both_platforms_pass_computed_version_and_full_build(self):
        source = RUNTIME
        for platform in ('iOS', 'macOS'):
            with self.subTest(platform=platform), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                tools = root/'tools'; tools.mkdir()
                for name in ('native-upload.sh', 'apple_tools.py'):
                    shutil.copy(source/name, tools/name)
                (tools/'release.py').write_text('import sys\nprint("fixture release",sys.argv[1])\n')
                (tools/'archive-contract.sh').write_text('test "$MARKETING_VERSION" = 2.1.1\n')
                (root/'Pilot.xcodeproj').mkdir()
                (root/'Pilot.xcodeproj/project.pbxproj').write_text('MARKETING_VERSION = 2.0;')
                (root/'Info.plist').write_bytes(plistlib.dumps({'CFBundleShortVersionString': '2.0', 'CFBundleVersion': '1'}))
                config = dict(project='Pilot.xcodeproj', scheme='Pilot', platform=platform,
                              infoPlist='Info.plist', prepareCommands=[])
                (root/'config.json').write_text(json.dumps(config))
                for name, text in {
                    'git': '#!/bin/sh\nprintf "source\\n"\n',
                    'xcodebuild': '''#!/usr/bin/env python3
import json,pathlib,sys
with open('xcode-arguments.jsonl','a') as f:f.write(json.dumps(sys.argv[1:])+'\\n')
if sys.argv[1]=='archive':
 archive=pathlib.Path(sys.argv[sys.argv.index('-archivePath')+1])
 exe=archive/'Products/Applications/Pilot.app/Contents/MacOS/Pilot'
 exe.parent.mkdir(parents=True)
 exe.write_text('#!/bin/sh\\nexit 0\\n');exe.chmod(0o755)
'''
                }.items():
                    path=root/name; path.write_text(text); path.chmod(0o755)
                env = dict(os.environ, PATH=str(root)+os.pathsep+os.environ['PATH'],
                           APPLE_CONFIG='config.json', APPLE_TEAM_ID='fixture', ASC_KEY_ID='fixture',
                           ASC_ISSUER_ID='fixture', ASC_PRIVATE_KEY='fixture', SOURCE_SHA='source',
                           CHANNEL='Alpha', BUILD_NUMBER='1001')
                result=subprocess.run(['bash',str(tools/'native-upload.sh')],cwd=root,env=env,capture_output=True,text=True)
                self.assertEqual(result.returncode,0,result.stderr)
                calls=[json.loads(line) for line in (root/'xcode-arguments.jsonl').read_text().splitlines()]
                self.assertIn('CURRENT_PROJECT_VERSION=1001',calls[0])
                self.assertIn('MARKETING_VERSION=2.1.1',calls[0])
                self.assertEqual(calls[1][0],'-exportArchive')
                info=plistlib.loads((root/'build/apple-upload/Info.plist').read_bytes())
                self.assertEqual(info['CFBundleVersion'],'1001')
                self.assertEqual(info['CFBundleShortVersionString'],'2.1.1')
                self.assertFalse((root/'build/apple-upload/AuthKey.p8').exists())
