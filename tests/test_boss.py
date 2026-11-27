import io
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from backend.services.boss import BossService, boss_url, classify_page, empty_browser, job_identity, save_jobs, browser_url
from backend.api.main import create_app
from backend.persistence.storage import Store
from backend.integrations.browser_session import BrowserWorker

HEADERS = {'X-Requested-With': 'BossAgent'}
URL = 'https://www.zhipin.com/job_detail/test_Job-1.html'


def test_visible_launcher_opens_browser_only_when_explicitly_requested(tmp_path, monkeypatch):
    calls = []
    monkeypatch.setattr(BossService, 'open', lambda self: calls.append('open'))
    monkeypatch.delenv('BOSS_AGENT_OPEN_LOGIN', raising=False)
    with TestClient(create_app(tmp_path)):
        assert not calls
    monkeypatch.setenv('BOSS_AGENT_OPEN_LOGIN', '1')
    with TestClient(create_app(tmp_path)):
        assert calls == ['open']


@pytest.mark.parametrize('url', [
    'https://www.zhipin.com.evil.test/job_detail/a.html',
    'http://www.zhipin.com/job_detail/a.html',
    'https://evil.test@www.zhipin.com/job_detail/a.html',
    'https://www.zhipin.com:444/job_detail/a.html',
    'file:///job_detail/a.html',
    'https://www.zhipin.com/web/geek/chat',
])
def test_job_url_rejects_untrusted_navigation(url):
    with pytest.raises(ValueError):
        job_identity(url)


def test_tokens_removed_from_saved_url():
    assert boss_url(URL + '?securityId=secret#token') == URL
    assert job_identity(URL + '?lid=tracking')[0] == 'test_Job-1'


def test_official_login_is_a_browser_page_but_not_a_job_origin():
    assert browser_url('https://login.zhipin.com/?redirect=private#token') == 'https://login.zhipin.com/'
    with pytest.raises(ValueError):
        job_identity('https://login.zhipin.com/job_detail/a.html')
    with pytest.raises(ValueError):
        browser_url('https://login.zhipin.com.evil.test/')
    with pytest.raises(ValueError):
        browser_url('https://name:password@login.zhipin.com/')


def test_login_page_is_not_misclassified_as_offsite():
    from types import SimpleNamespace
    worker = BrowserWorker.__new__(BrowserWorker)
    page = SimpleNamespace(url='https://login.zhipin.com/?redirect=private',
        evaluate=lambda script: {'signals': {'login': True}, 'jobs': []})
    worker.context = SimpleNamespace(pages=[page])
    worker.current = lambda: page
    status, url, _, jobs = worker.observe()
    assert status == 'login_required'
    assert url == 'https://login.zhipin.com/' and jobs == []


def test_login_url_alone_does_not_prove_login_ui_is_visible():
    from types import SimpleNamespace
    worker = BrowserWorker.__new__(BrowserWorker)
    page = SimpleNamespace(url='https://login.zhipin.com/',
        evaluate=lambda script: {'signals': {}, 'jobs': []})
    worker.context = SimpleNamespace(pages=[page])
    worker.current = lambda: page
    assert worker.observe()[0] != 'login_required'


def test_open_login_preserves_existing_manual_login_page():
    from types import SimpleNamespace
    calls = []
    page = SimpleNamespace(url='https://login.zhipin.com/?redirect=private',
        bring_to_front=lambda: None, goto=lambda *a, **k: calls.append(a),
        get_by_text=lambda *a, **k: SimpleNamespace(count=lambda: 0))
    worker = BrowserWorker.__new__(BrowserWorker)
    worker.current = lambda: page
    worker.observe = lambda: ('login_required', 'https://login.zhipin.com/', '', [])
    cdp = SimpleNamespace(send=lambda *a, **k: {'windowId': 1}, detach=lambda: None)
    worker.context = SimpleNamespace(new_cdp_session=lambda page: cdp)
    worker.login()
    assert calls == []


def test_login_needs_positive_evidence_and_challenge_wins():
    assert classify_page({})[0] == 'ready'
    assert classify_page({'account': True})[0] == 'authenticated'
    assert classify_page({'account': True, 'login': True})[0] == 'login_required'
    assert classify_page({'account': True, 'challenge': True})[0] == 'challenge'


def test_list_capture_does_not_erase_full_detail(tmp_path):
    store = Store(tmp_path)
    save_jobs(store, [{'url': URL, 'title': '工程师', 'jd': '真实职责', 'company': '测试公司'}])
    save_jobs(store, [{'url': URL + '?lid=secret', 'title': '工程师', 'jd': '', 'company': ''},
                      {'url': 'https://evil.test/job_detail/a.html', 'title': '恶意链接'}])
    jobs = store.all('boss_job')
    assert len(jobs) == 1
    assert jobs[0]['jd'] == '真实职责'
    assert jobs[0]['company'] == '测试公司'
    assert jobs[0]['url'] == URL


def test_queue_serializes_across_service_instances(tmp_path):
    store = Store(tmp_path)
    store.put('boss_browser', {**empty_browser(), 'status': 'ready'})
    def submit(_):
        try:
            return BossService(store).command('read')['status']
        except ValueError:
            return 'rejected'
    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(submit, range(2))) == ['queued', 'rejected']
    assert len(store.all('boss_command')) == 1


