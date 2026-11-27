import os
from pathlib import Path
from urllib.parse import urlsplit
import pytest
from fastapi.testclient import TestClient
from backend.api.main import create_app
from tests.test_ocr import image_bytes, wait_for_ocr, LOCAL

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.skipif(os.environ.get('BOSS_AGENT_BROWSER_FIXTURE_TEST') != '1', reason='Opt-in isolated Chromium test')
def test_resume_auto_facts_and_editable_ai_greeting(tmp_path, monkeypatch):
    from playwright.sync_api import sync_playwright
    text = '本科毕业\n专业技能\nPython LangGraph\n项目经历\n岗位助手\n使用 LangGraph 做工作流编排'
    monkeypatch.setattr('backend.integrations.ocr.read_image', lambda path: text)
    def greeting(self, profile, job, config):
        assert '岗位助手' in profile['projects']
        return '你好，我做过岗位助手，负责 LangGraph 工作流，希望进一步聊聊。'
    monkeypatch.setattr('backend.integrations.ai.Analyzer.greeting', greeting)
    with TestClient(create_app(tmp_path / 'data')) as client:
        result = client.post('/api/profiles/upload', headers=LOCAL, files=[('files', ('resume.png', image_bytes(), 'image/png'))])
        assert result.status_code == 200
        ident = result.json()['id']
        profile = wait_for_ocr(client, ident, 'ready')
        assert profile['confirmed'] and profile['education'] == 2
        assert profile['originals'] and profile['resume_layout']['markdown'] == text
        os.environ['PLAYWRIGHT_BROWSERS_PATH'] = str(ROOT / 'data/browsers')
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel='chromium', headless=True, args=['--host-resolver-rules=MAP * ~NOTFOUND'])
            try:
                page = browser.new_page(viewport={'width': 1440, 'height': 1000})
                def route(request):
                    url = urlsplit(request.request.url)
                    if url.hostname != '127.0.0.1': return request.abort()
                    response = client.request(request.request.method, url.path, headers={'X-Requested-With': 'BossAgent', 'Content-Type': 'application/json'}, content=request.request.post_data)
                    request.fulfill(status=response.status_code, body=response.content, headers={'content-type': response.headers.get('content-type', 'text/html')})
                page.route('**/*', route)
                page.goto('http://127.0.0.1:8765/')
                page.get_by_role('button', name='求职资料', exact=True).click()
                page.get_by_role('tab', name='能力与经历', exact=True).click()
                assert page.get_by_label('本人最高学历').input_value() == '2'
                assert '岗位助手' in page.get_by_label('项目经历').input_value()
                assert page.get_by_text('核对识别文字', exact=True).count() == 0
                assert page.get_by_text('查看识别原文', exact=True).count() == 0
                page.screenshot(path=str(ROOT / 'work/resume-facts-preview.png'), full_page=True)
                page.get_by_role('tab', name='招呼语', exact=True).click()
                page.get_by_role('button', name='AI 生成', exact=True).click()
                page.get_by_role('button', name='结合简历项目生成', exact=True).click()
                page.wait_for_function("document.querySelector('[aria-label=预设招呼语]').value.includes('LangGraph')")
                assert not client.app.state.store.get('profile', ident)['greeting']
                page.get_by_label('预设招呼语').fill('你好，我做过岗位助手，负责工作流编排，想进一步沟通。')
                page.get_by_role('button', name='保存资料', exact=True).click()
                page.get_by_text('资料已保存', exact=True).wait_for()
                assert client.app.state.store.get('profile', ident)['greeting'].startswith('你好，我做过岗位助手')
                page.screenshot(path=str(ROOT / 'work/resume-greeting-preview.png'), full_page=True)
            finally:
                browser.close()
