import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { readBossPage } from '../../extension/capture/extractor.js';

const context = 'https://www.zhipin.com/web/geek/jobs?query=Python';
const expected = 'https://www.zhipin.com/job_detail/example.html';
function fixture(body) {
  const { document, HTMLElement } = parseHTML(`<html><body><ul><li class="job-card-wrapper"><a class="job-name" href="${expected}">Python</a></li></ul>${body}</body></html>`);
  HTMLElement.prototype.getClientRects = function () { return this.closest('[hidden]') ? [] : [{}]; };
  globalThis.getComputedStyle = () => ({ visibility: 'visible', overflowY: 'visible' });
  return document;
}

test('missing canonical identity retains its reason without accepting the selected list card', () => {
  const doc = fixture('<section class="job-detail-box" data-job-id="example"><h2 class="job-name">Python</h2><div class="job-desc">开发服务</div></section>');
  const result = readBossPage(doc, context, 'scan-detail', { expected, contextUrl: context, previousJds: [] });
  assert.equal(result.pending, true);
  assert.equal(result.reason_code, 'missing_identity');
  assert.match(result.reason, /唯一的岗位链接/);
  assert.equal(result._diagnostic.expected_url, expected);
  assert.equal(result._diagnostic.page_url, 'https://www.zhipin.com/web/geek/jobs');
  assert.equal(result._diagnostic.nodes.find(node => node.job_id).job_id, 'example');
  assert.ok(!result.jobs);
});

test('diagnostics exclude chat, forms, hidden DOM and unrelated lists and bound all output', () => {
  const doc = fixture(`<form><input value="private-key"><div class="job-detail-box"><h2>form-secret</h2></div></form>
    <div class="chat-box"><div class="job-detail-box"><h2>private-chat</h2></div></div>
    <section hidden class="job-detail-box"><h2>hidden-secret</h2></section>
    <section class="job-detail-new-layout"><h2>Python 工作</h2>
      <a href="${expected}?securityId=tracking-secret">查看完整职位</a>
      <div class="job-description">${'公开职责'.repeat(100)}</div>
      ${Array.from({ length: 60 }, (_, index) => `<h3>${index}</h3>`).join('')}
    </section>`);
  const result = readBossPage(doc, context, 'detail');
  assert.ok(result.error);
  const diagnostic = result._diagnostic;
  assert.equal(diagnostic.mode, 'detail');
  assert.ok(diagnostic.nodes.length <= 40);
  assert.ok(diagnostic.nodes.every(node => node.text.length <= 160));
  assert.equal(diagnostic.nodes.find(node => node.link).link, expected);
  assert.ok(diagnostic.nodes.some(node => node.jd_length === 400));
  assert.doesNotMatch(JSON.stringify(diagnostic), /private-key|form-secret|private-chat|hidden-secret|tracking-secret|job-card-wrapper/);
});

test('loading and ambiguous detail failures remain distinct from switching and missing panels', () => {
  const options = { expected, contextUrl: context, previousJds: [] };
  let doc = fixture(`<section class="job-detail-box"><div class="job-detail-info"><h2>Python</h2><a href="${expected}">查看完整职位</a></div><div class="job-desc">开发服务</div></section>`);
  assert.equal(readBossPage(doc, context, 'scan-detail', options).reason_code, 'loading');
  doc = fixture(`<section class="job-detail-box"><a class="job-name" href="${expected}">Python</a><a class="more-job-btn" href="/job_detail/other.html">查看完整职位</a><div class="job-desc">开发服务</div></section>`);
  assert.equal(readBossPage(doc, context, 'scan-detail', options).reason_code, 'ambiguous_identity');
  doc = fixture('');
  assert.equal(readBossPage(doc, context, 'scan-detail', options).reason_code, 'missing_panel');
  assert.ok(!readBossPage(doc, 'https://www.zhipin.com/web/geek/chat', 'detail')._diagnostic);
});