def test_stale_worker_and_challenge_cannot_receive_read(tmp_path):
    store = Store(tmp_path)
    service = BossService(store)
    store.put('boss_browser', {**empty_browser(), 'status': 'authenticated', 'updated_at':
        (datetime.now(timezone.utc) - timedelta(minutes=2)).isoformat()})
    assert service.state()['status'] == 'closed'
    with pytest.raises(ValueError): service.command('read')
    store.put('boss_browser', {**empty_browser(), 'status': 'challenge'})
    with pytest.raises(ValueError): service.command('read')
    assert service.command('refresh')['status'] == 'queued'
    with pytest.raises(ValueError): service.command('send')


def test_exited_worker_cannot_accept_commands(tmp_path):
    store = Store(tmp_path)
    store.put('boss_browser', {**empty_browser(), 'status': 'error', 'worker_exited': True})
    with pytest.raises(ValueError): BossService(store).command('refresh')
    assert store.all('boss_command') == []


def test_old_worker_cannot_change_new_session_or_command(tmp_path):
    store = Store(tmp_path)
    state = {**empty_browser(), 'status': 'opening', 'session_id': 'new', 'busy': True}
    store.put('boss_browser', state)
    old_command = {'id': 'oldcmd', 'status': 'cancelled', 'session_id': 'old'}
    store.put('boss_command', old_command)
    worker = BrowserWorker.__new__(BrowserWorker)
    worker.store, worker.session_id = store, 'old'
    worker.publish('authenticated', URL, finished=old_command)
    assert store.get('boss_browser', 'main') == state
    assert store.get('boss_command', 'oldcmd')['status'] == 'cancelled'


def test_navigation_observation_error_is_recorded_not_raised(tmp_path):
    store = Store(tmp_path)
    store.put('boss_browser', {**empty_browser(), 'status': 'ready', 'session_id': 'active'})
    service = BossService(store)
    command = service.command('refresh')
    worker = BrowserWorker.__new__(BrowserWorker)
    worker.store, worker.session_id = store, 'active'
    worker.claim()
    def failed_observe():
        raise RuntimeError('Execution context destroyed https://secret?token=private')
    worker.observe = failed_observe
    worker.execute(command)
    state = store.get('boss_browser', 'main')
    assert state['status'] == 'error' and not state['busy']
    assert 'private' not in str(state)
    assert store.get('boss_command', command['id'])['status'] == 'failed'


def uploaded_profile(client):
    image = io.BytesIO()
    Image.new('RGB', (12, 12), 'white').save(image, 'PNG')
    profile = client.post('/api/profiles/upload', headers=HEADERS,
        files=[('files', ('one.png', image.getvalue(), 'image/png')),
               ('files', ('two.png', image.getvalue(), 'image/png'))]).json()
    client.put('/api/profiles/' + profile['id'], headers=HEADERS, json={
        'name': '测试资料', 'text': 'Python 开发', 'confirmed': True, 'education': 2})
    return profile


def test_preview_immutable_images_and_send_is_blocked(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app) as client:
        assert client.get('/api/boss/state').json()['browser']['status'] == 'closed'
        profile = uploaded_profile(client)
        job = save_jobs(app.state.store, [{'url': URL, 'title': '工程师', 'jd': 'Python', 'company': '测试公司'}])[0]
        body = {'job_id': job['id'], 'profile_id': profile['id'], 'manual_greeting': '您好，想了解该岗位。'}
        response = client.post('/api/boss/preview', json=body, headers=HEADERS)
        assert response.status_code == 200, response.text
        draft = response.json()
        assert len(draft['images']) == 2
        assert all(len(img['sha256']) == 64 for img in draft['images'])
        assert len(draft['digest']) == 64
        assert draft['status'] == 'pending_confirmation'
        client.put('/api/profiles/' + profile['id'], headers=HEADERS, json={
            'name': '改名', 'text': '修改后的资料', 'confirmed': True})
        assert client.get('/api/boss/state').json()['drafts'][0]['profile_name'] == '测试资料'
        assert client.post('/api/boss/send', headers=HEADERS, json={'draft_id': draft['id']}).status_code == 409
        assert app.state.store.actions() == []
        assert app.state.store.all('boss_command') == []


def test_preview_rejects_demo_missing_jd_missing_image_and_blank_text(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app) as client:
        profile = uploaded_profile(client)
        demo = client.post('/api/demo/profile', headers=HEADERS).json()
        job = save_jobs(app.state.store, [{'url': URL, 'title': '工程师', 'company': '测试公司'}])[0]
        body = {'job_id': job['id'], 'profile_id': profile['id'], 'manual_greeting': '你好'}
        assert client.post('/api/boss/preview', headers=HEADERS, json=body).status_code == 400
        save_jobs(app.state.store, [{'url': URL, 'title': '工程师', 'jd': 'Python'}])
        assert client.post('/api/boss/preview', headers=HEADERS, json={**body, 'profile_id': demo['id']}).status_code == 400
        assert client.post('/api/boss/preview', headers=HEADERS, json={**body, 'manual_greeting': '   '}).status_code == 400
        (tmp_path / 'assets' / profile['images'][1]['id']).unlink()
        assert client.post('/api/boss/preview', headers=HEADERS, json=body).status_code == 400
