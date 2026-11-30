import unittest
from unittest.mock import patch
import apple_tools as t

CONFIG = {'name': 'Pilot', 'repository': 'TerastarLabs/pilot', 'appStoreConnectAppId': '123', 'bundleId': 'net.terastar.pilot', 'platform': 'iOS'}

class APITests(unittest.TestCase):
    def test_api_rejects_cross_origin_pagination(self):
        with self.assertRaises(ValueError):
            t.API(t.APPLE, lambda: "secret").request("GET", "https://evil.example/steal")


class BuildContractTests(unittest.TestCase):
    def archive(self, root):
        import plistlib
        p = root/'Products/Applications/Pilot.app';p.mkdir(parents=True)
        (p/'Info.plist').write_bytes(plistlib.dumps({'CFBundleIdentifier':CONFIG['bundleId'],'CFBundleExecutable':'Pilot','CFBundleVersion':'101','CFBundleShortVersionString':'1.0'}))
        (p/'Pilot').write_bytes(b'binary')
        (root/'dSYMs/Pilot.app.dSYM').mkdir(parents=True)

    def test_matching_binary_and_symbols_produce_attribution(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);self.archive(root)
            result=type('Result',(),{'stdout':'UUID: AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE (arm64)'})()
            with patch.object(t.subprocess,'run',return_value=result),patch.object(t.subprocess,'check_output',return_value='source\n'),patch.dict(t.os.environ,{'BUILD_NUMBER':'101'}):
                manifest=t.verify_build(CONFIG,root,'source')
            self.assertEqual(manifest['commit'],'source')
            self.assertEqual(manifest['buildNumber'],'101')

    def test_missing_matching_symbols_prevents_upload_contract(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);self.archive(root)
            results=[type('Result',(),{'stdout':'UUID: AAAAAAAA'})(),type('Result',(),{'stdout':'UUID: BBBBBBBB'})()]
            with patch.object(t.subprocess,'run',side_effect=results),patch.dict(t.os.environ,{'BUILD_NUMBER':'101'}):
                with self.assertRaises(ValueError):t.verify_build(CONFIG,root,'source')

    def test_wrong_build_number_is_rejected_before_publication(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);self.archive(root)
            with patch.dict(t.os.environ,{'BUILD_NUMBER':'999'}):
                with self.assertRaises(ValueError):t.verify_build(CONFIG,root,'source')
