"""Opt-in Chromium integration check with fully local, synthetic BOSS pages.

Run directly with the project venv, or set BOSS_AGENT_BROWSER_FIXTURE_TEST=1
before pytest. Never attaches to a user browser and never imports background.js.
"""
import json
import os
import shutil
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest


ROOT = Path(__file__).resolve().parents[1]
CHAT = 'https://www.zhipin.com/web/geek/chat'
JOB = 'https://www.zhipin.com/job_detail/fixture.html'

WORKER = r"""
import { verifyChat } from './verify-chat.js';
import { identityPage } from './chat-identity-page.js';
import { liveBossPage } from './live-page.js';
import { executeLiveDelivery } from './live-send.js';
globalThis.fetch = () => { throw new Error('Network access forbidden in fixture worker'); };
globalThis.WebSocket = class { constructor() { throw new Error('Network access forbidden'); } };
globalThis.runIdentityFixture = async mode => {
  const events = [], stages = [], actions = [];
  const io = {
    currentTab: async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0],
    getTab: id => chrome.tabs.get(id),
    watchCreated: callback => {
      const listener = tab => {
        events.push({ event: 'created', id: tab.id, opener: tab.openerTabId ?? null,
          url: tab.url ?? '', pendingUrl: tab.pendingUrl ?? '' });
        callback(tab);
      };
      chrome.tabs.onCreated.addListener(listener);
      return () => chrome.tabs.onCreated.removeListener(listener);
    },
    watchUpdated: callback => {
      const listener = (id, change, tab) => {
        if (change.url || change.status) events.push({ event: 'updated', id,
          url: change.url ?? '', status: change.status ?? '' });
        callback(id, change, tab);
      };
      chrome.tabs.onUpdated.addListener(listener);
      return () => chrome.tabs.onUpdated.removeListener(listener);
    },
    page: async (id, command, args) => {
      actions.push({ id, command });
      if (!['begin', 'complete', 'clear'].includes(command)) throw new Error('Unexpected page action');
      const values = await chrome.scripting.executeScript({ target: { tabId: id }, func: identityPage, args: [command, args] });
      if (command === 'begin' && mode === 'unlinked') {
        // A real browser-created tab with no opener is a negative fixture.
        // The verification code must not associate it by URL alone.
        await chrome.tabs.create({ url: 'https://www.zhipin.com/job_detail/fixture.html' });
      }
      return values[0]?.result;
    },
    probe: async id => {
      actions.push({ id, command: 'probe' });
      const values = await chrome.scripting.executeScript({ target: { tabId: id }, func: liveBossPage, args: ['probe', { diagnostics: true }] });
      return values[0]?.result;
    },
    wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
    progress: ({ stage }) => { stages.push(stage); },
  };
  try {
    const result = await verifyChat(io);
    if (mode !== 'image') return { ok: true, result, events, stages, actions };
    await chrome.tabs.update(result.sourceId, { active: true });
    const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJh0AAAAASUVORK5CYII=';
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
    const steps = [{ id: 'text', kind: 'text', seq: 0, status: 'CONFIRMED', attempts: 2 },
      { id: 'image', kind: 'image', seq: 1, status: 'PENDING', attempts: 0 }];
    const delivery = { id: 'fixture', status: 'approved', execution_mode: 'existing_chat', job_url: result.job_url,
      expires_at: new Date(Date.now() + 60000).toISOString(), actions: steps };
    const image = { id: 'fixture.png', name: 'fixture.png', mime: 'image/png', sha256, base64 };
    const requests = [];
    const final = await executeLiveDelivery({
      ...io,
      tabChanged: async () => (await io.currentTab()).id !== result.sourceId,
      page: async (command, args) => {
        const values = await chrome.scripting.executeScript({ target: { tabId: result.sourceId }, func: liveBossPage, args: [command, args] });
        return values[0].result;
      },
      api: async (path, body) => {
        requests.push(path);
        if (path === 'pending') return { delivery };
        if (path === 'claim') return { delivery, actions: steps, lease_token: 'fixture', job: { url: result.job_url }, images: [image] };
        if (path === 'action' && body.action_id === 'image') return { action: { ...steps[1], image_id: image.id, sha256 }, attempt_token: 'fixture' };
        if (path === 'image') return image;
        if (path === 'receipt' && body.outcome === 'confirmed' && body.proof.image_sha256 === sha256)
          return { delivery: { ...delivery, status: 'success' } };
        throw new Error(`Unexpected fixture action: ${path} ${body?.error || ''}`);
      },
      saveReceipt: async () => {}, clearReceipt: async () => {}, progress: async () => {},
    });
    return { ok: true, result, final: final.delivery.status, requests, events, stages, actions };
  }
  catch (error) { return { ok: false, code: error.code, error: error.message, events, stages, actions }; }
};
"""


