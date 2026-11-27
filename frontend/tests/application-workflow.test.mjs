import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parseHTML } from 'linkedom';
import ts from 'typescript';

const { window, document } = parseHTML('<html><body></body></html>');
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, IS_REACT_ACT_ENVIRONMENT: true });
globalThis.requestAnimationFrame = callback => { callback(); return 0; };
window.HTMLElement.prototype.scrollIntoView = function () {};
const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { Simulate } = await import('react-dom/test-utils');
const require = createRequire(import.meta.url);
const modules = new Map();
function load(source) {
  const file = fileURLToPath(source);
  if (modules.has(file)) return modules.get(file);
  const output = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  const module = { exports: {} };
  const localRequire = name => {
    if (!name.startsWith('.')) return require(name);
    if (name.endsWith('.css')) return {};
    const base = path.resolve(path.dirname(file), name);
    const target = [base, `${base}.tsx`, `${base}.ts`].find(value => existsSync(value));
    return load(new URL(`file:///${target.replace(/\\/g, '/')}`));
  };
  new Function('require', 'module', 'exports', output)(localRequire, module, module.exports);
  modules.set(file, module.exports);
  return module.exports;
}
const SingleApplication = load(new URL('../src/features/applications/SingleApplication.tsx', import.meta.url)).default;
const BatchDelivery = load(new URL('../src/features/applications/BatchDelivery.tsx', import.meta.url)).default;
const BossJobs = load(new URL('../src/features/jobs/BossJobs.tsx', import.meta.url)).default;
const BrowserExecution = load(new URL('../src/features/applications/BrowserExecution.tsx', import.meta.url)).default;
const BatchDeliveryWorkspace = load(new URL('../src/features/applications/BatchDeliveryWorkspace.tsx', import.meta.url)).default;
const BatchPreparation = load(new URL('../src/features/applications/BatchPreparation.tsx', import.meta.url)).default;
const ManualReview = load(new URL('../src/features/applications/ManualReview.tsx', import.meta.url)).default;
const DeliveryMonitor = load(new URL('../src/features/jobs/DeliveryMonitor.tsx', import.meta.url)).default;
const Settings = load(new URL('../src/app/App.tsx', import.meta.url)).Settings;
const { monitorSummary } = load(new URL('../src/features/jobs/monitor-summary.ts', import.meta.url));

test('pending review allows reason-free rejection and requires text only for Other', async () => {
  const calls = [];
  const review = { ...screening, status: 'rejected', assessment: { ...draft.assessment, grade: '信息不足' } };
  const ui = await mount(ManualReview, { job, preparation: review, pending: '', onResolved() {}, act: async (...args) => { calls.push(args); return review; } });
  try {
    assert.match(ui.host.textContent, /匹配分析/);
    assert.doesNotMatch(ui.host.textContent, /信息不足/);
    await click(button(ui.host, '拒绝'));
    assert.equal(button(ui.host, '直接拒绝').disabled, false);
    await click(button(ui.host, '其他'));
    assert.equal(button(ui.host, '确认拒绝').disabled, true);
    await change(ui.host.querySelector('[aria-label="其他拒绝原因"]'), '不考虑长期驻场');
    assert.equal(button(ui.host, '确认拒绝').disabled, false);
    await click(button(ui.host, '确认拒绝'));
    assert.deepEqual(calls[0], ['reject-screening', `/boss/preparations/${review.id}/review`, { confirmed: true, decision: 'reject', reasons: ['其他'], other_reason: '不考虑长期驻场' }]);
    await click(button(ui.host, '取消'));
    await click(button(ui.host, '拒绝'));
    await click(button(ui.host, '其他'));
    await click(button(ui.host, '直接拒绝'));
    assert.deepEqual(calls[1][2], { confirmed: true, decision: 'reject', reasons: [], other_reason: '' });
  } finally { await ui.close(); }
});

test('manual review keeps analysis open on save failure and submits approval only once while pending', async () => {
  const calls = []; let resolve; let closed = 0;
  const ui = await mount(ManualReview, { job, preparation: screening, pending: '', onResolved() { closed++; },
    act: (...args) => { calls.push(args); return calls.length === 1 ? Promise.resolve(undefined) : new Promise(done => { resolve = done; }); } });
  try {
    await click(button(ui.host, '通过，加入可投递'));
    assert.equal(closed, 0);
    assert.match(ui.host.querySelector('[role="alert"]').textContent, /审核未保存/);
    const approve = button(ui.host, '通过，加入可投递');
    await React.act(async () => { Simulate.click(approve); Simulate.click(approve); });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], ['review-screening', '/boss/preparations/screen/review', { confirmed: true }]);
    await React.act(async () => resolve(screening));
    assert.equal(closed, 1);
  } finally { await ui.close(); }
});

test('removed jobs stay out of screening results but historical delivery opens its own target', async () => {
  const originalFetch = globalThis.fetch;
  const other = { ...job, id: 'other-active', title: '当前岗位' };
  const state = { extension: { paired: true }, jobs: [other], preparations: [],
    drafts: [{ ...draft, job_snapshot: job }], live_deliveries: [{ ...delivery, status: 'success' }] };
  globalThis.fetch = async () => new Response(JSON.stringify(state), { headers: { 'Content-Type': 'application/json' } });
  const ui = await mount(BossJobs, { profiles, hasKey: true, onProfiles() {} });
  try {
    await click(button(ui.host, '查看投递'));
    assert.equal(ui.host.querySelector('.job-overview h2').textContent, job.title);
    assert.equal(ui.host.querySelectorAll('.jobs-list .job-row').length, 1);
    assert.ok(ui.host.querySelector('[aria-label="实际发送进度"]'));
  } finally { await ui.close(); globalThis.fetch = originalFetch; }
});

test('dashboard uses observed sessions for read rate and China dates for delivery trends', () => {
  const deliveries = [
    { id: 'a', status: 'success', created_at: '2026-11-19T16:30:00Z' },
    { id: 'b', status: 'success', created_at: '2026-11-18T12:00:00Z' },
    { id: 'c', status: 'success' },
    { id: 'd', status: 'sending', created_at: '2026-11-19T17:00:00Z' },
    { id: 'e', status: 'paused', created_at: '2026-11-19T18:00:00Z' },
    { id: 'f', status: 'cancelled', created_at: '2026-11-19T18:00:00Z' },
  ];
  const result = monitorSummary(deliveries, [
    { id: 'a', checked_at: 'now', read: true, reply: '面试', event: '疑似面试', seen: false },
    { id: 'b', checked_at: 'now', read: false, reply: '', seen: true },
    { id: 'foreign', checked_at: 'now', read: true, reply: 'not ours' },
  ], new Date('2026-11-20T04:00:00Z'));
  assert.equal(result.success, 3); assert.equal(result.readRate, 50);
  assert.equal(result.replyRate, 33); assert.equal(result.pendingSync, 1);
  assert.equal(result.newReplies, 1); assert.equal(result.interviews, 1);
  assert.equal(result.active, 1); assert.equal(result.attention, 1);
  assert.equal(result.trend.at(-1).day, '2026-11-20');
  assert.deepEqual(result.trend.at(-1), { day: '2026-11-20', success: 1, other: 2 });
  assert.equal(result.undated, 1);
  const empty = monitorSummary([], []);
  assert.equal(empty.readRate, null); assert.equal(empty.replyRate, null);
});

