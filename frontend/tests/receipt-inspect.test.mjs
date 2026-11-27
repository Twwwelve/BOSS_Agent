import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { inspectReceiptPage } from '../../extension/delivery/receipt-inspect.js';

test('read-only image diagnostics distinguish denied access without leaking chat or signed URLs', async t => {
  const { document, HTMLElement } = parseHTML(`<html><body><li class="message-item item-myself"><span class="text-content">private text</span>
    <div class="message-content"><img src="https://img.bosszhipin.com/resume.jpg?secret=private"></div></li>
    <textarea></textarea><button>发送</button><input type="file"></body></html>`);
  HTMLElement.prototype.getClientRects = () => [{}];
  for (const node of document.querySelectorAll('button,input,textarea')) {
    node.onclick = node.onchange = node.oninput = () => assert.fail('diagnostics must not send');
  }
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('private-url'); });
  const notes = await inspectReceiptPage(document);
  assert.match(notes.join(' '), /请求失败/);
  assert(!JSON.stringify(notes).includes('private'));
  globalThis.fetch.mock.mockImplementation(async () => new Response('unused', { headers: { 'content-type': 'image/jpeg' } }));
  assert.match((await inspectReceiptPage(document)).join(' '), /图片响应可读取/);
  globalThis.fetch.mock.mockImplementation(async () => new Response(new ReadableStream({
    start(controller) { controller.error(new Error('private-stream-failure')); },
  }), { headers: { 'content-type': 'image/jpeg' } }));
  const failedRead = (await inspectReceiptPage(document)).join(' ');
  assert.match(failedRead, /图片内容读取失败/);
  assert(!failedRead.includes('图片响应可读取'));
  assert(!failedRead.includes('private'));
});
