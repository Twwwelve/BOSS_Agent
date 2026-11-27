"""Opt-in test of workbench -> extension -> backend using isolated fake BOSS pages."""
import json
import os
import shutil
import socket
import tempfile
import threading
from urllib.request import urlopen
from pathlib import Path
from urllib.parse import urlsplit

import pytest

from tests.test_chat_identity_browser import CHAT, DETAIL, JOB, ROOT, chat_html


def run_flow(folder, fresh_text=False, initial_open=False, reopen=False, switch_mode=False, native_link=False, hydrating_chat=False, two_stage_open=False, batch_mode=False, batch_ui=False):
    import uvicorn
    from fastapi.testclient import TestClient
    from playwright.sync_api import sync_playwright
    from backend.api.main import create_app
    from unittest.mock import patch
    from tests.test_live_delivery import LOCAL, URL, approval, claim, setup

    app = create_app(folder / 'data')
    # OCR has independent tests; keep its native child process out of this flow.
    with patch('backend.integrations.ocr.read_image', return_value=''), TestClient(app) as client, socket.socket() as listener:
        store, draft, headers = setup(client)
        approval_body = {**approval(draft), 'existing_chat_only': switch_mode or reopen or fresh_text and not initial_open}
        if initial_open:
            approval_body.pop('platform_greeting_disabled')
        batch_urls = []
        if batch_mode:
            from backend.agent.preparation import application_profile
            from backend.domain.models import JobPreferences
            from backend.services.boss import save_jobs
            profile = store.get('profile', draft['profile_id'])
            profile['greeting'] = draft['greeting']
            store.put('profile', profile)
            snapshot = application_profile(store, profile)
            for index in range(3):
                job = save_jobs(store, [{'url': f'https://www.zhipin.com/job_detail/batch_fixture_{index}.html', 'title': f'AI role {index}', 'company': 'Fixture', 'jd': 'Python'}])[0]
                batch_urls.append(job['url'])
                store.put('boss_preparation', dict(id=f'batch-screen-{index}', job_id=job['id'], profile_id=profile['id'],
                    status='screened', screen_only=True, created_at=f'2026-11-19T00:00:{index:02d}+00:00', model='fixture',
                    assessment=draft['assessment'], job_snapshot=job, profile_snapshot=snapshot,
                    conditions={**JobPreferences().model_dump(), 'city': ''}))
            batch = client.post('/api/boss/batch-deliveries/preview', headers=LOCAL, json={'profile_id': profile['id'], 'limit': 2}).json()
            assert len(batch['items']) == 2, batch
            if not batch_ui:
                started = client.post(f"/api/boss/batch-deliveries/{batch['id']}/start", headers=LOCAL, json={'digest': batch['digest'], 'confirmed': True})
                assert started.status_code == 200, started.text
            delivery = {'id': batch['id']}
        else:
            approved = client.post('/api/boss/approve', headers=LOCAL, json=approval_body)
            assert approved.status_code == 200, approved.text
            delivery = approved.json()
        if switch_mode:
            from datetime import datetime, timedelta, timezone
            row = store.get('boss_live_delivery', delivery['id'])
            row['expires_at'] = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
            store.put('boss_live_delivery', row)
            renewed = client.post(f"/api/boss/live/{delivery['id']}/resume", headers=LOCAL, json={
                'draft_id': draft['id'], 'digest': draft['digest'], 'confirmed': True, 'existing_chat_only': True,
            })
            assert renewed.status_code == 200, renewed.text
            delivery = renewed.json()
        if not fresh_text and not initial_open:
            lease, claimed = claim(client, headers, delivery)
            opened = client.post('/api/extension/live/open', headers=headers, json={**lease, 'job_url': URL})
            assert opened.status_code == 200, opened.text
            key = {**lease, 'job_url': URL, 'action_id': claimed['actions'][0]['id']}
            attempt = client.post('/api/extension/live/action', headers=headers, json=key).json()
            receipt = client.post('/api/extension/live/receipt', headers=headers, json={
                **key, 'attempt_token': attempt['attempt_token'], 'outcome': 'unknown'})
            assert receipt.status_code == 200, receipt.text
            store.put('boss_live_delivery', {**store.get('boss_live_delivery', delivery['id']), 'execution_mode': 'existing_chat'})
            resumed = client.post(f"/api/boss/live/{delivery['id']}/resume", headers=LOCAL, json={
                'draft_id': draft['id'], 'digest': draft['digest'], 'confirmed': True,
                'existing_chat_only': True, 'greeting_delivered': True})
            assert resumed.status_code == 200, resumed.text
        assert client.post('/api/extension/revoke', headers=LOCAL).status_code == 200
        code = client.post('/api/extension/setup', headers=LOCAL).json()['pairing_code']

        listener.bind(('127.0.0.1', 0))
        listener.listen()
        port = listener.getsockname()[1]
        server = uvicorn.Server(uvicorn.Config(app, lifespan='off', log_level='error'))
        thread = threading.Thread(target=server.run, kwargs={'sockets': [listener]}, daemon=True)
        thread.start()
        try:
            with urlopen(f'http://127.0.0.1:{port}/api/boss/state', timeout=5) as response:
                assert response.status == 200
            extension = shutil.copytree(ROOT / 'extension', folder / 'extension')
            background = extension / 'background/background.js'
            source = background.read_text(encoding='utf-8')
            assert source.count("'http://127.0.0.1:8765'") == 1
            background.write_text(source.replace("'http://127.0.0.1:8765'", f"'http://127.0.0.1:{port}'"), encoding='utf-8')
            workbench = extension / 'background/workbench.js'
            workbench.write_text(workbench.read_text(encoding='utf-8').replace('http://127.0.0.1:8765', f'http://127.0.0.1:{port}'), encoding='utf-8')
            # Manifest CSP permits only the regular backend port in production.
            manifest = extension / 'manifest.json'
            config = json.loads(manifest.read_text(encoding='utf-8'))
            # Pregrant access to the synthetic origin in this isolated profile.
            config['host_permissions'].extend(config.pop('optional_host_permissions'))
            manifest.write_text(json.dumps(config).replace('127.0.0.1:8765', f'127.0.0.1:{port}'), encoding='utf-8')
            os.environ['PLAYWRIGHT_BROWSERS_PATH'] = str(ROOT / 'data' / 'browsers')
            with sync_playwright() as pw:
                context = pw.chromium.launch_persistent_context(str(folder / 'profile'), channel='chromium', headless=True,
                    args=[f'--disable-extensions-except={extension}', f'--load-extension={extension}',
                          '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'])
                try:
                    wrong_url = URL.replace('/job_detail/', '/job_detail/other_')
                    closed_url = URL.replace('/job_detail/', '/job_detail/closed_')
                    observed_job = wrong_url
                    delivered_url = 'https://imgaz.bosszhipin.com/fixtures/delivered.png'
                    delivered_bytes = (store.root / 'assets' / draft['images'][1]['id']).read_bytes()
                    # Keep the picture valid while simulating a platform rewrite.
                    from io import BytesIO
                    from PIL import Image, PngImagePlugin
                    encoded = BytesIO()
                    metadata = PngImagePlugin.PngInfo()
                    metadata.add_text('fixture', 'platform-reencoded')
                    with Image.open(BytesIO(delivered_bytes)) as picture:
                        picture.save(encoded, format='PNG', pnginfo=metadata)
                    assert encoded.getvalue() != delivered_bytes
                    delivered_bytes = encoded.getvalue()

                    def route_request(route):
                        nonlocal observed_job
                        url = route.request.url
                        if url == CHAT:
                            html = (chat_html('image').replace(JOB, observed_job)
                                    .replace("message.dataset.messageId = 'fixture-image';", '')
                                    .replace('URL.createObjectURL(event.target.files[0])',
                                             f'window.fixtureCounts.upload === 1 ? URL.createObjectURL(event.target.files[0]) : {json.dumps(delivered_url)}')
                                    .replace("message.querySelector('i').textContent = '送达';",
                                             "message.dataset.messageId = `server-${window.fixtureCounts.upload}`; "
                                             "message.querySelector('i').textContent = '送达';"))
                            if initial_open:
                                html = html.replace('Old fixture message', 'Fixture platform auto greeting')
                                if not reopen and not hydrating_chat:
                                    html = html.replace('<span id="view-job">查看职位</span>', f'<a id="view-job" href="{observed_job}">查看职位</a>')
                            html = html.replace('</script>', '''
                                document.querySelector('.chat-input').addEventListener('input', () => {
                                  document.querySelector('.btn-send').classList.remove('disabled');
                                });
                                document.querySelector('.btn-send').addEventListener('click', () => {
                                  const editor = document.querySelector('.chat-input');
                                  const message = document.createElement('li');
                                  message.className = 'message-item item-myself';
                                  message.innerHTML = '<span class="text-content"></span><i class="message-status">送达</i>';
                                  message.querySelector('span').textContent = editor.textContent;
                                  document.querySelector('.im-list').append(message);
                                  editor.textContent = '';
                                });
                                </script>''')
                            if reopen:
                                html = html.replace('</script>', '''
                                  document.querySelector('#view-job').addEventListener('click', () => {
                                    if (window.fixtureCounts.view === 1) {
                                      document.querySelector('.chat-position-content').setAttribute('data-fixture-render', 'changed');
                                    }
                                  });
                                  </script>''')
                            if hydrating_chat:
                                html = html.replace('<div class="editor-container">', '<div class="editor-container" hidden>')
                                html = html.replace('</script>', '''
                                  setTimeout(() => {
                                    document.querySelector('.chat-position-content').setAttribute('data-render', 'complete');
                                    document.querySelector('.editor-container').removeAttribute('hidden');
                                  }, 800);
                                  </script>''')
                            route.fulfill(status=200, content_type='text/html; charset=utf-8', body=html)
                        elif url == closed_url:
                            route.fulfill(status=200, content_type='text/html; charset=utf-8', body='<div class="page-error"><h2>该职位已关闭</h2></div>')
                        elif url in (URL, wrong_url, *batch_urls):
                            if batch_mode:
                                observed_job = url
                            html = DETAIL
                            if initial_open:
                                entry = f'href="{CHAT}">立即沟通'
                                if native_link:
                                    entry = f'href="{CHAT}" target="_blank">立即沟通'
                                if two_stage_open:
                                    entry = (f'href="{CHAT}" onclick="event.preventDefault(); '
                                             "sessionStorage.setItem('fixtureInitialContacts', String(Number(sessionStorage.getItem('fixtureInitialContacts') || 0) + 1)); "
                                             "setTimeout(() => { this.textContent = '继续沟通'; "
                                             "this.setAttribute('onclick', &quot;sessionStorage.setItem('fixtureContinueClicks', "
                                             "String(Number(sessionStorage.getItem('fixtureContinueClicks') || 0) + 1))&quot;); }, 900);\">立即沟通")
                                if reopen:
                                    entry = f'href="#" onclick="const child = window.open(); setTimeout(() => {{ child.location.href = \'{CHAT}\'; child.focus(); }}, 400); return false;">继续沟通'
                                html = html.replace('href="#" onclick="window.fixtureSends++">继续沟通', entry)
                            route.fulfill(status=200, content_type='text/html; charset=utf-8', body=html)
                        elif url == delivered_url:
                            route.fulfill(status=200, content_type='image/png', body=delivered_bytes,
                                          headers={'Access-Control-Allow-Origin': 'https://www.zhipin.com'})
                        elif urlsplit(url).scheme == 'chrome-extension' or urlsplit(url).netloc == f'127.0.0.1:{port}':
                            if batch_ui and '/api/boss/batch-deliveries' in url and route.request.method == 'POST':
                                # The isolated UI uses an ephemeral test port;
                                # emulate the production local workbench origin.
                                headers = route.request.all_headers()
                                headers['origin'] = 'http://127.0.0.1:8765'
                                route.fulfill(response=route.fetch(headers=headers))
                            else:
                                route.continue_()
                        else:
                            route.abort()

                    context.route('**/*', route_request)
                    context.set_default_timeout(15000)
                    worker = context.service_workers[0] if context.service_workers else context.wait_for_event('serviceworker')
                    assert worker.evaluate('(url) => fetch(url).then(response => response.status)', f'http://127.0.0.1:{port}/api/boss/state') == 200
                    popup = context.new_page()
                    popup.goto(worker.url.split('/background/')[0] + '/popup/popup.html')
                    popup.locator('#code').fill(code)
                    popup.locator('#pair-form button').click()
                    popup.locator('#capture:enabled').wait_for(timeout=5000)
                    assert popup.locator('#live-send').count() == 0
                    extension_id = store.get('extension_auth', 'main')['extension_id']
                    workbench_page = context.new_page()
                    workbench_page.goto(f'http://127.0.0.1:{port}/')
                    def command(message):
                        return workbench_page.evaluate('''([id, message]) => new Promise(resolve => {
                            chrome.runtime.sendMessage(id, message, result => resolve(result || {error: chrome.runtime.lastError?.message}));
                        })''', [extension_id, message])
                    if initial_open:
                        observed_job = URL
                        workbench_page.bring_to_front()
                        status = command({'type': 'workbench-status'})
                        assert status['tabs'] == [], status
                        if not reopen and not switch_mode and not native_link and not batch_mode:
                            from backend.services.boss import save_jobs
                            closed = save_jobs(store, [{'url': closed_url, 'title': 'Closed test job', 'company': 'Fixture', 'jd': 'Old JD'}])[0]
                            check = command({'type': 'workbench-check-jobs', 'jobIds': [draft['job_id'], closed['id']]})
                            assert len(check.get('checkId', '')) == 32, check
                            for job_id, expected in ((draft['job_id'], 'open'), (closed['id'], 'closed')):
                                job = store.get('boss_job', job_id)
                                assert job['availability'] == expected, job
                                assert job['availability_check_id'] == check['checkId']
                            assert store.get('boss_live_delivery', delivery['id'])['status'] == 'approved'
                            assert command({'type': 'workbench-status'})['tabs'] == []
                            print('Workbench -> read-only availability -> open and closed DOM results saved; no send attempted')
                        worker.evaluate('''async () => {
                            globalThis.fixtureWorkbench = (await chrome.tabs.query({active: true, currentWindow: true}))[0];
                            globalThis.fixtureActivations = [];
                            globalThis.fixtureFocus = [];
                            globalThis.fixtureWindowCreation = [];
                            const createWindow = chrome.windows.create.bind(chrome.windows);
                            chrome.windows.create = async options => {
                                const result = await createWindow(options);
                                fixtureWindowCreation.push({options, state: result.state, focused: result.focused});
                                if (options.type === 'normal') globalThis.fixtureWorkerId = result.id;
                                return result;
                            };
                            globalThis.fixtureWindowChanges = [];
                            globalThis.fixtureProbes = [];
                            globalThis.fixtureCreated = [];
                            globalThis.fixtureBatchSends = [];
                            chrome.tabs.onCreated.addListener(tab => fixtureCreated.push({id:tab.id, opener:tab.openerTabId, windowId:tab.windowId}));
                            for (const [api, method] of [[chrome.tabs, 'create'], [chrome.tabs, 'update'], [chrome.tabs, 'remove'], [chrome.scripting, 'executeScript']]) {
                                const original = api[method].bind(api);
                                api[method] = async (...args) => {
                                    const result = await original(...args);
                                    if (method === 'executeScript' && args[0]?.args?.[0] === 'send') {
                                        fixtureBatchSends.push({kind:args[0].args[1].action.kind, job_url:args[0].args[1].job_url});
                                    }
                                    if (method === 'executeScript' && args[0]?.args?.[0] === 'probe') {
                                        fixtureProbes.push({id:args[0].target.tabId, result});
                                        if (fixtureProbes.length > 4) fixtureProbes.shift();
                                    }
                                    if (globalThis.fixtureWorkerId) {
                                        const w = await chrome.windows.get(fixtureWorkerId).catch(() => null);
                                        if (w && (!fixtureWindowChanges.length || fixtureWindowChanges.at(-1).state !== w.state))
                                            fixtureWindowChanges.push({method, command: args[0]?.args?.[0], state: w.state});
                                    }
                                    return result;
                                };
                            }
                            chrome.tabs.onActivated.addListener(info => fixtureActivations.push(info));
                            chrome.windows.onFocusChanged.addListener(id => fixtureFocus.push(id));
                        }''')
                        if switch_mode:
                            blocked = command({'type': 'workbench-send', 'deliveryId': delivery['id']})
                            assert '立即沟通' in blocked.get('error', ''), blocked
                            stored_failure = store.get('boss_live_delivery', delivery['id'])
                            assert stored_failure['status'] == 'approved' and '打开岗位失败' in stored_failure['error']
                            assert worker.evaluate('fixtureActivations.filter(info => info.windowId === fixtureWorkbench.windowId)') == []
                            before = store.get('boss_live_delivery', delivery['id'])
                            assert before['status'] == 'approved' and [item['attempts'] for item in before['actions']] == [0, 0, 0]
                            switched = client.post(f"/api/boss/live/{delivery['id']}/allow-new-chat", headers=LOCAL, json=approval(draft))
                            assert switched.status_code == 200, switched.text
                            assert switched.json()['id'] == delivery['id']
                            assert switched.json()['actions'] == delivery['actions']
                        if batch_mode:
                            import time
                            if batch_ui:
                                workbench_page.get_by_role('button', name='批量二筛', exact=True).click()
                                workbench_page.get_by_label('投递数量上限', exact=True).fill('2')
                                send_button = workbench_page.get_by_role('button', name='确认并批量投递 2 个', exact=True)
                                send_button.wait_for()
                                workbench_page.wait_for_function('''() => [...document.querySelectorAll('button')].some(button => button.textContent.includes('确认并批量投递 2 个') && !button.disabled)''')
                                workbench_page.screenshot(path=str(ROOT / 'work' / 'batch-delivery-preview.png'), full_page=True)
                                with workbench_page.expect_response(lambda response: '/api/boss/batch-deliveries/' in response.url and response.url.endswith('/start')) as saved_response:
                                    send_button.click()
                                assert saved_response.value.status == 200, saved_response.value.text()
                                batch = saved_response.value.json()
                                workbench_page.wait_for_function('''async id => {
                                    const state = await fetch('/api/boss/state').then(response => response.json());
                                    return state.delivery_batches.some(batch => batch.id === id && batch.lease_expires_at);
                                }''', arg=batch['id'])
                                workbench_page.wait_for_function('''() => [...document.querySelectorAll('button')].some(button => button.textContent === '暂停批量投递' && !button.disabled)''')
                            else:
                                result = command({'type': 'workbench-batch-start', 'batchId': batch['id']})
                                assert result.get('batchId') == batch['id'], result
                            workbench_page.close()
                            deadline = time.monotonic() + 60
                            while time.monotonic() < deadline:
                                saved_batch = store.get('boss_delivery_batch', batch['id'])
                                if saved_batch['status'] != 'running':
                                    break
                                # Pump Playwright's route dispatcher while the
                                # workbench is closed; Python sleep would block
                                # every intercepted browser network request.
                                popup.wait_for_timeout(100)
                            if saved_batch['status'] != 'completed':
                                print('WORKER', worker.evaluate('''async () => {
                                    const { activeBatchRun: run } = await chrome.storage.session.get('activeBatchRun');
                                    const local = await chrome.storage.local.get('lastResult');
                                    return { checkpoint: run && {stage:run.stage, retries:run.retries, error:run.error},
                                      lastResult:local.lastResult, alarms:await chrome.alarms.getAll() };
                                }'''), flush=True)
                                print(json.dumps({'batch_status': saved_batch['status'], 'error': saved_batch.get('error'),
                                    'items': [{k: item.get(k) for k in ('job_id', 'status', 'error')} for item in saved_batch['items']],
                                    'deliveries': [{'status': row['status'], 'error': row.get('error'), 'actions': [(a['kind'], a['status'], a['attempts'], a['error']) for a in row['actions']]} for row in store.all('boss_live_delivery')],
                                    'notes': [row.get('notes') for row in store.all('boss_send_probe')]}, ensure_ascii=True), flush=True)
                            assert saved_batch['status'] == 'completed', saved_batch.get('error')
                            records = store.all('boss_live_delivery')
                            assert len(records) == 2 and all(row['status'] == 'success' for row in records)
                            assert all([a['attempts'] for a in row['actions']] == [1, 1, 1] for row in records)
                            assert {row['job_id'] for row in records} == {item['job_id'] for item in batch['items']}
                            assert all(store.get('boss_draft', row['draft_id'])['greeting'] == profile['greeting'] for row in records)
                            sends = worker.evaluate('fixtureBatchSends')
                            assert [item['kind'] for item in sends] == ['text', 'image', 'image'] * 2, sends
                            assert len({item['job_url'] for item in sends}) == 2
                            assert worker.evaluate('async () => (await chrome.windows.get(fixtureWorkerId)).focused') is False
                            assert worker.evaluate('async () => (await chrome.storage.session.get("activeBatchRun")).activeBatchRun') is None
                            print('Real batch chain on fake BOSS: 2 of 3 jobs; one initial contact per job; text + 2 PNG receipts each; closed workbench did not stop execution', flush=True)
                            return
                        result, duplicate = workbench_page.evaluate('''async ([id, deliveryId]) => {
                            const send = () => new Promise(resolve => chrome.runtime.sendMessage(id,
                                {type: 'workbench-send', deliveryId}, resolve));
                            return Promise.all([send(), send()]);
                        }''', [extension_id, delivery['id']])
                        assert '正在处理其他操作' in duplicate.get('error', ''), duplicate
                        if '均收到页面回执' not in result.get('message', ''):
                            diagnostic = worker.evaluate('''async () => {
                                const tabs = (await chrome.tabs.query({})).filter(t => t.url?.startsWith('https://www.zhipin.com'));
                                return {tabs: tabs.map(t => ({id:t.id, status:t.status, pending:t.pendingUrl, opener:t.openerTabId})),
                                    probes: fixtureProbes, created: fixtureCreated};
                            }''')
                            raise AssertionError((result, diagnostic))
                        background_state = worker.evaluate('''async () => {
                            const { managedExecutionWindow: session } = await chrome.storage.session.get('managedExecutionWindow');
                            const window = await chrome.windows.get(session.windowId);
                            return { state: window.state, focused: window.focused,
                                foregroundChanges: fixtureActivations.filter(info => info.windowId === fixtureWorkbench.windowId),
                                workerFocused: fixtureFocus.includes(window.id),
                                active: (await chrome.tabs.query({active: true, windowId: fixtureWorkbench.windowId}))[0].id,
                                expected: fixtureWorkbench.id,
                                tabs: (await chrome.tabs.query({windowId: window.id})).length };
                        }''')
                        # Chromium can restore a minimized window when navigating
                        # it. The invariant is no foreground/tab focus takeover.
                        assert background_state['state'] in ('normal', 'minimized'), background_state
                        assert background_state == {'state': background_state['state'], 'focused': False, 'foregroundChanges': [],
                                                    'workerFocused': False, 'active': background_state['expected'],
                                                    'expected': background_state['expected'], 'tabs': 1}, (background_state, worker.evaluate('fixtureWindowCreation'), worker.evaluate('fixtureWindowChanges'))
                        assert all(row['options']['focused'] is False and row['options']['state'] == 'minimized'
                                   for row in worker.evaluate('fixtureWindowCreation'))
                        chat = next(page for page in context.pages if page.url == CHAT)
                        saved = store.get('boss_live_delivery', delivery['id'])
                        assert saved['status'] == 'success', saved
                        assert saved['actions'][0]['proof']['text_binding'] == 'fresh_dom'
                        assert [item['attempts'] for item in saved['actions']] == [1, 1, 1]
                        if two_stage_open:
                            assert chat.evaluate("sessionStorage.getItem('fixtureInitialContacts')") == '1'
                            assert chat.evaluate("sessionStorage.getItem('fixtureContinueClicks')") == '1'
                        assert chat.locator('.im-list li').first.inner_text().startswith('Fixture platform auto greeting')
                        assert chat.locator('.im-list li').nth(1).locator('.text-content').inner_text() == draft['greeting']
                        assert chat.evaluate('window.fixtureCounts') == {'view': 2 * int(reopen) + int(hydrating_chat), 'send': 1, 'upload': 2, 'input': 1}
                        duplicate_after = command({'type': 'workbench-send', 'deliveryId': delivery['id']})
                        assert duplicate_after.get('error'), duplicate_after
                        assert chat.evaluate('window.fixtureCounts')['upload'] == 2
                        if reopen:
                            assert saved['chat_open_source'] == 'user_existing_chat'
                            codes = [item.get('code') for item in store.all('boss_chat_verification')]
                            assert 'binding_failed' in codes, codes
                        print(f'Background delivery, reopen={reopen}, switch_mode={switch_mode}, native_link={native_link}, hydration={hydrating_chat}, two_stage={two_stage_open} -> 0 foreground changes; text + two images confirmed; duplicates blocked')
                        return
                    chat = context.new_page()
                    chat.goto(CHAT)
                    chat.bring_to_front()
                    # Same employer/title fixture, different job ID: reproduce the
                    # real 0.6.9 trace before allowing the positive upload case.
                    workbench_page.bring_to_front()
                    status = command({'type': 'workbench-status'})
                    assert 'error' not in status, status
                    chat_tab = next(tab['id'] for tab in status['tabs'] if tab['kind'] == 'chat')
                    result = command({'type': 'workbench-send', 'deliveryId': delivery['id'], 'tabId': chat_tab})
                    assert '当前岗位与已确认岗位不一致' in result.get('error', ''), result
                    rejected = store.get('boss_live_delivery', delivery['id'])
                    assert rejected['status'] == 'approved', rejected
                    assert [item['attempts'] for item in rejected['actions']] == [0 if fresh_text else 1, 0, 0]
                    assert chat.evaluate('window.fixtureCounts') == {'view': 1, 'send': 0, 'upload': 0, 'input': 0}
                    diagnostic = store.get('boss_send_probe', 'main')
                    assert diagnostic['job_url'] == wrong_url
                    assert any('当前岗位与已确认岗位不一致' in note for note in diagnostic['notes'])
                    print('Different job ID -> diagnostic saved; 0 text sends, 0 image uploads', flush=True)

                    observed_job = URL
                    chat.reload()
                    workbench_page.bring_to_front()
                    result = command({'type': 'workbench-send', 'deliveryId': delivery['id'], 'tabId': chat_tab})
                    assert '均收到页面回执' in result.get('message', ''), result
                    saved = store.get('boss_live_delivery', delivery['id'])
                    assert saved['status'] == 'success', saved
                    assert [item['attempts'] for item in saved['actions']] == [1, 1, 1]
                    assert len({item['proof']['message_id'] for item in saved['actions'][1:]}) == 2
                    for item in saved['actions'][1:]:
                        assert item['proof']['image_sha256'] == item['sha256']
                        assert item['proof']['ack'] == 'sent' and item.get('confirmation_source') != 'manual'
                    assert chat.evaluate('window.fixtureCounts') == {'view': 1, 'send': int(fresh_text), 'upload': 2, 'input': int(fresh_text)}
                    if fresh_text:
                        assert saved['actions'][0].get('confirmation_source') != 'manual'
                        assert saved['actions'][0]['proof']['ack'] == 'sent'
                        assert saved['actions'][0]['proof']['text_binding'] == 'fresh_dom'
                    assert saved['actions'][-1]['proof']['image_binding'] == 'upload_dom'
                    result = command({'type': 'workbench-send', 'deliveryId': delivery['id'], 'tabId': chat_tab})
                    assert result.get('error'), result
                    assert chat.evaluate('window.fixtureCounts')['upload'] == 2
                    print(f'Workbench -> verified chat -> {int(fresh_text)} text + 2 uploads -> automatic receipts; replay blocked')
                finally:
                    context.close()
        finally:
            server.should_exit = True
            thread.join(timeout=10)


