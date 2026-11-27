import copy
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from backend.api.main import create_app
from backend.agent.preparation import application_profile
from backend.domain.models import JobPreferences
from backend.services.boss import save_jobs
from tests.test_live_delivery import setup
from tests.test_extension import LOCAL


def seed(client, count=3):
    store, draft, headers = setup(client)
    profile = store.get('profile', draft['profile_id'])
    profile['greeting'] = '您好，这是我的 PNG 简历。'
    store.put('profile', profile)
    snapshot = application_profile(store, profile)
    jobs = [store.get('boss_job', draft['job_id'])]
    for index in range(1, count):
        jobs.extend(save_jobs(store, [{'url': f'https://www.zhipin.com/job_detail/batch_{index}.html', 'title': f'AI 岗位 {index}', 'company': '测试公司', 'jd': 'Python'}]))
    for index, job in enumerate(jobs):
        store.put('boss_preparation', dict(id=f'screen-{index}', job_id=job['id'], profile_id=profile['id'], status='screened', screen_only=True,
            created_at=f'2026-11-19T00:00:{index:02d}+00:00', model='fixture', assessment=draft['assessment'], job_snapshot=job,
            profile_snapshot=snapshot, conditions={**JobPreferences().model_dump(), 'city': ''}))
    return store, profile, jobs, headers


def preview(client, profile, limit=2):
    response = client.post('/api/boss/batch-deliveries/preview', headers=LOCAL, json={'profile_id': profile['id'], 'limit': limit})
    assert response.status_code == 200, response.text
    return response.json()


def start(client, batch):
    response = client.post(f"/api/boss/batch-deliveries/{batch['id']}/start", headers=LOCAL, json={'digest': batch['digest'], 'confirmed': True})
    assert response.status_code == 200, response.text
    return response.json()


def lease(client, batch, headers):
    response = client.post('/api/extension/batch/claim', headers=headers, json={'batch_id': batch['id']})
    assert response.status_code == 200, response.text
    return {'batch_id': batch['id'], 'lease_token': response.json()['lease_token']}


def next_delivery(client, store, key, headers):
    path = '/api/extension/batch/next'
    first = client.post(path, headers=headers, json=key)
    assert first.status_code == 200, first.text
    value = first.json()
    if value.get('check_job_id'):
        job = store.get('boss_job', value['check_job_id'])
        check_id = uuid4().hex
        store.put('boss_job', {**job, 'availability': 'open', 'availability_check_id': check_id})
        value = client.post(path, headers=headers, json={**key, 'job_id': job['id'], 'availability_check_id': check_id}).json()
    return value


def complete(client, delivery, headers):
    scope, claimed = claim(client, headers, delivery)
    for action in claimed['actions']:
        body = {**scope, 'job_url': delivery['job_url'], 'action_id': action['id']}
        attempt = client.post('/api/extension/live/action', headers=headers, json=body).json()
        digest = attempt['action']['sha256']
        proof = {'message_id': f"{delivery['id']}-{action['seq']}", 'before_ids': [], 'content_sha256': digest, 'ack': 'sent'}
        if action['kind'] == 'image':
            proof.update(image_binding='source_bytes', image_sha256=digest)
        result = client.post('/api/extension/live/receipt', headers=headers,
                             json={**body, 'attempt_token': attempt['attempt_token'], 'outcome': 'confirmed', 'proof': proof})
        assert result.status_code == 200, result.text
    assert result.json()['delivery']['status'] == 'success'


def claim(client, headers, delivery):
    response = client.post('/api/extension/live/claim', headers=headers, json={'delivery_id': delivery['id'], 'job_url': delivery['job_url']})
    assert response.status_code == 200, response.text
    return {'delivery_id': delivery['id'], 'lease_token': response.json()['lease_token']}, response.json()


