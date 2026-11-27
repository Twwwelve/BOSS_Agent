import test from 'node:test';
import assert from 'node:assert/strict';
import { executionWindow } from '../../extension/background/execution-window.js';

function fixture(saved, existing) {
  const data = { managedExecutionWindow: saved }, listeners = new Set(), removed = [], created = [];
  const tabs = new Map([[21, { id: 21, windowId: 2 }], [22, { id: 22, windowId: 2 }], [99, { id: 99, windowId: 1 }]]);
  const browser = {
    storage: { session: { get: async () => data, set: async value => Object.assign(data, value) } },
    windows: { get: async () => { if (!existing) throw Error('closed'); return existing; },
      create: async options => { created.push(options); return { id: 2, state: 'minimized', focused: false }; } },
    tabs: { query: async () => [tabs.get(21)], get: async id => tabs.get(id),
      remove: async id => { removed.push(id); tabs.delete(id); },
      onCreated: { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) } },
  };
  return { browser, data, listeners, removed, created, tabs };
}

test('execution uses a minimized unfocused window and only cleans up its own linked tabs', async () => {
  const f = fixture();
  const window = await executionWindow(f.browser);
  assert.deepEqual(f.created, [{ url: 'about:blank', type: 'normal', state: 'minimized', focused: false }]);
  window.track(22);
  for (const fn of f.listeners) fn({ id: 23, openerTabId: 22, windowId: 2 });
  f.tabs.set(23, { id: 23, windowId: 2 });
  for (const fn of f.listeners) fn({ id: 99, openerTabId: 22, windowId: 1 });
  assert.equal(window.owns(99), false);
  await window.finish(23);
  assert.deepEqual(f.removed, [21, 22]);
  assert.deepEqual(f.data.managedExecutionWindow.tabIds, [23]);
  assert.equal(f.listeners.size, 0);
});

test('paused/unknown executions preserve pages for receipt inspection; next run reuses the window', async () => {
  const f = fixture({ windowId: 2, tabIds: [21, 22] }, { id: 2, state: 'minimized', focused: false });
  const window = await executionWindow(f.browser);
  await window.finish();
  assert.deepEqual(f.created, []);
  assert.deepEqual(f.removed, []);
  assert.deepEqual(f.data.managedExecutionWindow.tabIds, [21, 22]);
});

test('a window the user is inspecting is not minimized or activated by the executor', async () => {
  const f = fixture({ windowId: 2, tabIds: [21] }, { id: 2, state: 'normal', focused: true });
  await assert.rejects(executionWindow(f.browser), /正在使用/);
  assert.deepEqual(f.created, []);
  assert.deepEqual(f.removed, []);
});

test('a closed executor is recreated; tabs moved into a user window are never closed', async () => {
  const f = fixture({ windowId: 7, tabIds: [99] });
  const window = await executionWindow(f.browser);
  f.tabs.set(21, { id: 21, windowId: 1 });
  window.track(22);
  await window.finish(22);
  assert.deepEqual(f.removed, []);
  assert.deepEqual(f.data.managedExecutionWindow, { windowId: 2, tabIds: [22], idleTabId: 22 });
});
