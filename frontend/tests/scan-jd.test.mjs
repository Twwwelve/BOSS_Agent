import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { readBossPage } from '../../extension/capture/extractor.js';
import { collectList } from '../../extension/capture/scan-list.js';

const list = 'https://www.zhipin.com/web/geek/jobs?query=dev';
const jobUrl = id => `https://www.zhipin.com/job_detail/${id}.html`;
const card = id => `<li class="job-card-wrapper" id="card-${id}"><a class="job-name" href="${jobUrl(id)}">职位 ${id}</a><button class="btn-startchat">立即沟通</button></li>`;
const detail = (id, jd) => `<div class="job-detail-info"><a class="job-name" href="${jobUrl(id)}">职位 ${id}</a></div><div class="job-desc">${jd}</div>`;
function fixture() {
  const { document, HTMLElement } = parseHTML(`<html><body><ul>${card('a')}${card('b')}</ul><section class="job-detail-box">${detail('a','旧 JD')}</section></body></html>`);
  HTMLElement.prototype.getClientRects = function () { return this.closest('[hidden]') ? [] : [{}]; };
  globalThis.getComputedStyle = () => ({ visibility: 'visible', overflowY: 'visible' });
  return document;
}

test('list detail opens only its job card and rejects a switched title/link with the preceding JD', () => {
  const doc = fixture();
  const target = doc.querySelector('#card-b');
  target.querySelector('button').onclick = () => assert.fail('沟通控件不能被点击');
  doc.querySelector('#card-a').onclick = () => assert.fail('点击了错误岗位');
  target.onclick = event => {
    assert.equal(event.target, target);
    doc.querySelector('.job-detail-box').innerHTML = detail('b', '旧 JD');
  };
  const selected = readBossPage(doc, list, 'select', { expected: jobUrl('b'), contextUrl: list });
  assert.equal(selected.kind, 'clicked');
  const options = { expected: jobUrl('b'), contextUrl: list, previousJds: selected.previousJds };
  assert.equal(readBossPage(doc, list, 'scan-detail', options).pending, true);
  doc.querySelector('.job-desc').textContent = '新岗位的完整职责和要求';
  const capture = readBossPage(doc, list, 'scan-detail', options);
  assert.equal(capture.detail_url, jobUrl('b'));
  assert.equal(capture.jobs[0].jd, '新岗位的完整职责和要求');
});

test('changed filters and visible login challenge stop before any card is clicked', () => {
  const doc = fixture();
  doc.querySelector('#card-b').onclick = () => assert.fail('不应点击');
  const options = { expected: jobUrl('b'), contextUrl: list };
  assert.match(readBossPage(doc, list.replace('query=dev', 'query=other'), 'select', options).error, /筛选/);
  doc.body.insertAdjacentHTML('beforeend', '<div class="geetest_holder">验证</div>');
  assert.match(readBossPage(doc, list, 'select', options).error, /安全验证/);
});

test('list keeps all confirmed summaries and counts only successful canonical JD attempts', async () => {
  const data = { page_kind: 'list', _context: list, jobs: [{ url: jobUrl('a') }, { url: jobUrl('b') }] };
  const attempts = [], summaries = [];
  const result = await collectList({
    read: async () => data, send: async rows => { summaries.push(...rows); },
    detail: async job => { attempts.push(job.url); return { kind: job.url === jobUrl('a') ? 'saved' : 'failed' }; },
    progress: async () => {}, cancelled: () => false, wait: async () => {}, now: () => 0,
    advance: async () => assert.fail('reached target'),
  }, 2);
  assert.deepEqual(attempts, [jobUrl('a'), jobUrl('b')]);
  assert.equal(summaries.length, 2);
  assert.deepEqual(result, { count: 2, reason: 'target', jdCount: 1, jdFailed: 1, lastFailure: '当前岗位 JD 未能读取。' });
});

test('three consecutive JD failures stop the scan and keep the concrete last reason', async () => {
  const jobs = Array.from({ length: 50 }, (_, index) => ({ url: jobUrl(`fail-${index}`) }));
  const attempts = [], failures = [];
  const result = await collectList({
    read: async () => ({ page_kind: 'list', _context: list, jobs }), send: async () => {},
    detail: async job => { attempts.push(job.url); return { kind: 'failed', reason: '详情缺少唯一岗位链接' }; },
    failure: async result => failures.push(result.reason),
    progress: async () => {}, cancelled: () => false, wait: async () => {}, now: () => 0,
    advance: async () => assert.fail('failure cutoff must not scroll'),
  }, 50);
  assert.equal(attempts.length, 3);
  assert.equal(failures.length, 3);
  assert.deepEqual(result, { count: 50, reason: 'jd_failed', jdCount: 0, jdFailed: 3, lastFailure: '详情缺少唯一岗位链接' });
});

test('a successful JD resets the consecutive-failure count', async () => {
  const jobs = Array.from({ length: 6 }, (_, index) => ({ url: jobUrl(`reset-${index}`) }));
  let count = 0;
  const result = await collectList({
    read: async () => ({ page_kind: 'list', _context: list, jobs }), send: async () => {},
    detail: async () => ({ kind: ++count % 3 === 0 ? 'saved' : 'failed' }),
    progress: async () => {}, cancelled: () => false, wait: async () => {}, now: () => 0,
    advance: async () => assert.fail('target reached'),
  }, 6);
  assert.equal(count, 6);
  assert.equal(result.reason, 'target');
  assert.equal(result.jdCount, 2);
});