test('saved API key stays hidden until editing; fixed model and no demo tools', async () => {
  const props = { state: { settings: { has_key: true, model: 'old-model' }, calls: [], events: [] }, pending: '', perform: async () => ({ has_key: true }) };
  const ui = await mount(Settings, props);
  try {
    assert.equal(ui.host.querySelector('input'), null);
    assert.match(ui.host.textContent, /deepseek-flash/);
    assert.doesNotMatch(ui.host.textContent, /测试|演示|模拟|old-model/);
    await click(button(ui.host, '修改密钥'));
    assert.equal(ui.host.querySelector('input').type, 'password');
    await click(button(ui.host, '取消'));
    assert.equal(ui.host.querySelector('input'), null);
  } finally { await ui.close(); }
});

test('delivery monitor separates send success from replies and lets users filter and mark seen', async () => {
  const opened = [];
  const ui = await mount(DeliveryMonitor, { deliveries: [
    { id: 'done', job_id: 'j1', job_title: 'Agent开发', company: 'A公司', status: 'success', actions: [{ status: 'CONFIRMED' }, { status: 'CONFIRMED' }] },
    { id: 'pause', job_id: 'j2', job_title: 'Python开发', company: 'B公司', status: 'paused', actions: [{ status: 'CONFIRMED' }, { status: 'PENDING' }] },
  ], records: [{ id: 'done', read: true, reply: '周五面试', event: '疑似面试', seen: false, checked_at: '2026-11-19T10:00:00Z' }], onRefresh: async () => {}, onOpen: row => opened.push(row.id) });
  try {
    assert.match(ui.host.textContent, /疑似面试/);
    assert.match(ui.host.textContent, /2\/2 项已送达/);
    assert.match(ui.host.textContent, /待同步/);
    await click(button(ui.host, '有回复'));
    assert.ok(!ui.host.querySelector('tbody').textContent.includes('B公司'));
    await click(button(ui.host, '查看投递'));
    assert.deepEqual(opened, ['done']);
    assert.ok(button(ui.host, '标为已看'));
  } finally { await ui.close(); }
});

test('persisted screening survives a later failed composition and opens its saved result', async () => {
  const opened = [];
  const screened = { id: 'screen', job_id: job.id, profile_id: 'p1', status: 'screened', phase: 'done', screen_only: true,
    created_at: '2026-11-17T00:00:00Z', assessment: draft.assessment, conditions: draft.conditions };
  const ui = await mount(BatchPreparation, { jobs: [job], allJobs: [job], profiles, hasKey: true, pending: '',
    preparations: [screened, { ...screened, id: 'failed-compose', screening_id: 'screen', status: 'failed', created_at: '2026-11-17T01:00:00Z' }],
    act: () => assert.fail('reading the saved list must not start work'), onOpen: (...args) => opened.push(args) });
  try {
    const library = ui.host.querySelector('[aria-label="二筛岗位库"]');
    assert.match(library.textContent, /已确认公司/);
    await click(button(library, '准备投递'));
    assert.deepEqual(opened, [[job.id, 'screen']]);
  } finally { await ui.close(); }
});
const preferences = { desired_roles: ['AI'], cities: ['广州'], industries: [], job_type: '实习', salary_min: 120, salary_max: 200, salary_unit: 'daily' };
const profiles = [
  { id: 'p1', name: '开发简历', text: 'Python', skills: '', education: 2, confirmed: true, source: 'UPLOAD', images: [{ id: 'one.png', name: 'one.png', url: '/api/assets/one.png' }], preferences },
  { id: 'p2', name: '另一份简历', text: 'Java', education: 2, confirmed: true, source: 'UPLOAD', images: [{ id: 'two.png', name: 'two.png', url: '/api/assets/two.png' }], preferences },
];
const job = { id: 'job', title: 'AI 开发', company: '已确认公司', salary: '120–200元/天', location: '广州', jd: 'Python', url: 'https://www.zhipin.com/job_detail/job.html', read_at: '2026-11-10T00:00:00Z', source: 'BOSS' };
const draft = { id: 'draft', job_id: job.id, job_title: job.title, company: job.company, job_url: job.url, profile_id: 'p1', profile_name: '开发简历', greeting: '你好', images: profiles[0].images, created_at: job.read_at, preparation_id: 'prep', digest: 'digest', conditions: { ...preferences, city: '' }, assessment: { grade: '可以尝试', reason: '原文匹配', evidence: [], gaps: [] } };
const delivery = { id: 'delivery', draft_id: draft.id, digest: draft.digest, job_id: job.id, job_title: job.title, company: job.company, job_url: job.url, status: 'paused', open_authorized_at: job.read_at, actions: [{ id: 'text', kind: 'text', seq: 0, status: 'PENDING', attempts: 0 }, { id: 'image', kind: 'image', seq: 1, status: 'PENDING', attempts: 0 }] };
function field(host, text) { const label = [...host.querySelectorAll('label')].find(item => item.textContent.startsWith(text)); assert.ok(label, `field ${text}`); return label.querySelector('input,textarea,select'); }
function button(host, text) { const value = [...host.querySelectorAll('button')].find(item => item.textContent.includes(text)); assert.ok(value, `button ${text}`); return value; }
async function mount(Component, props) {
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const render = async next => { await React.act(async () => root.render(React.createElement(Component, next))); };
  await render(props);
  return { host, render, close: async () => { await React.act(async () => root.unmount()); host.remove(); } };
}
async function change(element, value) { await React.act(async () => Simulate.change(element, { target: { value } })); }
async function click(element) { await React.act(async () => Simulate.click(element)); }
async function review(host) {
  await React.act(async () => Simulate.load(host.querySelector('.job-draft-images img')));
  for (const input of host.querySelectorAll('.job-confirmation input')) await React.act(async () => Simulate.change(input, { target: { checked: true } }));
}
const props = { job, profiles, drafts: [draft], preparations: [], deliveries: [], hasKey: true, paired: true, pending: '', onProfiles() {}, onView() {}, act: async () => { throw new Error('No mutation expected'); } };
const screening = { id: 'screen', job_id: job.id, profile_id: 'p1', screen_only: true, status: 'screened', phase: 'done', assessment: draft.assessment, conditions: draft.conditions };

