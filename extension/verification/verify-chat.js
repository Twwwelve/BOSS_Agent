const ORIGIN = 'https://www.zhipin.com';
const CHAT_PATH = '/web/geek/chat';
const WAIT_MS = 250;
const MAX_WAITS = 32;

function bossUrl(value) {
  if (typeof value !== 'string' || value.length > 2000 || value !== value.trim() || /^https:\/\/[^/]*@/i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.origin === ORIGIN && !url.username && !url.password ? url : null;
  } catch { return null; }
}

function canonicalJob(value) {
  const url = bossUrl(value);
  return url && /^\/job_detail\/[A-Za-z0-9_-]{1,100}\.html$/.test(url.pathname) ? ORIGIN + url.pathname : '';
}

// Called only by the worker's explicit, permission-checked "verify current chat" action.
// This opens the page's read-only job link; it never claims a delivery or sends content.
export async function verifyChat(io) {
  const codedError = (code, message) => Object.assign(new Error(message), { code });
  const codes = new Set(['detail_timeout', 'detail_load_timeout', 'source_not_chat', 'source_changed',
    'ambiguous_tabs', 'initial_url_invalid', 'detail_changed', 'other_tab', 'expired', 'begin_failed',
    'detail_rejected', 'binding_failed', 'chat_rejected', 'unexpected_error']);
  const progress = async stage => { await io.progress?.({ stage }); };
  const children = new Map();
  let sourceId, sourceUrl, failure, off, offUpdated, expiresAt;
  const assertChildren = () => {
    if (failure) throw failure;
    if (children.size > 1) throw codedError('ambiguous_tabs', '查看职位打开了多个标签页，无法唯一核验。');
  };
  const assertSource = async () => {
    assertChildren();
    const source = await io.getTab(sourceId);
    if (source?.id !== sourceId || bossUrl(source.url)?.href !== sourceUrl.href ||
        (source.pendingUrl && bossUrl(source.pendingUrl)?.href !== sourceUrl.href))
      throw codedError('source_changed', '原聊天标签页已跳转，请回到原聊天重新核验。');
    assertChildren();
  };
  const assertExpiry = () => {
    if (!(expiresAt > Date.now())) throw codedError('expired', '本次聊天岗位核验已过期，请重新核验。');
  };
  const blank = value => value === undefined || value === null || value === '' || value === 'about:blank';
  const observeUrl = (child, value, committed = false) => {
    if (blank(value)) {
      if (value === 'about:blank' && child.committed)
        throw codedError('detail_changed', '岗位详情发生跳转，核验已停止。');
      return;
    }
    const url = canonicalJob(value);
    if (!url) throw codedError(child.job_url ? 'detail_changed' : 'initial_url_invalid',
      child.job_url ? '岗位详情链接与初始岗位不一致。' : '新标签页初始地址不是可核验的 BOSS 岗位链接。');
    if (child.job_url && child.job_url !== url)
      throw codedError('detail_changed', '岗位详情链接与初始岗位不一致。');
    child.job_url = url;
    if (committed) child.committed = true;
  };
  const observeTab = (child, tab) => {
    if (tab?.id !== child.id) throw codedError('detail_changed', '岗位详情发生跳转，核验已停止。');
    // A URL can be absent in onCreated. Only this opener-linked tab may supply it later.
    // Inspect committed and pending URLs independently so a redirect cannot hide either.
    observeUrl(child, tab.url, true);
    observeUrl(child, tab.pendingUrl);
  };
  const assertContext = async child => {
    assertExpiry();
    await assertSource();
    const tab = await io.getTab(child.id);
    observeTab(child, tab);
    if (tab?.id !== child.id || canonicalJob(tab.url) !== child.job_url ||
        (tab.pendingUrl && canonicalJob(tab.pendingUrl) !== child.job_url) || tab.status !== 'complete')
      throw codedError('detail_changed', '岗位详情标签页发生跳转或变化，请重新核验。');
    if (Number.isInteger(io.backgroundWindowId)) {
      const source = await io.getTab(sourceId);
      if (source.windowId !== io.backgroundWindowId || tab.windowId !== io.backgroundWindowId)
        throw codedError('other_tab', '后台核验页面已移出执行窗口。');
    } else {
      const current = await io.currentTab();
      if (![sourceId, child.id].includes(current?.id)) throw codedError('other_tab', '已切换到其他标签页，聊天岗位核验已停止。');
    }
    assertChildren();
    assertExpiry();
  };
  try {
    await progress('source');
    const initialSource = await io.currentTab();
    sourceUrl = bossUrl(initialSource?.url);
    if (!Number.isInteger(initialSource?.id) || initialSource.id < 0 || sourceUrl?.pathname !== CHAT_PATH)
      throw codedError('source_not_chat', '请在 BOSS 原聊天标签页核验岗位。');
    sourceId = initialSource.id;
    await progress('begin');
    off = io.watchCreated(tab => {
      if (tab?.openerTabId !== sourceId) return;
      if (!Number.isInteger(tab.id) || tab.id < 0 || tab.id === sourceId) {
        failure ||= codedError('ambiguous_tabs', '未获得唯一的岗位详情新标签页。');
        return;
      }
      const child = children.get(tab.id) || { id: tab.id, job_url: '', committed: false };
      children.set(tab.id, child);
      try { observeTab(child, tab); } catch (error) { failure ||= error; }
    });
    offUpdated = io.watchUpdated?.((id, change, tab) => {
      const child = children.get(id);
      if (!child || failure) return;
      try {
        if (Object.hasOwn(change || {}, 'url')) observeUrl(child, change.url, true);
        if (tab) observeTab(child, tab);
      } catch (error) { failure ||= error; }
    });
    const begin = await io.page(sourceId, 'begin', {});
    expiresAt = typeof begin?.expires_at === 'number' ? begin.expires_at : Date.parse(begin?.expires_at);
    if (!begin?.ok || typeof begin.challenge !== 'string' || !begin.challenge.trim() || begin.challenge.length > 200)
      throw codedError('begin_failed', begin?.error || '未能开始聊天岗位核验。');
    assertExpiry();
    await progress('wait_detail');
    const deadline = Math.min(Date.now() + MAX_WAITS * WAIT_MS, expiresAt);
    let child;
    for (let waits = 0; ; waits++) {
      await assertSource();
      assertExpiry();
      child = children.values().next().value;
      if (child) {
        const tab = await io.getTab(child.id);
        observeTab(child, tab);
        assertChildren();
        const currentUrl = canonicalJob(tab.url);
        if (child.job_url && tab.status === 'complete' && currentUrl) {
          if (currentUrl !== child.job_url) throw codedError('detail_changed', '岗位详情链接与初始岗位不一致。');
          break;
        }
      }
      if (waits >= MAX_WAITS || Date.now() >= deadline)
        throw codedError(child?.job_url ? 'detail_load_timeout' : 'detail_timeout', child?.job_url
          ? '岗位详情未加载完成，核验超时。' : '未找到由原聊天打开的岗位新标签页，核验超时。');
      await io.wait(Math.min(WAIT_MS, Math.max(1, deadline - Date.now())));
    }
    await progress('detail');
    await assertContext(child);
    const detail = await io.probe(child.id);
    if (detail?.job_url !== child.job_url || canonicalJob(detail.page_url) !== child.job_url ||
        !Array.isArray(detail.notes) || detail.notes.length)
      throw codedError('detail_rejected', '岗位详情未通过核验，请检查详情页登录状态和岗位信息。');
    await progress('bind');
    await assertContext(child);
    const binding = await io.page(sourceId, 'complete', { challenge: begin.challenge, job_url: child.job_url });
    if (!binding?.ok) throw codedError('binding_failed', binding?.error || '原聊天岗位核验失败，请重新核验。');
    await progress('chat');
    await assertContext(child);
    const probe = await io.probe(sourceId);
    if (probe?.job_url !== child.job_url || bossUrl(probe.page_url)?.pathname !== CHAT_PATH)
      throw codedError('chat_rejected', '原聊天岗位与核验结果不一致，请重新核验。');
    // Keep listening through the final probe and recheck before exposing the binding.
    await progress('complete');
    await assertContext(child);
    return { probe: { ...probe, page_url: ORIGIN + CHAT_PATH, job_url: child.job_url }, sourceId, childId: child.id, job_url: child.job_url };
  } catch (error) {
    if (sourceId !== undefined) {
      try { await io.page(sourceId, 'clear', {}); } catch { /* Closed or navigated source cannot retain its old document binding. */ }
    }
    if (error instanceof Error && codes.has(error.code)) throw error;
    throw codedError('unexpected_error', error?.message || '聊天岗位核验失败，请重试。');
  } finally {
    if (typeof off === 'function') off();
    if (typeof offUpdated === 'function') offUpdated();
  }
}
