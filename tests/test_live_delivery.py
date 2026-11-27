import hashlib
import pytest
from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient

from backend.api.main import create_app
from backend.services.boss import save_jobs
from tests.test_boss import uploaded_profile, URL
from tests.test_extension import LOCAL, pair


def setup(client):
    from backend.agent.preparation import draft_digest
    store = client.app.state.store
    profile = uploaded_profile(client)
    job = save_jobs(store, [{'url': URL, 'title': '工程师', 'company': '测试公司', 'jd': 'Python'}])[0]
    response = client.post('/api/boss/preview', headers=LOCAL, json={'job_id': job['id'], 'profile_id': profile['id'], 'manual_greeting': '您好，想了解这个岗位。'})
    draft = response.json()
    draft.update(preparation_id='fixture-preparation', assessment={'grade': '可以尝试', 'reason': 'fixture', 'evidence': [], 'gaps': []}, job_snapshot=job, profile_snapshot=store.get('profile', profile['id']), model='fixture-only')
    draft['digest'] = draft_digest(draft)
    store.put('boss_draft', draft)
    headers, _ = pair(client)
    return store, draft, headers


def approval(draft):
    return {'draft_id': draft['id'], 'digest': draft['digest'], 'confirmed': True, 'platform_greeting_disabled': True}


def test_confirm_screened_preset_uses_existing_text_and_images_without_model(tmp_path, monkeypatch):
    from backend.integrations.ai import Analyzer
    from backend.domain.models import JobPreferences
    from backend.agent.preparation import application_profile

    with TestClient(create_app(tmp_path)) as client:
        store, prior, extension = setup(client)
        job = store.get('boss_job', prior['job_id'])
        profile = application_profile(store, store.get('profile', prior['profile_id']))
        conditions = JobPreferences.model_validate(profile.get('preferences') or {}).model_dump()
        store.put('boss_preparation', dict(id='screen', job_id=job['id'], profile_id=profile['id'],
            status='screened', model='fixture', assessment=prior['assessment'], job_snapshot=job,
            profile_snapshot=profile, conditions={**conditions, 'city': ''}))
        greeting = '您好，这是我的简历。'
        client.post('/api/boss/greeting-preset/save', headers=LOCAL, json={'text': greeting})
        state = client.get('/api/boss/state').json()
        assert state['greeting_preset']['text'] == greeting
        assert state['extension']['availability_check'] is True
        monkeypatch.setattr(Analyzer, 'greeting', lambda *_: pytest.fail('approval must reuse the text'))
        monkeypatch.setattr(Analyzer, 'assess_real', lambda *_: pytest.fail('approval must reuse screening'))
        path = '/api/boss/approve-screened'
        body = dict(screening_id='screen', job_id=job['id'], profile_id=profile['id'], greeting=greeting,
                    image_ids=[image['id'] for image in profile['images']], confirmed=True)
        assert client.post(path, json=body).status_code == 403
        assert client.post(path, headers=LOCAL, json={**body, 'confirmed': False}).status_code == 422
        assert client.post(path, headers=LOCAL, json={**body, 'image_ids': ['other.png']}).status_code == 409
        assert not store.all('boss_live_delivery')
        approved = client.post(path, headers=LOCAL, json=body)
        assert approved.status_code == 200, approved.text
        delivery = approved.json()
        frozen = store.get('boss_draft', delivery['draft_id'])
        assert delivery['status'] == 'approved' and all(a['status'] == 'PENDING' for a in delivery['actions'])
        assert frozen['greeting'] == greeting and frozen['images'] == profile['images']
        assert client.post(path, headers=LOCAL, json=body).json()['id'] == delivery['id']
        assert client.post('/api/extension/live/pending', headers=extension).json()['delivery']['id'] == delivery['id']
        store.put('boss_job', {**job, 'jd': '新 JD'})
        assert client.post(path, headers=LOCAL, json=body).status_code == 400


