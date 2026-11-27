import test from 'node:test';
import assert from 'node:assert/strict';
import { workbenchSender, runWorkbenchCommand } from '../../extension/background/workbench.js';

const sender = { url: 'http://127.0.0.1:8765/', origin: 'http://127.0.0.1:8765', frameId: 0, tab: { id: 1, url: 'http://127.0.0.1:8765/' } };
test('only the top-level local workbench may control the extension', () => {
  assert(workbenchSender(sender));
  for (const change of [{ url: 'https://www.zhipin.com/' }, { origin: 'https://evil.test' },
    { url: 'http://127.0.0.1:9999/' }, { frameId: 2 }, { id: 'other-extension' },
    { tab: { id: 1, url: 'https://evil.test/' } }, { url: 'http://user@127.0.0.1:8765/' }])
    assert.equal(workbenchSender({ ...sender, ...change }), false);
});

function fixture() {
  const calls = [];
  const deps = {
    version: '0.6.13', paired: true,
    tabs: [{ id: 10, url: 'https://www.zhipin.com/web/geek/chat', title: 'BOSS' }],
    listTabs: async () => deps.tabs,
    hasPermission: async () => true,
    pending: async () => ({ id: 'approved-1', status: 'approved', job_url: 'https://www.zhipin.com/job_detail/approved.html', expires_at: new Date(Date.now() + 60000).toISOString() }),
    execute: async message => { calls.push(message); return { message: '已执行' }; },
  };
  return { calls, deps };
}
test('status and tab enumeration never execute a delivery or expose tokens', async () => {
  const { calls, deps } = fixture();
  deps.tabs.push({ id: 11, url: 'https://example.com/', title: 'private' });
  const result = await runWorkbenchCommand({ type: 'workbench-status' }, deps);
  assert.deepEqual(result.tabs, [{ id: 10, title: 'BOSS', kind: 'chat' }]);
  assert.equal(calls.length, 0);
});
test('managed delivery uses the authenticated backend target without requiring any browser tab', async () => {
  const { calls, deps } = fixture();
  deps.tabs = [];
  const request = { type: 'workbench-send', deliveryId: 'approved-1' };
  await assert.rejects(runWorkbenchCommand({ ...request, job_url: 'https://www.zhipin.com/job_detail/other.html' }, deps));
  await runWorkbenchCommand(request, deps);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sourceTabId, undefined);
  assert.equal(calls[0].managedTarget.job_url, 'https://www.zhipin.com/job_detail/approved.html');
});
test('send is bound to the exact approved delivery and an existing BOSS tab', async () => {
  const { calls, deps } = fixture();
  for (const message of [
    { type: 'workbench-send', deliveryId: 'other', tabId: 10 },
    { type: 'workbench-send', deliveryId: 'approved-1', tabId: 11 },
    { type: 'workbench-send', deliveryId: 'approved-1', tabId: 10, greeting: 'override' },
  ]) await assert.rejects(runWorkbenchCommand(message, deps));
  assert.equal(calls.length, 0);
  await runWorkbenchCommand({ type: 'workbench-send', deliveryId: 'approved-1', tabId: 10 }, deps);
  assert.deepEqual(calls, [{ type: 'live-send', deliveryId: 'approved-1', sourceTabId: 10 }]);
});
test('unpaired, expired and missing-permission requests never execute', async () => {
  for (const change of [{ paired: false }, { hasPermission: async () => false },
    { pending: async () => ({ id: 'approved-1', status: 'success' }) }]) {
    const { calls, deps } = fixture(); Object.assign(deps, change);
    await assert.rejects(runWorkbenchCommand({ type: 'workbench-send', deliveryId: 'approved-1', tabId: 10 }, deps));
    assert.equal(calls.length, 0);
  }
});

test('batch start accepts only an id and never client-supplied send materials', async () => {
  const { calls, deps } = fixture();
  const batchId = 'b'.repeat(32);
  for (const request of [{ type: 'workbench-batch-start', batchId: 'bad' }, { type: 'workbench-batch-start', batchId, greeting: 'injected' }])
    await assert.rejects(runWorkbenchCommand(request, deps));
  assert.deepEqual(calls, []);
  await runWorkbenchCommand({ type: 'workbench-batch-start', batchId }, deps);
  assert.deepEqual(calls, [{ type: 'batch-start', batchId }]);
  deps.pendingReceipt = { outcome: 'unknown' };
  await assert.rejects(runWorkbenchCommand({ type: 'workbench-batch-start', batchId }, deps));
});
