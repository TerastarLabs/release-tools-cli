import hashlib
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from play_release import check_config, publish

CONFIG = {'repository': 'TerastarLabs/game', 'package': 'net.terastar.game',
          'tracks': {'Alpha': 'alpha', 'Beta': 'closed-beta'},
          'googleGroups': {'Alpha': ['alpha@example.com'], 'Beta': ['beta@example.com']}}


class PlayTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.bundle = Path(self.temp.name) / 'app.aab'
        self.bundle.write_bytes(b'test signed bundle')
        self.env = patch.dict(os.environ, PLAY_ALPHA_GOOGLE_GROUPS='alpha@example.com')
        self.env.start(); self.addCleanup(self.env.stop)
        self.calls = []

    def request(self, method, path, body=None, bundle=None):
        self.calls.append((method, path, body))
        if path.endswith('/edits'): return {'id': 'edit'}
        if '/testers/' in path: return {'googleGroups': ['alpha@example.com']}
        if method == 'POST' and '/bundles?' in path:
            return {'versionCode': 123, 'sha256': hashlib.sha256(self.bundle.read_bytes()).hexdigest()}
        return {}

    def run_publish(self, guard=lambda: None):
        return publish(self, CONFIG, 'Alpha', 'a'*40, '123', self.bundle, guard)

    def test_private_track_and_commit(self):
        result = self.run_publish()
        self.assertEqual(result['track'], 'alpha')
        self.assertEqual(self.calls[-1][1].split('/')[-1], 'edit:commit')
        self.assertFalse(any('/tracks/beta' in p or 'production' in p for _, p, _ in self.calls))

    def test_changed_candidate_never_commits(self):
        checks = []
        def guard():
            checks.append(1)
            if len(checks) == 3: raise ValueError('changed')
        with self.assertRaisesRegex(ValueError, 'changed'): self.run_publish(guard)
        self.assertFalse(any(':commit' in p for _, p, _ in self.calls))

    def test_group_mismatch_stops_before_upload(self):
        with patch.dict(CONFIG, googleGroups={'Alpha': ['wrong@example.com']}):
            with self.assertRaisesRegex(ValueError, 'tester groups'): self.run_publish()
        self.assertFalse(any(m == 'POST' and '/bundles?' in p for m, p, _ in self.calls))

    def test_no_audience_configuration_stops_before_api(self):
        with patch.dict(CONFIG, googleGroups={}):
            with self.assertRaisesRegex(ValueError, 'Configure'): self.run_publish()
        self.assertEqual(self.calls, [])

    def test_no_public_beta_or_shared_track(self):
        for tracks in ({'Alpha': 'alpha', 'Beta': 'beta'}, {'Alpha': 'alpha', 'Beta': 'alpha'}):
            with self.assertRaises(ValueError): check_config(dict(CONFIG, tracks=tracks))

    def test_wrong_bundle_version_stops_before_assignment(self):
        original = self.request
        def wrong(method, path, body=None, bundle=None):
            if '/bundles?' in path: return {'versionCode': 122, 'sha256': 'wrong'}
            return original(method, path, body, bundle)
        self.request = wrong
        with self.assertRaisesRegex(ValueError, 'bundle identity'): self.run_publish()
        self.assertFalse(any(m == 'PUT' for m, _, _ in self.calls))

    def test_draft_app_bootstraps_as_draft_only_after_explicit_google_error(self):
        from play_release import PlayError
        original = self.request
        validations = []
        def draft(method, path, body=None, bundle=None):
            if path.endswith(':validate'):
                validations.append(1)
                if len(validations) == 1:
                    raise PlayError(400, 'Only releases with status draft may be created on draft app.', 'validate')
            return original(method, path, body, bundle)
        self.request = draft
        result = self.run_publish()
        self.assertEqual(result['releaseStatus'], 'draft')
        self.assertEqual([b['releases'][0]['status'] for m,p,b in self.calls if m == 'PUT'],
                         ['completed', 'draft'])
        self.assertTrue(self.calls[-1][1].endswith(':commit'))

    def test_other_validation_errors_never_commit_or_downgrade(self):
        from play_release import PlayError
        original = self.request
        def rejected(method, path, body=None, bundle=None):
            if path.endswith(':validate'):
                raise PlayError(400, 'Content declaration missing', 'validate')
            return original(method, path, body, bundle)
        self.request = rejected
        with self.assertRaisesRegex(PlayError, 'Content declaration missing'):
            self.run_publish()
        self.assertFalse(any(':commit' in p for _,p,_ in self.calls))



