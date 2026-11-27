// Self-contained: Chrome serializes this function into the tab's isolated world.
export async function liveBossPage(command, input = {}, doc = document, href = null, options = {}) {
  const readUrl = () => new URL(href || location.href);
  const origin = 'https://www.zhipin.com';
  const canonical = value => {
    try {
      const url = new URL(value, origin);
      return url.origin === origin && !url.username && !url.password && /^\/job_detail\/[\w-]+\.html$/.test(url.pathname)
        ? origin + url.pathname : '';
    } catch { return ''; }
  };
  const visible = node => {
    if (!node?.getClientRects().length || node.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
    const style = getComputedStyle(node);
    return style.visibility !== 'hidden' && style.visibility !== 'collapse' && style.opacity !== '0';
  };
  const all = (root, selector) => [...(root?.querySelectorAll(selector) || [])].filter(visible);
  const unique = values => values.length === 1 ? values[0] : null;
  const distinct = values => [...new Set(values)];
  const raw = node => node?.innerText ?? node?.textContent ?? '';
  const enabled = node => !!node && !node.closest('[disabled], [aria-disabled="true"], .disabled, .is-disabled');
  const chatSelector = '.chat-conversation, .chat-box, .conversation-box, .chat-container, .dialog-chat';
  const cardSelector = '.chat-job-card, .conversation-job-card, .chat-job-info, .chat-header .job-card, .chat-header .job-info, .conversation-header .job-card, .conversation-header .job-info, .top-info-content > .chat-position-content';
  const controlSelector = 'button, a, [role="button"], .btn-startchat, .btn-start-chat, .submit-button, .btn-send';
  const detailSelector = '.job-detail-box, .job-detail-container, .job-detail, .job-banner, .job-primary';
  const textInput = '#chat-input[contenteditable="true"], #chat-input textarea, textarea#chat-input, .chat-input[contenteditable="true"], .chat-input [contenteditable="true"], .chat-input textarea, .message-input textarea';
  const toolSelector = '.chat-tool, .chat-tools, .chat-controls, .message-controls, .chat-footer, .chat-action, .conversation-footer, .chat-input, .message-input, .image-upload';
  const ownSelector = '.message-item.item-myself, .message-item.myself, .message-mine, .chat-message.mine';
  const ackSelector = '.message-status, .msg-status, .read-status, .send-status, .message-read, .message-read-status, .status-read, .status-unread, [data-send-status]';
  const statusMap = new Map([['已读', 'read'], ['未读', 'unread'], ['送达', 'sent'], ['已送达', 'sent'], ['发送成功', 'sent']]);
  const jobClosed = () => {
    if (!canonical(readUrl().href)) return false;
    const ended = /^(?:(?:该|此|当前)?\s*(?:职位|岗位)\s*(?:已经|已|暂时)?\s*(?:关闭|下架|下线|停止招聘|停止招募|暂停招聘|不再招聘|不存在|失效)|招聘已结束|已停止招聘|该职位暂不可投递)[。！!]?$/;
    const notices = '.job-banner, .job-primary, .job-detail-info, .job-detail-header, .job-status, .job-closed, .job-expired, .job-offline, .job-invalid, .job-not-exist, .error-page, .page-error, .empty-page, .page-empty, .job-detail-box, [role="alert"]';
    const candidates = new Set([...all(doc, notices), ...all(doc, 'h1, h2, h3, p, span, button, [role="alert"]')]);
    return [...candidates].some(node => !node.closest('.job-description, .job-desc, .job-sec-text, .recommend-list, .recommend-job-list, .similar-job-list, .job-card-box, .job-card-wrap') && ended.test(raw(node).trim()));
  };
  const problem = () => {
    const page = readUrl();
    if (page.origin !== origin || page.username || page.password) return '请保持原 BOSS 直聘标签页打开。';
    if (all(doc, '.geetest_panel, .geetest_holder, .captcha-container, iframe[src*="captcha"], .sign-form, .login-dialog, .login-register-dialog').length)
      return 'BOSS 页面需要登录或安全验证。请手动处理。';
    if (jobClosed()) return 'BOSS 页面提示职位已关闭。';
    if (all(doc, '.dialog, .dialog-wrap, .toast, .message-box, [role="alert"], [role="dialog"]')
      .some(node => /沟通.{0,8}(上限|频繁)|发送.{0,8}(上限|频繁|受限)|今日.{0,12}上限|操作过于频繁|账号异常|安全验证|请先登录|请重新登录|请先发送简历/.test(raw(node))))
      return 'BOSS 页面提示登录、验证、限制或简历要求。请手动检查。';
    return '';
  };
  const jobLinks = (root, selector) => all(root, selector).map(node => canonical(node.getAttribute('href'))).filter(Boolean);
  const currentCards = root => all(root, cardSelector).filter(card =>
    !card.closest('.message-list, .message-item, .chat-message, .chat-record, .im-list, .history-list'));
  const fileControl = root => unique([...(root?.querySelectorAll('input[type="file"][accept]') || [])].filter(node => {
    const accept = node.getAttribute('accept').split(',').map(value => value.trim().toLowerCase());
    const label = node.id && all(root, 'label[for]').find(item => item.htmlFor === node.id || item.getAttribute('for') === node.id);
    const scope = node.closest(toolSelector + ', .btn-sendimg[aria-label="发送图片"]');
    // The browser can hide a dedicated file input behind its visible toolbar/label.
    return enabled(node) && !(node.multiple || node.hasAttribute('multiple')) &&
      accept.length && accept.every(value => /^image\/(?:\*|png|jpeg|jpg|webp|gif)$|^\.(?:png|jpe?g|webp|gif)$/.test(value)) &&
      (!!scope && scope !== root && root.contains(scope) && visible(scope) || !!label) &&
      !/简历|附件|文件|resume|attachment/i.test([node.id, node.getAttribute('name'), node.getAttribute('aria-label'), node.title, raw(label)].join(' '));
  }));
  const sendControl = root => unique(all(root, controlSelector).filter(node => {
    const scope = node.closest(toolSelector + ', .editor-container, .chat-editor, .send-area, .submit-button, .btn-send');
    return raw(node).trim() === '发送' && scope && root.contains(scope) && visible(scope);
  }));
  const inspect = () => {
    const error = problem();
    if (error) return { error };
    const editors = all(doc, textInput);
    const chats = all(doc, chatSelector);
    if (chats.length) {
      // Never fall back to the detail behind an open chat, even if the chat lacks a job card.
      if (editors.length > 1) return { error: '当前页面显示多个聊天输入，无法确认会话。' };
      const roots = editors.length === 1 ? chats.filter(node => node.contains(editors[0])) : chats;
      let candidates;
      try {
        candidates = roots.map(root => {
          const cards = currentCards(root);
          const urls = distinct(cards.flatMap(card => [card.matches('a[href]') && canonical(card.getAttribute('href')), ...jobLinks(card, 'a[href]')]).filter(Boolean));
          const verified = globalThis.__BOSS_AGENT_CHAT_IDENTITY_V1__?.validate(doc, root, readUrl().href) || '';
          if (verified && urls.some(url => url !== verified)) throw new Error('聊天岗位链接与已核验身份不一致，请重新核验。');
          if (!urls.length && verified) urls.push(verified);
          return { root, urls, cards };
        });
      } catch { return { error: '聊天岗位链接与已核验身份不一致，请重新核验。' }; }
      const valid = candidates.filter(({ urls }) => urls.length > 0);
      if (valid.some(({ urls }) => urls.length !== 1) || distinct(valid.flatMap(({ urls }) => urls)).length !== 1)
        return { error: '当前聊天没有唯一的可见岗位链接。' };
      const selected = unique(valid.filter(({ root }) => !valid.some(other => other.root !== root && root.contains(other.root))));
      if (!selected) return { error: '当前页面显示多个聊天会话，无法确认目标。' };
      const { root, urls, cards } = selected;
      return { root, cards, job_url: urls[0], editor: editors[0], send: sendControl(root), file: fileControl(root) };
    }
    const detail = canonical(readUrl().href);
    const panels = all(doc, detail ? detailSelector : '.job-detail-box, .job-detail-container, .job-detail');
    const panelLinks = distinct(panels.flatMap(panel => jobLinks(panel, 'a.job-name[href], a.more-job-btn[href], .job-detail-header a[href]')));
    if (panelLinks.length > 1 || detail && panelLinks.some(url => url !== detail)) return { error: '岗位详情正在切换，无法确认目标。' };
    const job_url = detail || panelLinks[0];
    if (!job_url || !panels.length) return { error: '请打开已确认岗位的详情页，或带有该岗位链接的聊天。' };
    const opener = unique(distinct(panels.flatMap(panel => all(panel, controlSelector))).filter(node =>
      ['立即沟通', '继续沟通'].includes(raw(node).trim()) && enabled(node) &&
      !node.closest('.job-card, .job-card-box, .job-card-wrapper, .recommend-list') &&
      (!node.getAttribute('target') || node.getAttribute('target') === '_self' ||
        input.allow_linked_tab === true && node.getAttribute('target') === '_blank') &&
      !node.getAttribute('download')));
    return { job_url, opener };
  };
  const context = inspect();
  if (command === 'availability') {
    if (canonical(readUrl().href) !== input.job_url || context.error && !context.error.includes('职位已关闭'))
      return { status: 'unknown' };
    if (context.error?.includes('职位已关闭')) return { status: 'closed' };
    return { status: context.job_url === input.job_url && context.opener ? 'open' : 'unknown' };
  }
  const structuralControls = () => {
    const chats = all(doc, chatSelector);
    const root = unique(chats.filter(node => !chats.some(other => node !== other && node.contains(other))));
    const cards = root ? currentCards(root) : [];
    const views = cards.length === 1 ? distinct(all(cards[0], 'a, button, [role="button"], .right-content')
      .filter(node => enabled(node) && ['查看职位', '查看岗位'].includes(raw(node).trim()))
      .map(node => node.closest('.right-content') || node)) : [];
    return { chat_found: chats.length > 0, job_card_found: cards.length === 1,
      editor_found: !!(root && unique(all(root, textInput))), image_input_found: !!(root && fileControl(root)),
      send_button_found: !!(root && sendControl(root)), view_job_available: views.length === 1 };
  };
  const diagnosticStructure = () => {
    const nodes = [], seen = new Set();
    const controlLabels = new Set(['查看职位', '查看岗位', '发送', '立即沟通', '继续沟通']);
    const statusLabels = new Set(['送达', '已送达', '已读', '未读', '发送成功', '发送中', '上传中', '发送失败']);
    const classes = node => String(node?.getAttribute?.('class') || '').slice(0, 300);
    const add = (node, kind, label = '', job_url = '') => {
      if (!node || seen.has(node) || nodes.length >= 60) return;
      const tag = String(node.tagName || '').toLowerCase();
      if (!/^[a-z][a-z0-9:-]{0,29}$/.test(tag)) return;
      const parent_classes = [];
      for (let parent = node.parentElement, depth = 0; parent && depth < 4; parent = parent.parentElement, depth++)
        parent_classes.push(classes(parent));
      seen.add(node);
      nodes.push({ kind, tag, class_name: classes(node), parent_classes, label, job_url,
        input_type: String(node.getAttribute('type') || '').replace(/[^a-zA-Z-]/g, '').slice(0, 30),
        accept: kind === 'file' ? String(node.getAttribute('accept') || '').slice(0, 120) : '',
        editable: node.getAttribute('contenteditable') === 'true' });
    };
    // Only explicit inspection returns this structure; never values, message text,
    // recruiter names, images, arbitrary links, IDs or framework internals.
    for (const node of all(doc, 'a, button, [role="button"], div, span')) {
      const label = raw(node).trim();
      if (!controlLabels.has(label)) continue;
      const job = ['查看职位', '查看岗位'].includes(label);
      add(node, job ? 'job_link' : 'control', label, job ? canonical(node.getAttribute('href')) : '');
    }
    // Record only a frame boundary, never its URL or inner document contents.
    for (const node of all(doc, 'iframe')) add(node, 'container');
    for (const node of all(doc, 'textarea, [contenteditable="true"]')) add(node, 'editor');
    // Dedicated file inputs are often hidden behind a visible upload toolbar.
    for (const node of doc.querySelectorAll('input[type="file"]'))
      if (visible(node) || visible(node.parentElement)) add(node, 'file');
    for (const node of all(doc, 'span, i, div, small')) {
      if (node.children.length) continue;
      const label = raw(node).trim();
      if (statusLabels.has(label)) add(node, 'status', label);
    }
    for (const node of all(doc, '[class]'))
      if (/(?:chat|conversation|dialog|editor|input|toolbar|tool-bar|footer)/i.test(classes(node))) add(node, 'container');
    return { version: 1, nodes };
  };
  if (command === 'probe') {
    const page = readUrl();
    return { page_url: page.origin === origin ? origin + page.pathname : '', job_url: context.job_url || '',
      can_open: !!context.opener, can_text: !!(context.root && enabled(context.editor) && context.send),
      ...(input.allow_linked_tab === true ? { can_continue: !!context.opener && raw(context.opener).trim() === '继续沟通' } : {}),
      can_image: !!context.file, can_ack: all(context.root, ownSelector).some(row =>
        all(row, ackSelector).some(node => statusMap.has(raw(node).trim()))),
      notes: context.error ? [context.error] : [],
      ...(input.diagnostics === true && !problem() ? { diagnostics: diagnosticStructure(), controls: structuralControls() } : {}) };
  }
  const mismatch = '当前页面岗位链接与已确认岗位不一致。';
  if (context.error || !input.job_url || context.job_url !== input.job_url)
    return { outcome: 'failed', error: context.error || mismatch, stop: true };
  if (command === 'open' || command === 'open-existing') {
    if (context.root) return { opened: true };
    if (!context.opener) return { error: '未识别到唯一的“立即沟通”或“继续沟通”按钮。' };
    if (command === 'open-existing' && raw(context.opener).trim() !== '继续沟通')
      return { error: '岗位没有显示“继续沟通”，请检查这笔投递对应的原会话。' };
    const entry = raw(context.opener).trim() === '立即沟通' ? 'initial' : 'existing';
    context.opener.click();
    return { opened: true, entry };
  }
  if (command !== 'send' || !context.root) return { outcome: 'failed', error: '当前聊天尚未验证目标岗位。', stop: true };

  const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', value)),
    byte => byte.toString(16).padStart(2, '0')).join('');
  const bytes = value => new TextEncoder().encode(value);
  const maxImageBytes = 20 * 1024 * 1024;
  const decodeImage = base64 => {
    if (base64.length > Math.ceil(maxImageBytes / 3) * 4) throw new Error('Image exceeds approved file limit.');
    const binary = atob(base64);
    if (binary.length > maxImageBytes) throw new Error('Image exceeds approved file limit.');
    const data = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) data[index] = binary.charCodeAt(index);
    return data;
  };
  const bossImageUrl = source => {
    try {
      const url = new URL(source);
      return !url.username && !url.password && !url.hash &&
        [origin, 'https://img.bosszhipin.com', 'https://imgaz.bosszhipin.com'].includes(url.origin) && /\.(?:jpe?g|png|gif|webp)$/i.test(url.pathname);
    } catch { return false; }
  };
  const imageBytes = async (source, remote) => {
    const data = /^data:image\/(?:png|jpeg|gif|webp);base64,([A-Za-z0-9+/=]+)$/i.exec(source);
    if (data) return decodeImage(data[1]);
    if (remote ? !bossImageUrl(source) : !source.startsWith('blob:' + origin + '/')) return null;
    const response = await fetch(source, { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(remote ? 2500 : 1200) });
    if (!response.ok || !/^image\/(?:png|jpe?g|gif|webp)(?:;|$)/i.test(response.headers.get('content-type') || '') || !response.body)
      return null;
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > maxImageBytes) {
          await reader.cancel();
          return null;
        }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    if (!length) return null;
    const result = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
    return result;
  };
  const sample = root => all(root, ownSelector).map(row => {
    const body = unique(all(row, '.text-content')) || unique(all(row, '.message-content, .msg-content, .text'));
    const images = all(row, '.message-content img, .msg-content img, .image-content img, .message-image img, .message-img img')
      .filter(node => !node.closest('.avatar, .emoji, .emoticon, .message-avatar'));
    const source = node => node.currentSrc || node.getAttribute('src') || '';
    const media = unique(distinct(images.map(source).filter(value => /^(?:https:\/\/|blob:|data:image\/)/i.test(value))));
    const mediaNode = media ? unique(images.filter(node => source(node) === media)) : null;
    const mediaLoaded = !!mediaNode && (mediaNode.complete === undefined || mediaNode.complete && mediaNode.naturalWidth > 0);
    const text = body && !media ? raw(body) : '';
    const timestamp = row.getAttribute('data-message-time') || unique(all(row, 'time[datetime]'))?.getAttribute('datetime') || '';
    const sentAt = /^\d{10}$/.test(timestamp) ? Number(timestamp) * 1000 :
      /^\d{13}$/.test(timestamp) ? Number(timestamp) :
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(timestamp) ? Date.parse(timestamp) : NaN;
    const platformId = row.getAttribute('data-message-id') || row.getAttribute('data-msg-id') ||
      (/^(?:msg|message)[-_]/.test(row.id) ? row.id : '');
    const id = platformId ? 'id:' + platformId : Number.isFinite(sentAt) && (text || media) ? JSON.stringify(['signature', timestamp, text, media]) : '';
    const statusLabels = all(row, ackSelector).map(node => raw(node).trim());
    const acks = distinct(statusLabels.map(label => statusMap.get(label)).filter(Boolean));
    const status = row.getAttribute('data-status') || '';
    const hasMarker = selector => row.matches(selector) || all(row, selector).length > 0;
    const pending = /^(?:pending|sending|loading|uploading)$/i.test(status) ||
      hasMarker('.sending, .pending, .is-loading, .loading, .uploading') ||
      statusLabels.some(label => /^(?:发送中|上传中|待发送)$/.test(label));
    const failed = /^(?:failed|error)$/i.test(status) ||
      hasMarker('.failed, .send-failed, .error, .retry-send, .send-error') ||
      statusLabels.some(label => /^(?:发送失败|上传失败|重试)$/.test(label));
    return { row, text, media, mediaNode, mediaLoaded, id, platformId, ack: unique(acks), pending, failed, sentAt };
  });
  const action = input.action || {};
  const failed = (error, stop = false) => ({ outcome: 'failed', error, stop });
  const unknown = error => ({ outcome: 'unknown', error });
  let triggeredAt = 0, interfered = false;
  let messageObserver;
  const userInput = event => { if (event.isTrusted) interfered = true; };
  const events = ['click', 'keydown', 'beforeinput', 'drop', 'paste', 'change'];
  const valueOf = editor => editor?.tagName === 'TEXTAREA' ? editor.value : raw(editor);
  const sameContext = () => {
    const current = inspect();
    return !current.error && current.root === context.root && current.job_url === input.job_url &&
      current.cards.length === context.cards.length && current.cards.every(card => context.cards.includes(card)) ? current : null;
  };
  try {
    for (const event of events) doc.addEventListener(event, userInput, true);
    let doSend;
    let contentHash;
    let selectedFile;
    if (action.kind === 'text') {
      if (!enabled(context.editor) || !context.send || typeof action.text !== 'string' || !action.text.trim())
        return failed('未识别到聊天输入框和“发送”按钮。', true);
      if (action.reuse_existing_text === true && sample(context.root).some(row => row.text === action.text))
        return failed('当前聊天已出现相同招呼语，请先核验，不能重复发送。', true);
      const priorText = valueOf(context.editor);
      if (priorText.length && !(action.reuse_existing_text === true && priorText === action.text))
        return failed('聊天输入框已有内容，请先手动清空。', true);
      contentHash = await digest(bytes(action.text));
      if (action.sha256 && action.sha256 !== contentHash) return failed('招呼语与已确认的内容校验值不一致。', true);
      if (interfered || !sameContext() || valueOf(context.editor) !== priorText) return failed('会话或输入框已改变。', true);
      context.editor.focus();
      if (!priorText) {
        if (context.editor.tagName === 'TEXTAREA') context.editor.value = action.text;
        else context.editor.textContent = action.text;
      }
      context.editor.dispatchEvent(new Event('input', { bubbles: true }));
      // Frameworks can enable the send button after a debounce or a render tick.
      // Wait for the page, never force-enable a button or synthesize Enter.
      const readyUntil = Date.now() + Math.min(2000, Math.max(0, options.prepareTimeout ?? 2000));
      let current;
      do {
        await new Promise(resolve => setTimeout(resolve, 50));
        current = sameContext();
        if (interfered || !current || current.editor !== context.editor)
          return failed('准备文字时会话或输入框发生变化，未点击发送。', true);
        if (valueOf(current.editor) !== action.text)
          return failed('输入框内容与确认的招呼语不一致，未点击发送。', true);
        if (enabled(current.send)) break;
      } while (Date.now() < readyUntil);
      if (!enabled(current.send)) return failed('输入内容一致，但发送按钮仍不可用，未点击发送。', true);
      doSend = () => current.send.click();
    } else if (action.kind === 'image') {
      if (!context.file || !action.image) return failed('聊天中未识别到专用图片上传入口。', true);
      const { base64, name, mime, sha256 } = action.image;
      const data = decodeImage(base64);
      contentHash = await digest(data);
      if (contentHash !== sha256 || (action.sha256 && action.sha256 !== sha256))
        return failed('图片与已确认文件的校验值不一致。', true);
      if (interfered || sameContext()?.file !== context.file || context.file.files?.length)
        return failed('图片入口已改变或仍有文件待处理。请检查页面。', true);
      const transfer = new DataTransfer();
      transfer.items.add(new File([data], name, { type: mime }));
      doSend = () => {
        context.file.files = transfer.files;
        selectedFile = context.file.files[0];
        context.file.dispatchEvent(new Event('change', { bubbles: true }));
      };
    } else {
      return failed('未识别的发送动作。', true);
    }
    const before = sample(context.root);
    if (action.kind === 'text' && action.reuse_existing_text === true && before.some(row => row.text === action.text))
      return failed('当前聊天已出现相同招呼语，请先核验，不能重复发送。', true);
    if (before.length > 200 || before.some(row => row.pending || row.failed))
      return failed('当前聊天历史过多或仍有发送中的消息，无法建立可靠回执。', true);
    const ids = distinct(before.map(row => row.id).filter(Boolean));
    if (before.some(row => !row.id && action.kind === 'text' && row.text === action.text))
      return failed('聊天已有相似消息但缺少稳定标识，无法区分新旧回执。', true);
    const previousNodes = new Set(before.map(row => row.row));
    const previousMedia = new Set(before.map(row => row.media).filter(Boolean));
    // Bind source bytes to a local preview, or to the exact rendered image URL
    // after BOSS acknowledges a new outgoing message without a local preview.
    const boundPreviews = [];
    const outgoingTextIds = new Set();
    const outgoingTextNodes = new Set();
    const outgoingImageNodes = new Set();
    const previewReads = new Map();
    const pendingReads = new Set();
    const imageEvidence = { fresh_image: false, acknowledged_image: false, local_preview: false, source_bound: false, delivered_image_checked: false };
    let imageReads = 0;
    const isFresh = row => !Number.isFinite(row.sentAt) || (row.sentAt >= triggeredAt - 1000 && row.sentAt <= Date.now() + 5000);
    const isNew = (row, messages) => row.id && !ids.includes(row.id) && !previousNodes.has(row.row) &&
      isFresh(row) && messages.filter(candidate => candidate.id === row.id).length === 1;
    const newImage = (row, messages) => row.mediaNode && !previousNodes.has(row.row) && !previousMedia.has(row.media) &&
      isFresh(row) && (!row.id || isNew(row, messages)) && messages.filter(candidate => candidate.media === row.media).length === 1;
    const sameImageMessage = (proof, row) => (!proof.remoteSource || proof.remoteSource === row.media) &&
      ((proof.id && row.platformId && proof.id === row.id) || (proof.row === row.row && proof.mediaNode === row.mediaNode));
    // Real BOSS bubbles expose neither message IDs nor complete timestamps.
    // Keep a strict DOM baseline: all original rows, same order, exactly one
    // appended own row, exact text, editor cleared, and explicit acknowledgement.
    const freshTextTail = (row, messages) => before.length > 0 && !row.id && !Number.isFinite(row.sentAt) &&
      valueOf(context.editor) === '' && !row.pending && !row.failed && row.ack &&
      row.text === action.text && !row.media && !before.some(old => old.text === action.text) &&
      messages.length === before.length + 1 && messages.at(-1).row === row.row &&
      !previousNodes.has(row.row) && before.every((old, index) =>
        messages[index].row === old.row && messages[index].text === old.text && messages[index].media === old.media);
    const freshImageTail = (row, messages) => selectedFile && before.length > 0 &&
      newImage(row, messages) && bossImageUrl(row.media) && row.mediaLoaded &&
      row.ack && !row.pending && !row.failed &&
      messages.length === before.length + 1 && messages.at(-1).row === row.row &&
      before.every((old, index) => messages[index].row === old.row &&
        messages[index].text === old.text && messages[index].media === old.media);
    const captureOutgoing = messages => {
      if (!triggeredAt || interfered || !sameContext()) return;
      for (const row of messages) {
        if (action.kind === 'text') {
          if (freshTextTail(row, messages)) outgoingTextNodes.add(row.row);
          const pendingTransition = !row.ack && row.pending;
          // A synchronous acknowledgement can skip the pending render entirely.
          // Require an actual full message timestamp and an emptied editor, not
          // a minute-only display label or merely a newly loaded history row.
          const instantAck = row.ack && !row.pending && Number.isFinite(row.sentAt) &&
            row.sentAt >= triggeredAt && row.sentAt <= Date.now() && valueOf(context.editor) === '';
          if (isNew(row, messages) && !row.failed && (pendingTransition || instantAck) && row.text === action.text && !row.media)
            outgoingTextIds.add(row.id);
          continue;
        }
        if (!newImage(row, messages) || row.failed) continue;
        if (freshImageTail(row, messages)) outgoingImageNodes.add(row.row);
        imageEvidence.fresh_image = true;
        if (row.ack) imageEvidence.acknowledged_image = true;
        const local = /^(blob:|data:image\/)/i.test(row.media);
        if (local) imageEvidence.local_preview = true;
        if (!local && (!row.ack || row.pending || !row.mediaLoaded || !bossImageUrl(row.media) ||
            boundPreviews.some(proof => sameImageMessage(proof, row)))) continue;
        const sources = previewReads.get(row.mediaNode) || new Set();
        if (sources.has(row.media) || imageReads >= 12) continue;
        sources.add(row.media);
        previewReads.set(row.mediaNode, sources);
        imageReads++;
        const read = imageBytes(row.media, !local).then(async data => {
          if (!local && data) imageEvidence.delivered_image_checked = true;
          if (data && await digest(data) === contentHash) {
            imageEvidence.source_bound = true;
            const proof = { id: row.platformId ? row.id : '', row: row.row, mediaNode: row.mediaNode, remoteSource: local ? '' : row.media };
            if (!boundPreviews.some(existing => sameImageMessage(existing, row))) boundPreviews.push(proof);
          }
        }).catch(() => {});
        pendingReads.add(read);
        void read.finally(() => pendingReads.delete(read));
      }
    };
    const Observer = doc.defaultView?.MutationObserver;
    if (Observer) {
      messageObserver = new Observer(() => captureOutgoing(sample(context.root)));
      messageObserver.observe(context.root, { subtree: true, childList: true, characterData: true, attributes: true,
        attributeFilter: ['src', 'srcset', 'data-message-id', 'data-msg-id', 'data-message-time', 'datetime', 'data-status', 'class', 'id'] });
    }
    triggeredAt = Date.now();
    doSend();
    const end = Date.now() + (options.timeout ?? (action.kind === 'image' ? 20000 : 9000));
    const isEligible = (row, messages) => row.ack && !row.pending && !row.failed &&
      (action.kind === 'text' ? ((isNew(row, messages) && outgoingTextIds.has(row.id)) ||
        (outgoingTextNodes.has(row.row) && freshTextTail(row, messages))) && row.text === action.text && !row.media :
        newImage(row, messages) && row.mediaLoaded && (boundPreviews.some(proof => sameImageMessage(proof, row)) ||
          outgoingImageNodes.has(row.row) && freshImageTail(row, messages)));
    const hasAmbiguousOutgoing = () => outgoingTextIds.size + outgoingTextNodes.size > 1 || boundPreviews.length > 1 || outgoingImageNodes.size > 1;
    const oldMatches = before.filter(row => action.kind === 'text' ? row.text === action.text : !!row.media);
    const originalsRemain = messages => oldMatches.every(old => messages.some(now => old.id ? old.id === now.id : old.row === now.row && old.media === now.media));
    const receiptIdentity = row => row.id || (action.kind === 'text'
      ? JSON.stringify(['text-dom', input.job_url, action.id || '', triggeredAt, row.text])
      : JSON.stringify(['image', input.job_url, row.media]));
    do {
      if (interfered || !sameContext()) return unknown('发送时页面、岗位会话或输入发生改变。请核验后处理。');
      let messages = sample(context.root);
      captureOutgoing(messages);
      if (pendingReads.size) {
        await Promise.all(pendingReads);
        if (interfered || !sameContext()) return unknown('读取图片回执时会话已改变。');
        messages = sample(context.root);
      }
      const eligible = messages.filter(row => isEligible(row, messages));
      // Ensure matching old messages did not disappear and reappear as the purported new one.
      if (eligible.length === 1 && !hasAmbiguousOutgoing() && originalsRemain(messages)) {
        const message = eligible[0];
        const [message_id, ...before_ids] = await Promise.all([receiptIdentity(message), ...ids].map(id => digest(bytes(id))));
        if (interfered || !sameContext()) return unknown('核验回执时会话已改变。');
        const current = sample(context.root);
        const final = unique(current.filter(row => isEligible(row, current)));
        if (final && receiptIdentity(final) === receiptIdentity(message) && !hasAmbiguousOutgoing() && originalsRemain(current)) {
          if (selectedFile && context.file.files?.length === 1 && context.file.files[0] === selectedFile) {
            // Some upload controls retain our selection after delivery.
            context.file.value = '';
          }
          return { outcome: 'confirmed', proof: {
            message_id, before_ids, content_sha256: contentHash, ack: final.ack,
            ...(action.kind === 'text' && outgoingTextNodes.has(final.row) ? { text_binding: 'fresh_dom' } : {}),
            ...(action.kind === 'image' ? {
              image_binding: boundPreviews.some(proof => sameImageMessage(proof, final)) ? 'source_bytes' : 'upload_dom',
              image_sha256: contentHash,
            } : {}),
          } };
        }
      }
      if (eligible.length > 1 || hasAmbiguousOutgoing()) return unknown('发现多条可能的发送回执，无法确认对应消息。');
      if (Date.now() >= end) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(200, Math.max(1, end - Date.now()))));
    } while (true);
    return unknown(action.kind === 'image'
      ? `图片回执未核实（新消息:${+imageEvidence.fresh_image}，送达:${+imageEvidence.acknowledged_image}，本地预览:${+imageEvidence.local_preview}，原图匹配:${+imageEvidence.source_bound}，已读取送达图片:${+imageEvidence.delivered_image_checked}）。请在原聊天核验。`
      : '文字回执未核实：未找到与本次发送对应的唯一新消息。请在工作台核验，不能重发。');
  } catch {
    return triggeredAt ? unknown('已触发页面发送，但无法确认结果。请人工核验。') : failed('页面发送控件准备失败。');
  } finally {
    messageObserver?.disconnect();
    for (const event of events) doc.removeEventListener(event, userInput, true);
  }
}
