from copy import deepcopy

import pytest
from fastapi.testclient import TestClient

from backend.api.main import create_app
from tests.test_extension import pair, URL


ROUTE = '/api/extension/live/probe'


def payload(**changes):
    return {'page_url': 'https://www.zhipin.com/web/geek/chat', 'job_url': URL,
            'can_open': False, 'can_text': False, 'can_image': False, 'can_ack': False,
            'reader_version': '0.6.2', **changes}


@pytest.fixture
def probe_client(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        headers, _ = pair(client)
        yield client, headers, client.app.state.store


def test_probe_requires_current_paired_extension(probe_client):
    client, headers, store = probe_client
    for invalid in ({}, {**headers, 'Authorization': 'Bearer invalid'},
                    {**headers, 'X-Boss-Extension': 'b' * 32}):
        assert client.post(ROUTE, headers=invalid, json=payload()).status_code in (401, 403)
    assert store.all('boss_send_probe') == []


def test_old_probe_remains_compatible_and_removes_query_tokens(probe_client):
    client, headers, store = probe_client
    response = client.post(ROUTE, headers=headers, json=payload(
        page_url='https://www.zhipin.com/web/geek/chat?token=private#session',
        job_url=URL + '?securityId=private#tracking'))
    assert response.status_code == 200
    row = store.get('boss_send_probe', 'main')
    assert row['page_url'] == 'https://www.zhipin.com/web/geek/chat'
    assert row['job_url'] == URL
    assert row.get('diagnostics') is None
    assert row.get('controls') is None
    assert 'private' not in str(row)


def test_probe_controls_are_observations_without_send_authorization(probe_client):
    client, headers, store = probe_client
    response = client.post(ROUTE, headers=headers, json=payload(controls={
        'chat_found': True, 'editor_found': True, 'image_input_found': True,
        'send_button_found': True, 'view_job_available': True,
    }))
    assert response.status_code == 200, response.text
    row = store.get('boss_send_probe', 'main')
    assert row['controls'] == {
        'chat_found': True, 'job_card_found': False, 'editor_found': True,
        'image_input_found': True, 'send_button_found': True, 'view_job_available': True,
    }
    assert all(row[name] is False for name in ('can_open', 'can_text', 'can_image', 'can_ack'))
    assert store.all('boss_live_delivery') == []
    assert store.actions() == [] and store.deliveries() == []
    assert client.post(ROUTE, headers=headers, json=payload(controls={})).status_code == 200
    assert set(store.get('boss_send_probe', 'main')['controls'].values()) == {False}
    assert client.post(ROUTE, headers=headers, json=payload()).status_code == 200
    assert store.get('boss_send_probe', 'main').get('controls') is None


@pytest.mark.parametrize('controls', [
    {'text': 'private message'}, {'chat_found': True, 'message': 'private message'},
    {'chat_found': 'true'}, {'editor_found': 1}, {'send_button_found': 0},
    {'job_card_found': None}, {'view_job_available': []}, {'image_input_found': {}},
])
def test_probe_controls_reject_extra_content_and_non_boolean_values(probe_client, controls):
    client, headers, store = probe_client
    assert client.post(ROUTE, headers=headers, json=payload()).status_code == 200
    before = store.get('boss_send_probe', 'main')
    assert client.post(ROUTE, headers=headers, json=payload(controls=controls)).status_code == 422
    assert store.get('boss_send_probe', 'main') == before
    assert store.all('boss_live_delivery') == []


def test_bounded_diagnostics_save_only_one_probe_and_canonical_urls(probe_client):
    client, headers, store = probe_client
    nodes = [
        {'kind': 'container', 'tag': 'div', 'class_name': 'chat-dialog', 'parent_classes': ['chat-area', 'main']},
        {'kind': 'editor', 'tag': 'div', 'class_name': 'editor', 'editable': True},
        {'kind': 'file', 'tag': 'input', 'input_type': 'file', 'accept': 'image/png, image/jpeg,.jpg'},
        {'kind': 'control', 'tag': 'button', 'label': '发送'},
        {'kind': 'job_link', 'tag': 'a', 'label': '查看职位', 'job_url': URL + '?tracking=private#hash'},
        {'kind': 'status', 'tag': 'span', 'label': '已送达'},
    ]
    body = payload(diagnostics={'version': 1, 'nodes': nodes * 10})
    response = client.post(ROUTE, headers=headers, json=body)
    assert response.status_code == 200, response.text
    saved = response.json()['probe']
    assert len(saved['diagnostics']['nodes']) == 60
    assert saved['diagnostics']['nodes'][4]['job_url'] == URL
    assert saved['diagnostics']['nodes'][0]['label'] == ''
    assert saved['diagnostics']['nodes'][0]['editable'] is False
    assert saved['can_image'] is False
    assert 'private' not in str(saved)
    assert store.get('boss_send_probe', 'main') == saved
    assert client.post(ROUTE, headers=headers, json=payload()).status_code == 200
    assert len(store.all('boss_send_probe')) == 1
    assert store.get('boss_send_probe', 'main').get('diagnostics') is None
    assert store.all('boss_live_delivery') == []


@pytest.mark.parametrize('field', ['message', 'text', 'value', 'html'])
@pytest.mark.parametrize('level', ['node', 'diagnostics', 'probe'])
def test_probe_rejects_arbitrary_content_fields(probe_client, field, level):
    client, headers, store = probe_client
    assert client.post(ROUTE, headers=headers, json=payload()).status_code == 200
    before = store.get('boss_send_probe', 'main')
    body = payload(diagnostics={'version': 1, 'nodes': [{'kind': 'editor'}]})
    target = body if level == 'probe' else body['diagnostics'] if level == 'diagnostics' else body['diagnostics']['nodes'][0]
    target[field] = 'private chat content'
    assert client.post(ROUTE, headers=headers, json=body).status_code == 422
    assert store.get('boss_send_probe', 'main') == before


@pytest.mark.parametrize('job_url', [
    'https://evil.example/job_detail/a.html',
    'https://www.zhipin.com/web/geek/chat',
    'https://www.zhipin.com.evil.example/job_detail/a.html',
    'https://user@www.zhipin.com/job_detail/a.html',
    'https://:private@www.zhipin.com/job_detail/a.html',
    'javascript:alert(1)',
    'https://www.zhipin.com/job_detail/a.html/more',
])
def test_diagnostic_job_links_require_canonical_boss_job_identity(probe_client, job_url):
    client, headers, store = probe_client
    body = payload(diagnostics={'version': 1, 'nodes': [{'kind': 'job_link', 'job_url': job_url}]})
    assert client.post(ROUTE, headers=headers, json=body).status_code == 422
    assert store.all('boss_send_probe') == []


@pytest.mark.parametrize('patch', [
    {'tag': 'div' * 11}, {'tag': '按钮'}, {'tag': '<div>'},
    {'class_name': 'x' * 301}, {'parent_classes': ['a'] * 5}, {'parent_classes': ['x' * 301]},
    {'label': '招聘者私人消息'}, {'input_type': 'password=private'}, {'input_type': 'a' * 31},
    {'accept': 'image/' + 'a' * 115}, {'accept': 'private chat text'}, {'editable': 'true'},
])
def test_diagnostic_node_fields_are_bounded_structure(probe_client, patch):
    client, headers, store = probe_client
    body = payload(diagnostics={'version': 1, 'nodes': [{'kind': 'editor', **deepcopy(patch)}]})
    assert client.post(ROUTE, headers=headers, json=body).status_code == 422
    assert store.all('boss_send_probe') == []


def test_probe_rejects_more_than_sixty_nodes_and_unknown_version(probe_client):
    client, headers, store = probe_client
    for diagnostics in ({'version': 1, 'nodes': [{'kind': 'container'}] * 61},
                        {'version': 2, 'nodes': []}):
        assert client.post(ROUTE, headers=headers, json=payload(diagnostics=diagnostics)).status_code == 422
    assert store.all('boss_send_probe') == []


def test_observed_controls_do_not_grant_identity_or_delivery(probe_client):
    client, headers, store = probe_client
    controls = dict(chat_found=True, job_card_found=True, editor_found=True,
                    image_input_found=True, send_button_found=True, view_job_available=True)
    response = client.post(ROUTE, headers=headers, json=payload(job_url='', controls=controls))
    assert response.status_code == 200, response.text
    saved = store.get('boss_send_probe', 'main')
    assert saved['controls'] == controls
    assert saved['job_url'] == ''
    assert not any(saved[key] for key in ('can_open', 'can_text', 'can_image', 'can_ack'))
    assert store.all('boss_live_delivery') == []
    for invalid in ({**controls, 'editor_found': 'true'}, {**controls, 'message': 'private text'}):
        assert client.post(ROUTE, headers=headers, json=payload(controls=invalid)).status_code == 422
    assert store.get('boss_send_probe', 'main') == saved
