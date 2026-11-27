import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyChat } from '../../extension/verification/verify-chat.js';

const chatUrl = 'https://www.zhipin.com/web/geek/chat';
const jobUrl = 'https://www.zhipin.com/job_detail/example-job.html';
const otherJob = 'https://www.zhipin.com/job_detail/other-job.html';

function fixture(options = {}) {
  const calls = [];
  const source = { id: 1, url: chatUrl, status: 'complete' };
  const child = { id: 2, openerTabId: 1, url: jobUrl, status: 'complete' };
  let listener, updatedListener, watching = false, watchingUpdated = false, waits = 0, current = options.current ?? 1;
  const emit = tab => { if (watching) listener(tab); };
  const update = (id, change, tab = child) => { if (watchingUpdated) updatedListener(id, change, { ...tab }); };
  const io = {
    progress: async value => { calls.push(['progress', value]); },
    currentTab: async () => ({ ...(current === 1 ? source : child), id: current }),
    getTab: async id => {
      calls.push(['getTab', id]);
      if (options.beforeGet) await options.beforeGet({ id, source, child, emit, update, calls });
      return { ...(id === 1 ? source : child) };
    },
    watchCreated: cb => { calls.push(['watch']); listener = cb; watching = true; return () => { calls.push(['off']); watching = false; }; },
    watchUpdated: cb => { calls.push(['watchUpdated']); updatedListener = cb; watchingUpdated = true; return () => { calls.push(['offUpdated']); watchingUpdated = false; }; },
    page: async (id, command, args) => {
      calls.push([command, id, args]);
      assert.equal(id, 1, 'only source page receives identity commands');
      assert.ok(['begin', 'complete', 'clear'].includes(command), 'never send or open a chat');
      if (command === 'begin') {
        assert.equal(watching, true, 'listener installed before the page click');
        assert.equal(watchingUpdated, true, 'updates watched before the page click');
        if (options.begin) return options.begin({ source, child, emit, update, calls, setCurrent: value => { current = value; } });
        emit({ ...child, pendingUrl: `${jobUrl}?tracking=private#section` });
        return { ok: true, challenge: 'challenge', expires_at: Date.now() + 30000 };
      }
      if (command === 'complete') {
        assert.deepEqual(args, { challenge: 'challenge', job_url: jobUrl });
        if (options.complete) return options.complete({ source, child, emit, update, calls });
        return { ok: true };
      }
      return { ok: true };
    },
    probe: async id => {
      calls.push(['probe', id]);
      if (options.probe) return options.probe({ id, source, child, emit, update, calls });
      return { job_url: jobUrl, page_url: id === 1 ? chatUrl : `${jobUrl}?private=tracking`, notes: [], can_open: false, can_text: false, can_image: false, can_ack: false };
    },
    wait: async ms => { waits++; calls.push(['wait', ms]); if (options.wait) await options.wait({ waits, source, child, emit, update, setCurrent: value => { current = value; } }); },
    postProbe: async () => assert.fail('worker owns posting'),
    activate: async () => assert.fail('must not steal focus'),
  };
  return { io, calls, source, child, watching: () => watching, watchingUpdated: () => watchingUpdated, waits: () => waits };
}

async function failure(f, pattern, code) {
  await assert.rejects(verifyChat(f.io), error => {
    assert.match(error.message, pattern);
    assert.match(error.code, /^[a-z_]+$/);
    if (code) assert.equal(error.code, code);
    return true;
  });
  assert.equal(f.calls.filter(([name]) => name === 'clear').length, 1, 'failed verification clears source binding once');
  assert.equal(f.watching(), false, 'always remove creation listener');
  assert.equal(f.watchingUpdated(), false, 'always remove update listener');
}

test('a unique directly opened job tab binds only its original chat and returns capabilities without sending', async () => {
  const f = fixture();
  const result = await verifyChat(f.io);
  assert.equal(result.job_url, jobUrl);
  assert.equal(result.sourceId, 1);
  assert.equal(result.childId, 2);
  assert.equal(result.probe.can_text, false, 'identity success does not imply send capability');
  assert.equal(f.calls.filter(([name]) => name === 'complete').length, 1);
  assert.equal(f.calls.filter(([name]) => name === 'clear').length, 0);
  assert.equal(f.watching(), false);
  assert.equal(f.watchingUpdated(), false);
  assert.deepEqual(f.calls.filter(([name]) => name === 'progress').map(([, value]) => value),
    ['source', 'begin', 'wait_detail', 'detail', 'bind', 'chat', 'complete'].map(stage => ({ stage })));
  assert.equal(JSON.stringify(result).includes('private'), false);
});