def test_new_chat_switch_is_explicit_and_never_reopens_a_claimed_delivery(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, draft, headers = setup(client)
        body = approval(draft)
        delivery = client.post('/api/boss/approve', headers=LOCAL, json={**body, 'existing_chat_only': True}).json()
        path = f"/api/boss/live/{delivery['id']}/allow-new-chat"
        for fields in ({'confirmed': False}, {'digest': '0'*64}):
            assert client.post(path, headers=LOCAL, json={**body, **fields}).status_code in (409, 422)
        assert client.post(path, headers=headers, json=body).status_code == 403
        row = store.get('boss_live_delivery', delivery['id'])
        store.put('boss_live_delivery', {**row, 'chat_open_source': None})
        assert client.post(path, headers=LOCAL, json=body).status_code == 409
        store.put('boss_live_delivery', row)
        claim_body = {'delivery_id': delivery['id'], 'job_url': URL, 'existing_chat_verified': True}
        assert client.post('/api/extension/live/claim', headers=headers, json=claim_body).status_code == 200
        assert client.post(path, headers=LOCAL, json=body).status_code == 409


def test_state_read_expires_unclaimed_approval_and_reapproval_is_idempotent(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, draft, headers = setup(client)
        expired = client.post('/api/boss/approve', headers=LOCAL, json=approval(draft)).json()
        row = store.get('boss_live_delivery', expired['id'])
        row['expires_at'] = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
        store.put('boss_live_delivery', row)

        state = client.get('/api/boss/state').json()
        assert state['live_deliveries'][0]['status'] == 'expired'
        assert store.get('boss_live_delivery', expired['id'])['status'] == 'expired'
        assert not any(item['status'] in ('approved', 'claimed', 'sending') for item in state['live_deliveries'])
        assert client.post('/api/extension/live/pending', headers=headers).json()['delivery'] is None
        assert client.post('/api/extension/live/claim', headers=headers,
                           json={'delivery_id': expired['id'], 'job_url': URL}).status_code == 409

        again = client.post('/api/boss/approve', headers=LOCAL, json=approval(draft))
        assert again.status_code == 200
        renewed = again.json()
        assert renewed['status'] == 'approved' and renewed['id'] != expired['id']
        repeated = client.post('/api/boss/approve', headers=LOCAL, json=approval(draft)).json()
        assert repeated['id'] == renewed['id']
        assert len([item for item in store.all('boss_live_delivery') if item['status'] == 'approved']) == 1


def test_approval_expiry_does_not_replace_claimed_execution_lease(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, draft, headers = setup(client)
        delivery = client.post('/api/boss/approve', headers=LOCAL, json=approval(draft)).json()
        lease, _ = claim(client, headers, delivery)
        row = store.get('boss_live_delivery', delivery['id'])
        row['expires_at'] = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
        row['lease_expires_at'] = (datetime.now(timezone.utc) + timedelta(minutes=2)).isoformat()
        store.put('boss_live_delivery', row)

        assert client.get('/api/boss/state').json()['live_deliveries'][0]['status'] == 'claimed'
        assert client.post('/api/extension/live/open', headers=headers, json={**lease, 'job_url': URL}).status_code == 200
        assert client.get('/api/boss/state').json()['live_deliveries'][0]['status'] == 'sending'

        row = store.get('boss_live_delivery', delivery['id'])
        row['lease_expires_at'] = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
        store.put('boss_live_delivery', row)
        assert client.get('/api/boss/state').json()['live_deliveries'][0]['status'] == 'paused'
        assert store.get('boss_live_delivery', delivery['id'])['open_authorized_at']


def test_preflight_error_preserves_approval_and_cannot_overwrite_a_claimed_delivery(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, draft, headers = setup(client)
        delivery = client.post('/api/boss/approve', headers=LOCAL, json=approval(draft)).json()
        path = '/api/extension/live/preflight-error'
        original = store.get('boss_live_delivery', delivery['id'])
        body = dict(delivery_id=delivery['id'], job_url=URL, error='打开聊天失败：页面尚未就绪')
        assert client.post(path, headers=LOCAL, json=body).status_code in (401, 403)
        assert client.post(path, headers=headers, json={**body, 'job_url': URL.replace('/job_detail/', '/job_detail/other_')}).status_code == 409
        result = client.post(path, headers=headers, json=body)
        assert result.status_code == 200, result.text
        row = store.get('boss_live_delivery', delivery['id'])
        assert row['status'] == 'approved' and row['error'] == body['error']
        assert row['digest'] == delivery['digest'] and row['actions'] == original['actions']
        lease, claimed = claim(client, headers, delivery)
        assert claimed['delivery']['error'] == ''
        assert client.post(path, headers=headers, json=body).json()['delivery']['status'] == 'claimed'
        assert store.get('boss_live_delivery', delivery['id'])['error'] == ''


def claim(client, headers, delivery):
    response = client.post('/api/extension/live/claim', headers=headers, json={'delivery_id': delivery['id'], 'job_url': URL})
    assert response.status_code == 200, response.text
    return {'delivery_id': delivery['id'], 'lease_token': response.json()['lease_token']}, response.json()


def test_approval_bound_to_exact_materials_and_one_claim(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, draft, headers = setup(client)
        assert client.post('/api/extension/live/pending', headers=headers).json()['delivery'] is None
        assert client.post('/api/boss/approve', headers=LOCAL, json={**approval(draft), 'confirmed': False}).status_code == 422
        assert client.post('/api/boss/approve', headers=LOCAL, json={**approval(draft), 'digest': 'a'*64}).status_code == 409
        assert client.post('/api/boss/approve', headers=headers, json=approval(draft)).status_code == 403
        approved = client.post('/api/boss/approve', headers=LOCAL, json={**approval(draft), 'platform_greeting_disabled': False})
        assert approved.status_code == 200, approved.text
        delivery = approved.json()
        assert client.post('/api/boss/approve', headers=LOCAL, json=approval(draft)).json()['id'] == delivery['id']
        assert client.post('/api/extension/live/claim', headers=headers, json={'delivery_id': delivery['id'], 'job_url': URL.replace('/job_detail/', '/job_detail/wrong_')}).status_code == 409
        lease, claimed = claim(client, headers, delivery)
        assert claimed['greeting'] == draft['greeting']
        assert len(claimed['images']) == 2
        assert client.post('/api/extension/live/claim', headers=headers, json={'delivery_id': delivery['id'], 'job_url': URL}).status_code == 409
        state = client.get('/api/boss/state').json()
        assert lease['lease_token'] not in str(state)
        assert 'lease_hash' not in str(state)
        assert client.post('/api/boss/send', headers=LOCAL).status_code == 409


def test_approval_for_chat_already_opened_by_user_requires_verified_job_and_never_opens(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, draft, headers = setup(client)
        body = {'draft_id': draft['id'], 'digest': draft['digest'], 'confirmed': True}
        opened = client.post('/api/boss/approve', headers=LOCAL, json={**body, 'existing_chat_only': True})
        assert opened.status_code == 200, opened.text
        row = opened.json()
        assert row['execution_mode'] == 'existing_chat' and row['chat_open_source'] == 'user_existing_chat'
        claim_body = {'delivery_id': row['id'], 'job_url': URL}
        assert client.post('/api/extension/live/claim', headers=headers, json=claim_body).status_code == 409
        claim_body['existing_chat_verified'] = True
        assert client.post('/api/extension/live/claim', headers=headers, json={**claim_body, 'job_url': URL.replace('/job_detail/', '/job_detail/other_')}).status_code == 409
        reply = client.post('/api/extension/live/claim', headers=headers, json=claim_body)
        assert reply.status_code == 200, reply.text
        lease = {'delivery_id': row['id'], 'lease_token': reply.json()['lease_token'], 'job_url': URL}
        assert client.post('/api/extension/live/open', headers=headers, json=lease).status_code == 409
        assert client.post('/api/extension/live/action', headers=headers, json={**lease, 'action_id': row['actions'][0]['id']}).status_code == 200
        assert store.get('boss_live_delivery', row['id'])['actions'][1]['attempts'] == 0


@pytest.mark.parametrize('image_binding', ['source_bytes', 'upload_dom'])
def test_all_actions_required_for_success_and_receipt_replay_is_idempotent(tmp_path, image_binding):
    with TestClient(create_app(tmp_path)) as client:
        store, draft, headers = setup(client)
        delivery = client.post('/api/boss/approve', headers=LOCAL, json=approval(draft)).json()
        lease, claimed = claim(client, headers, delivery)
        actions = claimed['actions']
        assert client.post('/api/extension/live/action', headers=headers, json={**lease, 'job_url': URL, 'action_id': actions[1]['id']}).status_code == 409
        for index, action in enumerate(actions):
            body = {**lease, 'job_url': URL, 'action_id': action['id']}
            started = client.post('/api/extension/live/action', headers=headers, json=body)
            assert started.status_code == 200, started.text
            expected = started.json()['action']['sha256']
            body['attempt_token'] = started.json()['attempt_token']
            if action['kind'] == 'image':
                media = client.post('/api/extension/live/image', headers=headers, json={**lease, 'action_id': action['id']})
                assert media.status_code == 200
                assert media.json()['sha256'] == expected
            receipt = {**body, 'outcome': 'confirmed', 'proof': {'message_id': f'new-{index}', 'before_ids': ['old'], 'content_sha256': expected, 'ack': 'unread'}}
            if action['kind'] == 'image':
                assert client.post('/api/extension/live/receipt', headers=headers, json=receipt).status_code == 409
                receipt['proof'].update(image_binding=image_binding, image_sha256=expected)
            bad = {**receipt, 'proof': {**receipt['proof'], 'message_id': 'old'}}
            assert client.post('/api/extension/live/receipt', headers=headers, json=bad).status_code == 409
            response = client.post('/api/extension/live/receipt', headers=headers, json=receipt)
            assert response.status_code == 200, response.text
            assert response.json()['delivery']['status'] == ('success' if index == len(actions)-1 else 'sending')
            assert client.post('/api/extension/live/receipt', headers=headers, json=receipt).status_code == 200
        assert client.get('/api/boss/state').json()['live_deliveries'][0]['status'] == 'success'
        # A changed text creates a new draft, but cannot bypass successful job cooldown.
        edited = client.post('/api/boss/drafts/' + draft['id'] + '/edit', headers=LOCAL, json={'greeting': '新的招呼语'}).json()
        assert edited['id'] != draft['id'] and edited['digest'] != draft['digest']
        assert client.post('/api/boss/approve', headers=LOCAL, json=approval(edited)).status_code == 409


def test_manual_image_review_records_evidence_without_reopening_or_resending(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, draft, headers = setup(client)
        delivery = client.post('/api/boss/approve', headers=LOCAL, json=approval(draft)).json()
        lease, claimed = claim(client, headers, delivery)
        actions = claimed['actions']
        review_route = f"/api/boss/live/{delivery['id']}/review-image"
        review = {'action_id': actions[-1]['id'], 'draft_id': draft['id'], 'digest': draft['digest'], 'delivered_in_chat': True}
        assert client.post(review_route, headers=LOCAL, json=review).status_code == 409
        assert client.post('/api/extension/live/open', headers=headers, json={**lease, 'job_url': URL}).status_code == 200
        for index, action in enumerate(actions):
            key = {**lease, 'job_url': URL, 'action_id': action['id']}
            attempted = client.post('/api/extension/live/action', headers=headers, json=key).json()
            sha = attempted['action']['sha256']
            if index < 2:
                proof = {'message_id': f'new-{index}', 'before_ids': [], 'content_sha256': sha, 'ack': 'sent'}
                if index == 1:
                    proof.update(image_binding='source_bytes', image_sha256=sha)
                outcome = {'outcome': 'confirmed', 'proof': proof}
            else:
                outcome = {'outcome': 'unknown', 'error': 'preview not verified'}
            receipt = {**key, 'attempt_token': attempted['attempt_token'], **outcome}
            assert client.post('/api/extension/live/receipt', headers=headers, json=receipt).status_code == 200
        original = store.get('boss_live_delivery', delivery['id'])
        assert original['status'] == 'unknown'
        assert client.post(review_route, headers=headers, json=review).status_code == 403
        assert client.post(review_route, headers=LOCAL, json={**review, 'digest': '0' * 64}).status_code == 409
        assert client.post(review_route, headers=LOCAL, json={**review, 'delivered_in_chat': False}).status_code == 409
        assert client.post(review_route, headers=LOCAL, json={**review, 'action_id': actions[0]['id']}).status_code == 409
        response = client.post(review_route, headers=LOCAL, json=review)
        assert response.status_code == 200, response.text
        assert response.json()['status'] == 'success'
        saved = store.get('boss_live_delivery', delivery['id'])
        assert saved['actions'][:-1] == original['actions'][:-1]
        reviewed = saved['actions'][-1]
        assert reviewed['status'] == 'CONFIRMED' and reviewed['confirmation_source'] == 'manual'
        assert reviewed['original_result_error'] == 'preview not verified' and 'proof' not in reviewed
        assert reviewed['attempts'] == 1 and reviewed['receipts'] == original['actions'][-1]['receipts']
        assert client.post(review_route, headers=LOCAL, json=review).json() == response.json()
        assert client.post('/api/extension/live/receipt', headers=headers, json=receipt).json()['delivery']['status'] == 'success'
        assert client.post('/api/extension/live/pending', headers=headers).json()['delivery'] is None


def test_failed_before_send_retries_but_uncertain_action_never_replays(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, draft, headers = setup(client)
        delivery = client.post('/api/boss/approve', headers=LOCAL, json=approval(draft)).json()
        lease, claimed = claim(client, headers, delivery)
        body = {**lease, 'job_url': URL, 'action_id': claimed['actions'][0]['id']}
        started = client.post('/api/extension/live/action', headers=headers, json=body)
        assert started.status_code == 200
        attempt_token = started.json()['attempt_token']
        failed = {**body, 'attempt_token': attempt_token, 'outcome': 'failed', 'error': '输入框不可用，未点击发送'}
        assert client.post('/api/extension/live/receipt', headers=headers, json=failed).json()['delivery']['status'] == 'sending'
        restarted = client.post('/api/extension/live/action', headers=headers, json=body)
        assert restarted.status_code == 200
        # Replayed old callback does not complete/change the new attempt.
        assert client.post('/api/extension/live/receipt', headers=headers, json=failed).json()['delivery']['actions'][0]['status'] == 'IN_FLIGHT'
        uncertain = {**body, 'attempt_token': restarted.json()['attempt_token'], 'outcome': 'unknown', 'error': '点击后回执未知'}
        assert client.post('/api/extension/live/receipt', headers=headers, json=uncertain).json()['delivery']['status'] == 'unknown'
        assert client.post('/api/extension/live/action', headers=headers, json=body).status_code == 409
        assert client.post('/api/extension/live/receipt', headers=headers, json=uncertain).status_code == 200
        edited = client.post('/api/boss/drafts/' + draft['id'] + '/edit', headers=LOCAL, json={'greeting': '另一个招呼语'}).json()
        assert client.post('/api/boss/approve', headers=LOCAL, json=approval(edited)).status_code == 409


def test_expiration_modified_image_and_bridge_auth(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, draft, headers = setup(client)
        delivery = client.post('/api/boss/approve', headers=LOCAL, json=approval(draft)).json()
        body = store.get('boss_live_delivery', delivery['id'])
        body['expires_at'] = (datetime.now(timezone.utc)-timedelta(minutes=1)).isoformat()
        store.put('boss_live_delivery', body)
        assert client.post('/api/extension/live/claim', headers=headers, json={'delivery_id': delivery['id'], 'job_url': URL}).status_code == 409
        for route in ('pending', 'claim', 'open', 'action', 'image', 'receipt', 'pause', 'probe'):
            result = client.post('/api/extension/live/' + route, json={})
            assert result.status_code in (401, 403, 422)
        (tmp_path/'assets'/draft['images'][0]['id']).write_bytes(b'changed')
        assert client.post('/api/boss/approve', headers=LOCAL, json=approval(draft)).status_code == 409


def test_restart_accepts_late_receipt_but_never_resumes_next_send(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, draft, headers = setup(client)
        delivery = client.post('/api/boss/approve', headers=LOCAL, json=approval(draft)).json()
        lease, claimed = claim(client, headers, delivery)
        body = {**lease, 'job_url': URL, 'action_id': claimed['actions'][0]['id']}
        started = client.post('/api/extension/live/action', headers=headers, json=body).json()
        client.app.state.live.recover()
        assert client.post('/api/extension/live/action', headers=headers, json=body).status_code == 409
        receipt = {**body, 'attempt_token': started['attempt_token'], 'outcome': 'confirmed', 'proof': {
            'message_id': 'sent-before-restart', 'before_ids': [], 'content_sha256': started['action']['sha256'], 'ack': 'sent'}}
        reconciled = client.post('/api/extension/live/receipt', headers=headers, json=receipt)
        assert reconciled.status_code == 200, reconciled.text
        assert reconciled.json()['delivery']['status'] == 'paused'
        assert reconciled.json()['delivery']['actions'][0]['status'] == 'CONFIRMED'
        assert client.post('/api/extension/live/receipt', headers=headers, json=receipt).status_code == 200
        assert client.post('/api/boss/live/' + delivery['id'] + '/cancel', headers=LOCAL).status_code == 409
        assert client.post('/api/extension/live/action', headers=headers, json={**lease, 'job_url': URL, 'action_id': claimed['actions'][1]['id']}).status_code == 409


def test_three_known_failures_pause_and_cancel_only_when_no_message_was_sent(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, draft, headers = setup(client)
        delivery = client.post('/api/boss/approve', headers=LOCAL, json=approval(draft)).json()
        lease, claimed = claim(client, headers, delivery)
        body = {**lease, 'job_url': URL, 'action_id': claimed['actions'][0]['id']}
        for index in range(3):
            started = client.post('/api/extension/live/action', headers=headers, json=body)
            assert started.status_code == 200
            receipt = {**body, 'attempt_token': started.json()['attempt_token'], 'outcome': 'failed', 'error': '未触发外发'}
            result = client.post('/api/extension/live/receipt', headers=headers, json=receipt)
            assert result.json()['delivery']['status'] == ('paused' if index == 2 else 'sending')
        assert client.post('/api/extension/live/action', headers=headers, json=body).status_code == 409
        assert client.post('/api/boss/live/' + delivery['id'] + '/cancel', headers=LOCAL).json()['status'] == 'cancelled'
        assert client.post('/api/boss/approve', headers=LOCAL, json=approval(draft)).json()['id'] != delivery['id']


def test_cancel_and_chat_open_authorization_are_mutually_exclusive(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, draft, headers = setup(client)
        delivery = client.post('/api/boss/approve', headers=LOCAL, json=approval(draft)).json()
        lease, _ = claim(client, headers, delivery)
        assert client.post('/api/boss/live/' + delivery['id'] + '/cancel', headers=LOCAL).status_code == 200
        assert client.post('/api/extension/live/open', headers=headers, json={**lease, 'job_url': URL}).status_code == 409
        other = client.post('/api/boss/approve', headers=LOCAL, json=approval(draft)).json()
        other_lease, _ = claim(client, headers, other)
        opened = client.post('/api/extension/live/open', headers=headers, json={**other_lease, 'job_url': URL})
        assert opened.status_code == 200, opened.text
        assert client.post('/api/boss/live/' + other['id'] + '/cancel', headers=LOCAL).status_code == 409
        assert client.post('/api/extension/live/open', headers=headers, json={**other_lease, 'job_url': URL}).status_code == 409


def test_lost_action_response_expires_to_unknown_without_server_restart(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, draft, headers = setup(client)
        delivery = client.post('/api/boss/approve', headers=LOCAL, json=approval(draft)).json()
        lease, claimed = claim(client, headers, delivery)
        body = {**lease, 'job_url': URL, 'action_id': claimed['actions'][0]['id']}
        assert client.post('/api/extension/live/action', headers=headers, json=body).status_code == 200
        record = store.get('boss_live_delivery', delivery['id'])
        record['lease_expires_at'] = (datetime.now(timezone.utc)-timedelta(seconds=1)).isoformat()
        store.put('boss_live_delivery', record)
        current = client.get('/api/boss/state').json()['live_deliveries'][0]
        assert current['status'] == 'unknown'
        assert current['actions'][0]['status'] == 'UNKNOWN'
        assert client.post('/api/extension/live/action', headers=headers, json=body).status_code == 409