def test_batch_limit_frozen_materials_sequential_approval_and_real_receipts(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, profile, jobs, headers = seed(client)
        batch = preview(client, profile)
        assert len(batch['items']) == 2 and batch['status'] == 'preview'
        assert batch['greeting'] == profile['greeting']
        assert all(image['id'].endswith('.png') for image in batch['images'])
        assert not store.all('boss_live_delivery')
        assert client.post(f"/api/boss/batch-deliveries/{batch['id']}/start", headers=LOCAL, json={'digest': '0'*64, 'confirmed': True}).status_code == 409
        start(client, batch)
        key = lease(client, batch, headers)
        assert client.post('/api/extension/batch/claim', headers=headers, json={'batch_id': batch['id']}).status_code == 409
        for index in range(2):
            response = next_delivery(client, store, key, headers)
            delivery = response['delivery']
            assert len(store.all('boss_live_delivery')) == index + 1
            repeated = client.post('/api/extension/batch/next', headers=headers, json=key).json()
            assert repeated['delivery']['id'] == delivery['id']
            draft = store.get('boss_draft', delivery['draft_id'])
            assert draft['greeting'] == profile['greeting'] and [im['id'] for im in draft['images']] == [im['id'] for im in profile['images']]
            complete(client, delivery, headers)
            report = client.post('/api/extension/batch/report', headers=headers, json=key)
            assert report.status_code == 200, report.text
        final = client.post('/api/extension/batch/next', headers=headers, json=key).json()['batch']
        assert final['status'] == 'completed' and final['success_count'] == 2
        assert len(store.all('boss_live_delivery')) == 2
        assert client.post(f"/api/boss/batch-deliveries/{batch['id']}/start", headers=LOCAL, json={'digest': batch['digest'], 'confirmed': True}).json()['status'] == 'completed'


def test_preview_excludes_closed_stale_already_sent_and_wrong_profile_results(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, profile, jobs, headers = seed(client, 5)
        store.put('boss_job', {**jobs[0], 'availability': 'closed'})
        store.put('boss_job', {**jobs[1], 'jd': 'changed requirements'})
        store.put('boss_live_delivery', {'id': 'old', 'job_id': jobs[2]['id'], 'status': 'success', 'actions': [], 'completed_at': '2020-01-01T00:00:00+00:00'})
        row = store.get('boss_preparation', 'screen-3')
        store.put('boss_preparation', {**row, 'profile_id': 'another-profile'})
        batch = preview(client, profile, 10)
        assert [item['job_id'] for item in batch['items']] == [jobs[4]['id']]
        assert batch['excluded_count'] >= 3
        assert not any(row['id'] != 'old' for row in store.all('boss_live_delivery'))


def test_changed_materials_block_start_and_started_batch_keeps_original_snapshot(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, profile, _, headers = seed(client)
        batch = preview(client, profile)
        store.put('profile', {**profile, 'greeting': 'changed greeting'})
        path = f"/api/boss/batch-deliveries/{batch['id']}/start"
        assert client.post(path, headers=LOCAL, json={'digest': batch['digest'], 'confirmed': True}).status_code == 409
        store.put('profile', profile)
        start(client, batch)
        store.put('profile', {**profile, 'greeting': 'later edits', 'text': 'later resume'})
        key = lease(client, batch, headers)
        delivery = next_delivery(client, store, key, headers)['delivery']
        assert store.get('boss_draft', delivery['draft_id'])['greeting'] == profile['greeting']


def test_pause_resume_and_unknown_receipt_never_advance_to_another_job(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, profile, _, headers = seed(client)
        batch = preview(client, profile)
        start(client, batch)
        pause = f"/api/boss/batch-deliveries/{batch['id']}/pause"
        assert client.post(pause, headers=LOCAL, json={}).json()['status'] == 'paused'
        assert client.post('/api/extension/batch/claim', headers=headers, json={'batch_id': batch['id']}).status_code == 409
        resumed = client.post(f"/api/boss/batch-deliveries/{batch['id']}/resume", headers=LOCAL, json={'digest': batch['digest'], 'confirmed': True})
        assert resumed.status_code == 200, resumed.text
        key = lease(client, batch, headers)
        delivery = next_delivery(client, store, key, headers)['delivery']
        scope, claimed = claim(client, headers, delivery)
        action = claimed['actions'][0]
        body = {**scope, 'job_url': delivery['job_url'], 'action_id': action['id']}
        attempt = client.post('/api/extension/live/action', headers=headers, json=body).json()
        client.post('/api/extension/live/receipt', headers=headers, json={**body, 'attempt_token': attempt['attempt_token'], 'outcome': 'unknown'})
        report = client.post('/api/extension/batch/report', headers=headers, json=key).json()['batch']
        assert report['status'] == 'paused' and report['items'][0]['status'] == 'unknown'
        assert report['success_count'] == 0
        assert client.post(f"/api/boss/batch-deliveries/{batch['id']}/resume", headers=LOCAL, json={'digest': batch['digest'], 'confirmed': True}).status_code == 409
        assert len(store.all('boss_live_delivery')) == 1


@pytest.mark.parametrize('limit', [0, 51, -1, 1.5, True])
def test_batch_request_validation_and_local_auth(tmp_path, limit):
    with TestClient(create_app(tmp_path)) as client:
        store, profile, _, headers = seed(client)
        body = {'profile_id': profile['id'], 'limit': limit}
        assert client.post('/api/boss/batch-deliveries/preview', json=body).status_code == 403
        assert client.post('/api/boss/batch-deliveries/preview', headers=LOCAL, json=body).status_code == 422


def test_closed_at_execution_is_skipped_and_pause_blocks_new_claims(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, profile, _, headers = seed(client)
        batch = preview(client, profile)
        start(client, batch)
        key = lease(client, batch, headers)
        first_job = store.get('boss_job', batch['items'][0]['job_id'])
        store.put('boss_job', {**first_job, 'availability': 'closed'})
        delivery = next_delivery(client, store, key, headers)['delivery']
        assert delivery['job_id'] == batch['items'][1]['job_id']
        paused = client.post(f"/api/boss/batch-deliveries/{batch['id']}/pause", headers=LOCAL, json={}).json()
        assert paused['skipped_count'] == 1 and paused['status'] == 'paused'
        denied = client.post('/api/extension/live/claim', headers=headers, json={'delivery_id': delivery['id'], 'job_url': delivery['job_url']})
        assert denied.status_code == 409
        wrong = client.post('/api/extension/batch/next', headers=headers, json={**key, 'lease_token': 'x'*40})
        assert wrong.status_code == 403
        assert 'lease_hash' not in client.get('/api/boss/state').text


def test_pausing_in_flight_finishes_current_receipts_then_stops_next_job(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, profile, _, headers = seed(client)
        batch = preview(client, profile)
        start(client, batch)
        key = lease(client, batch, headers)
        delivery = next_delivery(client, store, key, headers)['delivery']
        scope, claimed = claim(client, headers, delivery)
        paused = client.post(f"/api/boss/batch-deliveries/{batch['id']}/pause", headers=LOCAL, json={}).json()
        assert paused['status'] == 'running' and paused['pause_requested']
        for action in claimed['actions']:
            body = {**scope, 'job_url': delivery['job_url'], 'action_id': action['id']}
            attempt = client.post('/api/extension/live/action', headers=headers, json=body).json()
            digest = attempt['action']['sha256']
            proof = dict(message_id=action['id'], before_ids=[], content_sha256=digest, ack='sent')
            if action['kind'] == 'image':
                proof.update(image_binding='source_bytes', image_sha256=digest)
            assert client.post('/api/extension/live/receipt', headers=headers,
                json={**body, 'attempt_token': attempt['attempt_token'], 'outcome': 'confirmed', 'proof': proof}).status_code == 200
        report = client.post('/api/extension/batch/report', headers=headers, json={**key, 'delivery_id': delivery['id']}).json()['batch']
        assert report['status'] == 'paused' and report['success_count'] == 1 and report['remaining_count'] == 1
        assert client.post('/api/extension/batch/next', headers=headers, json=key).json().get('delivery') is None
        assert len(store.all('boss_live_delivery')) == 1


def test_service_recovery_pauses_batch_and_cancel_does_not_create_more_deliveries(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, profile, _, headers = seed(client)
        batch = preview(client, profile)
        start(client, batch)
        key = lease(client, batch, headers)
        delivery = next_delivery(client, store, key, headers)['delivery']
        client.app.state.batches.recover()
        stored = store.get('boss_delivery_batch', batch['id'])
        assert stored['status'] == 'paused'
        cancelled = client.post(f"/api/boss/batch-deliveries/{batch['id']}/cancel", headers=LOCAL, json={}).json()
        assert cancelled['status'] == 'cancelled' and cancelled['skipped_count'] == 2
        assert store.get('boss_live_delivery', delivery['id'])['status'] == 'cancelled'
        assert client.post('/api/extension/batch/next', headers=headers, json=key).json().get('delivery') is None
        assert len(store.all('boss_live_delivery')) == 1


def test_manual_review_enables_single_and_batch_without_sending(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        store, profile, jobs, headers = seed(client, 1)
        row=store.get('boss_preparation','screen-0')
        original={**row['assessment'], 'grade':'信息不足'}
        store.put('boss_preparation',{**row,'status':'rejected','assessment':original})
        path='/api/boss/preparations/screen-0/review'
        assert client.post(path,json={'confirmed':True}).status_code==403
        result=client.post(path,headers=LOCAL,json={'confirmed':True})
        assert result.status_code==200,result.text
        reviewed=result.json()
        assert reviewed['status']=='screened'
        assert reviewed['manual_review']['original_assessment']==original
        assert len(preview(client,profile)['items'])==1
        approved=client.post('/api/boss/approve-screened',headers=LOCAL,json=dict(screening_id='screen-0',job_id=jobs[0]['id'],profile_id=profile['id'],greeting=profile['greeting'],image_ids=[im['id'] for im in profile['images']],confirmed=True))
        assert approved.status_code==200,approved.text
        assert all(a['attempts']==0 for a in approved.json()['actions'])


@pytest.mark.parametrize('change',['closed','profile','jd'])
def test_manual_review_rejects_stale_or_closed_material(tmp_path,change):
    with TestClient(create_app(tmp_path)) as client:
        store,profile,jobs,_=seed(client,1)
        row=store.get('boss_preparation','screen-0')
        store.put('boss_preparation',{**row,'status':'rejected','assessment':{**row['assessment'],'grade':'信息不足'}})
        if change=='closed':store.put('boss_job',{**jobs[0],'availability':'closed'})
        elif change=='jd':store.put('boss_job',{**jobs[0],'jd':'changed'})
        else:store.put('profile',{**profile,'skills':'changed'})
        assert client.post('/api/boss/preparations/screen-0/review',headers=LOCAL,json={'confirmed':True}).status_code==400
        assert store.get('boss_preparation','screen-0')['status']=='rejected'


def test_format_upgrade_reuses_screening_without_reupload_or_reassessment(tmp_path):
    from PIL import Image
    from backend.services.profile_files import normalize_legacy_images
    from backend.agent.preparation import validate_screening
    with TestClient(create_app(tmp_path)) as client:
        store,profile,jobs,_=seed(client,1)
        Image.new('RGB',(25,35),'white').save(tmp_path/'assets'/'legacy.jpg')
        profile={**profile,'images':[{'id':'legacy.jpg','name':'cv.jpg','url':'/api/assets/legacy.jpg'}]}
        store.put('profile',profile)
        old=application_profile(store,profile)
        screening=store.get('boss_preparation','screen-0')
        store.put('boss_preparation',{**screening,'profile_snapshot':old})
        profile={**profile,'images':normalize_legacy_images(profile['images'],tmp_path/'assets')}
        store.put('profile',profile)
        batch=preview(client,profile)
        assert len(batch['items'])==1
        assert batch['images'][0]['id'].endswith('.png')
        assert (tmp_path/'assets'/'legacy.jpg').is_file()
        assert store.get('boss_preparation','screen-0')['profile_snapshot']==old
        converted=application_profile(store,profile)
        path=tmp_path/'assets'/profile['images'][0]['id']
        Image.new('RGB',(25,35),'black').save(path)
        with pytest.raises(ValueError):
            validate_screening(store.get('boss_preparation','screen-0'),jobs[0],application_profile(store,profile),screening['conditions'])