test('one batch confirmation starts the exact reviewed queue with preset text and loaded PNGs', async () => {
  const originalFetch = globalThis.fetch, originalChrome = window.chrome;
  const calls = [], messages = [];
  const batch = { id: 'b'.repeat(32), digest: 'd'.repeat(64), status: 'preview', profile_id: 'p1', profile_name: profiles[0].name,
    greeting: '资料专属招呼语', images: profiles[0].images, limit: 2, success_count: 0, skipped_count: 0, remaining_count: 2,
    excluded_count: 1, error: '', pause_requested: false,
    items: [{ job_id: 'one', job_title: '岗位一', company: '公司一', screening_id: 's1', status: 'queued' }, { job_id: 'two', job_title: '岗位二', company: '公司二', screening_id: 's2', status: 'queued' }] };
  globalThis.fetch = async (url, options) => new Response(JSON.stringify(String(url).endsWith('/preview') ? batch : { extension: { extension_id: 'a'.repeat(32) } }), { headers: { 'Content-Type': 'application/json' } });
  window.chrome = { runtime: { sendMessage: (_id, message, callback) => { messages.push(message); callback(message.type === 'workbench-status' ? { version: '0.6.21' } : { batchId: batch.id }); } } };
  const ui = await mount(BatchDelivery, { profile: { ...profiles[0], greeting: batch.greeting }, batches: [], preparations: [screening], paired: true, pending: '',
    onOpen() {}, act: async (...args) => { calls.push(args); return { ...batch, status: 'running' }; } });
  try {
    await React.act(async () => new Promise(resolve => setTimeout(resolve, 420)));
    assert.equal(ui.host.querySelector('.job-draft-text').textContent, batch.greeting);
    assert.equal(button(ui.host, '确认并批量投递 2 个').disabled, true);
    await React.act(async () => Simulate.load(ui.host.querySelector('.job-draft-images img')));
    await click(button(ui.host, '确认并批量投递 2 个'));
    assert.deepEqual(calls, [['batch-start', `/boss/batch-deliveries/${batch.id}/start`, { digest: batch.digest, confirmed: true }]]);
    assert.deepEqual(messages, [{ type: 'workbench-status' }, { type: 'workbench-batch-start', batchId: batch.id }]);
    assert.match(ui.host.textContent, /后台投递中/);
  } finally { await ui.close(); globalThis.fetch = originalFetch; window.chrome = originalChrome; }
});

test('an untouched existing-chat approval offers an explicit switch using the same draft', async () => {
  const calls = [];
  const untouched = { ...delivery, status: 'approved', execution_mode: 'existing_chat', chat_open_source: 'user_existing_chat' };
  const original = { ...props, deliveries: [untouched], act: async (...args) => { calls.push(args); } };
  const ui = await mount(SingleApplication, original);
  try {
    await click(button(ui.host, '改为首次投递'));
    assert.deepEqual(calls, [['allow-new-chat', '/boss/live/delivery/allow-new-chat', {
      draft_id: draft.id, digest: draft.digest, confirmed: true,
    }]]);
    await ui.render({ ...original, deliveries: [{ ...untouched, actions: [{ ...untouched.actions[0], attempts: 1 }, ...untouched.actions.slice(1)] }] });
    assert(![...ui.host.querySelectorAll('button')].some(item => item.textContent === '改为首次投递'));
  } finally { await ui.close(); }
});

test('reviewing materials alone can approve a new conversation with BOSS auto greeting enabled', async () => {
  const calls = [];
  const ui = await mount(SingleApplication, { ...props, act: async (...args) => { calls.push(args); } });
  try {
    await React.act(async () => Simulate.load(ui.host.querySelector('.job-draft-images img')));
    const [reviewed, existingOnly] = ui.host.querySelectorAll('.job-confirmation input');
    assert.equal(existingOnly, undefined);
    await React.act(async () => Simulate.change(reviewed, { target: { checked: true } }));
    const approve = button(ui.host, '确认并投递');
    assert.equal(approve.disabled, false);
    await click(approve);
    assert.deepEqual(calls, [['approve', '/boss/approve', { draft_id: draft.id, digest: draft.digest, confirmed: true }]]);
  } finally { await ui.close(); }
});

test('a passed job previews the saved greeting and resume images and confirms them directly', async () => {
  const calls = [];
  const preset = { text: '这是预设招呼语', instructions: '这是生成要求预设' };
  const ui = await mount(SingleApplication, {
    ...props, drafts: [], preparations: [screening], preset, hasKey: false,
    act: async (...args) => { calls.push(args); },
  });
  try {
    assert.equal(ui.host.querySelector('.job-draft-text').textContent, preset.text);
    assert.equal(ui.host.querySelector('.job-draft-images img').getAttribute('src'), profiles[0].images[0].url);
    assert.equal(ui.host.querySelector('.job-preview-form'), null);
    assert.doesNotMatch(ui.host.textContent, /生成发送材料/);
    assert.deepEqual(calls, []);
    await review(ui.host);
    await click(button(ui.host, '确认并投递'));
    assert.deepEqual(calls, [['approve', '/boss/approve-screened', {
      job_id: job.id, profile_id: 'p1', screening_id: screening.id, greeting: preset.text,
      image_ids: profiles[0].images.map(image => image.id), confirmed: true,
    }]]);
  } finally { await ui.close(); }
});

test('greeting mode switches between saved text and generated output and always clears review', async () => {
  const calls = [];
  const task = { ...screening, id: 'generated', screen_only: false, screening_id: screening.id, status: 'running', phase: 'composing' };
  const generated = { ...draft, id: 'ai-draft', greeting: 'AI 生成的招呼语', preparation_id: task.id,
    conditions: { ...draft.conditions, greeting_mode: 'ai' } };
  const original = { ...props, drafts: [], preparations: [screening], preset: { text: '固定预设', instructions: '' },
    act: async (...args) => { calls.push(args); return args[0] === 'prepare' ? task : undefined; } };
  const ui = await mount(SingleApplication, original);
  const mode = text => button(ui.host.querySelector('[aria-label="招呼语来源"]'), text);
  try {
    await review(ui.host);
    assert.equal(button(ui.host, '确认并投递').disabled, false);
    await click(mode('AI 生成'));
    assert.equal(ui.host.querySelector('.job-draft-text'), null);
    assert.equal(button(ui.host, '确认并投递').disabled, true);
    assert.equal(ui.host.querySelector('.job-confirmation input').checked, false);
    assert.equal(calls.length, 0);
    await change(field(ui.host, '生成要求'), '简洁一些');
    await React.act(async () => Simulate.submit(ui.host.querySelector('.job-preview-form')));
    assert.deepEqual(calls[0], ['prepare', '/boss/prepare', { job_id: job.id, profile_id: 'p1',
      greeting_mode: 'ai', greeting_instructions: '简洁一些', screening_id: screening.id }]);
    await ui.render({ ...original, drafts: [generated], preparations: [{ ...task, status: 'ready', draft_id: generated.id }, screening] });
    assert.equal(ui.host.querySelector('.job-draft-text').textContent, generated.greeting);
    await review(ui.host);
    assert.equal(button(ui.host, '确认并投递').disabled, false);
    await click(mode('使用预设'));
    assert.equal(ui.host.querySelector('.job-draft-text').textContent, '固定预设');
    assert.equal(ui.host.querySelector('.job-preview-form'), null);
    assert.equal(ui.host.querySelector('.job-confirmation input').checked, false);
    await review(ui.host);
    await click(button(ui.host, '确认并投递'));
    assert.equal(calls.at(-1)[1], '/boss/approve-screened');
    assert.equal(calls.at(-1)[2].greeting, '固定预设');
    await click(mode('AI 生成'));
    assert.equal(ui.host.querySelector('.job-draft-text').textContent, generated.greeting);
    await review(ui.host);
    await click(button(ui.host, '确认并投递'));
    assert.deepEqual(calls.at(-1), ['approve', '/boss/approve', { draft_id: generated.id, digest: generated.digest, confirmed: true }]);
  } finally { await ui.close(); }
});

