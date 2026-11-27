// Self-contained for chrome.scripting.executeScript in the isolated world.
// Only rendered DOM is read. The explicit select mode can click a job card.
export function readBossPage(doc = document, href = location.href, mode = 'auto', options = {}) {
  doc ||= document;
  href ||= location.href;
  const page = new URL(href);
  if (page.hostname === 'login.zhipin.com') return { error: '请先登录，再打开岗位列表或详情页。' };
  if (page.origin !== 'https://www.zhipin.com' || page.username) return { error: '请在 BOSS 直聘岗位页面使用扩展。' };
  const visible = node => !!node && !!node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden';
  const first = (root, selectors, excluded = '') => {
    for (const selector of selectors.split(',')) {
      const node = [root.matches?.(selector.trim()) ? root : null, ...root.querySelectorAll(selector.trim())].find(node => visible(node) && (!excluded || !node.closest(excluded)));
      if (node) return node;
    }
    return null;
  };
  const text = (root, selectors, limit = 500) => (first(root, selectors)?.innerText || '').trim().slice(0, limit);
  const salary = node => {
    const value = (node?.innerText || '').trim().slice(0, 500);
    if (!/[\uE000-\uF8FF]/u.test(value)) return { salary: value };
    const fonts = new Set();
    const walker = doc.createTreeWalker(node, 4); // Text nodes: nested spans may own the actual font.
    for (let part = walker.nextNode(); part; part = walker.nextNode()) {
      if (!/[\uE000-\uF8FF]/u.test(part.textContent || '')) continue;
      const style = getComputedStyle(part.parentElement);
      fonts.add(JSON.stringify([style.fontFamily, style.fontWeight, style.fontStyle]));
    }
    return { salary: value, ...(fonts.size === 1 ? { _salary_style: [...fonts][0] } : {}) };
  };
  const cleanCompany = value => value.replace(/^公司名称[\s:：]+/, '').trim();
  const canonical = value => {
    try {
      const url = new URL(value, page.origin);
      return url.origin === page.origin && !url.username && /^\/job_detail\/[A-Za-z0-9_-]+\.html$/.test(url.pathname) ? url.origin + url.pathname : null;
    } catch { return null; }
  };
  if (first(doc, '.geetest_panel, .geetest_holder, .captcha-container, iframe[src*="captcha"]')) {
    return { error: '页面需要安全验证，请手动完成后再读取。' };
  }
  if (first(doc, '.sign-form, .login-dialog, .login-register-dialog')) {
    return { error: '请先完成页面中的登录。' };
  }
  const page_url = page.origin + page.pathname;
  const standalone = canonical(href);
  const panelSelector = '.job-detail-box, .job-detail-container, .job-detail';
  const excludedJd = '.job-card-wrap, .job-card-wrapper, .job-card-box, .job-card, .job-primary, .job-card-body, .recommend-list';
  const panel = first(doc, panelSelector);
  const companySelectors = '.company-name, .company-info a.name, .company-info .name, .company-text h3, .company-text .name, .company-info h3 a, a[ka*="job_list_company"], a[ka^="company_logo_click"] .boss-name';
  const jdSelectors = '.job-sec-text, .job-description .desc, .job-desc, .job-description, .job-detail-section .text, .job-detail-body .text';
  const context = new URL(href); context.searchParams.delete('page'); context.hash = ''; context.searchParams.sort();
  const filters = () => JSON.stringify([
    ...[...doc.querySelectorAll('.search-box input, .job-search-form input, .search-job-box input')].filter(visible).map(node => node.value || ''),
    ...[...doc.querySelectorAll('.search-condition-wrapper .selected, .job-filter .selected, .filter-select-box [aria-selected="true"]')].filter(visible).map(node => (node.innerText || '').trim()),
  ]);
  const selecting = mode === 'select';
  const scanning = mode === 'scan-detail';
  const diagnosticMode = selecting ? 'select' : scanning ? 'scan-detail' : 'detail';
  const privateOrUnrelated = '.chat-container, .chat-box, .dialog-chat, .conversation-box, .chat-conversation, .sign-form, .login-dialog, .login-register-dialog, form, input, textarea, [contenteditable], ' + excludedJd + ', .recommend-job-list, .similar-job-list';
  const otherDetailSections = '.job-boss-info, .boss-info, .boss-info-attr, .boss-info-wrap, .recruiter-info, h2.name, .company-info, .company-intro, .company-profile, .job-location, .job-address, .location-address, .work-address';
  const excludedDetail = privateOrUnrelated + ', ' + otherDetailSections;
  const headings = 'h1, h2, h3, h4, h5, h6, [role="heading"]';
  const outsideDescription = /^(工作地址|工作地点|公司介绍|公司简介|公司信息|工商信息|招聘者|职位发布者|相似职位|推荐职位|岗位推荐|其他职位|面试评价)[：:]?$/;
  const controlLabel = /^(微信扫码分享|扫码分享|举报|收藏|取消收藏|分享|立即沟通|继续沟通|投递简历|查看完整职位)$/;
  const description = (root, allowSemantic = true) => {
    const known = first(root, jdSelectors, excludedDetail);
    if (known && !known.querySelector(excludedDetail)) return { text: (known.innerText || '').trim(), nodes: [known], scope: known.parentElement, semantic: false };
    if (!allowSemantic) return null;
    // A heading scopes an otherwise unknown body class; never use the whole panel.
    const titles = [...root.querySelectorAll(headings)].filter(node => visible(node) && !node.closest(excludedDetail) && (node.innerText || '').trim() === '职位描述');
    if (titles.length !== 1) return null;
    const title = titles[0];
    const body = title.closest('.job-detail-body');
    const boundary = body && root.contains(body) ? body : root;
    let anchor = title.closest('.job-detail-operate') || title;
    if (!boundary.contains(anchor)) return null;
    const block = /^(DIV|P|LI|UL|OL|SECTION|ARTICLE|BLOCKQUOTE|PRE|H[1-6])$/;
    for (let depth = 0; anchor && anchor !== boundary && depth < 3; depth++, anchor = anchor.parentElement) {
      const state = { stopped: false, nodes: [] };
      const read = node => {
        if (state.stopped) return '';
        if (node.nodeType === 3) return node.textContent || '';
        if (node.nodeType !== 1 || !visible(node)) return '';
        if (node.matches(excludedDetail) || (node.matches(headings) && outsideDescription.test((node.innerText || '').trim()))) {
          state.stopped = true; return '';
        }
        if (node.matches('button, [role="button"], script, style, svg, iframe, canvas, img, .more-job-btn') || controlLabel.test((node.innerText || '').trim())) return '';
        state.nodes.push(node);
        if (node.tagName === 'BR') return '\n';
        const value = [...node.childNodes].map(read).join('');
        return block.test(node.tagName) ? '\n' + value + '\n' : value;
      };
      const parts = [];
      for (let node = anchor.nextSibling; node && !state.stopped; node = node.nextSibling) parts.push(read(node));
      const value = parts.join('').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
      if (value) return { text: value, nodes: state.nodes, scope: anchor.parentElement, semantic: true };
      if (state.stopped) return null;
    }
    return null;
  };
  const diagnostic = (reason_code, message) => {
    // The small allowlist deliberately excludes page HTML, form values and chat.
    const related = panelSelector + ', [class*="job-detail"], [class*="job-desc"], .job-sec-text, .job-banner';
    const safe = node => visible(node) && !node.closest(excludedDetail);
    const candidates = [...doc.querySelectorAll(related)].filter(safe);
    const roots = candidates.filter(node => !candidates.some(other => other !== node && other.contains(node)));
    const nodes = new Set();
    const bodyStructure = new Set();
    for (const body of doc.querySelectorAll('.job-detail-body')) if (safe(body)) {
      for (const child of body.children) {
        if (safe(child)) bodyStructure.add(child);
        for (const nested of child.children) if (safe(nested)) bodyStructure.add(nested);
      }
    }
    const selectors = 'h1, h2, h3, .job-name, .job-title, .title-text, a[href*="/job_detail/"], [data-job-id], [data-jobid], ' + jdSelectors + ', [class*="job-detail"], [class*="job-desc"]';
    for (const root of roots) {
      for (const node of [root, ...[...bodyStructure].filter(node => root.contains(node)), ...root.querySelectorAll(selectors)]) {
        if (safe(node)) nodes.add(node);
        if (nodes.size >= 40) break;
      }
      if (nodes.size >= 40) break;
    }
    return {
      page_url, mode: diagnosticMode, expected_url: canonical(options.expected) || standalone || '',
      reason_code, message: message.slice(0, 300), panel_count: Math.min(roots.length, 50),
      nodes: [...nodes].slice(0, 40).map(node => {
        const isJd = node.matches(jdSelectors + ', [class*="job-desc"]');
        const isTitle = node.matches('h1, h2, h3, .job-name, .job-title, .title-text');
        const readable = !node.querySelector(excludedDetail);
        const content = readable ? (node.innerText || '').trim() : '';
        const label = isJd || isTitle || node.matches('a[href*="/job_detail/"]') ? content : '';
        const ident = node.getAttribute('data-job-id') || node.getAttribute('data-jobid') || '';
        return { tag: node.tagName.toLowerCase().slice(0, 30), class_name: (node.getAttribute('class') || '').slice(0, 300),
          text: label.slice(0, 160), link: canonical(node.getAttribute('href')) || '',
          job_id: /^[A-Za-z0-9_-]{1,100}$/.test(ident) ? ident : '', jd_length: isJd || bodyStructure.has(node) ? Math.min(content.length, 1000000) : 0 };
      }),
    };
  };
  const detailError = (reason_code, error) => ({ error, reason_code,
    ...(standalone || inlinePaths.includes(page.pathname) ? { _diagnostic: diagnostic(reason_code, error) } : {}) });
  const detailPending = (reason_code, reason) => ({ pending: true, reason, reason_code, _diagnostic: diagnostic(reason_code, reason) });
  const inlinePaths = ['/web/geek/jobs', '/web/geek/job', '/web/geek/job-recommend'];
  const autoList = mode === 'list' && options.context && !standalone;
  if (autoList && !inlinePaths.includes(page.pathname)) return { error: '无法识别当前岗位列表，读取已停止。' };
  if ((selecting || scanning || autoList) && first(doc, '.chat-container, .chat-box, .dialog-chat'))
    return { error: '当前页面已打开沟通，请回到岗位列表再读取。' };
  if (selecting || scanning) {
    if (canonical(options.expected) !== options.expected) return { error: '缺少岗位唯一链接，读取已停止。' };
    if (standalone) {
      if (!scanning || standalone !== options.expected) return { error: '页面已离开原岗位列表或进入其他岗位。' };
    } else if (options.contextUrl !== context.href || (options.filters !== undefined && options.filters !== filters())) {
      return { error: '筛选条件或页面已改变，读取已停止。' };
    } else if (!inlinePaths.includes(page.pathname)) {
      return { error: '无法识别当前岗位列表，读取已停止。' };
    }
  }
  if (options.diagnosticOnly && scanning) return { _diagnostic: diagnostic('timeout', '详情在读取时限内未稳定。') };
  const findCard = anchor => anchor.closest('.job-card-wrap, .job-card-wrapper') ||
    anchor.closest('li.job-card-box, .job-card-box, .job-card, li') || anchor.closest('.job-primary') || anchor.closest('.job-card-body');
  const cardExclusions = panelSelector + ', .chat-container, .chat-box, .recommend-list, .recommend-job-list, .similar-job-list';
  const cardAnchors = () => [...doc.querySelectorAll('a[href*="/job_detail/"]')].filter(anchor => visible(anchor) && !anchor.closest(cardExclusions));
  const readDetail = (detailPanel, strict = false) => {
    const root = detailPanel || doc;
    const links = detailPanel ? [...detailPanel.querySelectorAll('a.job-name[href], a.more-job-btn[href], .job-detail-header a[href*="/job_detail/"], .job-detail-info a[href*="/job_detail/"]')]
      .filter(node => visible(node) && !node.closest(excludedJd)).map(node => canonical(node.getAttribute('href'))).filter(Boolean) : [];
    const distinct = [...new Set(links)];
    const detailUrl = standalone || (distinct.length === 1 ? distinct[0] : null);
    if (!detailUrl) return detailError(distinct.length > 1 ? 'ambiguous_identity' : 'missing_identity', '当前详情没有唯一的岗位链接。请点击页面“查看完整职位”进入独立详情页，再读取 JD。');
    if (standalone && distinct.some(url => url !== standalone)) return detailError('switching', '岗位详情正在切换，请等待内容稳定后重新读取。');
    const parsed = description(root, !!detailPanel);
    const jd = parsed?.text || '';
    const title = (first(root, detailPanel ? '.job-detail-info .job-name, .job-detail-header .job-name, .job-name, h1' : '.job-banner h1, .job-primary .name h1, h1.job-name, h1', detailPanel ? excludedJd : '')?.innerText || '').trim().slice(0, 300)
      || (standalone ? text(doc, '.job-banner h1, .job-primary .name h1', 300) : '');
    if (!title) return detailError('loading', '未识别岗位标题，请保留当前详情页面。');
    if (!jd) return detailError('loading', '已识别岗位，但未识别职位描述正文。');
    const clipped = node => node && node.scrollHeight > node.clientHeight + 5 && ['hidden', 'clip'].includes(getComputedStyle(node).overflowY);
    const collapsed = (strict || parsed.semantic) && (clipped(parsed.scope) || [...parsed.scope.querySelectorAll('button, a, [role="button"]')]
      .some(node => visible(node) && /^(展开全部|展开描述|查看完整描述|展开职位描述)$/.test((node.innerText || '').trim())));
    if (jd.length > 30000 || parsed.nodes.some(clipped) || collapsed) {
      return detailError('collapsed', '岗位描述未完整展开或过长，请先在页面展开详情。');
    }
    return { page_url, page_kind: 'detail', detail_url: detailUrl, jobs: [{ url: detailUrl, title, jd,
      company: cleanCompany((detailPanel ? text(root, companySelectors) : '') || (standalone ? text(doc, '.sider-company .company-info a, .sider-company .company-name') : '')),
      ...salary((detailPanel ? first(root, '.job-salary, .salary', excludedJd) : null) || (standalone ? first(doc, '.job-banner .salary, .job-primary .salary, .job-banner .job-salary') : null)),
      location: (detailPanel ? text(root, '.company-location, .text-city, .job-area, .job-area-wrapper, .location-address') : '') || (standalone ? text(doc, '.job-banner .text-city, .job-banner .job-area, .job-primary .location-address, .location-address') : '') }] };
  };
  if (selecting || scanning) {
    const panels = [...doc.querySelectorAll(panelSelector)].filter(visible);
    const roots = panels.filter(node => !panels.some(other => other !== node && other.contains(node)));
    const current = roots.length === 1 ? readDetail(roots[0], true) : standalone && !roots.length ? readDetail(null, true) : null;
    if (scanning) {
      if (!standalone && !cardAnchors().some(anchor => visible(findCard(anchor)))) return { error: '当前岗位列表已离开，读取已停止。' };
      if (!current) return detailPending(roots.length ? 'ambiguous_identity' : 'missing_panel', roots.length ? '识别到多个详情区域，无法确认当前岗位。' : '没有识别到当前岗位的详情区域。');
      if (current.error) return { pending: true, reason: current.error, reason_code: current.reason_code, _diagnostic: current._diagnostic };
      if (current.detail_url !== options.expected) return detailPending('switching', '详情链接还没有切换到目标岗位。');
      if (options.previousJds?.includes(current.jobs?.[0]?.jd)) return detailPending('switching', '详情仍显示上一岗位的正文，等待切换。');
      return current;
    }
    const anchors = cardAnchors();
    if (!anchors.length) return { error: '当前岗位列表已离开，读取已停止。' };
    if (current?.detail_url === options.expected) return { kind: 'ready', previousJds: [] };
    const cards = [...new Set(anchors.filter(anchor => canonical(anchor.getAttribute('href')) === options.expected).map(findCard))]
      .filter(card => visible(card) && card.matches('.job-card-wrap, .job-card-wrapper, .job-card-box, .job-card, .job-primary, .job-card-body') &&
        !card.closest('button, [role="button"], .btn-startchat, .btn-start-chat, .chat-btn') &&
        (!card.closest('a') || (card.matches('a[href]') && canonical(card.getAttribute('href')) === options.expected &&
          (!card.getAttribute('target') || card.getAttribute('target') === '_self') && !card.hasAttribute('download'))) &&
        !anchors.some(anchor => card.contains(anchor) && canonical(anchor.getAttribute('href')) !== options.expected));
    if (cards.length !== 1) {
      const reason = '没有找到唯一且可安全点击的目标岗位卡片。';
      return { kind: 'failed', reason, reason_code: 'card_ambiguous', _diagnostic: diagnostic('card_ambiguous', reason) };
    }
    const previousJds = [...new Set(roots.flatMap(root => [description(root)?.text,
      ...[...root.querySelectorAll(jdSelectors)].filter(node => visible(node) && !node.closest(excludedDetail)).map(node => (node.innerText || '').trim())]).filter(Boolean))];
    const card = cards[0];
    const hit = anchors.filter(anchor => card.contains(anchor) && canonical(anchor.getAttribute('href')) === options.expected)
      .map(anchor => anchor.closest('li.job-card-box, .job-card-body')).find(node => node && card.contains(node) &&
        visible(node) && !node.closest('a, button, [role="button"], .btn-startchat, .btn-start-chat, .chat-btn'));
    (hit || card).click();
    return { kind: 'clicked', previousJds };
  }
  if (standalone || mode === 'detail' || (mode === 'auto' && panel && description(panel)?.text)) {
    return readDetail(panel);
  }
  const jobs = new Map();
  for (const anchor of cardAnchors()) {
    const url = canonical(anchor.getAttribute('href'));
    if (!url || jobs.has(url)) continue;
    // Prefer the complete single-card wrapper; closest(body) can omit footer fields.
    const card = findCard(anchor);
    if (!card || !visible(card)) continue;
    const title = text(card, '.job-name, .job-title, .title-text', 300);
    if (!title) continue;
    jobs.set(url, { url, title, company: cleanCompany(text(card, companySelectors)),
      ...salary(first(card, '.job-salary, .salary, .red')), location: text(card, '.company-location, .job-area, .job-area-wrapper, .area-district, .area'), jd: '' });
    if (jobs.size === Math.min(200, Math.max(1, options.limit || 60))) break;
  }
  if (!jobs.size) return { error: '未识别到岗位。请打开独立岗位详情页后重试；若仍失败，保留页面供适配。' };
  return { page_url, page_kind: 'list', jobs: [...jobs.values()], ...(options.context ? { _context: context.href, _filters: filters() } : {}) };
}