test('wrong opener is ignored and never becomes a source binding', async () => {
  const f = fixture({ begin: ({ child, emit }) => { emit({ ...child, openerTabId: 99 }); return { ok: true, challenge: 'challenge', expires_at: Date.now() + 30000 }; } });
  await failure(f, /新标签页|超时/, 'detail_timeout');
  assert.equal(f.calls.some(([name]) => name === 'complete'), false);
  assert.ok(f.waits() <= 32);
});

test('background verification binds exact tabs without consulting foreground focus after starting', async () => {
  const f = fixture();
  f.source.windowId = f.child.windowId = 12;
  f.io.backgroundWindowId = 12;
  let reads = 0;
  f.io.currentTab = async () => { assert.equal(++reads, 1); return f.source; };
  assert.equal((await verifyChat(f.io)).job_url, jobUrl);
});

test('moving a linked detail out of the execution window stops background verification', async () => {
  const f = fixture();
  f.source.windowId = 12;
  f.child.windowId = 13;
  f.io.backgroundWindowId = 12;
  await failure(f, /移出执行窗口/, 'other_tab');
  assert.equal(f.calls.some(([name]) => name === 'complete'), false);
});

test('multiple children from the source are ambiguous even when they point at the same job', async () => {
  const f = fixture({ begin: ({ child, emit }) => { emit(child); emit({ ...child, id: 3 }); return { ok: true, challenge: 'challenge', expires_at: Date.now() + 30000 }; } });
  await failure(f, /多个|唯一/, 'ambiguous_tabs');
  assert.equal(f.calls.some(([name]) => name === 'complete'), false);
});

for (const initial of ['https://www.zhipin.com/web/geek/jobs', 'https://evil.example/job_detail/example-job.html', 'https://user@www.zhipin.com/job_detail/example-job.html']) {
  test(`rejects initial child URL ${String(initial)} without later inferring it`, async () => {
    const f = fixture({ begin: ({ child, emit }) => { emit({ ...child, url: initial, pendingUrl: undefined }); return { ok: true, challenge: 'challenge', expires_at: Date.now() + 30000 }; } });
    await failure(f, /岗位链接|初始/, 'initial_url_invalid');
    assert.equal(f.calls.some(([name]) => name === 'complete'), false);
  });
}

test('a child redirect before loading completes invalidates the whole check', async () => {
  const f = fixture({ begin: ({ child, emit }) => { emit(child); child.url = otherJob; return { ok: true, challenge: 'challenge', expires_at: Date.now() + 30000 }; } });
  await failure(f, /跳转|变化|不一致/);
  assert.equal(f.calls.some(([name]) => name === 'complete'), false);
});

test('a committed job navigating to about:blank is still rejected', async () => {
  const f = fixture({ begin: ({ child, emit }) => { emit({ ...child, pendingUrl: 'about:blank' }); return { ok: true, challenge: 'challenge', expires_at: Date.now() + 30000 }; } });
  await failure(f, /跳转|不一致/, 'detail_changed');
  assert.equal(f.calls.some(([name]) => name === 'complete'), false);
});

test('a detail click navigating the source tab is rejected instead of accepted as a child', async () => {
  const f = fixture({ begin: ({ source }) => { source.url = jobUrl; return { ok: true, challenge: 'challenge', expires_at: Date.now() + 30000 }; } });
  await failure(f, /原聊天|源标签|跳转/, 'source_changed');
  assert.equal(f.calls.some(([name]) => name === 'complete'), false);
});

test('source navigation and child redirects during detail probing are rechecked before binding', async () => {
  for (const changed of ['source', 'child']) {
    const f = fixture({ probe: ({ id, source, child }) => {
      if (id === 2) (changed === 'source' ? source : child).url = changed === 'source' ? 'https://www.zhipin.com/web/geek/jobs' : otherJob;
      return { page_url: id === 1 ? chatUrl : jobUrl, job_url: jobUrl, notes: [] };
    } });
    await failure(f, /原聊天|跳转|变化|不一致/);
    assert.equal(f.calls.some(([name]) => name === 'complete'), false);
  }
});

