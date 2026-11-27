import test from 'node:test';
import assert from 'node:assert/strict';
import { executeLiveDelivery } from '../../extension/delivery/live-send.js';

const url = 'https://www.zhipin.com/job_detail/approved_123.html';
const approved = () => ({ id: 'approved', status: 'approved', job_url: url,
  company: '数则科技', job_title: '后台开发实习生（AI应用/AIAgen/Skills）',
  expires_at: new Date(Date.now() + 60000).toISOString(), actions: [{ kind: 'text', status: 'PENDING' }] });
function preflight(probe, pending = approved()) {
  const calls = [];
  return { calls, io: {
    api: async path => { calls.push(path); assert.equal(path, 'pending'); return { delivery: pending }; },
    page: async command => { calls.push(command); assert.equal(command, 'probe'); return probe; },
  } };
}

for (const [name, probe, code, message] of [
  ['missing identity', { job_url: '', can_open: true, notes: ['generic note'] }, 'missing_job_identity', /未识别到当前页面的岗位身份/],
  ['different job at the same company', { job_url: url.replace('approved_123', 'other'), can_open: true }, 'job_mismatch', /当前岗位与已确认岗位不一致/],
  ['correct job without a usable control', { job_url: url, can_open: false, can_text: false }, 'missing_contact_entry', /未识别到沟通或文字发送入口/],
]) {
  test(`${name} has a specific recovery error and never claims, opens or sends`, async () => {
    const f = preflight(probe);
    await assert.rejects(executeLiveDelivery(f.io), error => {
      assert.equal(error.code, code);
      assert.match(error.message, message);
      assert.match(error.message, /数则科技.*后台开发实习生（AI应用\/AIAgen\/Skills）/);
      assert.equal(error.liveTarget?.job_url, url);
      assert.equal(error.liveTarget?.status, 'approved');
      assert.equal(error.liveTarget?.id, undefined);
      return true;
    });
    assert.deepEqual(f.calls, ['pending', 'probe']);
  });
}

test('invalid or expired approved target has no recovery link or page activity', async () => {
  for (const job_url of ['javascript:alert(1)', 'https://evil.example/job_detail/a.html',
    'https://www.zhipin.com@evil.example/job_detail/a.html', 'https://www.zhipin.com/job_detail/a.html?token=secret',
    'https://www.zhipin.com/job_detail/a.html#fragment', 'https://www.zhipin.com/job_detail/%61.html',
    'https://www.zhipin.com/job_detail/../a.html', 'https://www.zhipin.com/job_detail/a.html\n']) {
    const f = preflight({ job_url: '', can_open: true }, { ...approved(), job_url });
    await assert.rejects(executeLiveDelivery(f.io), error => { assert.equal(error.liveTarget, undefined); return true; });
    assert.deepEqual(f.calls, ['pending']);
  }
  const f = preflight({}, { ...approved(), expires_at: '2000-01-01T00:00:00Z' });
  await assert.rejects(executeLiveDelivery(f.io), /已过期/);
  assert.deepEqual(f.calls, ['pending']);
});

async function worker() {
  let listener;
  const saved = { token: 'private-pairing-token' }, calls = [], pageArgs = [], requests = [];
  const id = 'f'.repeat(32);
  let pending = approved();
  globalThis.chrome = {
    storage: { local: { setAccessLevel: async () => {}, get: async () => ({ ...saved }),
      set: async data => Object.assign(saved, data), remove: async key => { delete saved[key]; } } },
    runtime: { id, getURL: path => `chrome-extension://${id}/${path}`, getManifest: () => ({ version: '0.6.4' }), onMessage: { addListener: fn => { listener = fn; } } },
    tabs: { query: async () => [{ id: 17, url: 'https://www.zhipin.com/web/geek/jobs' }],
      onCreated: { addListener: () => {}, removeListener: () => {} } },
    scripting: { executeScript: async ({ args }) => {
      calls.push(args[0]); pageArgs.push(args); assert.equal(args[0], 'probe');
      return [{ result: { job_url: url.replace('approved_123', 'other'), can_open: true,
        ...(args[1]?.diagnostics ? { diagnostics: { nodes: [] } } : {}) } }];
    } },
  };
  globalThis.fetch = async (request, options) => {
    calls.push(request); requests.push({ path: request, body: options.body && JSON.parse(options.body) });
    assert.ok(request.endsWith('/live/pending') || request.endsWith('/live/probe'));
    return { ok: true, json: async () => ({ delivery: pending }) };
  };
  await import(`../../extension/background/background.js?recovery=${Date.now()}`);
  return { saved, calls, pageArgs, requests, setPending: value => { pending = value; }, send: async type => {
    const response = await new Promise(resolve => listener({ type }, { id, url: chrome.runtime.getURL('popup/popup.html') }, resolve));
    await new Promise(resolve => setImmediate(resolve)); return response;
  } };
}

test('worker passes only safe target metadata and clears recovery at the next backend status refresh', async t => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const f = await worker();
  const result = await f.send('live-send');
  assert.equal(result.code, 'job_mismatch');
  assert.equal(result.liveTarget?.job_url, url);
  assert.equal(JSON.stringify(result).includes('private-pairing-token'), false);
  assert.deepEqual(f.pageArgs, [['probe', {}]], 'send checks do not collect manual diagnostics');
  assert.equal((await f.send('status')).liveTarget?.company, '数则科技');
  f.setPending(null); now += 5001;
  assert.equal((await f.send('status')).liveTarget, null);
  assert.equal(f.saved.liveIssue, undefined);
  assert.ok(f.calls.every(call => call === 'probe' || call.endsWith('/live/pending')));
});

test('manual send-page check opts into diagnostics and forwards them only to the local probe endpoint', async () => {
  const f = await worker();
  const result = await f.send('live-probe');
  assert.equal(result.error, undefined);
  assert.deepEqual(f.pageArgs, [['probe', { diagnostics: true }]]);
  assert.equal(f.requests.length, 1);
  assert.ok(f.requests[0].path.endsWith('/live/probe'));
  assert.deepEqual(f.requests[0].body.diagnostics, { nodes: [] });
  assert.equal(f.requests[0].body.reader_version, '0.6.4');
});

test('worker clears expired or invalid targets and replaces a changed approval with its current exact URL', async () => {
  const f = await worker();
  for (const replacement of [
    { ...approved(), expires_at: '2000-01-01T00:00:00Z' },
    { ...approved(), job_url: 'https://evil.example/job_detail/a.html' },
    { ...approved(), job_url: url.replace('approved_123', 'new') },
  ]) {
    f.setPending(approved()); await f.send('live-send');
    f.setPending(replacement);
    const result = await f.send('status');
    if (replacement.job_url === url.replace('approved_123', 'new')) {
      assert.equal(result.liveTarget?.job_url, replacement.job_url);
      assert.notEqual(result.liveTarget?.job_url, url);
    } else assert.equal(result.liveTarget, null);
    assert.equal(f.saved.liveIssue, undefined);
  }
});
