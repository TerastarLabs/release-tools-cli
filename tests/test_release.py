import os
import unittest
from unittest.mock import patch
import release as r

C = {'repository':'TerastarLabs/pilot','bundleId':'net.terastar.pilot','teamId':'TEAM','appStoreConnectAppId':'123','externalGroup':'Testers','testingNotes':'Try it'}
E = {'CI_REPO':C['repository'],'CI_PIPELINE_EVENT':'push','CI_COMMIT_SHA':'a'*40,'CI_COMMIT_BRANCH':'main','CHANNEL':'Beta','SOURCE_SHA':'a'*40,'PR_NUMBER':'','APPLE_TEAM_ID':'TEAM','BUILD_NUMBER':'101'}


class GH:
    def __init__(self, prs=None, head='a'*40):
        self.prs, self.head = prs or [], head
    def request(self, method, path, body=None):
        if 'pulls?state=open' in path: return self.prs
        if 'git/ref/heads/main' in path: return {'object':{'sha':self.head}}
        if '/compare/' in path: return {'status':'ahead'}
        if path.endswith('/pulls'): return []
        raise AssertionError(path)


class Apple:
    def __init__(self, ready=True, assigned=False):
        self.ready,self.assigned=ready,assigned;self.writes=[]
    def all(self,path):
        if path.startswith('apps?'):return [{'id':'123'}]
        if path.endswith('/betaGroups'):return [{'id':'g','attributes':{'name':'Beta','isInternalGroup':True,'hasAccessToAllBuilds':False}}]
        if path.startswith('builds?'):return [{'id':'b','attributes':{'processingState':'VALID'}}]
        if path.endswith('/betaBuildLocalizations'):return []
        if path.endswith('/builds'):return [{'id':'b'}] if self.assigned else []
        raise AssertionError(path)
    def request(self,method,path,body=None):
        if path.endswith('/buildBetaDetail'):return {'data':{'attributes':{'internalBuildState':'READY_FOR_BETA_TESTING' if self.ready else 'MISSING_EXPORT_COMPLIANCE'}}}
        self.writes.append((method,path,body))
        if path.endswith('/relationships/builds'):self.assigned=True
        return {}


class ReleaseTests(unittest.TestCase):
    def test_inspection_reads_app_and_groups_without_writes(self):
        api=Apple()
        with patch.dict(os.environ,E,clear=True): report=r.inspect(api,C)
        self.assertEqual(report['appId'],'123')
        self.assertEqual(report['groups'][0]['name'],'Beta')
        self.assertEqual(api.writes,[])
    def test_current_main_routes_beta(self):
        self.assertEqual(r.candidate(GH(),C,E),('Beta','a'*40,''))
    def test_stale_main_is_not_uploaded(self):
        self.assertEqual(r.candidate(GH(head='b'*40),C,E),('','',''))
    def test_alpha_must_be_same_repo_exact_head(self):
        p={'number':7,'labels':[{'name':'alpha'}],'head':{'sha':'a'*40,'ref':'feature','repo':{'full_name':'TerastarLabs/pilot'}}}
        env=dict(E,CI_PIPELINE_EVENT='pull_request',CI_COMMIT_PULL_REQUEST='7')
        self.assertEqual(r.candidate(GH([p]),C,env),('Alpha','a'*40,'7'))
        p['head']['repo']['full_name']='other/fork'
        self.assertEqual(r.candidate(GH([p]),C,env),('','',''))
    def test_live_alpha_suppresses_main_beta(self):
        self.assertEqual(r.candidate(GH([{'labels':[{'name':'alpha'}]}]),C,E),('','',''))
    def test_team_mismatch_is_rejected(self):
        with patch.dict(os.environ,dict(E,APPLE_TEAM_ID='OTHER'),clear=True):
            with self.assertRaises(ValueError):r.preflight(Apple(),GH(),C)
    def test_assignment_waits_for_readiness(self):
        api=Apple()
        with patch.dict(os.environ,E,clear=True),patch.object(r.time,'sleep'):
            r.distribute(api,GH(),C)
        self.assertTrue(api.assigned)
        self.assertEqual(sum(p.endswith('/relationships/builds') for _,p,_ in api.writes),1)
    def test_recovery_does_not_repeat_assignment(self):
        api=Apple(assigned=True)
        with patch.dict(os.environ,E,clear=True):r.distribute(api,GH(),C)
        self.assertFalse(any(p.endswith('/relationships/builds') for _,p,_ in api.writes))
    def test_compliance_does_not_invent_answer(self):
        api=Apple(ready=False)
        with patch.dict(os.environ,E,clear=True):
            with self.assertRaises(ValueError):r.distribute(api,GH(),C)
        self.assertEqual(api.writes,[])


if __name__=='__main__':unittest.main()
