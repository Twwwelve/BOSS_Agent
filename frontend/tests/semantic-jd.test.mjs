import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { readBossPage } from '../../extension/capture/extractor.js';

const page = 'https://www.zhipin.com/web/geek/jobs?query=AI';
const url = id => `https://www.zhipin.com/job_detail/${id}.html`;
const card = id => `<li class="job-card-wrapper" id="card-${id}"><a class="job-name" href="${url(id)}">岗位 ${id}</a></li>`;
const panel = (id, body) => `<section class="job-detail-container"><div class="job-detail-box">
  <div class="job-detail-header has-shadow"><div class="job-detail-info"><span class="job-name">岗位 ${id}</span></div></div>
  <div class="job-detail-body"><div class="job-detail-operate"><h3 class="title">职位描述</h3><span>微信扫码分享</span><button>举报</button></div>
  ${body}<div class="job-boss-info"><h2 class="name">肖女士 在线</h2><div>招聘者介绍不能进入 JD</div></div>
  <section><h3>工作地址</h3><div>地址不能进入 JD</div></section><section><h3>公司简介</h3><div>公司介绍不能进入 JD</div></section>
  <a class="more-job-btn" href="${url(id)}?securityId=private">查看完整职位</a></div></div></section>`;
function fixture(html) {
  const { document, HTMLElement } = parseHTML(`<html><body>${card('a')}${card('b')}${html}<div class="recommend-list"><h3>职位描述</h3>推荐岗位不能进入 JD</div></body></html>`);
  HTMLElement.prototype.getClientRects = function () { return this.closest('[hidden]') ? [] : [{}]; };
  globalThis.getComputedStyle = node => ({ visibility: 'visible', overflowY: node.getAttribute('data-clipped') ? 'hidden' : 'visible' });
  return document;
}

test('canonical detail with unknown body class reads all description subsections but excludes recruiter and other sections', () => {
  const doc = fixture(panel('a', '<div class="unrecognized-copy"><p>开发 AI 服务。</p><h4>岗位职责</h4><p>设计 Agent 工作流。</p><h4>任职要求</h4><p>掌握 Python。</p><h4>加分项</h4><p>有 RAG 项目。</p></div>'));
  const result = readBossPage(doc, page, 'detail');
  assert.equal(result.detail_url, url('a'));
  assert.match(result.jobs[0].jd, /开发 AI 服务。/);
  assert.match(result.jobs[0].jd, /岗位职责[\s\S]*Agent[\s\S]*任职要求[\s\S]*Python[\s\S]*加分项[\s\S]*RAG/);
  assert.doesNotMatch(result.jobs[0].jd, /肖女士|招聘者|工作地址|公司简介|推荐岗位|微信扫码分享|举报/);
});

test('semantic description may span sibling sections and stops at an explicit non-JD section heading', () => {
  const doc = fixture(panel('a', '<div><p>负责 Python 后端。</p></div><h4>任职资格</h4><div>有 Agent 开发经历。</div><section><h3>工作地点</h3><div>不可附带的地址</div></section>'));
  const result = readBossPage(doc, page, 'detail');
  assert.match(result.jobs[0].jd, /负责 Python 后端[\s\S]*任职资格[\s\S]*Agent/);
  assert.doesNotMatch(result.jobs[0].jd, /工作地点|地址/);
});

test('a changed detail link cannot attach the preceding semantic JD to the next job', () => {
  const doc = fixture(panel('a', '<div class="unrecognized-copy">旧岗位的完整 Python 职责和任职要求。</div>'));
  doc.querySelector('#card-b').onclick = () => {
    doc.querySelector('.job-detail-info .job-name').textContent = '岗位 b';
    doc.querySelector('.more-job-btn').setAttribute('href', url('b'));
  };
  const selected = readBossPage(doc, page, 'select', { expected: url('b'), contextUrl: page });
  assert.deepEqual(selected.previousJds, ['旧岗位的完整 Python 职责和任职要求。']);
  const options = { expected: url('b'), contextUrl: page, previousJds: selected.previousJds };
  assert.equal(readBossPage(doc, page, 'scan-detail', options).reason_code, 'switching');
  doc.querySelector('.unrecognized-copy').textContent = '新岗位的完整 Agent 职责和任职要求。';
  assert.equal(readBossPage(doc, page, 'scan-detail', options).jobs[0].jd, '新岗位的完整 Agent 职责和任职要求。');
});

test('missing or duplicate description headings and missing canonical identity do not guess a JD', () => {
  let doc = fixture(panel('a', '<div class="unrecognized-copy">任职描述</div>').replace('职位描述', '岗位介绍'));
  assert.match(readBossPage(doc, page, 'detail').error, /已识别岗位，但未识别职位描述正文/);
  doc = fixture(panel('a', '<div><h3>职位描述</h3><p>不明确正文</p></div>'));
  assert.equal(readBossPage(doc, page, 'detail').reason_code, 'loading');
  doc = fixture(panel('a', '<div>职责正文</div>').replace(/href="https:[^"]+"/, ''));
  assert.equal(readBossPage(doc, page, 'detail').reason_code, 'missing_identity');
});

test('semantic fallback rejects clipped content and explicit expansion controls', () => {
  let doc = fixture(panel('a', '<div class="unrecognized-copy" data-clipped="1">完整内容在视觉上被裁切。</div>'));
  const clipped = doc.querySelector('.unrecognized-copy');
  Object.defineProperties(clipped, { scrollHeight: { value: 200 }, clientHeight: { value: 30 } });
  assert.equal(readBossPage(doc, page, 'detail').reason_code, 'collapsed');
  doc = fixture(panel('a', '<div class="unrecognized-copy">只显示了一部分。</div><button>展开职位描述</button>'));
  assert.equal(readBossPage(doc, page, 'detail').reason_code, 'collapsed');
});

test('failed description diagnostics include two body levels as lengths and omit recruiter identity', () => {
  const doc = fixture(panel('a', '<div class="unknown-copy"><div class="unknown-inner">这里是一段待定位的正文。</div></div>').replace('职位描述', '岗位介绍'));
  const result = readBossPage(doc, page, 'detail');
  assert.match(result.error, /已识别岗位，但未识别职位描述正文/);
  assert.ok(result._diagnostic.nodes.some(node => node.class_name === 'unknown-copy' && node.jd_length > 0));
  assert.ok(result._diagnostic.nodes.some(node => node.class_name === 'unknown-inner' && node.jd_length > 0));
  assert.doesNotMatch(JSON.stringify(result._diagnostic), /肖女士|招聘者介绍|securityId=private/);
});
