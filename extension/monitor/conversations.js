// Read-only: never uses editors, uploaders, job communication or send controls.
// Injected into an extension-owned inactive chat tab, never the user's chat tab.
export async function readConversations(targets, doc = document) {
  const visible = node => !!node?.getClientRects().length && !node.closest('[hidden], [aria-hidden="true"]');
  const text = node => (node?.innerText || node?.textContent || '').trim();
  const normalize = value => String(value || '').replace(/\s+/g, '').toLowerCase();
  const nodes = (root, selector) => [...root.querySelectorAll(selector)].filter(visible);
  if (nodes(doc, '.sign-form, .login-dialog, .login-register-dialog, .geetest_panel, .captcha-container').length)
    return { status: 'login_required', observations: [] };
  const observations = [];
  const observed = new Set();
  const inspect = () => {
    const roots = nodes(doc, '.chat-conversation');
    if (roots.length !== 1) return;
    const root = roots[0], top = root.querySelector('.top-info-content');
    const card = top?.querySelector('.chat-position-content');
    if (!card || !visible(card)) return;
    const exactText = (element, expected) => nodes(element, 'span, a, strong, div, h2, h3')
      .some(node => normalize(text(node)) === normalize(expected));
    const candidates = targets.filter(target => target.company && target.title &&
      exactText(card, target.title) && exactText(top, target.company));
    // Same company + same title can represent multiple jobs. Never guess.
    if (candidates.length !== 1 || observed.has(candidates[0].delivery_id)) return;
    const mine = nodes(root, '.message-item.item-myself, .message-item.myself, .message-mine, .chat-message.mine');
    const other = nodes(root, '.message-item.item-friend, .message-item.item-other, .message-item.other, .message-item:not(.item-myself):not(.myself)[data-sender="other"], .chat-message.other');
    const target = candidates[0];
    const anchors = mine.filter(row => target.greeting && normalize(text(row.querySelector('.text-content, .message-text'))) === normalize(target.greeting));
    const anchor = anchors.at(-1);
    // Only messages following this application's greeting count as replies.
    // DOM order avoids interpreting an older conversation as a new response.
    const last = anchor ? other.filter(row => anchor.compareDocumentPosition(row) & 4).at(-1) : null;
    const reply = last && text(last.querySelector('.text-content, .message-text'));
    const latest = mine.at(-1);
    const read = !!anchor && !!latest && nodes(latest, '.message-status, .msg-status, .read-status, .send-status, .message-read, .message-read-status, .status-read, [data-send-status]').some(node => text(node) === '已读');
    observations.push({ delivery_id: target.delivery_id, company: target.company, title: target.title, read, reply: (reply || '').slice(0, 3000),
      message_id: String(last?.getAttribute('data-message-id') || last?.getAttribute('data-msg-id') || last?.id || '').slice(0, 200) });
    observed.add(candidates[0].delivery_id);
  };
  inspect();
  const contacts = nodes(doc, '.user-list .user-item, .chat-user-list .user-item, .user-list li, .chat-list .chat-item');
  const matched = contacts.filter(node => targets.some(target => target.company && normalize(text(node)).includes(normalize(target.company))));
  for (const contact of matched.slice(0, 30)) {
    if (!contact.isConnected || !visible(contact)) continue;
    contact.click();
    await new Promise(resolve => setTimeout(resolve, 650));
    inspect();
  }
  return { status: rootsExist() ? 'ok' : 'unavailable', observations };
  function rootsExist() { return nodes(doc, '.chat-conversation, .user-list, .chat-user-list, .chat-list').length > 0; }
}
