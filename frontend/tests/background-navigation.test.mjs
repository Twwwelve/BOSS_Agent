import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { backgroundNavigation, captureWindowOpen } from '../../extension/background/background-navigation.js';

function fixture() {
  const events = new Map(), timers = new Map(), real = [], created = [], updates = [];
  const context = vm.createContext({ URL, location: { href: 'https://www.zhipin.com/job_detail/approved.html' },
    document: { addEventListener: (type, fn) => events.set(type, fn), removeEventListener: type => events.delete(type) },
    setTimeout: fn => { timers.set(1, fn); return 1; }, clearTimeout: id => timers.delete(id) });
  context.window = context;
  context.open = (...args) => real.push(args);
  const original = context.open;
  const run = (command, key = 'scope') => vm.runInContext(`(${captureWindowOpen})(${JSON.stringify(command)}, ${JSON.stringify(key)})`, context);
  const tabs = new Map([[1, { id: 1, windowId: 7 }]]);
  const browser = {
    scripting: { executeScript: async value => { assert.equal(value.world, 'MAIN'); return [{ result: run(...value.args) }]; } },
    tabs: { get: async id => tabs.get(id),
      create: async options => { created.push(options); const tab = { id: 2, ...options }; tabs.set(2, tab); return tab; },
      update: async (id, value) => { updates.push({ id, ...value }); Object.assign(tabs.get(id), value); } },
  };
  return { context, events, timers, real, run, original, browser, created, updates, tabs };
}

test('window.open and delayed location assignment are queued without opening or focusing a native window', () => {
  const f = fixture();
  f.run('install');
  vm.runInContext("const child = window.open(); child.location.href = '/web/geek/chat'; child.focus();", f.context);
  assert.deepEqual(JSON.parse(JSON.stringify(f.run('drain'))), { opens: [
    { id: 1, url: 'about:blank' }, { id: 1, url: 'https://www.zhipin.com/web/geek/chat' }] });
  assert.deepEqual(f.real, []);
  f.run('restore');
  assert.equal(f.context.open, f.original);
  assert.equal(f.events.size, 0);
  assert.equal(f.timers.size, 0);
});

test('navigation translates a captured URL to an inactive tab with a verified opener', async () => {
  const f = fixture();
  const navigation = await backgroundNavigation(f.browser, 1, 7);
  vm.runInContext("window.open('/web/geek/chat?fixture=1').focus()", f.context);
  await navigation.flush();
  assert.deepEqual(f.created, [{ url: 'about:blank', active: false, windowId: 7, openerTabId: 1 }]);
  assert.deepEqual(f.updates, [{ id: 2, url: 'https://www.zhipin.com/web/geek/chat?fixture=1' }]);
  assert.deepEqual(f.real, []);
  await navigation.close();
  assert.equal(f.context.open, f.original);
});

test('unsupported destinations and a moved source cannot create a tab', async () => {
  for (const scenario of ['destination', 'source']) {
    const f = fixture();
    const navigation = await backgroundNavigation(f.browser, 1, 7);
    vm.runInContext(`window.open('${scenario === 'destination' ? 'https://other.example/' : '/web/geek/chat'}')`, f.context);
    if (scenario === 'source') f.tabs.get(1).windowId = 8;
    await assert.rejects(navigation.flush(), /非预期|移出/);
    assert.deepEqual(f.created, []);
    await navigation.close();
  }
});

test('native blank-target job links are captured and the hook expires if the worker disappears', () => {
  const f = fixture();
  f.run('install');
  let prevented = false;
  f.events.get('click')({ isTrusted: false, target: { closest: () => ({
    target: '_blank', href: 'https://www.zhipin.com/job_detail/approved.html' }) },
    preventDefault() { prevented = true; }, stopImmediatePropagation() {} });
  assert.equal(prevented, true);
  assert.equal(f.run('drain').opens[0].url, 'https://www.zhipin.com/job_detail/approved.html');
  f.timers.get(1)();
  assert.equal(f.context.open, f.original);
  assert.equal(f.events.size, 0);
});
