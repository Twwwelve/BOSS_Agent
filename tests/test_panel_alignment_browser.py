"""Geometry checks use synthetic records and isolated Chromium only."""
import os
from pathlib import Path
from urllib.parse import urlsplit
import pytest
from fastapi.testclient import TestClient
from backend.api.main import create_app

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.skipif(os.environ.get('BOSS_AGENT_BROWSER_FIXTURE_TEST') != '1', reason='Opt-in isolated Chromium test')
def test_job_library_equal_panels_with_short_and_long_content(tmp_path):
    from playwright.sync_api import sync_playwright
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        for index in range(30):
            store.put('boss_job', {'id': f'fixture{index}', 'title': f'岗位 {index}', 'company': '测试公司', 'salary': '10–15K', 'location': '广州',
                'url': f'https://www.zhipin.com/job_detail/fixture{index}.html', 'jd': 'Python 工作流开发。\n' * (100 if index == 29 else 1), 'source': 'BOSS'})
        os.environ['PLAYWRIGHT_BROWSERS_PATH'] = str(ROOT / 'data/browsers')
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel='chromium', headless=True, args=['--host-resolver-rules=MAP * ~NOTFOUND'])
            try:
                page = browser.new_page(viewport={'width': 1440, 'height': 1000})
                page.set_default_timeout(10000)
                page.on('pageerror', lambda error: print(f'Fixture page error: {error}'))
                def route(request):
                    url = urlsplit(request.request.url)
                    if url.hostname != '127.0.0.1': return request.abort()
                    response = client.get(url.path)
                    request.fulfill(status=response.status_code, body=response.content, headers={'content-type': response.headers.get('content-type', 'text/html')})
                page.route('**/*', route)
                page.goto('http://127.0.0.1:8765/')
                page.get_by_role('button', name='岗位库', exact=True).click()
                for width, height in [(1440, 1000), (1920, 1080), (1024, 768)]:
                    page.set_viewport_size({'width': width, 'height': height})
                    for index in [29, 28]:
                        page.locator('.job-row').filter(has_text=f'岗位 {index}').click()
                        page.get_by_role('heading', name=f'岗位 {index}', exact=True).wait_for()
                        left = page.locator('.jobs-list-panel').bounding_box()
                        right = page.locator('.jobs-detail-panel').bounding_box()
                        assert abs(left['y'] - right['y']) < 2
                        assert abs(left['height'] - right['height']) < 2
                        assert page.locator('.jobs-list').evaluate('(e) => e.scrollHeight > e.clientHeight')
                        if index == 29:
                            assert page.locator('#job-description-panel').evaluate('(e) => e.scrollHeight > e.clientHeight')
                    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
                page.set_viewport_size({'width': 1440, 'height': 1000})
                page.screenshot(path=str(ROOT / 'work/job-panels-alignment.png'), full_page=True)
                page.set_viewport_size({'width': 390, 'height': 844})
                left = page.locator('.jobs-list-panel').bounding_box()
                right = page.locator('.jobs-detail-panel').bounding_box()
                assert right['y'] >= left['y'] + left['height']
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            finally:
                browser.close()
