import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import ts from 'typescript';
import { verificationErrors } from '../../extension/verification/verification-status.js';

const require = createRequire(import.meta.url), modules = new Map();
function load(source) {
  const file = fileURLToPath(source);
  if (modules.has(file)) return modules.get(file);
  const output = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
    jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', output)(name => {
    if (!name.startsWith('.')) return require(name);
    if (name.endsWith('.css')) return {};
    const base = path.resolve(path.dirname(file), name);
    const target = [base, `${base}.tsx`, `${base}.ts`].find(value => existsSync(value));
    return load(new URL(`file:///${target.replace(/\\/g, '/')}`));
  }, module, module.exports);
  modules.set(file, module.exports);
  return module.exports;
}
const ChatVerification = load(new URL('../src/features/applications/ChatVerification.tsx', import.meta.url)).default;
const record = { run_id: 'a'.repeat(32), reader_version: '0.6.6', stage: 'wait_detail',
  outcome: 'running', seq: 2, code: '', page_kind: 'chat', created_tab_count: 1,
  linked_tab_count: 0, target_kind: 'none', job_url: '', read_at: new Date().toISOString() };
function render(changes = {}, exists = true) {
  const html = renderToStaticMarkup(React.createElement(ChatVerification, { record: exists ? { ...record, ...changes } : undefined }));
  return { html, host: parseHTML(`<html><body>${html}</body></html>`).document.body };
}

test('missing diagnostic has no status row', () => {
  assert.equal(render({}, false).html, '');
});

test('running older than one minute is incomplete, never still running', () => {
  for (const read_at of [new Date(Date.now() - 61000).toISOString(), 'invalid']) {
    const { host } = render({ read_at });
    assert.match(host.querySelector('summary').textContent, /核验未完成/);
    assert.doesNotMatch(host.textContent, /正在/);
  }
  assert.match(render({ read_at: new Date().toISOString() }).host.querySelector('summary').textContent, /正在核验/);
});

test('verified is explicitly historical and never presented as sending success or permission', () => {
  const { host } = render({ outcome: 'verified', stage: 'complete', job_url: 'https://www.zhipin.com/job_detail/exact_job.html', read_at: '2020-01-01T00:00:00Z' });
  assert.match(host.querySelector('summary').textContent, /聊天岗位曾核验通过.*未执行发送/);
  assert.doesNotMatch(host.textContent, /投递成功|可以发送|确认发送/);
  assert.equal(host.querySelectorAll('button,input,form').length, 0);
  assert.equal(host.querySelector('details').hasAttribute('open'), false);
  assert.equal(host.querySelector('a').getAttribute('href'), 'https://www.zhipin.com/job_detail/exact_job.html');
});

test('each fixed worker failure code has a concrete Chinese explanation', () => {
  for (const [code, message] of Object.entries(verificationErrors)) {
    const { host } = render({ outcome: 'failed', code });
    assert.ok(host.querySelector('summary').textContent.includes(message), code);
    assert.equal(host.querySelectorAll('button,input,form').length, 0);
  }
});

test('unknown failure uses a neutral fallback and technical fields remain collapsed', () => {
  const { host } = render({ outcome: 'failed', code: 'new_code' });
  assert.match(host.querySelector('summary').textContent, /核验中断/);
  assert.doesNotMatch(host.querySelector('summary').textContent, /new_code|0\.6\.6/);
  assert.match(host.querySelector('details').textContent, /new_code|0\.6\.6/);
  assert.equal(host.querySelector('details').hasAttribute('open'), false);
});

test('unsafe job URLs never become clickable links', () => {
  for (const job_url of ['javascript:alert(1)', 'https://evil.example/job_detail/a.html', 'https://user:pass@www.zhipin.com/job_detail/a.html'])
    assert.equal(render({ job_url }).host.querySelectorAll('a').length, 0);
});
