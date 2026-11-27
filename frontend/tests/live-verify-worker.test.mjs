import test from 'node:test';
import assert from 'node:assert/strict';

const job = 'https://www.zhipin.com/job_detail/exact_job.html';
let instance = 0;
async function setup(allowed, options = {}) {
  const setupOptions = options;
  const extensionId = 'a'.repeat(32), store = { token: 'paired-only' }, scripts = [], requests = [], listeners = new Set();
  const tabs = { 1: { id: 1, url: 'https://www.zhipin.com/web/geek/chat', status: 'complete' },
    2: { id: 2, openerTabId: 1, url: job, status: 'complete' } };
  const updates = new Set();
  let listener, active = 1, pendingReads = 0, activationPolls = 0;
  if (options.startOnDetail) active = 2;
  globalThis.chrome = {
    permissions: { contains: async value => { assert.deepEqual(value, { origins: ['https://www.zhipin.com/*'] }); return allowed; } },
    storage: { local: { setAccessLevel: async () => {}, get: async () => ({ ...store }),
      set: async value => Object.assign(store, value), remove: async key => delete store[key] } },
    runtime: { id: extensionId, getURL: path => `chrome-extension://${extensionId}/${path}`,
      getManifest: () => ({ version: '0.6.6' }), onMessage: { addListener: fn => { listener = fn; } } },
    tabs: { query: async filter => {
      if (!filter.active) return Object.values(tabs);
      if (activationPolls > 0 && --activationPolls === 0) active = 1;
      return [tabs[active]];
    }, get: async id => tabs[id],
      update: async (id, value) => {
        if (options.activationFailure) throw new Error('closed');
        assert.deepEqual(value, { active: true });
        if (options.delayedActivation) activationPolls = 3;
        else active = id;
      },
      onCreated: { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) },
      onUpdated: { addListener: fn => updates.add(fn), removeListener: fn => updates.delete(fn) } },
    scripting: { executeScript: async ({ target, func, args }) => {
      scripts.push({ id: target.tabId, name: func.name, command: args[0] });
      if (func.name === 'identityPage') {
        assert.equal(target.tabId, 1);
        if (args[0] === 'begin') {
          assert.equal(listeners.size, 1);
          if (options.beginFailure) throw new Error('PRIVATE chrome exception with token=secret');
          active = 2; for (const fn of listeners) fn({ ...tabs[2] });
          return [{ result: { ok: true, challenge: 'c'.repeat(32), expires_at: new Date(Date.now() + 300000).toISOString() } }];
        }
        if (args[0] === 'clear') return [{ result: { ok: true } }];
        assert.equal(args[0], 'complete');
        assert.deepEqual(args[1], { challenge: 'c'.repeat(32), job_url: job });
        return [{ result: { ok: true, job_url: job } }];
      }
      assert.equal(func.name, 'liveBossPage'); assert.equal(args[0], 'probe');
      return [{ result: { page_url: tabs[target.tabId].url, job_url: job, can_open: target.tabId === 2,
        can_text: target.tabId === 1, can_image: target.tabId === 1, can_ack: false, notes: [] } }];
    } },
  };
  globalThis.fetch = async (url, options) => {
    const path = url.split('/').pop();
    assert.ok(['probe', 'verification', ...(setupOptions.pending ? ['pending', 'claim'] : [])].includes(path), 'only expected read-only or stopped-at-claim commands');
    requests.push({ path, body: options.body ? JSON.parse(options.body) : {} });
    if (setupOptions.offline) throw new Error('offline');
    if (path === 'pending') {
      pendingReads++;
      const delivery = { ...setupOptions.pending };
      if (pendingReads > 1 && setupOptions.replacePending) delivery.id = 'different-approved-delivery';
      return { ok: true, json: async () => ({ delivery }) };
    }
    if (path === 'claim') return { ok: false, status: 409, json: async () => ({ detail: 'STOP_TEST_BEFORE_ANY_ACTION' }) };
    return { ok: true, json: async () => ({ message: '检查已回传' }) };
  };
  await import(`../../extension/background/background.js?verify-worker=${++instance}`);
  return { scripts, requests, store, active: () => active, listeners, updates,
    detached: () => listener({ type: 'live-verify' }, { id: extensionId, url: chrome.runtime.getURL('popup/popup.html') }, () => {}),
    send: async (type = 'live-verify') => {
    const result = await new Promise(resolve => listener({ type },
      { id: extensionId, url: chrome.runtime.getURL('popup/popup.html') }, resolve));
    await new Promise(resolve => setImmediate(resolve)); return result;
  } };
}

test('worker refuses chat verification before optional BOSS permission and performs no page action', async () => {
  const f = await setup(false);
  assert.deepEqual(f.scripts, []);
  assert.match((await f.send()).error, /授权/);
  assert.deepEqual(f.scripts, []);
  assert.equal(f.requests.at(-1).body.code, 'permission_required');
});

