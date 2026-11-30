from tests import RUNTIME
import copy
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('deployment', RUNTIME / 'deployment.py')
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        self.env = dict(CI_REPO='org/repo', CI_PIPELINE_EVENT='push', CI_COMMIT_SHA='abc',
                        CI_COMMIT_BRANCH='main', CI_COMMIT_PULL_REQUEST='7')
        self.pr = dict(number=7, labels=[dict(name='alpha')], draft=False,
                       head=dict(sha='abc', ref='feature', repo=dict(full_name='org/repo')))
        self.prs = []
        self.head = 'abc'

    def get(self, path):
        if '/pulls?' in path:
            return self.prs
        if path.endswith('git/ref/heads/main'):
            return dict(object=dict(sha=self.head))
        raise AssertionError(path)

    def select(self):
        return d.select(self.get, self.env)

    def test_beta_only_current_main_with_no_alpha(self):
        self.assertEqual(self.select(), ('Beta', 'abc', ''))
        self.prs = [self.pr]
        self.assertEqual(self.select(), d.EMPTY)
        self.pr['draft'] = True
        self.pr['head']['repo']['full_name'] = 'fork/repo'
        self.assertEqual(self.select(), d.EMPTY)
        self.prs = []
        self.head = 'new'
        self.assertEqual(self.select(), d.EMPTY)
        self.head = 'abc'
        self.env['CI_COMMIT_BRANCH'] = 'feature'
        self.assertEqual(self.select(), d.EMPTY)

    def test_alpha_label_and_updates_select_exact_head(self):
        self.env.update(CI_PIPELINE_EVENT='pull_request_edited', CI_COMMIT_BRANCH='feature')
        self.prs = [self.pr]
        self.assertEqual(self.select(), ('Alpha', 'abc', '7'))
        for change in ('label', 'sha', 'repo', 'number', 'closed'):
            with self.subTest(change=change):
                pr = copy.deepcopy(self.pr)
                if change == 'label': pr['labels'] = [dict(name='tag:alpha')]
                if change == 'sha': pr['head']['sha'] = 'new'
                if change == 'repo': pr['head']['repo'] = None
                if change == 'number': pr['number'] = 8
                self.prs = [] if change == 'closed' else [pr]
                self.assertEqual(self.select(), d.EMPTY)

    def test_deployment_target_selects_channel_without_pr_metadata(self):
        self.env.update(CI_PIPELINE_EVENT='deployment', CI_PIPELINE_DEPLOY_TARGET='alpha',
                        CI_COMMIT_BRANCH='abc', CI_COMMIT_PULL_REQUEST='')
        self.prs = [self.pr]
        self.assertEqual(self.select(), ('Alpha', 'abc', '7'))
        self.env['CI_PIPELINE_DEPLOY_TARGET'] = 'beta'
        self.assertEqual(self.select(), d.EMPTY)
        self.prs = []
        self.assertEqual(self.select(), ('Beta', 'abc', ''))
        self.env['CI_PIPELINE_DEPLOY_TARGET'] = 'production'
        self.assertEqual(self.select(), d.EMPTY)

    def test_pagination_blocks_beta_on_later_page(self):
        plain = dict(labels=[], head={})
        pages = [[plain] * 100, [self.pr], dict(object=dict(sha='abc'))]
        with patch.object(d, 'request', side_effect=pages) as get:
            self.assertEqual(d.select(lambda path: get('GET', path), self.env), d.EMPTY)
            self.assertIn('page=2', get.call_args_list[1].args[1])

    def test_unrelated_events_do_not_release(self):
        for event in ['release', 'tag', 'pull_request_closed']:
            self.env['CI_PIPELINE_EVENT'] = event
            self.assertEqual(self.select(), d.EMPTY)

    def test_producer_creates_sha_deployment_without_auto_merge(self):
        with patch.dict(d.os.environ, self.env, clear=True), \
             patch.object(d, 'select', return_value=('Alpha', 'abc', '7')), \
             patch.object(d, 'request', return_value=dict(id=12, sha='abc')) as api, \
             patch('sys.argv', ['deployment.py', 'alpha']):
            d.main()
        method, path, body = api.call_args.args
        self.assertEqual((method, path), ('POST', 'repos/org/repo/deployments'))
        self.assertEqual((body['ref'], body['environment'], body['auto_merge']), ('abc', 'alpha', False))

    def test_ineligible_producer_does_not_create_deployment(self):
        with patch.dict(d.os.environ, self.env, clear=True), \
             patch.object(d, 'select', return_value=d.EMPTY), \
             patch.object(d, 'request') as api, \
             patch('sys.argv', ['deployment.py', 'beta']):
            d.main()
        api.assert_not_called()

    def test_guard_rejects_changed_source(self):
        env = dict(self.env, CHANNEL='Alpha', SOURCE_SHA='old', PR_NUMBER='7')
        with patch.dict(d.os.environ, env, clear=True), \
             patch.object(d, 'select', return_value=('Alpha', 'abc', '7')), \
             patch('sys.argv', ['deployment.py', 'guard']):
            with self.assertRaises(RuntimeError): d.main()


if __name__ == '__main__':
    unittest.main()
