import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { readBossPage } from '../../extension/capture/extractor.js';

function read(html, url = 'https://www.zhipin.com/web/geek/jobs') {
  const { document, HTMLElement } = parseHTML(`<html><body>${html}</body></html>`);
  HTMLElement.prototype.getClientRects = function () { return this.closest('[hidden]') ? [] : [{}]; };
  globalThis.getComputedStyle = () => ({ visibility: 'visible', display: 'block', overflowY: 'visible' });
  return readBossPage(document, url);
}
const card = (id, extra = '') => `<li class="job-card-wrapper"><a href="/job_detail/${id}.html?securityId=secret"><span class="job-name">Python 工程师</span></a><span class="company-name">示例公司</span><span class="salary">15-20K</span><span class="job-area">上海</span>${extra}</li>`;

test('visible list cards are deduplicated and stripped of tracking params', () => {
  const result = read(card('one') + card('one') + `<div hidden>${card('hidden')}</div>` + '<a href="https://evil.example/job_detail/wrong.html">伪造链接</a>');
  assert.equal(result.jobs.length, 1);
  assert.equal(result.jobs[0].url, 'https://www.zhipin.com/job_detail/one.html');
  assert.equal(result.jobs[0].company, '示例公司');
  assert.equal(result.jobs[0].jd, '');
  assert.equal(result.page_kind, 'list');
});

test('detail captures the selected job only, never recommendations', () => {
  const result = read('<div class="job-banner"><h1>AI 开发工程师</h1><span class="salary">20K</span></div><div class="sider-company"><div class="company-info"><a>某公司</a></div></div><div class="job-sec-text">开发 AI 应用\n需要 Python</div>' + card('recommendation'), 'https://www.zhipin.com/job_detail/selected.html?track=secret');
  assert.equal(result.jobs.length, 1);
  assert.equal(result.jobs[0].title, 'AI 开发工程师');
  assert.match(result.jobs[0].jd, /Python/);
  assert.equal(result.page_kind, 'detail');
  assert.equal(result.page_url, 'https://www.zhipin.com/job_detail/selected.html');
});

test('login, security challenges, empty and unsupported pages produce explicit errors', () => {
  for (const [html, url] of [['', 'https://login.zhipin.com/'], ['', 'https://evil.example/'], ['', 'https://www.zhipin.com/'], ['<div class="geetest_panel">验证</div>' + card('one'), undefined]]) {
    assert.ok(read(html, url).error);
  }
  assert.ok(read('<h1>工程师</h1>', 'https://www.zhipin.com/job_detail/empty.html').error);
});

test('limits extraction to 60 jobs without clicking or fetching', () => {
  assert.equal(read(Array.from({ length: 80 }, (_, i) => card(`job${i}`)).join('')).jobs.length, 60);
});

test('modern nested cards read salary and city, with company in the outer wrapper', () => {
  const modern = id => `<div class="job-card-wrap"><li class="job-card-box"><div class="job-card-body"><a class="job-name" href="/job_detail/${id}.html">Python</a></div><span class="job-salary">18-25K·14薪</span><span class="company-location">上海·浦东新区</span></li><a ka="job_list_company" href="/gongsi/sample.html">示例科技</a></div>`;
  const result = read(modern('modern') + card('other'));
  assert.equal(result.jobs.length, 2);
  assert.equal(result.jobs[0].salary, '18-25K·14薪');
  assert.equal(result.jobs[0].location, '上海·浦东新区');
  assert.equal(result.jobs[0].company, '示例科技');
});

test('modern standalone detail reads scoped JD without borrowing recommendation content', () => {
  const result = read('<section class="job-detail-box"><div class="job-detail-info"><h2 class="job-name">AI 应用开发</h2><span class="job-salary">20-30K</span><span class="company-location">杭州</span></div><div class="company-info"><a class="name">示例科技</a></div><div class="job-detail-body"><div class="job-desc">岗位职责：开发 Agent 应用\n任职要求：Python</div></div></section>' + card('other'), 'https://www.zhipin.com/job_detail/detail.html');
  assert.equal(result.jobs[0].title, 'AI 应用开发');
  assert.equal(result.jobs[0].company, '示例科技');
  assert.match(result.jobs[0].jd, /Agent/);
  assert.equal(result.jobs[0].salary, '20-30K');
});

test('inline detail requires its own canonical job link, not an arbitrary selected card', () => {
  const panel = '<section class="job-detail-box"><a class="job-name" href="/job_detail/selected.html">AI 应用开发</a><div class="job-desc">岗位职责：Python 开发</div></section>';
  const result = read(card('other') + panel);
  assert.equal(result.page_kind, 'detail');
  assert.equal(result.jobs[0].url, 'https://www.zhipin.com/job_detail/selected.html');
  assert.match(result.jobs[0].jd, /Python/);
  assert.ok(read(card('other') + panel.replace(' href="/job_detail/selected.html"', '')).error);
});

test('legacy primary/body cards remain readable after adding the modern wrappers', () => {
  const result = read('<div class="job-primary"><div class="job-card-body"><a href="/job_detail/legacy.html"><span class="job-name">Python</span></a></div><span class="company-name">原结构公司</span><span class="salary">10-15K</span><span class="job-area">广州</span></div>');
  assert.equal(result.jobs?.length, 1);
  assert.equal(result.jobs[0].company, '原结构公司');
  assert.equal(result.jobs[0].salary, '10-15K');
  assert.equal(result.jobs[0].location, '广州');
});

test('detail company labels are removed, while missing JD never borrows a recommended job description', () => {
  const url = 'https://www.zhipin.com/job_detail/detail.html';
  const detail = '<section class="job-detail-box"><h1 class="job-name">研发实习生</h1><div class="company-name">公司名称\n广州示例科技有限公司</div><div class="job-desc">岗位职责：Python 开发</div></section>';
  assert.equal(read(detail, url).jobs[0].company, '广州示例科技有限公司');
  assert.ok(read('<div class="job-banner"><h1>空详情</h1></div>' + card('other', '<div class="job-desc">这是推荐岗位的描述</div>'), url).error);
});
test('encoded salary preserves raw evidence and takes the font from the actual digit span', () => {
  const { document, HTMLElement } = parseHTML(`<html><body>${card('font').replace('15-20K', '<span class="encoded">\ue034\ue031-\ue036\ue031</span>K')}</body></html>`);
  HTMLElement.prototype.getClientRects = () => [{}];
  globalThis.getComputedStyle = node => ({ visibility: 'visible', fontFamily: node.classList?.contains('encoded') ? 'salary-font' : 'fallback', fontWeight: '400', fontStyle: 'normal' });
  const job = readBossPage(document, 'https://www.zhipin.com/web/geek/jobs').jobs[0];
  assert.equal(job.salary, '\ue034\ue031-\ue036\ue031K');
  assert.deepEqual(JSON.parse(job._salary_style), ['salary-font', '400', 'normal']);
});

test('continuous reads can see past the first 60 while normal reads retain their payload limit', () => {
  const { document, HTMLElement } = parseHTML(`<html><body>${Array.from({ length: 140 }, (_, i) => card(`more${i}`)).join('')}</body></html>`);
  HTMLElement.prototype.getClientRects = () => [{}];
  globalThis.getComputedStyle = () => ({ visibility: 'visible' });
  const data = readBossPage(document, 'https://www.zhipin.com/web/geek/jobs?query=python&page=2', 'list', { limit: 200, context: true });
  assert.equal(data.jobs.length, 140);
  assert.equal(data._context, 'https://www.zhipin.com/web/geek/jobs?query=python');
});