test('manual worker verification returns source-chat probe and never claims or sends a delivery', async () => {
  const f = await setup(true);
  const result = await f.send();
  assert.equal(result.error, undefined);
  assert.match(result.message, /岗位已核验/);
  const probes = f.requests.filter(item => item.path === 'probe');
  assert.equal(probes.length, 1);
  assert.equal(probes[0].body.page_url, 'https://www.zhipin.com/web/geek/chat');
  assert.equal(probes[0].body.job_url, job);
  assert.equal(probes[0].body.reader_version, '0.6.6');
  assert.equal(f.requests.at(-1).body.outcome, 'verified');
  assert.equal(f.active(), 1); assert.equal(f.listeners.size, 0);
  assert.equal(f.store.lastResult, result.message);
});

test('worker persists and posts a failed verification independently of popup rendering', async () => {
  const f = await setup(true, { beginFailure: true });
  const result = await f.send();
  const report = f.requests.at(-1).body;
  assert.equal(report.outcome, 'failed'); assert.equal(report.stage, 'begin');
  assert.equal(report.code, 'unexpected_error');
  assert.equal(f.store.lastVerificationReport.outcome, 'failed');
  assert.match(f.store.lastResult, /已回传/);
  assert.equal(result.error, f.store.lastResult);
  assert.equal(f.requests.some(item => item.path === 'probe'), false);
  assert.equal(JSON.stringify(f.requests).includes('PRIVATE'), false);
  assert.equal(JSON.stringify(f.store).includes('secret'), false);
  assert.equal(f.listeners.size, 0); assert.equal(f.updates.size, 0);
});

test('offline failure remains locally available; retry only uploads the report', async () => {
  const options = { beginFailure: true, offline: true }, f = await setup(true, options);
  await f.send();
  assert.equal(f.store.pendingVerificationReport.outcome, 'failed');
  assert.match(f.store.lastResult, /待回传/);
  options.offline = false;
  const before = f.scripts.length;
  assert.equal((await f.send('live-verification-retry')).error, undefined);
  assert.equal(f.scripts.length, before);
  assert.equal(f.store.pendingVerificationReport, undefined);
  assert.equal(f.requests.at(-1).body.outcome, 'failed');
});

test('source activation failure does not overwrite an already verified result', async () => {
  const f = await setup(true, { activationFailure: true });
  const result = await f.send();
  assert.equal(result.error, undefined);
  assert.equal(f.requests.at(-1).body.outcome, 'verified');
  assert.match(result.message, /原聊天/);
  assert.equal(f.store.lastResult, result.message);
});

test('closing the popup response consumer cannot discard a terminal failure', async () => {
  const f = await setup(true, { beginFailure: true });
  f.detached();
  for (let tries = 0; tries < 100 && !f.store.lastResult?.includes('已回传'); tries++)
    await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.store.lastVerificationReport.outcome, 'failed');
  assert.equal(f.requests.at(-1).body.outcome, 'failed');
  assert.match(f.store.lastResult, /已回传/);
  assert.equal(f.store.pendingVerificationReport, undefined);
});

const resume = () => ({ id: 'approved-original', status: 'approved', execution_mode: 'existing_chat',
  expires_at: new Date(Date.now() + 60000).toISOString(), job_url: job,
  actions: [{ id: 'original-text', kind: 'text', seq: 0, status: 'PENDING', attempts: 0 }] });

test('a resumed send freshly verifies and returns to the original chat before claim', async () => {
  const f = await setup(true, { pending: resume(), delayedActivation: true });
  assert.match((await f.send('live-send')).error, /STOP_TEST/);
  assert.deepEqual(f.requests.map(item => item.path), ['pending', 'verification', 'probe', 'verification', 'pending', 'claim', 'probe']);
  const claim = f.requests.find(item => item.path === 'claim');
  assert.equal(claim.body.existing_chat_verified, true);
  assert.equal(claim.body.delivery_id, 'approved-original');
  assert.equal(f.active(), 1);
  assert.ok(f.scripts.every(item => ['begin', 'complete', 'probe'].includes(item.command)));
});

test('a post-verification stop leaves the reason in the backend probe', async () => {
  const f = await setup(true, { pending: resume(), activationFailure: true });
  assert.match((await f.send('live-send')).error, /未恢复为当前页/);
  assert.equal(f.requests.some(item => item.path === 'claim'), false);
  assert.match(f.requests.at(-1).body.notes[0], /未恢复为当前页/);
});

test('resume from a job detail stops before verification or claim', async () => {
  const f = await setup(true, { pending: resume(), startOnDetail: true });
  assert.match((await f.send('live-send')).error, /原聊天/);
  assert.deepEqual(f.scripts, []);
  assert.deepEqual(f.requests.map(item => item.path), ['pending']);
});

test('an approval changed during readonly verification is never claimed', async () => {
  const f = await setup(true, { pending: resume(), replacePending: true });
  assert.ok((await f.send('live-send')).error);
  assert.equal(f.requests.some(item => item.path === 'claim'), false);
  assert.equal(f.scripts.some(item => ['send', 'open'].includes(item.command)), false);
});
