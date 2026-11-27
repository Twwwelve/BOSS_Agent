import test from 'node:test';
import assert from 'node:assert/strict';
import { collectList } from '../../extension/capture/scan-list.js';

const jobs = (start, count) => Array.from({ length: count }, (_, i) => ({ url: `https://www.zhipin.com/job_detail/j${start+i}.html`, title: `Job ${start+i}` }));
function fixture(pages, end = true) {
  let index = 0, clock = 0, advances = 0;
  const sent = [];
  return { sent, get advances() { return advances; }, adapter: {
    read: async () => ({ page_kind: 'list', page_url: 'https://www.zhipin.com/web/geek/jobs', jobs: pages[Math.min(index, pages.length-1)], _context: 'same filters' }),
    advance: async () => { advances++; if (index < pages.length-1) { index++; return { kind: 'scroll', moved: true }; } return { kind: end ? 'end' : 'stalled', moved: false }; },
    send: async rows => { sent.push(rows); }, progress: async () => {}, cancelled: () => false,
    wait: async ms => { clock += ms; }, now: () => clock,
  } };
}
test('collects beyond the first 15, deduplicates overlapping pages, stops exactly at the target', async () => {
  const f = fixture([jobs(0,15), jobs(10,15), jobs(20,15), jobs(30,15)]);
  const result = await collectList(f.adapter, 40);
  assert.equal(result.count, 40); assert.equal(result.reason, 'target');
  assert.equal(new Set(f.sent.flat().map(job => job.url)).size, 40);
  assert.equal(f.advances, 3);
});
test('ends on a finite list and reports the actual count, never the requested count', async () => {
  const f = fixture([jobs(0,15)]);
  const result = await collectList(f.adapter, 100);
  assert.equal(result.count, 15); assert.equal(result.reason, 'end');
});
test('stalled pages stop after a bounded number of attempts', async () => {
  const f = fixture([jobs(0,15)], false);
  const result = await collectList(f.adapter, 100);
  assert.equal(result.reason, 'stalled'); assert.ok(f.advances <= 8);
});
test('cancel, changed filters and challenges stop before further movement', async () => {
  const f = fixture([jobs(0,15), jobs(15,15)]);
  f.adapter.cancelled = () => f.sent.length > 0;
  assert.equal((await collectList(f.adapter, 50)).reason, 'cancelled');
  assert.equal(f.advances, 0);
  const g = fixture([jobs(0,15),jobs(15,15)]);
  const read = g.adapter.read;
  g.adapter.read = async () => ({ ...await read(), _context: g.advances ? 'other filters' : 'same filters' });
  await assert.rejects(() => collectList(g.adapter, 50), /筛选条件/);
  assert.equal(g.sent.flat().length, 15);
  const h = fixture([jobs(0,15)]);
  h.adapter.read = async () => ({ error: '页面需要安全验证' });
  await assert.rejects(() => collectList(h.adapter,50), /安全验证/); assert.equal(h.advances,0);
});
test('server batches stay within 60 and failed uploads are not counted or followed by scrolling', async () => {
  const f = fixture([jobs(0,140)]);
  assert.equal((await collectList(f.adapter,130)).count,130);
  assert.deepEqual(f.sent.map(rows=>rows.length),[60,60,10]);
  const g=fixture([jobs(0,15)]); g.adapter.send=async()=>{throw new Error('offline');};
  await assert.rejects(()=>collectList(g.adapter,50),/offline/); assert.equal(g.advances,0);
});
