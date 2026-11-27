import test from 'node:test';
import assert from 'node:assert/strict';

// Chrome transport is stubbed; DOM extraction has separate HTML fixture tests.
test('worker rejects webpage commands and keeps timed-out captures for an idempotent retry', async () => {
  const saved = { token: 'test-only-token' };
  const requests = [];
  let listener, injections = 0, fail = true;
  const extensionId = 'a'.repeat(32);
  const popupUrl = `chrome-extension://${extensionId}/popup/popup.html`;
  globalThis.chrome = {
    storage: { local: {
      setAccessLevel: async () => {},
      get: async () => ({ ...saved }),
      set: async values => Object.assign(saved, values),
      remove: async key => { delete saved[key]; },
    } },
    runtime: { id: extensionId, getManifest: () => ({ version: '0.3.0' }), getURL: path => `chrome-extension://${extensionId}/${path}`, onMessage: { addListener: fn => { listener = fn; } } },
    tabs: { query: async () => [{ id: 1, url: 'https://www.zhipin.com/job_detail/fixture.html' }] },
    scripting: { executeScript: async () => { injections++; return [{ result: { page_url: 'https://www.zhipin.com/job_detail/fixture.html', page_kind: 'detail', jobs: [{ title: 'Fixture', url: 'https://www.zhipin.com/job_detail/fixture.html', jd: 'Fixture JD' }] } }]; } },
  };
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    if (fail) throw new TypeError('offline');
    return { ok: true, json: async () => ({ count: 1, duplicate: true }) };
  };
  await import('../../extension/background/background.js');
  assert.equal(listener({ type: 'capture' }, { id: extensionId, url: 'https://www.zhipin.com/' }, () => assert.fail('untrusted command accepted')), false);
  assert.equal(injections, 0);
  const send = async message => {
    const reply = await new Promise(resolve => listener(message, { id: extensionId, url: popupUrl }, resolve));
    await new Promise(resolve => setImmediate(resolve));
    return reply;
  };
  assert.ok((await send({ type: 'capture' })).error);
  assert.ok(saved.pendingCapture);
  assert.equal(requests[0].url, 'http://127.0.0.1:8765/api/extension/capture');
  assert.equal(requests[0].options.credentials, 'omit');
  assert.equal(requests[0].options.redirect, 'error');
  fail = false;
  assert.match((await send({ type: 'retry' })).message, /已核验 1/);
  assert.equal(requests[0].options.body, requests[1].options.body);
  assert.equal(injections, 1);
  assert.equal(saved.pendingCapture, undefined);
  chrome.tabs.query = async () => [{ id: 2, url: 'https://example.com/' }];
  assert.ok((await send({ type: 'capture' })).error);
  assert.equal(injections, 1);
  chrome.tabs.query = async () => [{ id: 1, url: 'https://www.zhipin.com/job_detail/fixture.html' }];
  globalThis.fetch = async () => ({ ok: false, status: 401, json: async () => ({ detail: '连接已失效' }) });
  assert.equal((await send({ type: 'capture' })).error, '连接已失效');
  assert.equal(saved.token, undefined);
  assert.equal((await send({ type: 'status' })).paired, false);
});