def chat_html(mode):
    features = 'noopener' if mode == 'noopener' else ''
    return '''<!doctype html><html><head><meta charset="utf-8"><style>
      body { margin: 20px; font: 18px sans-serif; }
      .chat-conversation { width: 700px; min-height: 450px; }
      .top-info-content { padding: 20px; background: #eff; }
      .right-content { padding: 10px; } .right-content span { cursor: pointer; }
      .chat-controls { height: 40px; } .btn-sendimg { width: 40px; height: 30px; }
      .chat-input { min-height: 80px; border: 1px solid #ccc; }
      .chat-record { height: 100px; }
      </style></head><body><div class="chat-container"><div class="chat-wrap"><div class="chat-conversation">
      <div class="top-info-content"><div class="chat-position-content"><div class="position-main"><div class="position-content">
        <div class="left-content">Synthetic fixture company · Synthetic role</div>
        <div class="right-content"><span id="view-job">查看职位</span></div>
      </div></div></div></div>
      <div class="chat-record"><ul class="im-list"><li class="message-item item-myself">
        <div class="message-content"><span>Old fixture message</span><i class="message-status status-read">已读</i></div>
      </li></ul></div>
      <div class="message-controls"><div class="chat-im chat-editor"><div class="chat-controls">
        <div class="toolbar-btn-content icon btn-sendimg">图片<input type="file" accept="image/gif,image/jpeg,image/jpg,image/png" hidden></div>
      </div><div class="editor-container"><div class="chat-input" contenteditable="true"></div>
        <div class="chat-op"><button type="send" class="btn-send disabled">发送</button></div>
      </div></div></div></div></div></div>
      <script>
        window.fixtureCounts = { view: 0, send: 0, upload: 0, input: 0 };
        document.getElementById('view-job').addEventListener('click', () => {
          window.fixtureCounts.view++;
          if (__OPEN__) window.open(__JOB__, '_blank', __FEATURES__);
        });
        document.querySelector('.btn-send').addEventListener('click', () => window.fixtureCounts.send++);
        document.querySelector('input').addEventListener('change', event => {
          window.fixtureCounts.upload++;
          if (!__IMAGE__) return;
          const message = document.createElement('li');
          message.className = 'message-item item-myself';
          message.dataset.messageId = 'fixture-image';
          message.innerHTML = '<div class="message-content"><img width="20" height="20"><i class="message-status">上传中</i></div>';
          message.querySelector('img').src = URL.createObjectURL(event.target.files[0]);
          document.querySelector('.im-list').append(message);
          setTimeout(() => { message.querySelector('i').textContent = '送达'; }, 250);
        });
        document.querySelector('.chat-input').addEventListener('input', () => window.fixtureCounts.input++);
      </script></body></html>'''.replace('__JOB__', json.dumps(JOB)).replace('__FEATURES__', json.dumps(features)).replace('__OPEN__', json.dumps(mode != 'unlinked')).replace('__IMAGE__', json.dumps(mode == 'image'))


DETAIL = '''<!doctype html><html><head><meta charset="utf-8"></head><body>
  <div class="job-detail-box"><h1>Synthetic fixture role</h1><p>Local fixture JD only</p>
  <a class="btn-startchat" href="#" onclick="window.fixtureSends++">继续沟通</a></div>
  <script>window.fixtureSends = 0; window.fixtureHasOpener = !!window.opener;</script></body></html>'''