test('one reviewed confirmation approves then starts the exact delivery once across polling and rapid clicks', async t => {
  const calls = [], messages = [];
  const approved = { ...delivery, status: 'approved' };
  let acknowledge;
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ extension: { extension_id: 'a'.repeat(32) } }) }));
  window.chrome = { runtime: { sendMessage: (id, message, callback) => {
    messages.push(message);
    if (message.type === 'workbench-status') callback({ version: '0.6.20', tabs: [] });
    else acknowledge = callback;
  } } };
  const original = { ...props, drafts: [], preparations: [screening], preset: { text: '预设招呼', instructions: '' },
    act: async (...args) => { calls.push(args); return approved; } };
  const ui = await mount(SingleApplication, original);
  try {
    assert.deepEqual(messages, []);
    await review(ui.host);
    const confirm = button(ui.host, '确认并投递');
    await React.act(async () => { Simulate.click(confirm); Simulate.click(confirm); });
    assert.equal(calls.length, 1);
    assert.deepEqual(messages, [{ type: 'workbench-status' }, { type: 'workbench-send', deliveryId: approved.id }]);
    assert.equal(button(ui.host, '后台投递中').disabled, true);
    assert.equal([...ui.host.querySelectorAll('button')].some(item => item.textContent === '开始投递'), false);
    await ui.render({ ...original, deliveries: [{ ...approved, status: 'sending' }] });
    await React.act(async () => acknowledge({ message: '文字与全部图片已送达' }));
    assert.match(ui.host.textContent, /文字与全部图片已送达/);
    assert.equal(messages.filter(item => item.type === 'workbench-send').length, 1);
  } finally { await ui.close(); delete window.chrome; }
});

test('approval failure and an already completed response never start sending', async () => {
  for (const result of [undefined, { ...delivery, status: 'success' }]) {
    const calls = [];
    const ui = await mount(SingleApplication, { ...props, act: async (...args) => { calls.push(args); return result; } });
    try {
      await review(ui.host);
      await click(button(ui.host, '确认并投递'));
      assert.equal(calls.length, 1);
      assert.doesNotMatch(ui.host.textContent, /已配对扩展的 Edge|后台投递中/);
    } finally { await ui.close(); }
  }
});

test('a bridge error leaves the confirmed delivery available for an explicit retry', async t => {
  const messages = [];
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ extension: { extension_id: 'a'.repeat(32) } }) }));
  window.chrome = { runtime: { sendMessage: (id, message, callback) => {
    messages.push(message);
    callback(message.type === 'workbench-status' ? { version: '0.6.20' } : { error: '页面需要登录' });
  } } };
  const ui = await mount(SingleApplication, { ...props, act: async () => ({ ...delivery, status: 'approved' }) });
  try {
    await review(ui.host);
    await click(button(ui.host, '确认并投递'));
    assert.match(ui.host.querySelector('[role="alert"]').textContent, /页面需要登录/);
    assert.equal(button(ui.host, '开始投递').disabled, false);
    assert.equal(messages.filter(item => item.type === 'workbench-send').length, 1);
  } finally { await ui.close(); delete window.chrome; }
});

test('workbench starts the exact delivery without an open BOSS tab; rendering alone never sends', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ extension: { extension_id: 'a'.repeat(32) } }) }));
  window.chrome = { runtime: { sendMessage: (id, message, callback) => {
    calls.push(message);
    callback(message.type === 'workbench-status' ? { version: '0.6.20', tabs: [] } : { message: '已完成' });
  } } };
  const ui = await mount(BrowserExecution, { deliveryId: 'approved-1', canSend: true });
  try {
    assert.equal(calls.length, 0);
    await click(button(ui.host, '开始投递'));
    assert.deepEqual(calls, [{ type: 'workbench-status' }, { type: 'workbench-send', deliveryId: 'approved-1' }]);
    await ui.render({ deliveryId: 'approved-1', canSend: false });
    assert.equal([...ui.host.querySelectorAll('button')].some(item => item.textContent === '开始投递'), false);
  } finally { await ui.close(); delete window.chrome; }
});

test('failed confirmation keeps the existing review checkbox selected', async () => {
  const ui = await mount(SingleApplication, { ...props, act: async () => undefined });
  try {
    await review(ui.host);
    await click(button(ui.host, '确认并投递'));
    assert.equal(ui.host.querySelector('.job-confirmation input').checked, true);
    assert.equal(button(ui.host, '确认并投递').disabled, false);
  } finally { await ui.close(); }
});

test('a failed send immediately syncs the paused ledger and offers one retry without reopening confirmation', async t => {
  const paused = { ...delivery, status: 'paused', error: '聊天加载超时', updated_at: '2026-11-20T00:00:00Z' };
  const approved = { ...delivery, status: 'approved' };
  const calls = [];
  let stateReads = 0;
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => {
    stateReads++;
    return { extension: { extension_id: 'a'.repeat(32) }, live_deliveries: [paused], drafts: [draft] };
  } }));
  window.chrome = { runtime: { sendMessage: (id, message, callback) => {
    callback(message.type === 'workbench-status' ? { version: '0.6.20' } : { error: '聊天加载超时' });
  } } };
  const ui = await mount(SingleApplication, { ...props, drafts: [], preparations: [screening], preset: { text: draft.greeting, instructions: '' },
    act: async (...args) => { calls.push(args); return args[0] === 'approve' ? approved : undefined; } });
  try {
    await review(ui.host);
    await click(button(ui.host, '确认并投递'));
    assert.ok(stateReads >= 3);
    assert.equal(ui.host.querySelector('.job-confirmation'), null);
    assert.equal(ui.host.querySelectorAll('[role="alert"]').length, 1);
    assert.equal(ui.host.querySelector('[role="alert"]').textContent, '聊天加载超时');
    await click(button(ui.host, '重试未完成步骤'));
    assert.deepEqual(calls.at(-1), ['resume', '/boss/live/delivery/resume', {
      draft_id: draft.id, digest: draft.digest, confirmed: true, existing_chat_only: true,
    }]);
  } finally { await ui.close(); delete window.chrome; }
});

