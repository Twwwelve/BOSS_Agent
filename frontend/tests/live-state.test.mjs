import test from 'node:test';
import assert from 'node:assert/strict';

const job_url = 'https://www.zhipin.com/job_detail/approved_123.html';
const approval = () => ({ id: 'delivery', status: 'approved', job_url, company: '测试公司', job_title: '准确岗位',
  expires_at: new Date(Date.now() + 60000).toISOString(), actions: [{ kind: 'text', status: 'PENDING' }] });
let instance = 0;
async function worker(initial = null) {
  let listener, pending = initial, offline = false, pendingWait = null, pageWait = null;
  let controls;
  const saved = { token: 'private-token', lastResult: '上次投递已暂停' }, calls = [], pages = [];
  const id = 'e'.repeat(32);
  globalThis.chrome = {
    storage: { local: { setAccessLevel: async () => {}, get: async () => ({ ...saved }),
      set: async data => Object.assign(saved, data), remove: async key => { delete saved[key]; } } },
    runtime: { id, getURL: path => `chrome-extension://${id}/${path}`, getManifest: () => ({ version: '0.6.4' }),
      onMessage: { addListener: fn => { listener = fn; } } },
    tabs: { query: async () => [{ id: 18, url: 'https://www.zhipin.com/web/geek/chat' }],
      onCreated: { addListener: () => {}, removeListener: () => {} } },
    scripting: { executeScript: async ({ args }) => {
      pages.push(args); assert.equal(args[0], 'probe');
      if (pageWait) await pageWait;
      return [{ result: { job_url: '', can_open: false, can_text: false, can_image: false, can_ack: false,
        notes: ['当前聊天缺少明确岗位链接'], diagnostics: { version: 1, nodes: [] }, ...(controls ? { controls } : {}) } }];
    } },
  };
  globalThis.fetch = async request => {
    const path = request.split('/').at(-1); calls.push(path);
    assert.ok(['pending', 'probe'].includes(path), 'only read-only endpoints are called');
    if (offline) throw new Error('offline');
    if (path === 'pending' && pendingWait) await pendingWait;
    return { ok: true, json: async () => path === 'pending' ? { delivery: pending } : { message: '检查已回传' } };
  };
  await import(`../../extension/background/background.js?live-state=${++instance}`);
  return { calls, pages, saved, setPending: value => { pending = value; }, setOffline: value => { offline = value; },
    setControls: value => { controls = value; },
    waitPending: value => { pendingWait = value; }, waitPage: value => { pageWait = value; },
    send: async type => {
      const result = await new Promise(resolve => listener({ type }, { id, url: chrome.runtime.getURL('popup/popup.html') }, resolve));
      await new Promise(resolve => setImmediate(resolve)); return result;
    } };
}

test('status disables sending without backend approval and exposes the currently loaded extension version', async () => {
  const f = await worker();
  const result = await f.send('status');
  assert.equal(result.canSend, false);
  assert.equal(result.liveState, 'none');
  assert.equal(result.liveTarget, null);
  assert.equal(result.version, '0.6.4');
  assert.equal(result.message, '上次投递已暂停');
  assert.deepEqual(f.pages, []);
});

test('status caches the exact approved target for five seconds but checks its expiry on every read', async t => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const target = { ...approval(), expires_at: new Date(now + 2000).toISOString() };
  const f = await worker(target);
  const first = await f.send('status');
  assert.equal(first.canSend, true);
  assert.equal(first.liveTarget.job_url, job_url);
  assert.equal(first.liveTarget.job_title, '准确岗位');
  assert.equal(JSON.stringify(first).includes('private-token'), false);
  assert.equal(first.liveTarget.id, undefined);
  await f.send('status'); assert.deepEqual(f.calls, ['pending']);
  now += 3000;
  const expired = await f.send('status');
  assert.equal(expired.canSend, false);
  assert.equal(expired.liveTarget, null);
  assert.deepEqual(f.calls, ['pending']);
  now += 2100; f.setPending(null);
  assert.equal((await f.send('status')).canSend, false);
  assert.deepEqual(f.calls, ['pending', 'pending']);
});

test('backend failure removes cached send capability and target without hiding the prior paused state', async t => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const f = await worker(approval());
  assert.equal((await f.send('status')).canSend, true);
  now += 5001; f.setOffline(true);
  const result = await f.send('status');
  assert.equal(result.canSend, false);
  assert.equal(result.liveState, 'offline');
  assert.equal(result.liveTarget, null);
  assert.equal(result.message, '上次投递已暂停');
});

test('overlapping status reads share one request and busy manual inspection hides cached targets', async () => {
  const f = await worker(approval());
  let release;
  f.waitPending(new Promise(resolve => { release = resolve; }));
  const first = f.send('status'), second = f.send('status');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, ['pending']);
  release(); await Promise.all([first, second]); f.waitPending(null);
  let finish;
  f.waitPage(new Promise(resolve => { finish = resolve; }));
  const checking = f.send('live-probe');
  await new Promise(resolve => setImmediate(resolve));
  const busy = await f.send('status');
  assert.equal(busy.canSend, false);
  assert.equal(busy.liveTarget, null);
  assert.equal(busy.liveState, 'busy');
  finish(); const checked = await checking;
  assert.equal(f.saved.lastResult, checked.message, 'manual check result survives popup polling');
  assert.equal((await f.send('status')).message, checked.message);
});

test('sending rechecks backend approval rather than authorizing from the status cache', async () => {
  const f = await worker(approval());
  assert.equal((await f.send('status')).canSend, true);
  f.setPending(null);
  const result = await f.send('live-send');
  assert.match(result.error, /没有等待发送/);
  assert.deepEqual(f.pages, []);
  assert.equal((await f.send('status')).canSend, false);
  assert.deepEqual(f.calls, ['pending', 'pending', 'pending']);
});

test('manual chat check distinguishes observed controls from unverified sending capabilities', async () => {
  const f = await worker();
  f.setControls({ chat_found: true, job_card_found: true, editor_found: true,
    image_input_found: true, send_button_found: true, view_job_available: true });
  const checked = await f.send('live-probe');
  assert.match(checked.message, /聊天输入框/);
  assert.match(checked.message, /图片入口/);
  assert.match(checked.message, /岗位身份待核验/);
  assert.doesNotMatch(checked.message, /未识别到可用的发送控件|可以发送|投递成功/);
  assert.equal(f.saved.lastResult, checked.message);
  assert.equal((await f.send('status')).canSend, false);
  assert.ok(f.calls.every(path => ['probe', 'pending'].includes(path)));
  assert.ok(f.pages.every(([command]) => command === 'probe'));
});
