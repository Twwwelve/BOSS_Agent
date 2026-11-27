from fastapi.testclient import TestClient
from backend.api.main import create_app
from tests.test_extension import pair, LOCAL


def test_monitor_auth_rotation_and_monotonic_observations(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        store.put('boss_monitor_control', {'id': 'main', 'enabled': True})
        for ident, status in [('one', 'success'), ('two', 'success'), ('paused', 'paused')]:
            store.put('boss_live_delivery', {'id': ident, 'status': status, 'actions': [],
                'company': '测试公司', 'job_title': ident, 'updated_at': '2026-11-19'})
        headers, _ = pair(client)
        assert client.post('/api/extension/monitor/targets').status_code in (401, 403)
        targets = client.post('/api/extension/monitor/targets', headers=headers).json()['targets']
        assert {row['delivery_id'] for row in targets} == {'one', 'two'}
        body = {'status': 'ok', 'attempted_ids': ['one'], 'observations': [
            {'delivery_id': 'one', 'company': '测试公司', 'title': 'one', 'read': True,
             'reply': '请问周五方便面试吗？', 'message_id': 'm1'}]}
        assert client.post('/api/extension/monitor/report', headers=headers, json=body).status_code == 200
        row = store.get('boss_delivery_monitor', 'one')
        assert row['read'] and not row['seen'] and row['event'] == '疑似面试'
        assert client.post('/api/boss/monitor/one/seen', headers=LOCAL).status_code == 200
        assert client.post('/api/extension/monitor/report', headers=headers, json=body).status_code == 200
        assert store.get('boss_delivery_monitor', 'one')['seen']  # Repeat poll is not a new reply.
        body['observations'][0].update(read=False, reply='')
        client.post('/api/extension/monitor/report', headers=headers, json=body)
        row = store.get('boss_delivery_monitor', 'one')
        assert row['read'] and row['reply'] and row['seen']
        assert client.post('/api/extension/monitor/targets', headers=headers).json()['targets'][0]['delivery_id'] == 'two'
        state = client.get('/api/boss/state').json()
        assert state['delivery_monitor'] and state['monitor_status']['status'] == 'ok'


def test_monitor_cannot_complete_a_send_or_bind_another_job(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        store.put('boss_monitor_control', {'id': 'main', 'enabled': True})
        store.put('boss_live_delivery', {'id': 'one', 'status': 'paused', 'actions': [], 'company': 'A', 'job_title': 'Python'})
        headers, _ = pair(client)
        payload = {'status': 'ok', 'observations': [{'delivery_id': 'one', 'company': 'A', 'title': 'Python', 'read': True, 'reply': 'hi'}]}
        assert client.post('/api/extension/monitor/report', headers=headers, json=payload).status_code == 200
        assert not store.all('boss_delivery_monitor')
        assert store.get('boss_live_delivery', 'one')['status'] == 'paused'
        store.put('boss_live_delivery', {'id': 'one', 'status': 'success', 'actions': [], 'company': 'A', 'job_title': 'Python'})
        payload['observations'][0]['company'] = 'B'
        client.post('/api/extension/monitor/report', headers=headers, json=payload)
        assert not store.all('boss_delivery_monitor')


def test_disabled_monitor_blocks_old_extensions_and_preserves_cached_history(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        store.put('boss_live_delivery', {'id': 'one', 'status': 'success', 'company': 'A', 'job_title': 'Python', 'actions': []})
        cached = {'id': 'one', 'read': True, 'reply': '历史回复', 'seen': True}
        store.put('boss_delivery_monitor', cached)
        headers, _ = pair(client)
        response = client.post('/api/extension/monitor/targets', headers=headers).json()
        assert response == {'enabled': False, 'targets': []}
        client.post('/api/extension/monitor/report', headers=headers, json={'status': 'unavailable', 'attempted_ids': ['one']})
        assert store.get('boss_delivery_monitor', 'one') == cached
        assert client.get('/api/boss/state').json()['monitor_enabled'] is False
        store.put('boss_monitor_control', {'id': 'main', 'enabled': True})
        assert client.post('/api/boss/monitor/disable').status_code == 403
        assert client.post('/api/boss/monitor/disable', headers=LOCAL).status_code == 200
        assert client.post('/api/extension/monitor/targets', headers=headers).json()['targets'] == []
    with TestClient(create_app(tmp_path)) as restarted:
        assert restarted.get('/api/boss/state').json()['monitor_enabled'] is False
        assert restarted.app.state.store.get('boss_delivery_monitor', 'one') == cached
