// A separate unfocused window keeps site-created foreground tabs away from the
// workbench. Chromium can restore a minimized window on navigation; we never
// request focus. Session storage avoids reusing IDs after a browser restart.
export async function executionWindow(browser) {
  const key = 'managedExecutionWindow';
  const saved = (await browser.storage.session.get(key))[key];
  let window = Number.isInteger(saved?.windowId)
    ? await browser.windows.get(saved.windowId).catch(() => null) : null;
  if (window?.focused)
    throw new Error('后台执行窗口正在使用中，请将它最小化后再投递。');
  let owned = new Set(window ? saved.tabIds : []);
  let initialTabId = window ? saved.idleTabId : undefined;
  if (!window) {
    window = await browser.windows.create({ url: 'about:blank', type: 'normal', state: 'minimized', focused: false });
    if (!Number.isInteger(window?.id)) throw new Error('无法创建后台执行窗口。');
    owned = new Set((await browser.tabs.query({ windowId: window.id })).map(tab => tab.id));
    initialTabId = owned.values().next().value;
  }
  const persist = idleTabId => browser.storage.session.set({ [key]: { windowId: window.id, tabIds: [...owned],
    ...(Number.isInteger(idleTabId) ? { idleTabId } : {}) } });
  const observe = tab => {
    if (tab.windowId === window.id && owned.has(tab.openerTabId)) owned.add(tab.id);
  };
  browser.tabs.onCreated.addListener(observe);
  try { await persist(); }
  catch (error) { browser.tabs.onCreated.removeListener(observe); throw error; }
  return {
    id: window.id,
    initialTabId,
    owns: id => owned.has(id),
    track: id => owned.add(id),
    // Only retire our own inactive pages after a completed delivery. Keep the
    // final chat for diagnosis; failed/unknown sends retain their evidence.
    finish: async keep => {
      browser.tabs.onCreated.removeListener(observe);
      if (Number.isInteger(keep)) {
        for (const id of owned) {
          if (id === keep) continue;
          const tab = await browser.tabs.get(id).catch(() => null);
          // An earlier unknown send may still need its original chat inspected.
          if (tab?.url?.startsWith('https://www.zhipin.com/web/geek/chat') && id !== saved?.idleTabId) continue;
          if (tab?.windowId === window.id) await browser.tabs.remove(id).catch(() => {});
          owned.delete(id);
        }
      }
      await persist(keep);
    },
  };
}
