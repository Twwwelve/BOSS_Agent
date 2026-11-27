import hashlib

from fastapi.testclient import TestClient

from backend.api.main import create_app


LOCAL = {'X-Requested-With': 'BossAgent'}
EXT_ID = 'a' * 32
ORIGIN = 'chrome-extension://' + EXT_ID
URL = 'https://www.zhipin.com/job_detail/fixture_1.html'


def pair(client):
    setup = client.post('/api/extension/setup', headers=LOCAL)
    assert setup.status_code == 200
    code = setup.json()['pairing_code']
    headers = {'Origin': ORIGIN, 'X-Boss-Extension': EXT_ID, 'Authorization': 'Bearer ' + code}
    result = client.post('/api/extension/pair', headers=headers)
    assert result.status_code == 200
    return {**headers, 'Authorization': 'Bearer ' + result.json()['token']}, code


def capture(ident='a' * 32):
    return {'version': 1, 'capture_id': ident, 'page_url': URL + '?tracking=discard', 'page_kind': 'detail',
            'jobs': [{'url': URL, 'title': 'Python 工程师', 'company': '测试公司', 'salary': '10-15K',
                      'location': '上海', 'jd': '开发 Python 应用。此数据仅供测试。'}]}


def test_capture_pairing_idempotence_and_provenance(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        headers, code = pair(client)
        first = client.post('/api/extension/capture', headers=headers, json=capture())
        assert first.status_code == 200
        assert first.json()['count'] == 1
        assert client.post('/api/extension/capture', headers=headers, json=capture()).json()['duplicate']
        state = client.get('/api/boss/state').json()
        assert state['extension']['paired']
        assert state['jobs'][0]['capture_method'] == 'edge_extension'
        assert state['jobs'][0]['source_url'] == URL
        assert len(state['jobs']) == 1
        assert code not in str(state) and headers['Authorization'][7:] not in str(state)
        assert client.app.state.store.actions() == []
        assert client.app.state.store.deliveries() == []
        changed = capture()
        changed['jobs'][0]['title'] = '其他岗位'
        assert client.post('/api/extension/capture', headers=headers, json=changed).status_code == 409


def test_pairing_one_time_revoke_and_origin_boundaries(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        headers, code = pair(client)
        assert client.post('/api/extension/pair', headers={**headers, 'Authorization': 'Bearer ' + code}).status_code == 401
        for bad in ({}, {**headers, 'Origin': 'https://evil.example'},
                    {**headers, 'X-Boss-Extension': 'b'*32}, {**headers, 'Authorization': 'Bearer wrong'}):
            assert client.post('/api/extension/capture', headers=bad, json=capture()).status_code in (401, 403)
        # The bridge never grants extension access to settings, tasks or sending.
        for route in ('/api/settings', '/api/boss/send', '/api/extension/setup'):
            assert client.post(route, headers={**headers, **LOCAL}, json={}).status_code == 403
        assert client.post('/api/extension/revoke', headers=LOCAL).status_code == 200
        assert client.post('/api/extension/capture', headers=headers, json=capture()).status_code == 401
        assert not client.get('/api/boss/state').json()['extension']['paired']


def test_expired_pairing_and_cors(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        client.post('/api/extension/setup', headers=LOCAL)
        store = client.app.state.store
        entry = store.get('extension_auth', 'main')
        entry.update(pairing_hash=hashlib.sha256(b'expired').hexdigest(), expires_at='2000-01-01T00:00:00+00:00')
        store.put('extension_auth', entry)
        headers = {'Origin': ORIGIN, 'X-Boss-Extension': EXT_ID, 'Authorization': 'Bearer expired'}
        assert client.post('/api/extension/pair', headers=headers).status_code == 401
        preflight = client.options('/api/extension/capture', headers={'Origin': ORIGIN, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type,x-boss-extension'})
        assert preflight.status_code == 204
        assert preflight.headers['access-control-allow-origin'] == ORIGIN
        bad = client.options('/api/extension/capture', headers={'Origin': 'https://evil.example'})
        assert 'access-control-allow-origin' not in bad.headers


def test_invalid_payload_is_atomic_and_list_preserves_detail(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        headers, _ = pair(client)
        for mutate in (
            lambda p: p.update(page_url='https://evil.example/'),
            lambda p: p['jobs'][0].update(url='https://evil.example/job_detail/fixture_1.html'),
            lambda p: p['jobs'][0].update(url=URL.replace('fixture_1', 'wrong')),
            lambda p: p['jobs'][0].update(jd=''),
            lambda p: p.update(jobs=p['jobs'] * 61),
            lambda p: p['jobs'][0].update(source='DEMO'),
        ):
            payload = capture()
            mutate(payload)
            assert client.post('/api/extension/capture', headers=headers, json=payload).status_code in (400, 422)
            assert not client.get('/api/boss/state').json()['jobs']
        assert client.post('/api/extension/capture', headers=headers, json=capture()).status_code == 200
        listing = capture('b' * 32)
        listing.update(page_url='https://www.zhipin.com/web/geek/jobs?city=123', page_kind='list')
        listing['jobs'][0]['jd'] = ''
        assert client.post('/api/extension/capture', headers=headers, json=listing).status_code == 200
        job = client.get('/api/boss/state').json()['jobs'][0]
        assert job['jd'] == capture()['jobs'][0]['jd']
        assert client.post('/api/boss/send', headers=LOCAL).status_code == 409


def test_inline_detail_identity_and_reader_quality(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        headers, _ = pair(client)
        payload = capture()
        payload.update(reader_version='0.3.0', page_url='https://www.zhipin.com/web/geek/jobs', detail_url=URL)
        assert client.post('/api/extension/capture', headers=headers, json=payload).status_code == 200
        state = client.get('/api/boss/state').json()
        assert state['extension']['reader_version'] == '0.3.0'
        assert state['extension']['last_incomplete'] == 0
        assert state['jobs'][0]['detail_source_url'] == payload['page_url']
        assert state['jobs'][0]['detail_url'] == URL
        wrong = capture('b' * 32)
        wrong.update(reader_version='0.3.0', detail_url=URL.replace('fixture_1', 'other'))
        assert client.post('/api/extension/capture', headers=headers, json=wrong).status_code == 400
        incomplete = capture('c' * 32)
        incomplete.update(reader_version='0.3.0', page_kind='list', page_url='https://www.zhipin.com/web/geek/jobs')
        incomplete['jobs'][0].update(jd='', company='')
        result = client.post('/api/extension/capture', headers=headers, json=incomplete)
        assert result.status_code == 200
        assert result.json()['incomplete'] == 1
        job = client.get('/api/boss/state').json()['jobs'][0]
        assert job['detail_source_url'] == payload['page_url']
        assert job['company'] == '测试公司'  # Empty latest field never erases previous evidence.