test('delivery polling preserves the in-flight control and rapid clicks send only once', async t => {
  const calls = [];
  let finish;
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ extension: { extension_id: 'a'.repeat(32) } }) }));
  window.chrome = { runtime: { sendMessage: (id, message, callback) => {
    calls.push(message);
    if (message.type === 'workbench-status') callback({ version: '0.6.20', tabs: [] });
    else finish = callback;
  } } };
  const original = { ...props, deliveries: [{ ...delivery, status: 'approved' }] };
  const ui = await mount(SingleApplication, original);
  try {
    const start = button(ui.host, '开始投递');
    await React.act(async () => { Simulate.click(start); Simulate.click(start); });
    assert.equal(calls.filter(call => call.type === 'workbench-send').length, 1);
    for (const status of ['claimed', 'sending']) {
      await ui.render({ ...original, deliveries: [{ ...delivery, status }] });
      assert.equal(button(ui.host, '后台投递中').disabled, true);
      assert.match(ui.host.querySelector('.browser-execution-notice').textContent, /后台投递中/);
    }
    await React.act(async () => finish({ message: '文字和图片回执已确认' }));
    assert.match(ui.host.querySelector('.browser-execution-notice').textContent, /文字和图片回执已确认/);
    assert.equal(calls.filter(call => call.type === 'workbench-send').length, 1);
  } finally { await ui.close(); delete window.chrome; }
});

test('changed profile conditions invalidate an old match, and changing the selected resume blocks approval', async () => {
  const ui = await mount(SingleApplication, props);
  try {
    await review(ui.host);
    assert.equal(button(ui.host, '确认并投递').disabled, false);
    await ui.render({ ...props, profiles: [{ ...profiles[0], preferences: { ...preferences, cities: ['深圳'] } }, profiles[1]] });
    await review(ui.host);
    assert.equal(button(ui.host, '确认并投递').disabled, true, 'rechecking must not approve old matching conditions');
    assert.match(ui.host.textContent, /重新二筛/);
    assert.doesNotMatch(ui.host.textContent, /匹配条件|使用此草稿的材料/);
    await ui.render(props);
    await review(ui.host);
    assert.equal(button(ui.host, '确认并投递').disabled, false);
    await ui.render({ ...props, view: 'analysis' });
    await change(field(ui.host, '匹配简历'), 'p2');
    await ui.render(props);
    await review(ui.host);
    assert.equal(button(ui.host, '确认并投递').disabled, true, 'new profile cannot silently approve old resume');
    await click(button(ui.host, '使用此草稿的材料'));
    await ui.render({ ...props, view: 'analysis' });
    assert.equal(field(ui.host, '匹配简历').value, 'p1');
    await ui.render(props);
    await review(ui.host);
    assert.equal(button(ui.host, '确认并投递').disabled, false);
  } finally { await ui.close(); }
});

test('another active job blocks approval with its exact target, but another paused job does not', async () => {
  const active = { ...delivery, id: 'other', job_id: 'other', draft_id: 'other-draft', job_title: '后端岗位', company: '另一家公司', status: 'approved' };
  const ui = await mount(SingleApplication, { ...props, blockingDelivery: active });
  try {
    await review(ui.host);
    assert.equal(button(ui.host, '确认并投递').disabled, true);
    assert.match(ui.host.textContent, /另一家公司.*后端岗位/);
    await ui.render({ ...props, blockingDelivery: { ...active, status: 'paused' } });
    await review(ui.host);
    assert.equal(button(ui.host, '确认并投递').disabled, false);
  } finally { await ui.close(); }
});

test('profile greeting overrides the legacy default and saving edits updates that profile', async () => {
  const calls = [];
  const ui = await mount(SingleApplication, { ...props, profiles: [{ ...profiles[0], greeting: '专属招呼语' }, profiles[1]],
    drafts: [], preparations: [screening], preset: { text: '通用招呼语', instructions: '' },
    act: async (...args) => { calls.push(args); return { greeting: args[2].text }; },
  });
  try {
    assert.equal(ui.host.querySelector('.job-draft-text').textContent, '专属招呼语');
    await click(button(ui.host, '编辑招呼语'));
    await change(field(ui.host, '修改招呼语'), '新的专属招呼语');
    await React.act(async () => Simulate.submit(ui.host.querySelector('.job-greeting-edit')));
    await click(button(ui.host, '保存为预设'));
    assert.deepEqual(calls[0], ['save-preset', '/profiles/p1/greeting', { text: '新的专属招呼语' }]);
  } finally { await ui.close(); }
});

test('editing the preset clears review and can restore the saved text before confirmation', async () => {
  const ui = await mount(SingleApplication, {
    ...props, drafts: [], preparations: [screening], preset: { text: '固定招呼', instructions: '' },
  });
  try {
    await review(ui.host);
    assert.equal(button(ui.host, '确认并投递').disabled, false);
    await click(button(ui.host, '编辑招呼语'));
    await change(field(ui.host, '修改招呼语'), '这是新内容');
    await React.act(async () => Simulate.submit(ui.host.querySelector('.job-greeting-edit')));
    assert.equal(ui.host.querySelector('.job-draft-text').textContent, '这是新内容');
    assert.equal(button(ui.host, '确认并投递').disabled, true);
    await click(button(ui.host, '使用预设'));
    assert.equal(ui.host.querySelector('.job-draft-text').textContent, '固定招呼');
    await review(ui.host);
    assert.equal(button(ui.host, '确认并投递').disabled, false);
  } finally { await ui.close(); }
});

test('paused progress hides setup and distinguishes unattempted custom content from unknown results', async () => {
  const ui = await mount(SingleApplication, { ...props, deliveries: [delivery] });
  try {
    const progress = ui.host.querySelector('[aria-label="实际发送进度"]');
    assert.ok(progress);
    assert.equal(ui.host.querySelector('.job-preview-form'), null);
    assert.match(progress.textContent, /已保留确认材料/);
    assert.ok(button(progress, '重试未完成步骤'));
    assert.equal(ui.host.querySelector('.job-confirmation'), null);
    await ui.render({ ...props, deliveries: [{ ...delivery, status: 'unknown', actions: [{ ...delivery.actions[0], status: 'UNKNOWN', attempts: 1 }, delivery.actions[1]] }] });
    assert.match(ui.host.querySelector('[aria-label="实际发送进度"]').textContent, /核对原聊天的送达状态/);
    assert(![...ui.host.querySelectorAll('button')].some(button => button.textContent === '开始投递'));
    assert.doesNotMatch(ui.host.querySelector('[aria-label="实际发送进度"]').textContent, /尚未执行/);
    assert.equal(ui.host.querySelector('.job-preview-form'), null);
  } finally { await ui.close(); }
});