test('loading times out after at most eight seconds of polling', async () => {
  const f = fixture({ begin: ({ child, emit }) => { child.status = 'loading'; emit(child); return { ok: true, challenge: 'challenge', expires_at: Date.now() + 30000 }; } });
  await failure(f, /超时|未加载/, 'detail_load_timeout');
  assert.ok(f.calls.filter(([name]) => name === 'wait').reduce((total, [, ms]) => total + ms, 0) <= 8000);
  assert.equal(f.calls.some(([name]) => name === 'complete'), false);
});

test('a loading child can complete while the user remains on source or child', async () => {
  const f = fixture({ begin: ({ child, emit }) => { child.status = 'loading'; emit(child); return { ok: true, challenge: 'challenge', expires_at: Date.now() + 30000 }; }, wait: ({ child, setCurrent }) => { child.status = 'complete'; setCurrent(child.id); } });
  assert.equal((await verifyChat(f.io)).job_url, jobUrl);
});

test('switching to an unrelated tab aborts without activating another tab', async () => {
  const f = fixture({ begin: ({ child, emit, setCurrent }) => { emit(child); setCurrent(77); return { ok: true, challenge: 'challenge', expires_at: Date.now() + 30000 }; } });
  await failure(f, /切换|当前标签/, 'other_tab');
  assert.equal(f.calls.some(([name]) => name === 'complete'), false);
});

test('detail probe must confirm the same canonical job with no blocking notes', async () => {
  for (const bad of [{ job_url: otherJob }, { page_url: otherJob }, { notes: ['登录验证'] }]) {
    const f = fixture({ probe: () => ({ page_url: jobUrl, job_url: jobUrl, notes: [], ...bad }) });
    await failure(f, /详情|岗位|核验/, 'detail_rejected');
    assert.equal(f.calls.some(([name]) => name === 'complete'), false);
  }
});

test('a stale page challenge refuses binding and clears the source', async () => {
  const f = fixture({ complete: () => ({ ok: false, error: '原聊天内容已变化' }) });
  await failure(f, /原聊天内容已变化/, 'binding_failed');
});

test('new children created during binding and the final source probe invalidate the result', async () => {
  for (const phase of ['complete', 'probe']) {
    const f = fixture({
      complete: ({ child, emit }) => { if (phase === 'complete') emit({ ...child, id: 3 }); return { ok: true }; },
      probe: ({ id, child, emit }) => { if (phase === 'probe' && id === 1) emit({ ...child, id: 3 }); return { page_url: id === 1 ? chatUrl : jobUrl, job_url: jobUrl, notes: [] }; },
    });
    await failure(f, /多个|唯一/);
  }
});

test('a second child opened while reading the detail is rejected before completion', async () => {
  const f = fixture({ probe: ({ id, child, emit }) => { if (id === 2) emit({ ...child, id: 3 }); return { page_url: jobUrl, job_url: jobUrl, notes: [] }; } });
  await failure(f, /多个|唯一/);
  assert.equal(f.calls.some(([name]) => name === 'complete'), false);
});

test('a wrong final source identity is never returned as verified', async () => {
  const f = fixture({ probe: ({ id }) => ({ page_url: id === 1 ? chatUrl : jobUrl, job_url: id === 1 ? otherJob : jobUrl, notes: [] }) });
  await failure(f, /聊天.*核验|岗位.*不一致/, 'chat_rejected');
});

test('expired or malformed begin challenges never proceed to completion', async () => {
  for (const bad of [{ ok: false, error: '找不到查看职位' }, { ok: true, challenge: '', expires_at: Date.now() + 30000 }, { ok: true, challenge: 'challenge', expires_at: 1 }]) {
    const f = fixture({ begin: () => bad });
    await failure(f, /查看职位|核验|过期/);
    assert.equal(f.calls.some(([name]) => name === 'complete'), false);
  }
});

test('non-chat source is rejected before page click or listener installation', async () => {
  const f = fixture(); f.source.url = jobUrl;
  await assert.rejects(verifyChat(f.io), error => error.code === 'source_not_chat' && /聊天/.test(error.message));
  assert.deepEqual(f.calls, [['progress', { stage: 'source' }]]);
});

