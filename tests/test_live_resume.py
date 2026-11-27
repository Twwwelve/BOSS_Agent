"""Only untouched, already-opened applications may receive a fresh confirmation."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from backend.api.main import create_app
from tests.test_live_delivery import setup, approval, claim, LOCAL, URL


@pytest.fixture
def paused(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, draft, headers = setup(client)
        delivery = client.post('/api/boss/approve', headers=LOCAL, json=approval(draft)).json()
        lease, _ = claim(client, headers, delivery)
        assert client.post('/api/extension/live/open', headers=headers, json={**lease, 'job_url': URL}).status_code == 200
        assert client.post('/api/extension/live/pause', headers=headers, json={**lease, 'error': '页面待核验'}).status_code == 200
        original = store.get('boss_live_delivery', delivery['id'])
        body = dict(draft_id=draft['id'], digest=draft['digest'], confirmed=True, existing_chat_only=True)
        yield client, store, draft, headers, lease, original, body


def resume(fixture, **changes):
    client, _, _, _, _, row, body = fixture
    return client.post('/api/boss/live/' + row['id'] + '/resume', headers=LOCAL, json={**body, **changes})


def test_reviewed_delivered_greeting_allows_only_pending_images(paused):
    client, store, _, headers, _, original, _ = paused
    assert resume(paused).status_code == 200
    target = {'delivery_id': original['id'], 'job_url': URL, 'existing_chat_verified': True}
    claimed = client.post('/api/extension/live/claim', headers=headers, json=target).json()
    key = dict(delivery_id=original['id'], lease_token=claimed['lease_token'], job_url=URL,
               action_id=original['actions'][0]['id'])
    attempt = client.post('/api/extension/live/action', headers=headers, json=key).json()
    assert client.post('/api/extension/live/receipt', headers=headers, json={
        **key, 'attempt_token': attempt['attempt_token'], 'outcome': 'unknown'}).status_code == 200
    assert resume(paused).status_code == 409
    reviewed = resume(paused, greeting_delivered=True)
    assert reviewed.status_code == 200, reviewed.text
    saved = store.get('boss_live_delivery', original['id'])
    assert saved['actions'][0]['confirmation_source'] == 'manual'
    assert 'proof' not in saved['actions'][0]
    assert saved['actions'][0]['attempts'] == 1
    assert saved['actions'][1] == original['actions'][1]
    claimed = client.post('/api/extension/live/claim', headers=headers, json=target).json()
    key['lease_token'] = claimed['lease_token']
    assert client.post('/api/extension/live/action', headers=headers, json=key).status_code == 409
    key['action_id'] = original['actions'][1]['id']
    assert client.post('/api/extension/live/action', headers=headers, json=key).status_code == 200


def test_known_text_preflight_failure_can_continue_without_erasing_attempts(paused):
    client, store, _, headers, _, original, _ = paused
    assert resume(paused).status_code == 200
    claimed = client.post('/api/extension/live/claim', headers=headers, json={
        'delivery_id': original['id'], 'job_url': URL, 'existing_chat_verified': True}).json()
    scope = dict(delivery_id=original['id'], lease_token=claimed['lease_token'])
    key = dict(**scope, job_url=URL, action_id=original['actions'][0]['id'])
    attempt = client.post('/api/extension/live/action', headers=headers, json=key).json()
    failure = '无法核验输入框中的原文或可用的发送按钮。请检查页面。'
    assert client.post('/api/extension/live/receipt', headers=headers, json={
        **key, 'attempt_token': attempt['attempt_token'], 'outcome': 'failed', 'error': failure}).status_code == 200
    assert client.post('/api/extension/live/pause', headers=headers, json={**scope, 'error': failure}).status_code == 200
    failed = store.get('boss_live_delivery', original['id'])
    for patch in ({'attempts': 3}, {'status': 'UNKNOWN'}, {'proof': {}}, {'receipts': {}}, {'error': 'unclassified'}):
        changed = deepcopy(failed)
        changed['actions'][0].update(patch)
        store.put('boss_live_delivery', changed)
        assert resume(paused).status_code == 409
    store.put('boss_live_delivery', failed)
    assert resume(paused).status_code == 200
    continued = store.get('boss_live_delivery', original['id'])
    assert continued['actions'] == failed['actions']
    assert continued['actions'][0]['attempts'] == 1
    assert client.post('/api/extension/live/action', headers=headers, json=key).status_code == 403
    next_claim = client.post('/api/extension/live/claim', headers=headers, json={
        'delivery_id': original['id'], 'job_url': URL, 'existing_chat_verified': True}).json()
    key['lease_token'] = next_claim['lease_token']
    assert client.post('/api/extension/live/action', headers=headers, json=key).status_code == 200
    assert store.get('boss_live_delivery', original['id'])['actions'][0]['attempts'] == 2


def test_resume_requires_new_explicit_local_confirmation(paused):
    client, store, _, headers, _, row, body = paused
    route = '/api/boss/live/' + row['id'] + '/resume'
    for invalid_headers in ({}, headers):
        assert client.post(route, headers=invalid_headers, json=body).status_code == 403
    for field in ('confirmed', 'existing_chat_only'):
        for bad in [False, 1, 'true', None]:
            assert resume(paused, **{field: bad}).status_code == 422
        assert client.post(route, headers=LOCAL, json={k: v for k, v in body.items() if k != field}).status_code == 422
    assert resume(paused, platform_greeting_disabled=True).status_code == 422
    assert store.get('boss_live_delivery', row['id']) == row
    assert resume(paused).status_code == 200


def test_resume_preserves_original_actions_and_rotates_execution_credentials(paused):
    client, store, _, headers, old_lease, original, _ = paused
    response = resume(paused)
    assert response.status_code == 200, response.text
    row = store.get('boss_live_delivery', original['id'])
    assert row['status'] == 'approved' and row['execution_mode'] == 'existing_chat'
    assert row['actions'] == original['actions']
    assert row['created_at'] == original['created_at']
    assert row['open_authorized_at'] == original['open_authorized_at']
    assert row['resumed_at'] and row['resume_count'] == 1 and row['error'] == ''
    assert 14 * 60 < (datetime.fromisoformat(row['expires_at']) - datetime.now(timezone.utc)).total_seconds() <= 15 * 60
    assert not any(key in row for key in ('lease_hash', 'extension_id', 'lease_expires_at'))
    old_action = {**old_lease, 'job_url': URL, 'action_id': row['actions'][0]['id']}
    assert client.post('/api/extension/live/action', headers=headers, json=old_action).status_code == 403
    assert client.post('/api/extension/live/open', headers=headers, json={**old_lease, 'job_url': URL}).status_code == 403
    assert resume(paused).json() == response.json(), 'duplicate confirmation must not renew expiry or count'
    assert store.get('boss_live_delivery', original['id']) == row
    claim_body = {'delivery_id': row['id'], 'job_url': URL}
    assert client.post('/api/extension/live/claim', headers=headers, json=claim_body).status_code == 409
    assert client.post('/api/extension/live/claim', headers=headers, json={**claim_body, 'existing_chat_verified': False}).status_code == 409
    for bad in [1, 'true', None]:
        assert client.post('/api/extension/live/claim', headers=headers, json={**claim_body, 'existing_chat_verified': bad}).status_code == 422
    claimed = client.post('/api/extension/live/claim', headers=headers, json={**claim_body, 'existing_chat_verified': True})
    assert claimed.status_code == 200, claimed.text
    new_lease = {**old_lease, 'lease_token': claimed.json()['lease_token']}
    assert new_lease['lease_token'] != old_lease['lease_token']
    assert client.post('/api/extension/live/action', headers=headers, json=old_action).status_code == 403
    assert client.post('/api/extension/live/open', headers=headers, json={**new_lease, 'job_url': URL}).status_code == 409
    assert client.post('/api/extension/live/action', headers=headers, json={**new_lease, 'job_url': URL, 'action_id': row['actions'][1]['id']}).status_code == 409
    action = client.post('/api/extension/live/action', headers=headers, json={**new_lease, 'job_url': URL, 'action_id': row['actions'][0]['id']})
    assert action.status_code == 200, action.text


def test_existing_chat_mode_never_allows_open_even_if_open_timestamp_is_missing(paused):
    client, store, _, headers, _, original, _ = paused
    assert resume(paused).status_code == 200
    claimed = client.post('/api/extension/live/claim', headers=headers, json={
        'delivery_id': original['id'], 'job_url': URL, 'existing_chat_verified': True}).json()
    row = store.get('boss_live_delivery', original['id'])
    row.pop('open_authorized_at')
    store.put('boss_live_delivery', row)
    lease = {'delivery_id': row['id'], 'lease_token': claimed['lease_token']}
    assert client.post('/api/extension/live/open', headers=headers, json={**lease, 'job_url': URL}).status_code == 409
    assert client.post('/api/extension/live/action', headers=headers, json={**lease, 'job_url': URL, 'action_id': row['actions'][0]['id']}).status_code == 409


@pytest.mark.parametrize('status', ['unknown', 'claimed', 'sending', 'success', 'cancelled', 'approved', 'expired'])
def test_resume_rejects_other_states_and_unopened_chat(paused, status):
    _, store, _, _, _, original, _ = paused
    row = {**original, 'status': status}
    store.put('boss_live_delivery', row)
    assert resume(paused).status_code == 409
    assert store.get('boss_live_delivery', row['id']) == row
    row['status'] = 'paused'
    row.pop('open_authorized_at')
    store.put('boss_live_delivery', row)
    assert resume(paused).status_code == 409


@pytest.mark.parametrize('patch', [
    {'status': 'UNKNOWN'}, {'status': 'IN_FLIGHT'}, {'status': 'CONFIRMED'}, {'status': 'FAILED'},
    {'attempts': 1}, {'attempts': False}, {'attempts': -1},
    {'proof': {}}, {'attempt_hash': ''}, {'receipts': {'old': {}}}, {'receipts': None},
    {'sha256': 'a' * 64}, {'id': 'other:0'}, {'seq': 2}, {'seq': False},
    {'kind': 'image'}, {'image_id': 'other.png'}, {'text': 'changed text'}, {'error': 'old error'},
])
def test_resume_rejects_changed_or_previously_attempted_actions(paused, patch):
    _, store, _, _, _, original, _ = paused
    row = deepcopy(original)
    row['actions'][0].update(patch)
    store.put('boss_live_delivery', row)
    assert resume(paused).status_code == 409
    assert store.get('boss_live_delivery', row['id']) == row


def test_resume_rejects_wrong_materials_missing_steps_and_changed_image_bytes(paused):
    _, store, draft, _, _, original, _ = paused
    for changes in [{'draft_id': 'another'}, {'digest': 'a' * 64}]:
        assert resume(paused, **changes).status_code == 409
    for change in ('missing_image', 'duplicate', 'image_id', 'image_sha', 'job_url', 'job_id'):
        row = deepcopy(original)
        if change == 'missing_image': row['actions'].pop()
        elif change == 'duplicate': row['actions'].append(deepcopy(row['actions'][0]))
        elif change == 'image_id': row['actions'][1]['image_id'] = draft['images'][1]['id']
        elif change == 'image_sha': row['actions'][1]['sha256'] = 'b' * 64
        elif change == 'job_url': row['job_url'] = URL.replace('.html', '_other.html')
        else: row['job_id'] = 'other'
        store.put('boss_live_delivery', row)
        assert resume(paused).status_code == 409, change
    store.put('boss_live_delivery', original)
    (store.root / 'assets' / draft['images'][0]['id']).write_bytes(b'changed image')
    assert resume(paused).status_code == 409
    assert store.get('boss_live_delivery', original['id']) == original


def test_resume_rechecks_actions_at_claim_and_before_begin(paused):
    client, store, _, headers, _, original, _ = paused
    assert resume(paused).status_code == 200
    approved = store.get('boss_live_delivery', original['id'])
    tampered = deepcopy(approved)
    tampered['actions'][0]['sha256'] = 'f' * 64
    store.put('boss_live_delivery', tampered)
    claim_body = dict(delivery_id=original['id'], job_url=URL, existing_chat_verified=True)
    assert client.post('/api/extension/live/claim', headers=headers, json=claim_body).status_code == 409
    store.put('boss_live_delivery', approved)
    claimed = client.post('/api/extension/live/claim', headers=headers, json=claim_body).json()
    tampered = store.get('boss_live_delivery', original['id'])
    tampered['actions'][1]['image_id'] = 'changed.png'
    store.put('boss_live_delivery', tampered)
    lease = dict(delivery_id=original['id'], lease_token=claimed['lease_token'], job_url=URL)
    assert client.post('/api/extension/live/action', headers=headers, json={**lease, 'action_id': original['actions'][0]['id']}).status_code == 409


def test_expired_existing_chat_confirmation_can_be_reconfirmed_without_new_delivery(paused):
    client, store, draft, _, _, original, _ = paused
    assert resume(paused).status_code == 200
    row = store.get('boss_live_delivery', original['id'])
    row['expires_at'] = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
    store.put('boss_live_delivery', row)
    assert client.get('/api/boss/state').json()['live_deliveries'][0]['status'] == 'expired'
    assert client.post('/api/boss/approve', headers=LOCAL, json=approval(draft)).status_code == 409
    again = resume(paused)
    assert again.status_code == 200, again.text
    assert again.json()['resume_count'] == 2
    assert again.json()['id'] == original['id']
    assert store.get('boss_live_delivery', original['id'])['actions'] == original['actions']
    assert len(store.all('boss_live_delivery')) == 1


def test_existing_chat_requires_every_action_receipt_before_success(paused):
    client, store, _, headers, _, original, _ = paused
    assert resume(paused).status_code == 200
    claimed = client.post('/api/extension/live/claim', headers=headers, json={
        'delivery_id': original['id'], 'job_url': URL, 'existing_chat_verified': True}).json()
    lease = dict(delivery_id=original['id'], lease_token=claimed['lease_token'], job_url=URL)
    for index, action in enumerate(claimed['actions']):
        request = {**lease, 'action_id': action['id']}
        started = client.post('/api/extension/live/action', headers=headers, json=request)
        assert started.status_code == 200, started.text
        proof = dict(message_id=f'existing-chat-{index}', before_ids=['platform-greeting'],
                     content_sha256=started.json()['action']['sha256'], ack='sent')
        if action['kind'] == 'image':
            media = client.post('/api/extension/live/image', headers=headers, json={
                'delivery_id': original['id'], 'lease_token': claimed['lease_token'], 'action_id': action['id']})
            assert media.status_code == 200
            proof.update(image_binding='source_bytes', image_sha256=media.json()['sha256'])
        response = client.post('/api/extension/live/receipt', headers=headers, json={
            **request, 'attempt_token': started.json()['attempt_token'], 'outcome': 'confirmed', 'proof': proof})
        assert response.status_code == 200, response.text
        assert response.json()['delivery']['status'] == ('success' if index == len(claimed['actions']) - 1 else 'sending')
    final = store.get('boss_live_delivery', original['id'])
    assert all(action['status'] == 'CONFIRMED' and action['attempts'] == 1 for action in final['actions'])
    assert final['open_authorized_at'] == original['open_authorized_at']
    assert resume(paused).status_code == 409


@pytest.mark.parametrize('status', ['approved', 'claimed', 'sending', 'success'])
def test_resume_honors_other_active_delivery_and_same_job_cooldown(paused, status):
    _, store, _, _, _, original, _ = paused
    other = deepcopy(original)
    other.update(id='other', draft_id='other-draft', status=status,
                 completed_at=datetime.now(timezone.utc).isoformat(),
                 expires_at=(datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat())
    if status != 'success': other['job_id'] = 'other-job'
    store.put('boss_live_delivery', other)
    assert resume(paused).status_code == 409
    assert store.get('boss_live_delivery', original['id']) == original
    if status == 'success':
        other['completed_at'] = (datetime.now(timezone.utc) - timedelta(hours=73)).isoformat()
        store.put('boss_live_delivery', other)
        assert resume(paused).status_code == 200
