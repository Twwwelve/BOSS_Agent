import test from 'node:test';
import assert from 'node:assert/strict';

test('worker initialization and status are read-only; manual receipt retry never injects page code', async () => {
  const id = 'a'.repeat(32);
  const saved = { token: 'test-token', pendingLiveReceipt: {
    delivery_id: 'approved', lease_token: 'lease', action_id: 'a', attempt_token: 'attempt', outcome: 'unknown',
    job_url: 'https://www.zhipin.com/job_detail/example.html', error: 'test',
  } };
  const receipt = saved.pendingLiveReceipt;
  const calls = [];
  let listener;
  globalThis.chrome = {
    storage: { local: {
      setAccessLevel: async () => {},
      get: async () => ({ ...saved }),
      set: async values => Object.assign(saved, values),
      remove: async key => { delete saved[key]; },
    } },
    runtime: { id, getURL: path => `chrome-extension://${id}/${path}`, onMessage: { addListener: fn => { listener = fn; } } },
    tabs: { query: async () => assert.fail('receipt retry does not inspect tabs') },
    scripting: { executeScript: async () => assert.fail('receipt retry does not inject') },
  };
  globalThis.fetch = async (url, { body }) => {
    calls.push({ url, body: JSON.parse(body) });
    return { ok: true, json: async () => ({ delivery: { status: 'unknown' } }) };
  };
  await import('../../extension/background/background.js');
  const send = async type => {
    const result = await new Promise(resolve => listener({ type }, { id, url: chrome.runtime.getURL('popup/popup.html') }, resolve));
    await new Promise(resolve => setImmediate(resolve));
    return result;
  };
  assert.deepEqual(calls, []);
  assert.equal((await send('status')).pendingLiveReceipt, true);
  assert.equal(listener({ type: 'live-send' }, { id, url: 'https://www.zhipin.com/' }, () => assert.fail('untrusted command')), false);
  assert.deepEqual(calls, []);
  assert.match((await send('live-retry')).message, /未知/);
  assert.deepEqual(calls, [{ url: 'http://127.0.0.1:8765/api/extension/live/receipt', body: receipt }]);
  assert.equal(saved.pendingLiveReceipt, undefined);
});