class CrowRoutingTests(unittest.TestCase):
    def test_pr_uses_crow_exact_head(self):
        import play_release
        from test_release import GH
        pull = {'number': 7, 'labels': [{'name': 'alpha'}], 'draft': False,
                'head': {'sha': 'a'*40, 'ref': 'feature', 'repo': {'full_name': 'TerastarLabs/game'}}}
        env = {'CI_REPO': CONFIG['repository'], 'CI_PIPELINE_EVENT': 'pull_request', 'CI_COMMIT_SHA': 'a'*40,
               'CI_COMMIT_BRANCH': 'feature', 'CI_COMMIT_PULL_REQUEST': '7', 'GH_TOKEN': 'fake'}
        with patch.object(play_release, 'API', return_value=GH([pull])):
            self.assertEqual(play_release.selection(CONFIG, env), ('Alpha', 'a'*40, '7'))

    def test_manual_main_uses_shared_beta_selector_without_actions(self):
        import play_release
        from test_release import GH
        env = {'CI_REPO': CONFIG['repository'], 'CI_PIPELINE_EVENT': 'manual', 'CI_COMMIT_SHA': 'a'*40,
               'CI_COMMIT_BRANCH': 'main', 'GH_TOKEN': 'fake'}
        with patch.object(play_release, 'API', return_value=GH()):
            self.assertEqual(play_release.selection(CONFIG, env), ('Beta', 'a'*40, ''))


class BundleVerificationTests(unittest.TestCase):
    def test_stale_packaged_web_asset_is_rejected(self):
        import zipfile
        from play_release import verify_bundle
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);(root/'dist').mkdir();(root/'dist/index.html').write_text('current')
            bundle=root/'app.aab'
            with zipfile.ZipFile(bundle, 'w') as archive:
                archive.writestr('base/assets/public/index.html', 'stale')
            previous=os.getcwd()
            try:
                os.chdir(root)
                with self.assertRaisesRegex(ValueError, 'web assets'): verify_bundle(bundle, CONFIG['package'])
            finally:
                os.chdir(previous)


class InspectTests(unittest.TestCase):
    def test_preflight_discards_edit_and_never_uploads_or_commits(self):
        from play_release import inspect
        calls=[]
        class API:
            def request(self, method, path, body=None):
                calls.append((method,path))
                if method=='POST': return {'id':'check'}
                if '/testers/' in path:
                    return {'googleGroups':['alpha@example.com' if path.endswith('/alpha') else 'beta@example.com']}
                return {}
        with patch.dict(os.environ,PLAY_ALPHA_GOOGLE_GROUPS='alpha@example.com',PLAY_BETA_GOOGLE_GROUPS='beta@example.com'):
            result=inspect(API(),CONFIG)
        self.assertFalse(result['published'])
        self.assertEqual(calls[-1],('DELETE','applications/net.terastar.game/edits/check'))
        self.assertFalse(any('/bundles' in p or ':commit' in p or m=='PUT' for m,p in calls))


class ErrorReportingTests(unittest.TestCase):
    def test_reports_validation_reason_without_raw_response(self):
        from play_release import Play
        from unittest.mock import Mock
        play = Play.__new__(Play)
        response = Mock(ok=False, status_code=400)
        response.json.return_value = {'error': {'message': 'Only draft releases are allowed'},
                                      'debug': 'must not be printed'}
        play.session = Mock()
        play.session.request.return_value = response
        with self.assertRaisesRegex(RuntimeError, 'Only draft releases are allowed') as error:
            play.request('POST', 'applications/example/edits/one:validate', {})
        self.assertNotIn('must not be printed', str(error.exception))