test('global paused target survives list filtering and returns to its exact application', async () => {
  const originalFetch = globalThis.fetch;
  const other = { ...job, id: 'other', title: '另一岗位', company: '另一公司', url: 'https://www.zhipin.com/job_detail/other.html' };
  const state = { extension: { paired: true }, jobs: [other, job], drafts: [draft], preparations: [], live_deliveries: [delivery] };
  globalThis.fetch = async () => new Response(JSON.stringify(state), { headers: { 'Content-Type': 'application/json' } });
  const ui = await mount(BossJobs, { profiles, hasKey: true, onProfiles() {} });
  try {
    await change(ui.host.querySelector('[aria-label="搜索已读取岗位"]'), '另一公司');
    await click(button(ui.host, '投递监控'));
    const pending = ui.host.querySelector('[aria-label="投递明细"]');
    assert.ok(pending, 'global record must remain accessible');
    assert.match(pending.textContent, /AI 开发.*已确认公司/);
    await click(button(pending, '查看投递'));
    assert.equal(ui.host.querySelector('[aria-label="搜索已读取岗位"]').value, '');
    assert.equal(ui.host.querySelector('.job-overview h2').textContent, 'AI 开发');
    assert.ok(ui.host.querySelector('[aria-label="实际发送进度"]'));
  } finally { await ui.close(); globalThis.fetch = originalFetch; }
});

test('expired existing-chat records stay reachable and expose their original review without automatic approval', async () => {
  const originalFetch = globalThis.fetch, requests = [];
  const other = { ...job, id: 'other', title: '另一岗位', url: 'https://www.zhipin.com/job_detail/other.html' };
  const state = { extension: { paired: true }, jobs: [other, job], drafts: [draft], preparations: [],
    live_deliveries: [{ ...delivery, status: 'expired', execution_mode: 'existing_chat' },
      { ...delivery, id: 'old-initial', status: 'expired', company: '不应显示的普通过期记录' }] };
  globalThis.fetch = async (url, options) => {
    requests.push(options?.method || 'GET');
    return new Response(JSON.stringify(state), { headers: { 'Content-Type': 'application/json' } });
  };
  const ui = await mount(BossJobs, { profiles, hasKey: true, onProfiles() {} });
  try {
    await click(button(ui.host, '投递监控'));
    const pending = ui.host.querySelector('[aria-label="投递明细"]');
    assert.ok(pending, 'expired continuation must not disappear from the workbench');
    assert.match(pending.textContent, /确认已过期/);
    assert.match(pending.textContent, /普通过期记录/);
    await click(button(pending, '查看投递'));
    assert.equal(ui.host.querySelector('.job-overview h2').textContent, job.title);
    assert.ok(button(ui.host, '确认并继续投递'));
    assert.ok(requests.every(method => method === 'GET'), 'opening a record never grants approval');
  } finally { await ui.close(); globalThis.fetch = originalFetch; }
});

test('a completed delivery shows receipts and expands only its frozen materials', async () => {
  const running = { ...delivery, status: 'sending' };
  const completed = { ...delivery, status: 'success', actions: delivery.actions.map(action => ({ ...action, status: 'CONFIRMED', attempts: 1 })) };
  const ui = await mount(SingleApplication, { ...props, deliveries: [running] });
  try {
    assert.match(ui.host.querySelector('[aria-label="实际发送进度"]').textContent, /正在发送/);
    await ui.render({ ...props, deliveries: [completed] });
    assert.equal(ui.host.querySelector('.job-preview-form'), null);
    assert.match(ui.host.querySelector('[aria-label="实际发送进度"]').textContent, /投递成功/);

    const nextDraft = { ...draft, id: 'new-draft', greeting: '未发送的新草稿', preparation_id: 'new-prep' };
    await ui.render({ ...props, drafts: [nextDraft, draft], deliveries: [completed], focusedDeliveryId: completed.id });
    assert.equal(ui.host.querySelector('.job-draft'), null);
    assert.equal(ui.host.querySelector('[aria-label="发送内容"]'), null);
    await click(button(ui.host, '查看发送内容'));
    assert.match(ui.host.querySelector('[aria-label="发送内容"]').textContent, /你好/);
    assert.doesNotMatch(ui.host.textContent, /未发送的新草稿|原文匹配|选择投递草稿/);
    await ui.render({ ...props, deliveries: [{ ...completed, actions: delivery.actions }] });
    assert.match(ui.host.querySelector('[aria-label="实际发送进度"]').textContent, /回执待核实/);
  } finally { await ui.close(); }
});

test('screening owns the assessment and hands an approved result to material preparation', async () => {
  const analysis = { ...screening, assessment: { ...draft.assessment, evidence: [{ jd_quote: 'Python', profile_quote: 'Python' }], gaps: ['待补充的项目经验'] } };
  const originalFetch = globalThis.fetch;
  const state = { extension: { paired: true }, jobs: [job], drafts: [], preparations: [analysis], live_deliveries: [] };
  globalThis.fetch = async () => new Response(JSON.stringify(state), { headers: { 'Content-Type': 'application/json' } });
  const ui = await mount(BossJobs, { profiles, hasKey: true, onProfiles() {} });
  try {
    assert.equal(ui.host.querySelector('.jobs-batch').parentElement.hidden, true);
    await click(button(ui.host, '查看二筛分析'));
    const result = ui.host.querySelector('[aria-label="二筛分析"]');
    assert.match(result.textContent, /原文匹配/);
    assert.equal(result.querySelector('details').hasAttribute('open'), false);
    await click(button(result, '准备投递'));
    assert.ok(ui.host.querySelector('.job-draft'));
    assert.doesNotMatch(ui.host.querySelector('#job-workflow-panel').textContent, /原文匹配|待补充的项目经验|选择投递草稿/);
    await click(button(ui.host, '批量二筛'));
    const library = ui.host.querySelector('[aria-label="二筛岗位库"]');
    await click(button(library, '查看分析'));
    assert.match(ui.host.querySelector('[aria-label="二筛分析"]').textContent, /原文匹配/);
  } finally { await ui.close(); globalThis.fetch = originalFetch; }
});

test('paused untouched delivery retries its frozen materials without a second review', async () => {
  const calls = [];
  const original = { ...draft, images: [...draft.images, profiles[1].images[0]] };
  const paused = { ...delivery, error: '聊天加载超时', updated_at: job.read_at, actions: [...delivery.actions, { id: 'image-2', kind: 'image', seq: 2, status: 'PENDING', attempts: 0 }] };
  const ui = await mount(SingleApplication, { ...props, drafts: [original], deliveries: [paused], act: async (...args) => { calls.push(args); } });
  try {
    assert.equal(ui.host.querySelector('.job-confirmation'), null);
    assert.equal(ui.host.querySelectorAll('[role="alert"]').length, 1);
    await click(button(ui.host, '查看发送内容'));
    assert.equal(ui.host.querySelectorAll('.job-draft-images img').length, 2);
    assert.equal(ui.host.querySelector('.job-draft-text').textContent, draft.greeting);
    await click(button(ui.host, '重试未完成步骤'));
    assert.deepEqual(calls, [['resume', '/boss/live/delivery/resume', {
      draft_id: draft.id, digest: draft.digest, confirmed: true, existing_chat_only: true,
    }]]);
    const base = { ...props, drafts: [original], deliveries: [paused] };
    await ui.render({ ...base, paired: false });
    assert.equal(button(ui.host, '重试未完成步骤').disabled, true);
    await ui.render({ ...base, blockingDelivery: { ...delivery, id: 'other', job_id: 'other', status: 'approved' } });
    assert.equal(button(ui.host, '重试未完成步骤').disabled, true);
    await ui.render({ ...base, deliveries: [paused, { ...delivery, id: 'other', status: 'approved' }] });
    assert.equal(button(ui.host, '重试未完成步骤').disabled, true);
    await ui.render(base);
    assert.equal(button(ui.host, '重试未完成步骤').disabled, false);
  } finally { await ui.close(); }
});

