// Runs in the page's MAIN world only during an approved navigation/identity
// check. Capture window.open so Chromium cannot activate its foreground child.
// No cookies, platform APIs, message text or files cross this bridge.
export function captureWindowOpen(command, key) {
  if (command === 'install') {
    const original = window.open;
    const queue = [];
    let next = 0;
    const wrapper = function (url = '') {
      const id = ++next;
      let href = 'about:blank', closed = false;
      const navigate = value => {
        href = value ? new URL(String(value), location.href).href : 'about:blank';
        queue.push({ id, url: href });
      };
      const targetLocation = { get href() { return href; }, set href(value) { navigate(value); },
        assign: navigate, replace: navigate, toString: () => href };
      const handle = { get closed() { return closed; }, focus() {}, blur() {},
        close() { closed = true; queue.push({ id, close: true }); },
        get location() { return targetLocation; }, set location(value) { navigate(value); } };
      navigate(url);
      return handle;
    };
    const click = event => {
      const link = event.target?.closest?.('a[href][target]');
      if (event.isTrusted || !link || !link.target || ['_self', '_parent', '_top'].includes(link.target)) return;
      const url = new URL(link.href, location.href);
      if (url.origin !== 'https://www.zhipin.com' ||
          !(url.pathname === '/web/geek/chat' || /^\/job_detail\/[A-Za-z0-9_-]{1,100}\.html$/.test(url.pathname))) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      wrapper(url.href);
    };
    const restore = () => {
      if (window.open === wrapper) window.open = original;
      document.removeEventListener('click', click, true);
      clearTimeout(state.timer);
      delete window[key];
    };
    const state = { queue, restore, timer: null };
    Object.defineProperty(window, key, { configurable: true, value: state });
    window.open = wrapper;
    document.addEventListener('click', click, true);
    // Restore even if the extension worker is stopped mid-operation.
    state.timer = setTimeout(restore, 60000);
    return { installed: window.open === wrapper };
  }
  const state = window[key];
  if (command === 'restore') { state?.restore(); return {}; }
  return { opens: state?.queue.splice(0) || [] };
}

export async function backgroundNavigation(browser, sourceId, windowId, opened = () => {}) {
  const key = '__bossAgentNavigation_' + crypto.randomUUID().replaceAll('-', '');
  const script = async command => {
    const result = await browser.scripting.executeScript({ target: { tabId: sourceId }, world: 'MAIN',
      func: captureWindowOpen, args: [command, key] });
    return result[0]?.result;
  };
  if (!(await script('install'))?.installed) throw new Error('后台页面导航准备失败。');
  let childId;
  const validUrl = value => {
    if (value === 'about:blank') return true;
    try {
      const url = new URL(value);
      return url.origin === 'https://www.zhipin.com' && !url.username && !url.password &&
        (url.pathname === '/web/geek/chat' || /^\/job_detail\/[A-Za-z0-9_-]{1,100}\.html$/.test(url.pathname));
    } catch { return false; }
  };
  return {
    flush: async () => {
      const requests = (await script('drain'))?.opens || [];
      for (const request of requests) {
        if (request.id !== 1 || request.close || !validUrl(request.url))
          throw new Error('BOSS 打开了非预期页面，后台投递已停止。');
        const source = await browser.tabs.get(sourceId);
        if (source.windowId !== windowId) throw new Error('后台导航来源已移出执行窗口。');
        if (childId === undefined) {
          const child = await browser.tabs.create({ url: 'about:blank', active: false, windowId, openerTabId: sourceId });
          childId = child.id;
        }
        const child = await browser.tabs.get(childId);
        if (child.windowId !== windowId || child.openerTabId !== sourceId)
          throw new Error('后台导航页面的来源已变化。');
        // Chrome's onCreated can precede openerTabId assignment for tabs.create.
        // Register the actual, verified child returned by tabs.get as well.
        opened(child);
        if (request.url !== 'about:blank') await browser.tabs.update(childId, { url: request.url });
      }
    },
    close: () => script('restore').catch(() => {}),
  };
}
