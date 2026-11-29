import unittest
import uuid
from unittest.mock import patch

from fastapi.testclient import TestClient
from main import app


class ManualSuiteTests(unittest.TestCase):
    def test_create_edit_and_account_isolation(self):
        with patch.dict('os.environ', {'SAB_ALLOW_PUBLIC_REGISTRATION': 'true'}), TestClient(app) as client:
            headers = []
            for _ in range(2):
                suffix = uuid.uuid4().hex
                response = client.post('/api/auth/register', json={
                    'account_name': suffix, 'email': suffix + '@example.test',
                    'password': 'test-only-password', 'name': 'Manual suite test'})
                self.assertEqual(201, response.status_code, response.text)
                headers.append({'Authorization': 'Bearer ' + response.json()['access_token']})
            for name in ['', '   ', 'x' * 121]:
                self.assertEqual(422, client.post('/api/suites/manual', json={'name': name}, headers=headers[0]).status_code)
            response = client.post('/api/suites/manual', json={
                'name': '  手动用例  ', 'app_package': ' com.android.settings ', 'tag': ' 回归 '}, headers=headers[0])
            self.assertEqual(201, response.status_code, response.text)
            suite = response.json()
            self.assertEqual(('手动用例', 'manual', 0, 'com.android.settings', '回归'),
                             (suite['name'], suite['source_format'], suite['case_count'], suite['app_package'], suite['tag']))
            path = '/api/suites/' + suite['id']
            self.assertEqual([], client.get(path + '/nodes', headers=headers[0]).json())
            node = client.post(path + '/nodes', json={'action': '打开设置', 'expected': '显示设置标题'}, headers=headers[0])
            self.assertEqual(201, node.status_code, node.text)
            self.assertEqual('显示设置标题', client.get(path + '/nodes', headers=headers[0]).json()[0]['expected'])
            self.assertEqual(1, client.get(path, headers=headers[0]).json()['case_count'])
            self.assertEqual(1, client.get('/api/suites', headers=headers[0]).json()['items'][0]['case_count'])
            self.assertEqual(1, client.get('/api/suites', headers=headers[0]).json()['total'])
            self.assertEqual(0, client.get('/api/suites', headers=headers[1]).json()['total'])
            self.assertIn(client.get(path, headers=headers[1]).status_code, (403, 404))
            self.assertIn(client.post(path + '/nodes', json={'action': 'other'}, headers=headers[1]).status_code, (403, 404))

    def test_duplicate_suite_copies_assets_but_not_runs(self):
        with patch.dict('os.environ', {'SAB_ALLOW_PUBLIC_REGISTRATION': 'true'}), TestClient(app) as client:
            suffix = uuid.uuid4().hex
            response = client.post('/api/auth/register', json={
                'account_name': suffix, 'email': suffix + '@example.test',
                'password': 'test-only-password', 'name': 'Suite duplicate test'})
            self.assertEqual(201, response.status_code, response.text)
            headers = {'Authorization': 'Bearer ' + response.json()['access_token']}

            created = client.post('/api/suites/manual', json={
                'name': '复制源套件', 'app_package': 'com.android.settings', 'tag': '回归'
            }, headers=headers)
            self.assertEqual(201, created.status_code, created.text)
            source = created.json()
            source_id = source['id']

            case = client.post(f'/api/suites/{source_id}/cases', json={
                'path': '设置 > 关于手机', 'expected': '显示设备信息',
                'parameters': '[{"region":"CN"}]',
                'checkpoints': '[{"action":"打开关于手机","expected":"页面标题可见"}]',
                'loop_task': True,
            }, headers=headers)
            self.assertEqual(201, case.status_code, case.text)

            root = client.post(f'/api/suites/{source_id}/nodes', json={
                'action': '打开设置', 'expected': '设置首页显示'
            }, headers=headers)
            self.assertEqual(201, root.status_code, root.text)
            child = client.post(f'/api/suites/{source_id}/nodes', json={
                'parent_id': root.json()['id'], 'action': '打开关于手机',
                'expected': '显示设备信息'
            }, headers=headers)
            self.assertEqual(201, child.status_code, child.text)

            plan = client.post(f'/api/execution-plans/suites/{source_id}', json={
                'platform': 'android'
            }, headers=headers)
            self.assertEqual(201, plan.status_code, plan.text)
            plan_body = {
                'steps': [{
                    'sequence': 1, 'executor': 'deterministic', 'action': 'tap',
                    'args': {'x': 100, 'y': 200},
                }],
                'metadata': {'final_expected': '显示设备信息', 'pre_actions': [], 'post_actions': []},
                'warnings': ['source warning'],
                'platform': 'android',
            }
            updated = client.put(f"/api/execution-plans/{plan.json()['id']}", json=plan_body, headers=headers)
            self.assertEqual(200, updated.status_code, updated.text)

            copied = client.post(f'/api/suites/{source_id}/duplicate', json={}, headers=headers)
            self.assertEqual(201, copied.status_code, copied.text)
            duplicate = copied.json()
            self.assertNotEqual(source_id, duplicate['id'])
            self.assertEqual('复制源套件 - 副本', duplicate['name'])
            self.assertEqual(source['app_package'], duplicate['app_package'])
            self.assertEqual(source['project_id'], duplicate['project_id'])
            self.assertEqual(source['tag'], duplicate['tag'])

            copied_cases = client.get(f"/api/suites/{duplicate['id']}/cases", headers=headers).json()
            self.assertEqual(1, len(copied_cases))
            self.assertNotEqual(case.json()['id'], copied_cases[0]['id'])
            self.assertEqual(case.json()['path'], copied_cases[0]['path'])
            self.assertEqual(case.json()['checkpoints'], copied_cases[0]['checkpoints'])
            self.assertTrue(copied_cases[0]['loop_task'])

            copied_nodes = client.get(f"/api/suites/{duplicate['id']}/nodes", headers=headers).json()
            self.assertEqual(2, len(copied_nodes))
            copied_root = next(node for node in copied_nodes if node['parent_id'] is None)
            copied_child = next(node for node in copied_nodes if node['parent_id'] is not None)
            self.assertNotEqual(root.json()['id'], copied_root['id'])
            self.assertNotEqual(child.json()['id'], copied_child['id'])
            self.assertEqual(copied_root['id'], copied_child['parent_id'])

            copied_plans = client.get(f"/api/execution-plans/suites/{duplicate['id']}", headers=headers).json()
            self.assertEqual(1, len(copied_plans))
            self.assertNotEqual(plan.json()['id'], copied_plans[0]['id'])
            self.assertEqual(plan_body['steps'], copied_plans[0]['steps'])
            self.assertEqual(plan_body['metadata'], copied_plans[0]['metadata'])
            self.assertEqual('draft', copied_plans[0]['status'])
            self.assertEqual([], client.get(f"/api/suites/{duplicate['id']}/runs", headers=headers).json())

            original_nodes = client.get(f'/api/suites/{source_id}/nodes', headers=headers).json()
            self.assertEqual({root.json()['id'], child.json()['id']}, {node['id'] for node in original_nodes})
            self.assertEqual('复制源套件', client.get(f'/api/suites/{source_id}', headers=headers).json()['name'])
