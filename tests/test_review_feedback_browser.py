import os
from pathlib import Path
from urllib.parse import urlsplit
import pytest
from fastapi.testclient import TestClient
from backend.api.main import create_app
from backend.agent.preparation import application_profile
from backend.domain.models import JobPreferences
from tests.test_boss import uploaded_profile

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.skipif(os.environ.get('BOSS_AGENT_BROWSER_FIXTURE_TEST') != '1', reason='Opt-in isolated Chromium test')
@pytest.mark.parametrize('decision,width', [('reject', 1440), ('approve', 1440), ('reject', 390)])
def test_manual_review_ui_to_database(tmp_path, decision, width):
    from playwright.sync_api import sync_playwright
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        profile = uploaded_profile(client)
        store.put('profile', {**store.get('profile', profile['id']), 'greeting': '您好，这是我的简历，期待沟通。'})
        profile = application_profile(store, store.get('profile', profile['id']))
        job = {'id': 'job', 'title': 'Agent开发实习生', 'company': '测试公司', 'jd': 'Python 开发，大小周', 'location': '广州', 'salary': '100-200元/天', 'source': 'BOSS', 'url': 'https://www.zhipin.com/job_detail/job.html'}
        store.put('boss_job', job)
        store.put('boss_preparation', {'id': 'pending', 'model': 'fixture', 'job_id': 'job', 'profile_id': profile['id'], 'status': 'rejected', 'phase': 'done', 'assessment': {'grade': '信息不足', 'reason': '工作安排待确认'}, 'job_snapshot': job, 'profile_snapshot': profile, 'conditions': {**JobPreferences.model_validate(profile.get('preferences') or {}).model_dump(), 'city': ''}})
        os.environ['PLAYWRIGHT_BROWSERS_PATH'] = str(ROOT / 'data/browsers')
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel='chromium', headless=True, args=['--host-resolver-rules=MAP * ~NOTFOUND'])
            try:
                page = browser.new_page(viewport={'width': width, 'height': 1000})
                def route(request):
                    url = urlsplit(request.request.url)
                    if url.hostname != '127.0.0.1': return request.abort()
                    response = client.request(request.request.method, url.path, headers={'X-Requested-With': 'BossAgent', 'Content-Type': 'application/json'}, content=request.request.post_data)
                    request.fulfill(status=response.status_code, body=response.content, headers={'content-type': response.headers.get('content-type', 'text/html')})
                page.route('**/*', route)
                page.goto('http://127.0.0.1:8765/')
                page.get_by_role('button', name='批量二筛', exact=True).click()
                page.get_by_role('tab', name='待确认 1', exact=True).click()
                rows = page.get_by_role('region', name='二筛岗位库')
                assert rows.get_by_role('button', name='拒绝', exact=True).count() == 0
                assert rows.get_by_text('信息不足 · 待核对', exact=True).count() == 0
                rows.get_by_role('button', name='人工审核', exact=True).click()
                dialog = page.get_by_role('dialog', name='人工审核', exact=True)
                assert dialog.is_visible()
                assert dialog.evaluate('(el) => el.contains(document.activeElement)')
                assert dialog.evaluate('(el) => el.scrollWidth <= el.clientWidth')
                page.keyboard.press('Escape')
                dialog.wait_for(state='detached')
                rows.get_by_role('button', name='人工审核', exact=True).click()
                assert dialog.is_visible()
                assert dialog.get_by_text('工作安排待确认', exact=True).is_visible()
                dialog.get_by_text('职位描述', exact=True).click()
                assert dialog.get_by_text('Python 开发，大小周', exact=True).is_visible()
                if decision == 'approve':
                    page.screenshot(path=str(ROOT / 'work/manual-review-approval.png'), full_page=True)
                    dialog.get_by_role('button', name='通过，加入可投递', exact=True).click()
                    dialog.wait_for(state='detached')
                    assert store.get('boss_preparation', 'pending')['status'] == 'screened'
                    page.get_by_role('tab', name='可投递 1', exact=True).click()
                    rows.get_by_role('button', name='准备投递', exact=True).click()
                    page.get_by_role('heading', name='核对发送内容', exact=True).wait_for()
                    batch = client.post('/api/boss/batch-deliveries/preview', headers={'X-Requested-With': 'BossAgent'}, json={'profile_id': profile['id'], 'limit': 10})
                    assert batch.status_code == 200, batch.text
                    assert [item['job_id'] for item in batch.json()['items']] == ['job']
                    assert not store.all('boss_live_delivery')
                    return
                dialog.get_by_role('button', name='拒绝', exact=True).click()
                assert page.get_by_role('button', name='直接拒绝', exact=True).is_enabled()
                page.get_by_role('button', name='其他', exact=True).click()
                assert page.get_by_role('button', name='确认拒绝', exact=True).is_disabled()
                page.get_by_label('其他拒绝原因').fill('不考虑长期驻场')
                page.screenshot(path=str(ROOT / f'work/manual-review-rejection-{width}.png'), full_page=True)
                page.get_by_role('button', name='确认拒绝', exact=True).click()
                page.get_by_role('group', name='拒绝待确认岗位').wait_for(state='detached')
                page.get_by_role('dialog', name='人工审核', exact=True).wait_for(state='detached')
                assert not store.all('boss_job')
                feedback = store.all('boss_review_feedback')
                assert len(feedback) == 1 and feedback[0]['other_reason'] == '不考虑长期驻场'
            finally:
                browser.close()
