import test from 'node:test';
import assert from 'node:assert/strict';

const page = 'https://www.zhipin.com/web/geek/jobs';
const job = id => `https://www.zhipin.com/job_detail/${id}.html`;
const diagnostic = (expected, mode = 'select') => ({
  page_url: page, mode, expected_url: expected, reason_code: 'card_ambiguous',
  message: '没有找到唯一且可安全点击的目标岗位卡片。', panel_count: 0, nodes: [],
});

async function worker(name, script, rejectDiagnostic = false) {
  let listener;
  const stored = { token: 'fixture-token' }, requests = [];
  const id = 'd'.repeat(32), popup = `chrome-extension://${id}/popup/popup.html`;
  globalThis.chrome = {
    storage: { local: { setAccessLevel: async () => {}, get: async () => ({ ...stored }),
      set: async data => Object.assign(stored, data), remove: async key => { delete stored[key]; } } },
    runtime: { id, getURL: path => `chrome-extension://${id}/${path}`, getManifest: () => ({ version: '0.6.1' }),
      onMessage: { addListener: fn => { listener = fn; } } },
    tabs: { query: async () => [{ id: 91, url: page }] },
    scripting: { executeScript: async ({ args, func }) => [{ result: script(args, func.name) }] },
  };
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push({ url, body });
    if (url.endsWith('/diagnostic')) return { ok: !rejectDiagnostic, status: rejectDiagnostic ? 500 : 200,
      json: async () => ({ detail: 'diagnostic unavailable' }) };
    assert.ok(url.endsWith('/capture'));
    return { ok: true, json: async () => ({ count: body.jobs.length, scan_count: body.jobs.length, scan_jd_count: 0 }) };
  };
  await import(`../../extension/background/background.js?diagnostic=${name}`);
  return { stored, requests, send: message => new Promise(resolve => listener(message, { id, url: popup }, resolve)) };
}

test('manual JD failure reports diagnostic, preserves its original error and never creates a pending capture', async () => {
  const reason = '当前详情没有唯一的岗位链接。';
  const f = await worker('manual', () => ({ error: reason,
    _diagnostic: { ...diagnostic('', 'detail'), reason_code: 'missing_identity', message: reason } }), true);
  assert.equal((await f.send({ type: 'capture', mode: 'detail' })).error, reason);
  assert.equal(f.requests.length, 1);
  assert.ok(f.requests[0].url.endsWith('/diagnostic'));
  assert.equal(f.requests[0].body.reader_version, '0.6.1');
  assert.match(f.stored.lastResult, /没有唯一的岗位链接.*诊断回传失败/);
  assert.ok(!f.stored.pendingCapture);
});

test('scan reports only first and final failure, stops after three and keeps summary capture accounting separate', async () => {
  const attempts = [];
  const f = await worker('scan', args => {
    const [, , mode, options] = args;
    if (mode === 'list') return { page_url: page, page_kind: 'list', _context: page, jobs: Array.from({ length: 12 }, (_, i) => ({ url: job(`job${i}`), title: `岗位${i}` })) };
    assert.equal(mode, 'select');
    attempts.push(options.expected);
    const data = diagnostic(options.expected);
    return { kind: 'failed', reason: data.message, _diagnostic: data };
  });
  await f.send({ type: 'scan', target: 12 });
  for (let i = 0; i < 100 && (await f.send({ type: 'status' })).running; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal((await f.send({ type: 'status' })).running, false);
  assert.deepEqual(attempts, [job('job0'), job('job1'), job('job2')]);
  const reported = f.requests.filter(request => request.url.endsWith('/diagnostic'));
  assert.deepEqual(reported.map(request => request.body.expected_url), [job('job0'), job('job2')]);
  assert.equal(f.requests.filter(request => request.url.endsWith('/capture')).length, 1);
  assert.equal(f.stored.scan.jdCount, 0);
  assert.equal(f.stored.scan.jdFailed, 3);
  assert.equal(f.stored.scan.count, 12);
  assert.match(f.stored.lastResult, /连续 3 个岗位 JD 未读取，已停止/);
  assert.match(f.stored.lastResult, /详情诊断已回传/);
  assert.ok(!f.stored.pendingCapture);
});