@pytest.mark.skipif(os.environ.get('BOSS_AGENT_BROWSER_FIXTURE_TEST') != '1', reason='Opt-in isolated Chromium test')
def test_live_browser_flow(tmp_path, monkeypatch):
    monkeypatch.setenv('BOSS_AGENT_DATA', str(tmp_path / 'data'))
    run_flow(tmp_path)


@pytest.mark.skipif(os.environ.get('BOSS_AGENT_BROWSER_FIXTURE_TEST') != '1', reason='Opt-in isolated Chromium test')
def test_first_contact_opens_created_conversation_without_user_retry(tmp_path, monkeypatch):
    monkeypatch.setenv('BOSS_AGENT_DATA', str(tmp_path / 'data'))
    run_flow(tmp_path, fresh_text=True, initial_open=True, two_stage_open=True, hydrating_chat=True)


@pytest.mark.skipif(os.environ.get('BOSS_AGENT_BROWSER_FIXTURE_TEST') != '1', reason='Opt-in isolated Chromium test')
def test_real_batch_delivery_with_closed_workbench(tmp_path, monkeypatch):
    monkeypatch.setenv('BOSS_AGENT_DATA', str(tmp_path / 'data'))
    run_flow(tmp_path, fresh_text=True, initial_open=True, two_stage_open=True, hydrating_chat=True, batch_mode=True, batch_ui=True)


