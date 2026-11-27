// Self-contained: executed only by an explicit identity-check action in the isolated world.
export function identityPage(command, input = {}, doc = document, href = null) {
  const key = '__BOSS_AGENT_CHAT_IDENTITY_V1__';
  const origin = 'https://www.zhipin.com';
  const history = '.message-list, .message-item, .chat-message, .chat-record, .im-list, .history-list';
  const currentHref = () => href || doc.defaultView?.location?.href || globalThis.location?.href || '';
  const canonical = value => typeof value === 'string' && /^https:\/\/www\.zhipin\.com\/job_detail\/[A-Za-z0-9_-]{1,100}\.html$/.test(value) ? value : '';
  const visible = node => {
    if (!node?.isConnected || node.ownerDocument !== doc || !node.getClientRects().length || node.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
    const style = getComputedStyle(node);
    return style.visibility !== 'hidden' && style.visibility !== 'collapse' && style.opacity !== '0';
  };
  const all = (root, selector) => [...root.querySelectorAll(selector)].filter(visible);
  const unique = values => values.length === 1 ? values[0] : null;
  const raw = node => node?.innerText ?? node?.textContent ?? '';
  const fail = (code, error) => ({ ok: false, code, error });
  const source = () => {
    const root = unique(all(doc, '.chat-conversation').filter(node => !node.closest(history)));
    const top = root && unique(all(root, '.top-info-content').filter(node => !node.closest(history)));
    const card = top && unique(all(top, '.chat-position-content').filter(node => node.parentElement === top));
    const candidates = card ? all(card, '.right-content, .right-content span, a, a span, button, button span, [role="button"], [role="button"] span')
      .filter(node => raw(node).trim() === '查看职位' && !node.closest(history) &&
        !node.closest('[disabled], [aria-disabled="true"], .disabled, .is-disabled')) : [];
    // Click the innermost fixed label so handlers on either the label or its
    // parent receive the event. Separate sibling controls must stay ambiguous.
    const controls = candidates.filter(node => !candidates.some(other => other !== node && node.contains(other)));
    const control = unique(controls);
    return root && top && card && control && card.contains(control) ? { root, top, card, control } : null;
  };
  const pageAllowed = () => {
    try {
      const page = new URL(currentHref());
      return page.origin === origin && !page.username && !page.password && !/^\/job_detail\//.test(page.pathname) &&
        !all(doc, '.geetest_panel, .geetest_holder, .captcha-container, iframe[src*="captcha"], .sign-form, .login-dialog, .login-register-dialog').length;
    } catch { return false; }
  };
  const links = top => [...new Set(all(top, 'a[href]').map(node => {
    try { const url = new URL(node.getAttribute('href'), origin); return canonical(url.origin + url.pathname); }
    catch { return ''; }
  }).filter(Boolean))];

  if (command === 'clear') {
    globalThis[key]?.clear();
    delete globalThis[key];
    return { ok: true };
  }
  if (command === 'complete') {
    if (!canonical(input.job_url)) return fail('invalid_job_url', '核验结果不是有效的 BOSS 岗位链接。');
    return globalThis[key]?.complete(input, doc, currentHref()) || fail('missing_challenge', '没有待完成的聊天身份核验，请重新核验。');
  }
  if (command !== 'begin') return fail('invalid_command', '未知的聊天身份核验操作。');
  globalThis[key]?.clear();
  delete globalThis[key];
  if (!pageAllowed()) return fail('invalid_page', '请在已登录的 BOSS 聊天页核验当前会话。');
  const found = source();
  if (!found) return fail('missing_view_job', '当前聊天没有唯一的顶部“查看职位”入口。');
  const Observer = doc.defaultView?.MutationObserver || globalThis.MutationObserver;
  if (!Observer || !globalThis.crypto?.getRandomValues) return fail('unsupported_page', '当前页面无法安全跟踪聊天身份变化。');
  const { root, top, card, control } = found;
  const signature = raw(top);
  const originalHref = currentHref();
  const expires = Date.now() + 5 * 60 * 1000;
  const expires_at = new Date(expires).toISOString();
  const challenge = [...crypto.getRandomValues(new Uint8Array(16))].map(value => value.toString(16).padStart(2, '0')).join('');
  let active = true, bound = '', observer;
  const invalidate = () => {
    active = false;
    observer?.disconnect();
    for (const type of ['click', 'keydown']) doc.removeEventListener(type, interact, true);
    doc.defaultView?.removeEventListener('pagehide', invalidate, true);
  };
  const interact = event => { if (event.isTrusted) invalidate(); };
  const changedIdentity = records => records.some(record => {
    const presenceImage = record.target?.matches?.('img.chat-online-stats') &&
      record.target.closest('.user-info-wrap') && !card.contains(record.target);
    return !(record.type === 'attributes' && presenceImage && ['src', 'srcset'].includes(record.attributeName));
  });
  const unchanged = (currentDoc, page) => {
    if (observer && changedIdentity(observer.takeRecords())) invalidate();
    if (!active || currentDoc !== doc || page !== originalHref || Date.now() >= expires || !pageAllowed()) {
      invalidate(); return false;
    }
    const now = source();
    if (!now || now.root !== root || now.top !== top || now.card !== card || now.control !== control || raw(top) !== signature) {
      invalidate(); return false;
    }
    return true;
  };
  const conflict = currentRoot => bound && currentRoot === root && visible(top) && links(top).some(url => url !== bound);
  const bridge = {
    clear: invalidate,
    complete: (result, currentDoc, page) => {
      if (result.challenge !== challenge) return fail('wrong_challenge', '聊天身份核验已更换，请重新核验。');
      if (bound && result.job_url !== bound) return fail('already_completed', '已完成的聊天身份不能被另一个岗位覆盖。');
      if (!unchanged(currentDoc, page)) return fail('source_changed', '原聊天已变化或核验已过期，请重新核验。');
      if (links(top).some(url => url !== result.job_url)) {
        invalidate(); return fail('job_conflict', '聊天岗位链接与核验结果不一致，请重新核验。');
      }
      bound = result.job_url;
      return { ok: true, job_url: bound, expires_at };
    },
    validate: (currentDoc, currentRoot, page = currentHref()) => {
      // Keep this explicit even after mutation invalidation: a conflicting visible
      // link must not be hidden by the formerly verified no-href card.
      if (currentDoc === doc && conflict(currentRoot)) {
        invalidate(); throw new Error('聊天岗位链接与已核验身份不一致，请重新核验。');
      }
      if (currentRoot !== root || !unchanged(currentDoc, page)) return '';
      return bound;
    }
  };
  observer = new Observer(records => { if (changedIdentity(records)) invalidate(); });
  observer.observe(top, { subtree: true, childList: true, attributes: true, characterData: true });
  for (const type of ['click', 'keydown']) doc.addEventListener(type, interact, true);
  doc.defaultView?.addEventListener('pagehide', invalidate, true);
  globalThis[key] = bridge;
  try { control.click(); }
  catch { invalidate(); return fail('view_job_failed', '无法打开当前聊天的岗位详情，请重新核验。'); }
  return { ok: true, challenge, expires_at };
}
