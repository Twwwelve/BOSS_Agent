// Transport and page movement are injected so cancellation/limits can be tested.
export async function collectList(adapter, target) {
  if (!Number.isInteger(target) || target < 1 || target > 200) throw new Error('读取数量应为 1–200。');
  const seen = new Set();
  const started = adapter.now();
  let context, filters, stagnant = 0, jdCount = 0, jdFailed = 0, failedStreak = 0, lastFailure = '';
  const done = reason => ({ count: seen.size, reason, ...(adapter.detail ? { jdCount, jdFailed } : {}), ...(lastFailure ? { lastFailure } : {}) });
  const expired = () => adapter.now() - started > 180000;
  const progress = () => adapter.progress(seen.size, target, { jdCount, jdFailed, ...(lastFailure ? { lastFailure } : {}) });
  for (let moves = 0; moves <= 80; moves++) {
    if (adapter.cancelled()) return done('cancelled');
    if (expired()) return done('timeout');
    const data = await adapter.read();
    if (data?.error) throw new Error(data.error);
    if (data?.page_kind === 'detail' && context === undefined && adapter.standalone && !adapter.cancelled()) {
      await adapter.standalone(data);
      seen.add(data.jobs[0].url);
      jdCount++;
      return done('detail');
    }
    if (data?.page_kind !== 'list') throw new Error('请停留在岗位列表页，读取已停止。');
    if (context !== undefined && (context !== data._context || filters !== data._filters)) throw new Error('筛选条件或页面已改变，读取已停止。');
    context = data._context;
    filters = data._filters;
    const fresh = [...new Map(data.jobs.filter(job => !seen.has(job.url)).map(job => [job.url, job])).values()].slice(0, target - seen.size);
    for (let offset = 0; offset < fresh.length; offset += 60) {
      if (adapter.cancelled()) return done('cancelled');
      const rows = fresh.slice(offset, offset + 60);
      await adapter.send(rows, data);
      rows.forEach(job => seen.add(job.url));
      await progress();
      if (adapter.detail) {
        for (const job of rows) {
          if (adapter.cancelled()) return done('cancelled');
          if (expired()) return done('timeout');
          const result = await adapter.detail(job, data, () => adapter.cancelled() || expired());
          if (result.kind === 'interrupted') return done(adapter.cancelled() ? 'cancelled' : 'timeout');
          if (result.kind === 'saved' || result.kind === 'saved-stop') { jdCount++; failedStreak = 0; }
          else {
            jdFailed++; failedStreak++;
            lastFailure = result.reason || '当前岗位 JD 未能读取。';
            await adapter.failure?.(result, job);
          }
          await progress();
          if (result.kind === 'saved-stop') return done('left');
          if (failedStreak >= 3) return done('jd_failed');
        }
      }
    }
    if (seen.size >= target) return done('target');
    if (adapter.cancelled()) return done('cancelled');
    const movement = await adapter.advance(context, filters);
    if (adapter.cancelled()) return done('cancelled');
    if (movement.error) throw new Error(movement.error);
    if (movement.kind === 'end') return done('end');
    stagnant = fresh.length || movement.moved ? 0 : stagnant + 1;
    if (stagnant >= 6) return done('stalled');
    await adapter.wait(movement.kind === 'next' ? 2500 : 1500);
  }
  return done('timeout');
}

// Serialized into the selected tab. Only scroll and explicit list pagination.
export function advanceList(expectedContext) {
  const current = new URL(location.href);
  const context = new URL(current); context.searchParams.delete('page');
  context.hash = ''; context.searchParams.sort();
  if (expectedContext !== context.href) return { error: '筛选条件或页面已改变，读取已停止。' };
  const visible = node => node && node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden';
  if ([...document.querySelectorAll('.geetest_panel,.geetest_holder,.captcha-container,iframe[src*="captcha"],.sign-form,.login-dialog,.login-register-dialog')].some(visible)) return { error: '页面需要登录或安全验证，请手动处理后重新读取。' };
  const anchor = [...document.querySelectorAll('a[href*="/job_detail/"]')].find(node => visible(node) && !node.closest('.job-detail-box,.job-detail-container,.job-detail') && node.closest('.job-card-wrap,.job-card-wrapper,.job-card-box,.job-primary,.job-card-body'));
  if (!anchor) return { error: '岗位列表已离开或正在切换，请重新读取。' };
  let scroller = anchor.parentElement;
  while (scroller && !(scroller.scrollHeight > scroller.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
  scroller ||= document.scrollingElement;
  const before = scroller.scrollTop;
  if (before + scroller.clientHeight < scroller.scrollHeight - 5) {
    scroller.scrollTop = Math.min(before + Math.max(350, scroller.clientHeight * 0.85), scroller.scrollHeight);
    scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    return { kind: 'scroll', moved: scroller.scrollTop > before + 1 };
  }
  for (const root of document.querySelectorAll('.options-pages,.pagination,.page-container,.page-box')) {
    if (!visible(root)) continue;
    const next = [...root.querySelectorAll('a,button')].find(node => visible(node) && (node.matches('.next,.next-page,.ui-icon-arrow-right,[rel="next"]') || /^(下一页|下页|Next)$/i.test((node.textContent || '').trim()) || /下一页/.test(node.getAttribute('aria-label') || '')));
    if (!next) continue;
    if (next.disabled || next.getAttribute('aria-disabled') === 'true' || next.closest('.disabled,[disabled]')) return { kind: 'end', moved: false };
    next.click(); return { kind: 'next', moved: true };
  }
  if ([...document.querySelectorAll('.nomore,.no-more,.load-more,.loadmore,.job-list-empty')].some(node => visible(node) && /没有更多|暂无更多|已加载全部|到底了/.test(node.innerText))) return { kind: 'end', moved: false };
  // Re-notify the actual container for intersection/lazy loaders; never assume EOF.
  scroller.scrollTop = Math.max(0, before - 2); scroller.scrollTop = scroller.scrollHeight;
  scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
  return { kind: 'stalled', moved: false };
}