test('resume uses original conditions but keeps changed materials and other active deliveries blocked', async () => {
  const expired = { ...delivery, status: 'expired', execution_mode: 'existing_chat' };
  const base = { ...props, deliveries: [expired] };
  const ui = await mount(SingleApplication, base);
  try {
    await review(ui.host);
    assert.equal(button(ui.host, '确认并继续投递').disabled, false);
    await ui.render({ ...base, profiles: [{ ...profiles[0], preferences: { ...preferences, cities: ['深圳'] } }, profiles[1]] });
    for (const item of ui.host.querySelectorAll('.job-confirmation input')) assert.equal(item.checked, false);
    await review(ui.host);
    assert.equal(button(ui.host, '确认并继续投递').disabled, false);
    await ui.render({ ...base, view: 'analysis' });
    await change(field(ui.host, '匹配简历'), 'p2');
    await ui.render(base);
    await review(ui.host);
    assert.equal(button(ui.host, '确认并继续投递').disabled, true);
    await click(button(ui.host, '使用此草稿的材料'));
    await review(ui.host);
    await ui.render({ ...base, blockingDelivery: { ...delivery, id: 'other', job_id: 'other', status: 'approved' } });
    assert.equal(button(ui.host, '确认并继续投递').disabled, true);
    await ui.render({ ...base, deliveries: [expired, { ...delivery, id: 'same-job-other', status: 'approved' }] });
    assert.equal([...ui.host.querySelectorAll('button')].some(item => item.textContent === '确认并继续投递' && !item.disabled), false,
      'another active record must hide or disable resume regardless of array ordering');
    await ui.render({ ...base, paired: false });
    assert.equal(button(ui.host, '确认并继续投递').disabled, true);
  } finally { await ui.close(); }
});

test('resume pins the original draft and resets review when its concrete material changes', async () => {
  const other = { ...draft, id: 'other-draft', greeting: '另一个草稿', digest: 'other-digest' };
  const base = { ...props, drafts: [other, draft], deliveries: [{ ...delivery, status: 'expired', execution_mode: 'existing_chat' }] };
  const ui = await mount(SingleApplication, base);
  try {
    assert.doesNotMatch(ui.host.textContent, /选择投递草稿/);
    assert.equal(ui.host.querySelector('.job-draft-text').textContent, draft.greeting);
    assert.equal([...ui.host.querySelectorAll('button')].some(item => item.textContent === '编辑招呼语'), false);
    await review(ui.host);
    assert.equal(button(ui.host, '确认并继续投递').disabled, false);
    await ui.render({ ...base, deliveries: [{ ...delivery, status: 'expired', execution_mode: 'existing_chat', id: 'other-delivery', draft_id: other.id, digest: other.digest }] });
    for (const item of ui.host.querySelectorAll('.job-confirmation input')) assert.equal(item.checked, false);
    assert.equal(button(ui.host, '确认并继续投递').disabled, true);
  } finally { await ui.close(); }
});

test('resume is available only for untouched opened pauses or expired existing-chat approvals', async () => {
  const ui = await mount(SingleApplication, { ...props, deliveries: [delivery] });
  try {
    const hasResume = () => [...ui.host.querySelectorAll('button')].some(item => item.textContent.includes('确认并继续投递'));
    assert.equal(hasResume(), false);
    assert.ok(button(ui.host, '重试未完成步骤'));
    for (const invalid of [
      { ...delivery, open_authorized_at: undefined },
      { ...delivery, status: 'unknown' },
      { ...delivery, status: 'expired' },
      ...['FAILED', 'CONFIRMED', 'UNKNOWN', 'IN_FLIGHT'].map(status => ({ ...delivery, actions: [{ ...delivery.actions[0], status }, delivery.actions[1]] })),
      { ...delivery, actions: [{ ...delivery.actions[0], attempts: 1 }, delivery.actions[1]] },
      { ...delivery, actions: [] },
      { ...delivery, actions: [delivery.actions[0]] },
      { ...delivery, digest: 'changed-digest' },
      { ...delivery, job_url: 'https://www.zhipin.com/job_detail/other.html' },
    ]) {
      await ui.render({ ...props, deliveries: [invalid] });
      assert.equal(hasResume(), false, JSON.stringify(invalid));
    }
    await ui.render({ ...props, deliveries: [{ ...delivery, status: 'expired', execution_mode: 'existing_chat' }] });
    assert.equal(hasResume(), true);
  } finally { await ui.close(); }
});


test('pending rows expose only manual review and running analysis has an explicit progress status', async () => {
  const calls=[];
  const review={...screening,status:'rejected',assessment:{...draft.assessment,grade:'信息不足'}};
  const base={jobs:[job],allJobs:[job],profiles,hasKey:true,pending:'',preparations:[review],onOpen(){},onReview:(...args)=>calls.push(args),act:async(...args)=>{calls.push(args);return {...review,status:'screened'};}};
  const ui=await mount(BatchPreparation,base);
  try {
    await click(button(ui.host,'待确认'));
    const rows=ui.host.querySelector('[aria-label="二筛岗位库"] ul');
    assert.doesNotMatch(rows.textContent,/信息不足|待核对|查看分析|审核通过|拒绝/);
    assert.equal(rows.querySelectorAll('button').length,1);
    await click(button(rows,'人工审核'));
    assert.deepEqual(calls,[[job.id,review.id]]);
    await ui.render({...base,preparations:[{...screening,status:'running',phase:'assessing',batch_id:'batch'}]});
    assert.match(ui.host.textContent,/DeepSeek 正在分析岗位/);
    assert.ok(ui.host.querySelector('progress'));
    assert.match(ui.host.textContent,/正在筛选/);
  } finally {await ui.close();}
});


test('all screening submits the entire visible range in one task', async () => {
  const jobs=Array.from({length:140},(_,i)=>({...job,id:`job_${i}`,url:`https://www.zhipin.com/job_detail/job_${i}.html`}));
  const calls=[];
  const ui=await mount(BatchPreparation,{jobs,allJobs:jobs,profiles,hasKey:true,pending:'',preparations:[],onOpen(){},act:async(...args)=>{calls.push(args);}});
  try {
    assert.ok(button(ui.host,'筛选全部 140 个岗位'));
    await React.act(async()=>Simulate.submit(ui.host.querySelector('form')));
    assert.equal(calls[0][2].job_ids.length,140);
    assert.equal(calls[0][2].screen_only,true);
  } finally {await ui.close();}
});