for (const initial of [undefined, '', 'about:blank']) {
  test(`same-opener child with initial ${String(initial)} waits for its first URL update`, async () => {
    const f = fixture({ begin: ({ child, emit }) => {
      child.url = initial; child.status = 'loading'; emit({ ...child });
      return { ok: true, challenge: 'challenge', expires_at: Date.now() + 30000 };
    }, wait: ({ child, update }) => {
      child.url = jobUrl; child.status = 'complete'; update(child.id, { url: jobUrl, status: 'complete' });
    } });
    assert.equal((await verifyChat(f.io)).job_url, jobUrl);
    assert.equal(f.waits(), 1);
    assert.equal(f.watchingUpdated(), false);
  });
}

test('getTab can reveal the first URL only for the child already linked by its opener', async () => {
  const f = fixture({ begin: ({ child, emit }) => {
    emit({ ...child, url: undefined });
    return { ok: true, challenge: 'challenge', expires_at: Date.now() + 30000 };
  } });
  assert.equal((await verifyChat(f.io)).job_url, jobUrl);
  assert.equal(f.waits(), 0);
});

test('a known pending job may still have an uncommitted about:blank URL', async () => {
  const f = fixture({ begin: ({ child, emit }) => {
    child.url = 'about:blank'; child.pendingUrl = jobUrl; child.status = 'loading'; emit({ ...child });
    return { ok: true, challenge: 'challenge', expires_at: Date.now() + 30000 };
  }, wait: ({ child, update }) => {
    child.url = jobUrl; delete child.pendingUrl; child.status = 'complete'; update(child.id, { url: jobUrl });
  } });
  assert.equal((await verifyChat(f.io)).job_url, jobUrl);
});

test('missing opener and unrelated updates never create a verified child', async () => {
  const f = fixture({ begin: ({ child, emit, update }) => {
    emit({ ...child, openerTabId: undefined }); update(child.id, { url: jobUrl });
    return { ok: true, challenge: 'challenge', expires_at: Date.now() + 30000 };
  } });
  await failure(f, /超时/, 'detail_timeout');
  assert.equal(f.calls.some(([name, id]) => name === 'getTab' && id === 2), false);
});

test('multiple opener-linked blank tabs remain ambiguous before either URL is available', async () => {
  const f = fixture({ begin: ({ child, emit }) => {
    emit({ ...child, url: undefined }); emit({ ...child, id: 3, url: 'about:blank' });
    return { ok: true, challenge: 'challenge', expires_at: Date.now() + 30000 };
  } });
  await failure(f, /多个|唯一/, 'ambiguous_tabs');
  assert.equal(f.calls.some(([name]) => name === 'complete'), false);
});

test('an existing or unrelated tab update is not used to resolve a still-blank linked child', async () => {
  const f = fixture({ begin: ({ child, emit, update }) => {
    child.url = 'about:blank'; child.status = 'loading'; emit({ ...child });
    update(99, { url: jobUrl }, { id: 99, url: jobUrl, openerTabId: 1, status: 'complete' });
    return { ok: true, challenge: 'challenge', expires_at: Date.now() + 30000 };
  } });
  await failure(f, /超时/, 'detail_timeout');
});

test('a blank linked child first navigating to a non-job URL cannot be rescued by a later valid URL', async () => {
  const f = fixture({ begin: ({ child, emit, update }) => {
    child.url = 'about:blank'; emit({ ...child });
    update(child.id, { url: 'https://www.zhipin.com/web/geek/jobs' });
    child.url = jobUrl; update(child.id, { url: jobUrl });
    return { ok: true, challenge: 'challenge', expires_at: Date.now() + 30000 };
  } });
  await failure(f, /岗位链接|初始/, 'initial_url_invalid');
});

test('job changes observed in events cannot be hidden by polling the original URL again', async () => {
  for (const url of [otherJob, 'https://www.zhipin.com/web/geek/jobs', 'about:blank']) {
    const f = fixture({ begin: ({ child, emit, update }) => {
      emit({ ...child }); update(child.id, { url }); update(child.id, { url: jobUrl });
      return { ok: true, challenge: 'challenge', expires_at: Date.now() + 30000 };
    } });
    await failure(f, /变化|跳转|不一致/, 'detail_changed');
  }
});

test('unknown API errors receive a bounded fixed code and release both listeners', async () => {
  const f = fixture({ beforeGet: () => { throw new Error('tab unavailable'); } });
  await failure(f, /tab unavailable/, 'unexpected_error');
});
