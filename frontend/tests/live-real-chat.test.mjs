import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { liveBossPage } from '../../extension/delivery/live-page.js';

const page = 'https://www.zhipin.com/web/geek/chat';
const job = 'https://www.zhipin.com/job_detail/confirmed-job.html';
// Class names and hierarchy came from the manual 0.6.4 structure diagnostic.
// Job URLs added by individual tests are explicit fixtures, not observed DOM.
function chat({ link = '', historyCard = false } = {}) {
  const card = `<div class="top-info-content"><div class="chat-position-content"><div class="position-main"><div class="position-content">
    <div class="left-content">同公司同名岗位</div><div class="right-content"><span>查看职位</span></div>
    ${link ? `<a href="${link}">职位详情</a>` : ''}</div></div></div></div>`;
  const { document, HTMLElement, Event } = parseHTML(`<html><body><div class="chat-container page-container"><div class="chat-wrap"><div class="chat-conversation">
    ${historyCard ? '' : card}<div class="message-content"><div class="chat-record"><div class="chat-message"><ul class="im-list">
    ${historyCard ? `<li>${card}</li>` : ''}<li class="message-item item-myself"><div class="message-content"><div class="text"><span class="text-content">private-message</span><i class="message-status status-read">已读</i></div></div></li>
    </ul></div></div></div><div class="message-controls"><div class="chat-im chat-editor"><div class="chat-controls"><div class="toolbar-btn-content">
    <div class="toolbar-btn-content icon btn-sendimg tooltip tooltip-top"><input type="file" accept="image/gif,image/jpeg,image/jpg,image/png" hidden></div></div></div>
    <div class="editor-container"><div class="chat-input" contenteditable="true"></div><div class="chat-op"><button type="send" class="btn-v2 btn-sure-v2 btn-send disabled">发送</button></div></div>
    </div></div></div></div></div></body></html>`);
  HTMLElement.prototype.getClientRects = function () { return this.closest('[hidden]') ? [] : [{}]; };
  globalThis.getComputedStyle = () => ({ visibility: 'visible', opacity: '1' });
  globalThis.Event = Event;
  let actions = 0;
  document.querySelectorAll('button,.right-content,a').forEach(node => node.onclick = () => actions++);
  document.querySelector('input').onchange = () => actions++;
  document.querySelector('.chat-input').oninput = () => actions++;
  return { document, actions: () => actions };
}

test('observed chat controls are reported separately while a view-job div grants no send identity', async () => {
  const f = chat();
  const result = await liveBossPage('probe', { diagnostics: true }, f.document, page);
  assert.deepEqual(result.controls, { chat_found: true, job_card_found: true, editor_found: true,
    image_input_found: true, send_button_found: true, view_job_available: true });
  assert.equal(result.job_url, '');
  for (const key of ['can_open', 'can_text', 'can_image', 'can_ack']) assert.equal(result[key], false, key);
  assert.match(result.notes[0], /没有唯一的可见岗位链接/);
  assert.equal(f.actions(), 0);
  assert.equal(JSON.stringify(result).includes('private-message'), false);
  assert.equal(JSON.stringify(result).includes('同公司同名岗位'), false);
});

test('manual structural controls are omitted from automatic probes and login-blocked pages', async () => {
  const f = chat();
  assert.equal((await liveBossPage('probe', {}, f.document, page)).controls, undefined);
  f.document.body.insertAdjacentHTML('beforeend', '<div class="login-dialog">请登录</div>');
  const result = await liveBossPage('probe', { diagnostics: true }, f.document, page);
  assert.equal(result.controls, undefined);
  assert.equal(result.diagnostics, undefined);
  assert.equal(f.actions(), 0);
});

test('new header and self-contenteditable shape works only with an explicit canonical link', async () => {
  const f = chat({ link: job });
  const result = await liveBossPage('probe', {}, f.document, page);
  assert.equal(result.job_url, job);
  assert.equal(result.can_text, true);
  assert.equal(result.can_image, true);
  assert.equal(result.can_ack, true);
  assert.equal(result.can_open, false);
  assert.equal(f.actions(), 0);
});

test('same-company new header with a different canonical job cannot send or edit', async () => {
  const f = chat({ link: job.replace('confirmed-job', 'other-job') });
  const result = await liveBossPage('send', { job_url: job, action: { kind: 'text', text: '不应发送' } }, f.document, page);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.stop, true);
  assert.equal(f.actions(), 0);
  assert.equal(f.document.querySelector('.chat-input').textContent, '');
});

test('a copied new header in chat history is neither current identity nor the view-job action', async () => {
  const f = chat({ link: job, historyCard: true });
  const result = await liveBossPage('probe', { diagnostics: true }, f.document, page);
  assert.equal(result.job_url, '');
  assert.equal(result.can_text, false);
  assert.equal(result.controls.job_card_found, false);
  assert.equal(result.controls.view_job_available, false);
  assert.equal(f.actions(), 0);
});

test('multiple observed editors stay ambiguous rather than enabling a matching header', async () => {
  const f = chat({ link: job });
  f.document.querySelector('.editor-container').insertAdjacentHTML('beforeend', '<div class="chat-input" contenteditable="true"></div>');
  const result = await liveBossPage('probe', { diagnostics: true }, f.document, page);
  assert.equal(result.job_url, '');
  assert.equal(result.can_text, false);
  assert.equal(result.controls.editor_found, false);
  assert.match(result.notes[0], /多个聊天输入/);
});
