import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseHTML } from 'linkedom';

test('popup exposes collection and pairing only; status and JD reads never dispatch sending', async t => {
  const { document, Event } = parseHTML(readFileSync(new URL('../../extension/popup/popup.html', import.meta.url), 'utf8'));
  globalThis.document = document;
  const calls = [];
  globalThis.chrome = { runtime: { sendMessage: async message => {
    calls.push(message);
    return { version: '0.6.13', paired: true, message: '已连接' };
  } } };
  t.mock.method(globalThis, 'setInterval', () => 0);
  await import('../../extension/popup/popup.js?collector-test');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(document.querySelector('#live-send'), null);
  assert.equal(document.querySelector('#live-verify'), null);
  assert.equal(document.querySelector('#live-probe'), null);
  assert.equal(document.querySelector('#version').textContent, 'v0.6.13');
  assert.equal(document.querySelector('#detail'), null);
  assert.equal(document.querySelector('#more'), null);
  assert(!calls.some(message => message.type.startsWith('live-')));
});
