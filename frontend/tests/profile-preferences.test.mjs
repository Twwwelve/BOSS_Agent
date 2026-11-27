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
const { Profiles } = load(new URL('../src/app/App.tsx', import.meta.url));
const SingleApplication = load(new URL('../src/features/applications/SingleApplication.tsx', import.meta.url)).default;
const defaults = { desired_roles: [], cities: [], industries: [], job_type: '不限', salary_min: 0, salary_max: 0, salary_unit: 'monthly' };
const profiles = [
  { id: 'p1', name: 'AI 开发', text: '熟悉 Python', skills: 'FastAPI', education: 2, confirmed: true, source: 'UPLOAD', images: [{ id: 'one.png', name: 'one.png', url: '/api/assets/one.png' }], preferences: { ...defaults, cities: ['广州'], industries: ['人工智能'], desired_roles: ['AI 应用开发'], salary_min: 12000, salary_max: 18000 } },
  { id: 'p2', name: '实习', text: 'Python 实习', education: 2, confirmed: true, source: 'UPLOAD', images: [{ id: 'two.png', name: 'two.png', url: '/api/assets/two.png' }] },
];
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

test('profile preferences survive polling, reset when changing profiles and save as structured values', async () => {
  const state = { profiles };
  const saved = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => { saved.push({ url, ...JSON.parse(options.body) }); return new Response(JSON.stringify({ ...profiles[0], ...saved.at(-1) }), { headers: { 'Content-Type': 'application/json' } }); };
  const props = { state, pending: '', perform: async (_key, action) => action() };
  const ui = await mount(Profiles, props);
  try {
    assert.equal(field(ui.host, '期望城市').value, '广州');
    await change(field(ui.host, '期望城市'), '广州，深圳，广州');
    await change(field(ui.host, '技能特长'), 'Python 数据处理');
    await ui.render({ ...props, state: { profiles: structuredClone(profiles) } });
    assert.equal(field(ui.host, '期望城市').value, '广州，深圳，广州');
    assert.equal(field(ui.host, '技能特长').value, 'Python 数据处理');
    await React.act(async () => Simulate.submit(ui.host.querySelector('.profile-editor form')));
    assert.equal(saved[0].skills, 'Python 数据处理');
    assert.deepEqual(saved[0].preferences.cities, ['广州', '深圳']);
    assert.equal(saved[0].preferences.salary_unit, 'monthly');
    await click(button(ui.host, '实习'));
    assert.equal(field(ui.host, '技能特长').value, '');
    assert.equal(field(ui.host, '期望城市').value, '');
    assert.equal(field(ui.host, '期望薪资下限').value, '');
    assert.ok(button(ui.host, '保存资料').disabled);
  } finally { await ui.close(); globalThis.fetch = originalFetch; }
});

test('library edits a profile greeting in place and keeps edits while switching tabs and polling', async () => {
  const saved = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    saved.push({ url, body });
    return new Response(JSON.stringify({ ...profiles[0], ...body }), { headers: { 'Content-Type': 'application/json' } });
  };
  const props = { state: { profiles, greeting_preset: { text: '原有预设', instructions: '' } }, pending: '', perform: async (_key, action) => action() };
  const ui = await mount(Profiles, props);
  try {
    await click(button(ui.host, '招呼语'));
    assert.equal(field(ui.host, '预设招呼语').value, '原有预设');
    await change(field(ui.host, '预设招呼语'), '你好，希望进一步沟通。');
    await click(button(ui.host, '求职偏好'));
    await change(field(ui.host, '期望城市'), '深圳');
    await ui.render({ ...props, state: structuredClone(props.state) });
    await click(button(ui.host, '简历文件'));
    await click(button(ui.host, '招呼语'));
    assert.equal(field(ui.host, '预设招呼语').value, '你好，希望进一步沟通。');
    await React.act(async () => Simulate.submit(ui.host.querySelector('.profile-editor form')));
    assert.equal(saved[0].body.greeting, '你好，希望进一步沟通。');
    assert.deepEqual(saved[0].body.preferences.cities, ['深圳']);
    assert.equal(saved[0].body.confirmed, true);
  } finally { await ui.close(); globalThis.fetch = originalFetch; }
});

test('replacing a saved resume updates the same library item and displays new PNG pages', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const replacement = { ...profiles[0], confirmed: false, text: '新的简历', images: [{ id: 'new.png', name: 'new.png', url: '/api/assets/new.png' }] };
  globalThis.fetch = async (url, options) => {
    calls.push({ url, body: options.body });
    return new Response(JSON.stringify(replacement), { headers: { 'Content-Type': 'application/json' } });
  };
  const ui = await mount(Profiles, { state: { profiles }, pending: '', perform: async (_key, action) => action() });
  try {
    const input = ui.host.querySelector('input[aria-label="替换简历文件"]');
    assert.ok(input);
    await React.act(async () => Simulate.change(input, { target: { files: [new Blob(['fake'], { type: 'image/jpeg' })] } }));
    assert.equal(calls[0].url, '/api/profiles/p1/files');
    assert.ok(calls[0].body instanceof FormData);
    assert.equal(ui.host.querySelector('.resume-image img').getAttribute('src'), '/api/assets/new.png');
    assert.equal(ui.host.querySelectorAll('.profile-list-item').length, 2);
    assert.ok(!ui.host.querySelector('[aria-label="简历内容"]'));
    assert.ok(!ui.host.textContent.includes('查看识别原文'));
  } finally { await ui.close(); globalThis.fetch = originalFetch; }
});

