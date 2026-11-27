import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { readConversations } from '../../extension/monitor/conversations.js';
import { syncMonitor } from '../../extension/background/monitor.js';
import { runWorkbenchCommand } from '../../extension/background/workbench.js';

const targets = [{ delivery_id: 'one', company: '测试公司', title: 'Agent开发', greeting: '简历' }];
function page() {
  const { document, HTMLElement } = parseHTML(`<html><body><div class="chat-conversation"><div class="top-info-content"><span>测试公司</span><div class="chat-position-content"><span>Agent开发</span></div></div>
  <div class="message-item item-myself"><span class="read-status">已读</span><div class="text-content">简历</div></div>
  <div class="message-item item-friend" data-message-id="m1"><div class="text-content">周五面试</div></div><button>发送</button><input type="file"></div></body></html>`);
  HTMLElement.prototype.getClientRects = () => [{}];
  for (const node of document.querySelectorAll('button,input')) node.click = () => assert.fail('monitor cannot send');
  return document;
}
test('monitor reads exact job and actual inbound message without sending', async () => {
  const result = await readConversations(targets, page());
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.observations, [{ delivery_id: 'one', company: '测试公司', title: 'Agent开发', read: true, reply: '周五面试', message_id: 'm1' }]);
});
test('monitor refuses ambiguous or mismatched jobs and hidden reply evidence', async () => {
  assert.equal((await readConversations([...targets, { ...targets[0], delivery_id: 'two' }], page())).observations.length, 0);
  assert.equal((await readConversations([{ ...targets[0], company: '其他公司' }], page())).observations.length, 0);
  const doc = page(); doc.querySelector('.item-friend').setAttribute('hidden', '');
  assert.equal((await readConversations(targets, doc)).observations[0].reply, '');
});
test('monitor closes only its owned background tab even when reporting fails', async () => {
  const removed = [];
  await assert.rejects(syncMonitor({ api: async path => {
    if (path.endsWith('targets')) return { targets };
    throw new Error('offline');
  }, createTab: async () => ({ id: 9 }), ready: async () => {}, read: async () => ({ status: 'ok', observations: [] }), removeTab: async id => removed.push(id) }), /offline/);
  assert.deepEqual(removed, [9]);
});

test('monitor command requires paired permission and never enters a send command', async () => {
  const executed = [];
  const deps = { paired: true, hasPermission: async () => true, execute: async command => executed.push(command) };
  await runWorkbenchCommand({ type: 'workbench-monitor-sync' }, deps);
  assert.deepEqual(executed, [{ type: 'monitor-sync' }]);
  await assert.rejects(runWorkbenchCommand({ type: 'workbench-monitor-sync', deliveryId: 'injected' }, deps));
  await assert.rejects(runWorkbenchCommand({ type: 'workbench-monitor-sync' }, { ...deps, paired: false }));
});

test('old replies preceding the application and old read receipts do not count', async () => {
  const doc = page();
  const root = doc.querySelector('.chat-conversation');
  root.prepend(doc.querySelector('.item-friend'));
  const latest = doc.createElement('div'); latest.className = 'message-item item-myself';
  latest.innerHTML = '<span class="text-content">简历图片</span><span class="read-status">未读</span>';
  root.append(latest);
  const result = (await readConversations(targets, doc)).observations[0];
  assert.equal(result.read, false); assert.equal(result.reply, '');
});


test('disabled monitor does not create a BOSS tab even with legacy targets', async () => {
  let created = false;
  const result = await syncMonitor({ api: async () => ({ enabled: false, targets }), createTab: async () => { created = true; throw new Error('must not visit BOSS'); } });
  assert.equal(created, false);
  assert.match(result.message, /已关闭/);
});
