from fastapi.testclient import TestClient

from backend.api.main import create_app
from tests.test_extension import pair, capture


def diagnostic(**changes):
    return {'reader_version': '0.6.1', 'page_url': 'https://www.zhipin.com/web/geek/jobs?query=private#private',
            'mode': 'scan-detail', 'expected_url': 'https://www.zhipin.com/job_detail/test.html?tracking=drop',
            'reason_code': 'missing_identity', 'message': '详情没有唯一岗位链接', 'panel_count': 1,
            'nodes': [{'tag': 'h2', 'class_name': 'job-name', 'text': '开发实习生',
                       'link': 'https://www.zhipin.com/job_detail/test.html?token=drop', 'job_id': 'test', 'jd_length': 0}],
            **changes}


def test_failure_diagnostic_is_authenticated_bounded_and_never_imports_a_job(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        headers, _ = pair(client)
        bad = client.post('/api/extension/diagnostic', json=diagnostic())
        assert bad.status_code in (401, 403)
        assert client.post('/api/extension/diagnostic', headers={**headers, 'Authorization': 'Bearer wrong'}, json=diagnostic()).status_code == 401
        assert client.post('/api/extension/diagnostic', headers={**headers, 'Origin': 'https://attacker.example'}, json=diagnostic()).status_code == 403
        response = client.post('/api/extension/diagnostic', headers=headers, json=diagnostic())
        assert response.status_code == 200
        state = client.get('/api/boss/state').json()
        saved = state['read_diagnostics'][0]
        assert '?' not in saved['page_url'] and '#' not in saved['page_url']
        assert '?' not in saved['expected_url'] and '?' not in saved['nodes'][0]['link']
        assert state['extension']['read_problem']['reason_code'] == 'missing_identity'
        assert state['jobs'] == [] and state['live_deliveries'] == []
        assert headers['Authorization'][7:] not in str(state)
        assert client.post('/api/extension/diagnostic', headers=headers, json=diagnostic(message='另一条错误')).status_code == 200
        assert len(client.get('/api/boss/state').json()['read_diagnostics']) == 1


def test_diagnostic_rejects_unrelated_pages_links_and_large_payloads(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        headers, _ = pair(client)
        for change in ({'page_url': 'https://www.zhipin.com/web/geek/chat'},
                       {'page_url': 'https://example.com/job_detail/test.html'},
                       {'expected_url': 'https://example.com/job_detail/test.html'},
                       {'nodes': [{**diagnostic()['nodes'][0], 'link': 'https://example.com/private'}]}):
            assert client.post('/api/extension/diagnostic', headers=headers, json=diagnostic(**change)).status_code == 400
        for change in ({'nodes': diagnostic()['nodes'] * 41}, {'message': 'x' * 301},
                       {'nodes': [{**diagnostic()['nodes'][0], 'html': '<input value="secret">'}]}, {'cookies': 'secret'}):
            assert client.post('/api/extension/diagnostic', headers=headers, json=diagnostic(**change)).status_code == 422
        assert client.get('/api/boss/state').json()['read_diagnostics'] == []


def test_successful_detail_resolves_stale_read_problem(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        headers, _ = pair(client)
        client.post('/api/extension/diagnostic', headers=headers, json=diagnostic())
        assert client.post('/api/extension/capture', headers=headers, json=capture()).status_code == 200
        assert client.get('/api/boss/state').json()['extension']['read_problem'] is None
