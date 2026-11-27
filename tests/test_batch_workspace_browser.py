"""Exercise workspace navigation and batch preview with isolated fixtures only."""
import os
from pathlib import Path
from urllib.parse import urlsplit

import pytest
from fastapi.testclient import TestClient

from backend.api.main import create_app
from tests.test_batch_delivery import seed

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.skipif(os.environ.get('BOSS_AGENT_BROWSER_FIXTURE_TEST') != '1', reason='Opt-in isolated Chromium test')
@pytest.mark.parametrize('width', [1440, 390])
def test_batch_workspace_preview_and_navigation_preserve_limit(tmp_path, width):
    from playwright.sync_api import sync_playwright, expect
    with TestClient(create_app(tmp_path)) as client:
        store, profile, jobs, _ = seed(client, 2)
        os.environ['PLAYWRIGHT_BROWSERS_PATH'] = str(ROOT / 'data/browsers')
        previews = []
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel='chromium', headless=True, args=['--host-resolver-rules=MAP * ~NOTFOUND'])
            try:
                page = browser.new_page(viewport={'width': width, 'height': 1000})

                def route(request):
                    url = urlsplit(request.request.url)
                    if url.hostname != '127.0.0.1':
                        return request.abort()
                    if url.path.endswith('/batch-deliveries/preview'):
                        previews.append(request.request.post_data)
                    # This scenario must never authorize a delivery.
                    assert not url.path.endswith(('/start', '/resume', '/approve-screened'))
                    response = client.request(request.request.method, url.path,
                        headers={'X-Requested-With': 'BossAgent', 'Content-Type': 'application/json'}, content=request.request.post_data)
                    request.fulfill(status=response.status_code, body=response.content,
                        headers={'content-type': response.headers.get('content-type', 'text/html')})

                page.route('**/*', route)
                page.goto('http://127.0.0.1:8765/')
                nav = page.get_by_role('navigation', name='工作台视图')
                nav.get_by_role('button', name='批量二筛', exact=True).click()
                assert page.locator('.jobs-batch .batch-delivery').count() == 0
                assert not previews
                nav.get_by_role('button', name='批量投递', exact=True).click()
                workspace = page.get_by_role('region', name='批量投递工作区')
                expect(workspace.get_by_text('本次 2 个岗位', exact=True)).to_be_visible()
                expect(workspace.get_by_label('投递资料')).to_have_value(profile['id'])
                limit = workspace.get_by_label('投递数量上限')
                limit.fill('1')
                expect(workspace.get_by_text('本次 1 个岗位', exact=True)).to_be_visible()
                nav.get_by_role('button', name='批量二筛', exact=True).click()
                expect(workspace).to_be_hidden()
                nav.get_by_role('button', name='批量投递', exact=True).click()
                expect(limit).to_have_value('1')
                expect(workspace.get_by_text('本次 1 个岗位', exact=True)).to_be_visible()
                assert workspace.evaluate('(el) => el.scrollWidth <= el.clientWidth')
                page.screenshot(path=str(ROOT / f'work/batch-workspace-{width}.png'), full_page=True)
                assert not store.all('boss_live_delivery')
            finally:
                browser.close()
