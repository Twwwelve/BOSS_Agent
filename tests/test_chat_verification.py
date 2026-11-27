"""Read-only chat identity diagnostics must never authorize delivery."""
import pytest
from fastapi.testclient import TestClient

from backend.api.main import create_app
from tests.test_extension import LOCAL, URL, pair


ROUTE = '/api/extension/live/verification'
KIND = 'boss_chat_verification'


def payload(**changes):
    return dict(run_id='1' * 32, reader_version='0.6.6', stage='source',
                outcome='running', seq=0, **changes)


@pytest.fixture
def verification_client(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        headers, _ = pair(client)
        yield client, headers, client.app.state.store


def test_verification_requires_current_paired_extension(verification_client):
    client, headers, store = verification_client
    for invalid in ({}, LOCAL, {**headers, 'Authorization': 'Bearer invalid'},
                    {**headers, 'X-Boss-Extension': 'b' * 32},
                    {**headers, 'Origin': 'https://evil.example'}):
        assert client.post(ROUTE, headers=invalid, json=payload()).status_code in (401, 403)
    assert store.all(KIND) == []


def test_verification_records_only_summary_and_is_exposed_in_state(verification_client):
    client, headers, store = verification_client
    probe = {'id': 'main', 'can_text': False, 'notes': ['existing probe']}
    store.put('boss_send_probe', probe)
    response = client.post(ROUTE, headers=headers, json=payload())
    assert response.status_code == 200, response.text
    first = response.json()['verification']
    assert first['id'] == first['run_id'] == '1' * 32
    assert first['code'] == first['job_url'] == ''
    assert first['page_kind'] == 'unknown' and first['target_kind'] == 'none'
    assert first['created_tab_count'] == first['linked_tab_count'] == 0
    assert first['read_at']
    complete = {**payload(), 'seq': 5, 'stage': 'complete', 'outcome': 'verified',
                'page_kind': 'chat', 'created_tab_count': 1, 'linked_tab_count': 1,
                'target_kind': 'job', 'job_url': URL + '?token=private#session'}
    response = client.post(ROUTE, headers=headers, json=complete)
    assert response.status_code == 200, response.text
    saved = response.json()['verification']
    assert saved['job_url'] == URL and 'private' not in str(saved)
    assert client.get('/api/boss/state').json()['chat_verifications'] == [saved]
    assert store.get('boss_send_probe', 'main') == probe
    assert store.all('boss_live_delivery') == []
    assert store.actions() == [] and store.deliveries() == []
    with store.tx() as db:
        assert db.execute('SELECT COUNT(*) FROM send_log').fetchone()[0] == 0


def test_verification_rejects_out_of_order_updates_and_terminal_regression(verification_client):
    client, headers, store = verification_client
    current = {**payload(), 'seq': 3, 'stage': 'wait_detail', 'page_kind': 'chat'}
    first = client.post(ROUTE, headers=headers, json=current).json()['verification']
    for earlier in [payload(), {**current, 'stage': 'source'}]:
        assert client.post(ROUTE, headers=headers, json=earlier).json()['verification'] == first
    for outcome in ('failed', 'verified'):
        run_id = ('a' if outcome == 'failed' else 'b') * 32
        final = {**current, 'run_id': run_id, 'outcome': outcome, 'seq': 4,
                 'code': 'detail_timeout' if outcome == 'failed' else ''}
        saved = client.post(ROUTE, headers=headers, json=final).json()['verification']
        assert client.post(ROUTE, headers=headers, json=final).json()['verification'] == saved
        late = {**final, 'seq': 50, 'outcome': 'running', 'stage': 'complete'}
        assert client.post(ROUTE, headers=headers, json=late).json()['verification'] == saved
        assert store.get(KIND, run_id) == saved


def test_verification_keeps_only_ten_latest_runs(verification_client):
    client, headers, store = verification_client
    for number in range(12):
        body = {**payload(), 'run_id': f'{number:032x}', 'outcome': 'failed', 'code': 'detail_timeout'}
        assert client.post(ROUTE, headers=headers, json=body).status_code == 200
    saved = store.all(KIND)
    assert [row['run_id'] for row in saved] == [f'{number:032x}' for number in reversed(range(2, 12))]
    assert len(client.get('/api/boss/state').json()['chat_verifications']) == 10


@pytest.mark.parametrize('patch', [
    {'run_id': 'x' * 32}, {'run_id': 'a' * 31}, {'run_id': 1},
    {'reader_version': 'x' * 21}, {'reader_version': 6},
    {'stage': 'send'}, {'outcome': 'approved'},
    {'code': 'Private message'}, {'code': 'a' * 65}, {'code': None},
    {'page_kind': 'https://private.example'}, {'target_kind': 'raw_url'},
    {'seq': -1}, {'seq': 51}, {'seq': '1'}, {'seq': True},
    {'created_tab_count': -1}, {'created_tab_count': 21}, {'created_tab_count': '1'},
    {'linked_tab_count': True}, {'linked_tab_count': 21}, {'linked_tab_count': None},
    {'job_url': 'https://user@www.zhipin.com/job_detail/a.html'},
    {'job_url': 'https://:private@www.zhipin.com/job_detail/a.html'},
    {'job_url': 'https://evil.example/job_detail/a.html'},
    {'job_url': 'https://www.zhipin.com/web/geek/chat'},
    {'job_url': 'javascript:alert(1)'},
    {'error': 'Private message'}, {'message': 'Private message'},
    {'html': '<div>Private message</div>'}, {'can_text': True},
])
def test_verification_rejects_arbitrary_content_and_invalid_fields(verification_client, patch):
    client, headers, store = verification_client
    assert client.post(ROUTE, headers=headers, json=payload()).status_code == 200
    before = store.all(KIND)
    response = client.post(ROUTE, headers=headers, json={**payload(), **patch})
    assert response.status_code == 422, response.text
    assert store.all(KIND) == before
    assert store.all('boss_live_delivery') == []