def run_browser_check():
    from playwright.sync_api import sync_playwright

    os.environ['PLAYWRIGHT_BROWSERS_PATH'] = str(ROOT / 'data' / 'browsers')
    work = (ROOT / 'work').resolve()
    work.mkdir(exist_ok=True)
    # Each run owns this isolated profile. Cleanup is confined to this new directory.
    run_dir = Path(tempfile.mkdtemp(prefix='chat-identity-fixture-', dir=work)).resolve()
    assert run_dir.parent == work and run_dir.name.startswith('chat-identity-fixture-')
    ext = run_dir / 'extension'
    ext.mkdir()
    for name in ['verification/verify-chat.js', 'verification/chat-identity-page.js', 'delivery/live-page.js', 'delivery/live-send.js']:
        shutil.copyfile(ROOT / 'extension' / name, ext / Path(name).name)
    (ext / 'worker.js').write_text(WORKER, encoding='utf-8')
    (ext / 'manifest.json').write_text(json.dumps({
        'manifest_version': 3, 'name': 'Isolated chat identity fixture', 'version': '1.0.0',
        'permissions': ['scripting'], 'host_permissions': ['https://www.zhipin.com/*'],
        'background': {'service_worker': 'worker.js', 'type': 'module'},
        'content_security_policy': {'extension_pages': "script-src 'self'; object-src 'none'; connect-src 'none'"},
    }), encoding='utf-8')
    report = {'runtime': '', 'cases': [], 'network': [], 'limitations': [
        'Synthetic DOM and page behavior only; does not prove current BOSS site compatibility.',
        'Does not test optional permission prompts, extension popup persistence, backend or actual sending.',
    ]}
    try:
        with sync_playwright() as pw:
            executable = Path(pw.chromium.executable_path)
            if not executable.is_file():
                raise RuntimeError('Project Chromium is not installed; this test never downloads browsers.')
            context = pw.chromium.launch_persistent_context(
                str(run_dir / 'profile'), channel='chromium', headless=True,
                args=[f'--disable-extensions-except={ext}', f'--load-extension={ext}',
                      '--host-resolver-rules=MAP * ~NOTFOUND'],
            )
            try:
                def route_request(route):
                    url = urlsplit(route.request.url)
                    if url.scheme == 'https' and url.netloc == 'www.zhipin.com' and url.path == '/web/geek/chat':
                        mode = parse_qs(url.query).get('case', ['linked'])[0]
                        report['network'].append({'url': route.request.url, 'action': 'local_fixture'})
                        route.fulfill(status=200, content_type='text/html; charset=utf-8', body=chat_html(mode))
                    elif route.request.url == JOB:
                        report['network'].append({'url': JOB, 'action': 'local_fixture'})
                        route.fulfill(status=200, content_type='text/html; charset=utf-8', body=DETAIL)
                    else:
                        report['network'].append({'url': route.request.url, 'action': 'aborted'})
                        route.abort()

                context.route('**/*', route_request)
                context.set_default_timeout(15000)
                worker = context.service_workers[0] if context.service_workers else context.wait_for_event('serviceworker')
                report['runtime'] = context.browser.version
                for mode in ['linked', 'noopener', 'unlinked', 'image']:
                    source = context.new_page()
                    source.goto(CHAT + '?case=' + mode)
                    source.bring_to_front()
                    result = worker.evaluate('(mode) => globalThis.runIdentityFixture(mode)', mode)
                    counts = source.evaluate('() => ({ ...window.fixtureCounts, text: document.querySelector(".chat-input").textContent })')
                    case = {'name': mode, 'counts': counts, **result}
                    report['cases'].append(case)
                    assert counts == {'view': 1, 'send': 0, 'upload': int(mode == 'image'), 'input': 0, 'text': ''}, (counts, result)
                    if mode in ['linked', 'noopener', 'image']:
                        assert result['ok'], result
                        probe = result['result']['probe']
                        assert probe['page_url'] == CHAT and probe['job_url'] == JOB, probe
                        assert probe['can_text'] and probe['can_image'] and probe['can_ack'], probe
                        assert all(probe['controls'].values()), probe
                        if mode == 'image':
                            assert result['final'] == 'success' and result['requests'] == ['pending', 'claim', 'action', 'image', 'receipt'], result
                    else:
                        assert not result['ok'] and result['code'] == 'detail_timeout', result
                        assert not any(item['command'] == 'complete' for item in result['actions']), result
                    for page in list(context.pages):
                        if page.url.startswith(CHAT) or page.url == JOB:
                            if page.url == JOB:
                                assert page.evaluate('window.fixtureSends') == 0
                                case['detail_window_opener'] = page.evaluate('window.fixtureHasOpener')
                                if mode == 'noopener':
                                    assert case['detail_window_opener'] is False
                            page.close()
            finally:
                context.close()
    finally:
        (work / 'chat-identity-browser-report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
        if run_dir.parent != work or not run_dir.name.startswith('chat-identity-fixture-'):
            raise RuntimeError('Refusing to clean an unexpected path')
        shutil.rmtree(run_dir)
    return report


@pytest.mark.skipif(os.environ.get('BOSS_AGENT_BROWSER_FIXTURE_TEST') != '1', reason='Opt-in isolated Chromium fixture test')
def test_chat_identity_browser():
    run_browser_check()


if __name__ == '__main__':
    result = run_browser_check()
    print(json.dumps({'runtime': result['runtime'], 'cases': [
        {'name': case['name'], 'ok': case['ok'], 'code': case.get('code'), 'counts': case['counts'],
         'created': [event for event in case['events'] if event['event'] == 'created']}
        for case in result['cases']], 'report': str(ROOT / 'work' / 'chat-identity-browser-report.json')}, ensure_ascii=False))
