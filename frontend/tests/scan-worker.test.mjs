import test from 'node:test';
import assert from 'node:assert/strict';

test('worker supports stop/status during a scan, then delivers multiple pages with one scan identity', async () => {
  let listener, release, held = true, page = 0;
  const saved = { token: 'fixture-token' }, requests = [], targetTabs = [];
  const id = 'b'.repeat(32), popup = `chrome-extension://${id}/popup/popup.html`;
  const data = () => ({ page_kind: 'list', page_url: 'https://www.zhipin.com/web/geek/jobs', _context: 'same filters', jobs: Array.from({ length: 15 }, (_, i) => ({ title: 'Fixture', url: `https://www.zhipin.com/job_detail/j${page * 15 + i}.html` })) });
  globalThis.chrome = {
    storage: { local: { setAccessLevel: async () => {}, get: async () => ({ ...saved }), set: async value => Object.assign(saved, value), remove: async key => { delete saved[key]; } } },
    runtime: { id, getURL: path => `chrome-extension://${id}/${path}`, getManifest: () => ({ version: '0.6.0' }), onMessage: { addListener: fn => { listener = fn; } } },
    tabs: { query: async () => [{ id: 42, url: 'https://www.zhipin.com/web/geek/jobs' }] },
    scripting: { executeScript: async ({ target, func, args }) => {
      targetTabs.push(target.tabId);
      if (func.name === 'advanceList') { page++; return [{ result: { kind: 'scroll', moved: true } }]; }
      const [, , mode, options] = args;
      if (mode === 'select') return [{ result: { kind: Number(options.expected.match(/j(\d+)\.html/)[1]) % 3 === 0 ? 'ready' : 'failed' } }];
      if (mode === 'scan-detail') return [{ result: { page_kind: 'detail', page_url: data().page_url, detail_url: options.expected,
        jobs: [{ title: 'Fixture', url: options.expected, jd: '完整岗位描述' }] } }];
      if (held) await new Promise(resolve => { release = resolve; });
      return [{ result: data() }];
    } },
  };
  globalThis.fetch = async (url, options) => {
    requests.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ count: requests.at(-1).jobs.length,
      scan_count: requests.filter(item => item.page_kind === 'list').reduce((count, item) => count + item.jobs.length, 0),
      scan_jd_count: requests.filter(item => item.page_kind === 'detail').length, incomplete: 0 }) };
  };
  await import('../../extension/background/background.js');
  const send = message => new Promise(resolve => listener(message, { id, url: popup }, resolve));
  assert.match((await send({ type: 'scan', target: 20 })).message, /开始读取/);
  while (!release) await new Promise(resolve => setImmediate(resolve));
  assert.equal((await send({ type: 'status' })).running, true);
  assert.match((await send({ type: 'stop' })).message, /停止/);
  release(); held = false;
  for (let i = 0; i < 20 && (await send({ type: 'status' })).running; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal((await send({ type: 'status' })).running, false);
  assert.equal(requests.length, 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.match((await send({ type: 'scan', target: 20 })).message, /开始读取/);
  for (let i = 0; i < 60 && (await send({ type: 'status' })).running; i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await send({ type: 'status' })).running, false);
  assert.deepEqual(requests.filter(item => item.page_kind === 'list').map(item => item.jobs.length), [15, 5]);
  assert.equal(requests.filter(item => item.page_kind === 'detail').length, 7);
  assert.equal(new Set(requests.map(item => item.scan_id)).size, 1);
  assert.equal(new Set(requests.map(item => item.capture_id)).size, 9);
  assert.ok(requests.every(item => item.scan_target === 20 && !('_context' in item) && !('_filters' in item)));
  assert.deepEqual([...new Set(targetTabs)], [42]);
  assert.match(saved.lastResult, /已回传 20 个岗位 · JD 成功 7 · 未读到 13/);
});