if __name__ == '__main__':
    work = (ROOT / 'work').resolve()
    work.mkdir(exist_ok=True)
    for fresh_text, initial_open, reopen, switch_mode, native_link in ((False, False, False, False, False), (True, False, False, False, False),
                                                         (True, True, False, False, False), (True, True, True, False, False),
                                                         (True, True, False, True, False), (True, True, False, False, True)):
        with tempfile.TemporaryDirectory(prefix='live-browser-flow-', dir=work) as folder:
            os.environ['BOSS_AGENT_DATA'] = str(Path(folder) / 'data')
            run_flow(Path(folder), fresh_text=fresh_text, initial_open=initial_open, reopen=reopen, switch_mode=switch_mode, native_link=native_link)
    with tempfile.TemporaryDirectory(prefix='live-browser-hydration-', dir=work) as folder:
        os.environ['BOSS_AGENT_DATA'] = str(Path(folder) / 'data')
        run_flow(Path(folder), fresh_text=True, initial_open=True, hydrating_chat=True)
    with tempfile.TemporaryDirectory(prefix='live-browser-first-contact-', dir=work) as folder:
        os.environ['BOSS_AGENT_DATA'] = str(Path(folder) / 'data')
        run_flow(Path(folder), fresh_text=True, initial_open=True, hydrating_chat=True, two_stage_open=True)
