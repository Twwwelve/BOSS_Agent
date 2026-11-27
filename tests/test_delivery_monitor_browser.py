"""Isolated Chromium: chat DOM -> stored observation -> workbench -> mark seen."""
import json
import os
from pathlib import Path
from urllib.parse import urlsplit

import pytest
from fastapi.testclient import TestClient
from backend.api.main import create_app
from tests.test_extension import pair

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.skipif(os.environ.get('BOSS_AGENT_BROWSER_FIXTURE_TEST') != '1', reason='Opt-in isolated Chromium test')
def test_monitor_read_to_workbench(tmp_path):
    from playwright.sync_api import sync_playwright
    os.environ['PLAYWRIGHT_BROWSERS_PATH'] = str(ROOT / 'data/browsers')
    with TestClient(create_app(tmp_path / 'data')) as client:
        store = client.app.state.store
        store.put('boss_monitor_control', {'id': 'main', 'enabled': True})
        store.put('boss_draft', {'id': 'd1', 'greeting': '这是测试简历'})
        store.put('boss_live_delivery', {'id': 'one', 'job_id': 'j1', 'draft_id': 'd1', 'company': '测试公司', 'job_title': 'Agent开发实习生',
            'status': 'success', 'actions': [{'id': 'text', 'kind': 'text', 'status': 'CONFIRMED'}, {'id': 'image', 'kind': 'image', 'status': 'CONFIRMED'}]})
        headers, _ = pair(client)
        targets = client.post('/api/extension/monitor/targets', headers=headers).json()['targets']
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel='chromium', headless=True, args=['--host-resolver-rules=MAP * ~NOTFOUND'])
            try:
                page = browser.new_page(viewport={'width': 1440, 'height': 940})
                def route(request):
                    url = urlsplit(request.request.url)
                    if url.hostname != '127.0.0.1':
                        return request.abort()
                    result = client.request(request.request.method, url.path, headers={'X-Requested-With': 'BossAgent'})
                    request.fulfill(status=result.status_code, body=result.content, headers={'content-type': result.headers.get('content-type', 'text/html')})
                page.route('**/*', route)
                page.set_content('<div class="chat-conversation"><div class="top-info-content"><span>测试公司</span><div class="chat-position-content"><span>Agent开发实习生</span></div></div><div class="message-item item-myself"><span class="text-content">这是测试简历</span><span class="read-status">已读</span></div><div class="message-item item-friend" data-message-id="m1"><span class="text-content">请问周五方便面试吗？</span></div></div>')
                source = (ROOT / 'extension/monitor/conversations.js').read_text(encoding='utf-8').replace('export async function', 'async function', 1)
                result = page.evaluate(f'async targets => {{ {source}; return readConversations(targets); }}', targets)
                assert result['observations'][0]['reply'] == '请问周五方便面试吗？'
                assert client.post('/api/extension/monitor/report', headers=headers, json={**result, 'attempted_ids': ['one']}).status_code == 200
                store.put('boss_monitor_control', {'id': 'main', 'enabled': False})
                page.goto('http://127.0.0.1:8765/')
                page.get_by_role('button', name='投递监控').click()
                assert page.get_by_text('监控已关闭', exact=True).is_visible()
                page.get_by_role('button', name='刷新记录', exact=True).click()
                page.locator('tbody').get_by_text('疑似面试', exact=True).wait_for()
                assert page.get_by_text('2/2 项已送达', exact=True).is_visible()
                assert page.get_by_text('请问周五方便面试吗？', exact=True).first.is_visible()
                page.screenshot(path=str(ROOT / 'work/delivery-monitor-preview.png'), full_page=True)
                assert page.get_by_role('region', name='投递概览').count() or page.locator('.monitor-metrics').is_visible()
                assert page.get_by_role('img', name='近7天投递趋势', exact=False).is_visible()
                page.get_by_role('button', name='30 天', exact=True).click()
                assert page.get_by_role('img', name='近30天投递趋势', exact=False).is_visible()
                page.get_by_role('button', name='标为已看', exact=True).click()
                page.get_by_role('button', name='标为已看', exact=True).wait_for(state='detached')
                assert store.get('boss_delivery_monitor', 'one')['seen']
            finally:
                browser.close()


@pytest.mark.skipif(os.environ.get('BOSS_AGENT_BROWSER_FIXTURE_TEST') != '1', reason='Opt-in isolated Chromium test')
def test_settings_and_three_seven_profile_layout(tmp_path, monkeypatch):
    from playwright.sync_api import sync_playwright
    monkeypatch.setattr('backend.api.main.get_key', lambda: 'fixture-key-never-displayed')
    os.environ['PLAYWRIGHT_BROWSERS_PATH'] = str(ROOT / 'data/browsers')
    with TestClient(create_app(tmp_path / 'data')) as client:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel='chromium', headless=True, args=['--host-resolver-rules=MAP * ~NOTFOUND'])
            try:
                page = browser.new_page(viewport={'width': 1440, 'height': 1000})
                def route(request):
                    url = urlsplit(request.request.url)
                    if url.hostname != '127.0.0.1':
                        return request.abort()
                    result = client.request(request.request.method, url.path, headers={'X-Requested-With': 'BossAgent'})
                    request.fulfill(status=result.status_code, body=result.content, headers={'content-type': result.headers.get('content-type', 'text/html')})
                page.route('**/*', route)
                page.goto('http://127.0.0.1:8765/')
                page.get_by_role('button', name='设置', exact=True).click()
                page.get_by_text('API Key 已保存', exact=True).wait_for()
                assert page.locator('input[type=password]').count() == 0
                assert page.get_by_text('测试演示', exact=True).count() == 0
                assert page.locator('.settings-connection').bounding_box()['height'] < 190
                page.screenshot(path=str(ROOT / 'work/settings-layout-preview.png'), full_page=True)
                page.get_by_role('button', name='修改密钥', exact=True).click()
                assert page.locator('input[type=password]').is_visible()
                page.get_by_role('button', name='取消', exact=True).click()
                assert page.locator('input[type=password]').count() == 0
                page.get_by_role('button', name='求职资料', exact=True).click()
                page.locator('.profile-library-list').wait_for()
                left = page.locator('.profile-library-list').bounding_box()
                right = page.locator('.profile-editor').bounding_box()
                assert abs(left['width'] / right['width'] - 3 / 7) < 0.01
                assert left['height'] >= 640
                assert abs(left['height'] - right['height']) < 2
                page.screenshot(path=str(ROOT / 'work/profile-layout-preview.png'), full_page=True)
            finally:
                browser.close()