test('new 140-job verification never displays the previous ten-job batch progress', async () => {
 const jobs=Array.from({length:140},(_,i)=>({...job,id:`j${i}`}));
 const old=Array.from({length:10},(_,i)=>({...screening,id:`old${i}`,batch_id:'old',batch_index:i,status:'screened',created_at:'2020-01-01'}));
 const ui=await mount(BatchPreparation,{jobs,allJobs:jobs,profiles,hasKey:true,pending:'check-jobs',preparations:old,checkProgress:{done:50,total:140},onOpen(){},act:async()=>{}});
 try { assert.match(ui.host.textContent,/已核验 50\/140/); assert.doesNotMatch(ui.host.textContent,/已处理 10\/10/); assert.equal(ui.host.querySelector('progress').getAttribute('max'),'140'); }
 finally {await ui.close();}
});


test('140-job verification retains one check id and reports 50, 100, 140', async () => {
 const originalFetch=globalThis.fetch, originalChrome=window.chrome;
 const groups=[], progress=[];
 globalThis.fetch=async()=>new Response(JSON.stringify({extension:{extension_id:'a'.repeat(32),availability_check:true}}),{headers:{'Content-Type':'application/json'}});
 window.chrome={runtime:{sendMessage:(_id,message,callback)=>{
  if(message.type==='workbench-status')callback({version:'0.6.23'});
  else {groups.push(message);callback({checkId:'b'.repeat(32)});}
 }}};
 try {
  const helper=load(new URL('../src/features/applications/BrowserExecution.tsx',import.meta.url)).checkJobAvailability;
  await helper(Array.from({length:140},(_,i)=>`j${i}`),(done,total)=>progress.push([done,total]));
  assert.deepEqual(groups.map(g=>g.jobIds.length),[50,50,40]);
  assert.equal(groups[1].checkId,'b'.repeat(32));
  assert.deepEqual(progress,[[50,140],[100,140],[140,140]]);
 } finally {globalThis.fetch=originalFetch;window.chrome=originalChrome;}
});


test('successful delivery overrides skipped screening and pending jobs can restart screening explicitly', async () => {
  const skipped = { ...screening, status: 'failed', phase: 'queued', assessment: null, error: '前一个岗位匹配失败，本项未运行' };
  const calls = [];
  const base = { jobs: [job], allJobs: [job], profiles, hasKey: true, pending: '', preparations: [skipped], onOpen() {}, act: async (...args) => { calls.push(args); } };
  const success = { ...delivery, status: 'success' };
  const ui = await mount(BatchPreparation, { ...base, deliveries: [{ ...delivery, id: 'old-pause', status: 'paused' }, success] });
  try {
    await click(button(ui.host, '已投递'));
    let rows = ui.host.querySelector('[aria-label="二筛岗位库"] ul');
    assert.match(rows.textContent, /投递成功/);
    assert.doesNotMatch(rows.textContent, /未运行|待二筛/);
    await ui.render(base);
    await click(button(ui.host, '待处理'));
    rows = ui.host.querySelector('[aria-label="二筛岗位库"] ul');
    assert.match(rows.textContent, /待二筛/);
    assert.doesNotMatch(rows.textContent, /未运行|查看分析/);
    await click(button(rows, '开始二筛'));
    assert.deepEqual(calls, [['prepare', '/boss/prepare', { job_id: job.id, profile_id: profiles[0].id, screen_only: true }]]);
  } finally { await ui.close(); }
});


test('batch delivery has its own workspace and screening contains no delivery controls', async () => {
  const originalFetch = globalThis.fetch;
  const state = { extension: { paired: false }, jobs: [job], drafts: [], preparations: [screening], live_deliveries: [] };
  globalThis.fetch = async () => new Response(JSON.stringify(state), { headers: { 'Content-Type': 'application/json' } });
  const ui = await mount(BossJobs, { profiles, hasKey: true, onProfiles() {} });
  try {
    const nav = ui.host.querySelector('[aria-label="工作台视图"]');
    await click(button(nav, '批量二筛'));
    assert.equal(ui.host.querySelector('.jobs-batch .batch-delivery'), null);
    await click(button(nav, '批量投递'));
    const workspace = ui.host.querySelector('[aria-label="批量投递工作区"]');
    assert.equal(workspace.hidden, false);
    assert.ok(workspace.querySelector('[aria-label="投递资料"]'));
    assert.ok(button(workspace, '刷新预览'));
    assert.equal(ui.host.querySelector('.jobs-batch').parentElement.hidden, true);
    await click(button(nav, '岗位库'));
    assert.equal(workspace.hidden, true);
    await click(button(nav, '批量投递'));
    assert.equal(workspace.hidden, false);
    assert.match(workspace.textContent, /投递数量上限/);
  } finally { await ui.close(); globalThis.fetch = originalFetch; }
});


test('batch workspace selects its own profile, pins active materials, and never previews while hidden', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (...args) => { requests.push(args); return new Response('{}', { headers: { 'Content-Type': 'application/json' } }); };
  const second = { ...profiles[0], id: 'p2', name: '另一份资料', greeting: '第二份招呼语' };
  const base = { visible: false, profiles: [{ ...profiles[0], greeting: '预设' }, second], batches: [], preparations: [screening], paired: true, pending: '', onOpen() {}, act: async () => {} };
  const ui = await mount(BatchDeliveryWorkspace, base);
  try {
    await React.act(async () => new Promise(done => setTimeout(done, 400)));
    assert.equal(requests.length, 0);
    await ui.render({ ...base, visible: true });
    const select = ui.host.querySelector('[aria-label="投递资料"]');
    await change(select, 'p2');
    assert.equal(select.value, 'p2');
    const active = { id: 'batch', profile_id: profiles[0].id, status: 'running', items: [], success_count: 0, skipped_count: 0, remaining_count: 0 };
    await ui.render({ ...base, visible: true, batches: [active] });
    assert.equal(select.value, profiles[0].id);
    assert.equal(select.disabled, true);
    assert.match(ui.host.textContent, /后台投递中/);
    await ui.render({ ...base, visible: false, batches: [active] });
    assert.match(ui.host.textContent, /后台投递中/);
    assert.equal(requests.length, 0);
  } finally { await ui.close(); globalThis.fetch = originalFetch; }
});


test('closed monitoring refreshes cached records without invoking extension or website', async () => {
  const originalChrome = window.chrome;
  let messages = 0, refreshed = 0;
  window.chrome = { runtime: { sendMessage() { messages++; } } };
  const ui = await mount(DeliveryMonitor, { deliveries: [], records: [], enabled: false, onRefresh: async () => { refreshed++; }, onOpen() {} });
  try {
    assert.match(ui.host.textContent, /监控已关闭/);
    await click(button(ui.host, '刷新记录'));
    assert.equal(refreshed, 1);
    assert.equal(messages, 0);
  } finally { await ui.close(); window.chrome = originalChrome; }
});