test('automatic facts refresh after OCR without replacing user edits or asking for confirmation', async () => {
  const initial = { ...profiles[0], confirmed: false, education: 0, skills: '', projects: '', ocr_status: 'running' };
  const props = { state: { profiles: [initial] }, pending: '', perform: async (_key, action) => action() };
  const ui = await mount(Profiles, props);
  try {
    await click(button(ui.host, '能力与经历'));
    await change(field(ui.host, '技能特长'), '手动保留技能');
    await ui.render({ ...props, state: { profiles: [{ ...initial, education: 2, skills: 'Python', projects: '项目A\n使用 LangGraph', confirmed: true, ocr_status: 'ready' }] } });
    assert.equal(field(ui.host, '技能特长').value, '手动保留技能');
    assert.equal(field(ui.host, '项目与工作经历').value, '项目A\n使用 LangGraph');
    assert.equal(field(ui.host, '本人最高学历').value, '2');
    assert.doesNotMatch(ui.host.textContent, /核对识别文字/);
  } finally { await ui.close(); }
});

test('an unchanged legacy JPEG profile can be saved to upgrade its sending image', async () => {
  const originalFetch = globalThis.fetch;
  const legacy = { ...profiles[0], images: [{ id: 'old.jpg', name: 'old.jpg', url: '/api/assets/old.jpg' }] };
  globalThis.fetch = async () => new Response(JSON.stringify({ ...legacy, images: profiles[0].images }), { headers: { 'Content-Type': 'application/json' } });
  const ui = await mount(Profiles, { state: { profiles: [legacy] }, pending: '', perform: async (_key, action) => action() });
  try {
    assert.match(ui.host.textContent, /保存后转为 PNG/);
    assert.equal(button(ui.host, '保存资料').disabled, false);
    await React.act(async () => Simulate.submit(ui.host.querySelector('.profile-editor form')));
    assert.equal(ui.host.querySelector('.resume-image img').getAttribute('src'), profiles[0].images[0].url);
    assert.doesNotMatch(ui.host.textContent, /保存后转为 PNG/);
    assert.equal(button(ui.host, '保存资料').disabled, true);
  } finally { await ui.close(); globalThis.fetch = originalFetch; }
});

test('single-job matching delegates conditions to the selected profile', async () => {
  const calls = [];
  const props = { job: { id: 'job', title: 'AI 开发', company: '公司', jd: 'Python', url: 'https://www.zhipin.com/job_detail/job.html' }, profiles, drafts: [], preparations: [], deliveries: [], hasKey: true, paired: true, pending: '', view: 'analysis', onView() {}, onProfiles() {}, act: async (...args) => { calls.push(args); } };
  const ui = await mount(SingleApplication, props);
  try {
    assert.doesNotMatch(ui.host.textContent, /期望城市|期望行业|期望薪资/);
    await change(field(ui.host, '匹配简历'), 'p2');
    await React.act(async () => Simulate.submit(ui.host.querySelector('form')));
    assert.deepEqual(calls[0][2], { job_id: 'job', profile_id: 'p2', screen_only: true });
  } finally { await ui.close(); }
});

test('changing matching conditions clears the concrete draft approval checkboxes', async () => {
  const draft = { id: 'draft', job_id: 'job', job_title: 'AI 开发', company: '公司', job_url: 'https://www.zhipin.com/job_detail/job.html', profile_id: 'p1', profile_name: 'AI 开发', greeting: '你好', images: profiles[0].images, created_at: '2026-11-10T00:00:00+08:00', preparation_id: 'prep', digest: 'digest', assessment: { grade: '可以尝试', reason: '原文匹配', evidence: [], gaps: [] } };
  const props = { job: { id: 'job', title: 'AI 开发', company: '公司', jd: 'Python', url: draft.job_url }, profiles, drafts: [draft], preparations: [], deliveries: [], hasKey: true, paired: true, pending: '', onView() {}, onProfiles() {}, act: async () => { throw new Error('No approval expected'); } };
  const ui = await mount(SingleApplication, props);
  try {
    await React.act(async () => Simulate.load(ui.host.querySelector('.job-draft-images img')));
    for (const input of ui.host.querySelectorAll('.job-confirmation input')) await React.act(async () => Simulate.change(input, { target: { checked: true } }));
    assert.equal(button(ui.host, '确认并投递').disabled, false);
    await ui.render({ ...props, profiles: [{ ...profiles[0], preferences: { ...profiles[0].preferences, industries: ['互联网'] } }, profiles[1]] });
    for (const input of ui.host.querySelectorAll('.job-confirmation input')) assert.equal(input.checked, false);
    assert.equal(button(ui.host, '确认并投递').disabled, true);
  } finally { await ui.close(); }
});
