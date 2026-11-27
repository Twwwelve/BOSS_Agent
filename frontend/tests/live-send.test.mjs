import test from 'node:test';
import assert from 'node:assert/strict';
import { approvedTarget, executeLiveDelivery, verifyLiveImage } from '../../extension/delivery/live-send.js';

const job_url = 'https://www.zhipin.com/job_detail/example.html';
const action = { id: 'a', kind: 'text', seq: 0, status: 'PENDING', attempts: 0, text: '您好' };
function fixture({ approved = true, probeJob = job_url, outcome = 'unknown', receiptOffline = false, withImage = false, canImage = true, executionMode } = {}) {
  const calls = [];
  const bodies = [];
  let pendingReceipt;
  const sha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  const image = { id: 'file', sha256, base64: 'YWJj', mime: 'image/png', name: 'resume.png' };
  const imageAction = { ...action, id: 'b', kind: 'image', seq: 1, image_id: image.id, sha256 };
  const actions = withImage ? [{ ...imageAction }, { ...action }] : [{ ...action }];
  const delivery = { id: 'd', job_url, actions, status: 'approved', expires_at: new Date(Date.now() + 60000).toISOString() };
  if (executionMode !== undefined) delivery.execution_mode = executionMode;
  const sent = [];
  let attempt = 0;
  const io = {
    api: async (path, body) => {
      calls.push(path);
      bodies.push({ path, body });
      if (path === 'pending') return { delivery: approved ? delivery : null };
      if (path === 'claim') return { delivery, lease_token: 'lease', job: { url: job_url }, actions, greeting: action.text, images: withImage ? [image] : [] };
      if (path === 'action') return { action: actions.find(item => item.id === body.action_id), attempt_token: ++attempt === 1 ? 'attempt' : `attempt-${attempt}` };
      if (path === 'image') return image;
      if (path === 'receipt') {
        if (receiptOffline) throw Error('offline');
        if (body.outcome === 'failed') {
          assert.equal(body.attempt_token, attempt === 1 ? 'attempt' : `attempt-${attempt}`);
          return { delivery: { status: attempt < 3 ? 'sending' : 'paused' } };
        }
        return { delivery: { status: body.outcome === 'unknown' ? 'unknown' : (withImage && body.action_id === 'a' ? 'sending' : 'success'), actions: [] } };
      }
      return {};
    },
    page: async (command, params) => {
      calls.push(command);
      if (command === 'probe') return { job_url: probeJob, page_url: 'https://www.zhipin.com/web/geek/chat', can_open: false, can_text: true, can_image: canImage };
      sent.push(params.action.kind);
      return { outcome, error: 'test', proof: outcome === 'confirmed' ? {} : undefined };
    },
    saveReceipt: async receipt => { pendingReceipt = receipt; },
    clearReceipt: async () => { pendingReceipt = undefined; },
    tabChanged: async () => false,
    progress: async () => {},
    wait: async () => {},
  };
  return { io, calls, bodies, delivery, sent, receipt: () => pendingReceipt };
}

test('known unsent text preparation failure preserves attempts and only permits exact draft reuse', async () => {
  const f = fixture({ executionMode: 'existing_chat', withImage: true, outcome: 'confirmed' });
  const text = f.delivery.actions.find(item => item.kind === 'text');
  Object.assign(text, { status: 'FAILED', attempts: 1, error: '无法核验输入框中的原文或可用的发送按钮。请检查页面。' });
  const page = f.io.page;
  f.io.page = async (command, params) => {
    if (command === 'send' && params.action.kind === 'text') assert.equal(params.action.reuse_existing_text, true);
    return page(command, params);
  };
  assert.equal((await executeLiveDelivery(f.io)).delivery.status, 'success');
  assert.deepEqual(f.sent, ['text', 'image']);
  assert.equal(f.calls.includes('open'), false);
});

test('a confirmed greeting is skipped when continuing with its pending resume image', async () => {
  const f = fixture({ executionMode: 'existing_chat', withImage: true, outcome: 'confirmed' });
  Object.assign(f.delivery.actions.find(item => item.kind === 'text'), { status: 'CONFIRMED', attempts: 2 });
  const page = f.io.page;
  f.io.page = async (command, args) => {
    const result = await page(command, args);
    return command === 'probe' ? { ...result, can_text: false } : result;
  };
  assert.equal((await executeLiveDelivery(f.io)).delivery.status, 'success');
  assert.deepEqual(f.sent, ['image']);
  assert.deepEqual(f.bodies.filter(item => item.path === 'action').map(item => item.body.action_id), ['b']);
  assert.equal(f.calls.includes('open'), false);
});

test('there is no claim or DOM activity without an approved pending delivery', async () => {
  const { io, calls } = fixture({ approved: false });
  await assert.rejects(executeLiveDelivery(io));
  assert.deepEqual(calls, ['pending']);
});

test('a different job cannot be claimed', async () => {
  const { io, calls } = fixture({ probeJob: job_url.replace('example', 'wrong') });
  await assert.rejects(executeLiveDelivery(io));
  assert.deepEqual(calls, ['pending', 'probe']);
});

test('cancellation before server open authorization prevents the page click', async () => {
  const { io, calls } = fixture();
  const api = io.api;
  io.api = async (path, body) => {
    if (path === 'open') {
      calls.push('authorize-open');
      assert.deepEqual(body, { delivery_id: 'd', lease_token: 'lease', job_url });
      throw new Error('投递已取消');
    }
    return api(path, body);
  };
  io.page = async command => {
    if (command === 'probe') return { job_url, can_open: true };
    assert.fail('page clicked without server authorization');
  };
  await assert.rejects(executeLiveDelivery(io), /投递已取消/);
  assert.deepEqual(calls, ['pending', 'claim', 'authorize-open', 'pause']);
});

test('unknown send is reported once and never retried', async () => {
  const { io, calls } = fixture();
  const result = await executeLiveDelivery(io);
  assert.equal(result.delivery.status, 'unknown');
  assert.equal(calls.filter(call => call === 'send').length, 1);
  assert.equal(calls.filter(call => call === 'receipt').length, 1);
});

test('explicitly pre-send failures retry at most three times using distinct attempt tokens', async () => {
  const { io, calls } = fixture({ outcome: 'failed' });
  const result = await executeLiveDelivery(io);
  assert.equal(result.delivery.status, 'paused');
  assert.equal(calls.filter(call => call === 'send').length, 3);
  assert.equal(calls.filter(call => call === 'receipt').length, 3);
});

test('a known missing image input prevents even the first greeting', async () => {
  const { io, calls } = fixture({ withImage: true, canImage: false });
  await assert.rejects(executeLiveDelivery(io), /图片/);
  assert.deepEqual(calls, ['pending', 'probe']);
});

test('the text receipt must be posted before reading and sending the approved image', async () => {
  const { io, calls, sent } = fixture({ withImage: true, outcome: 'confirmed' });
  assert.equal((await executeLiveDelivery(io)).delivery.status, 'success');
  assert.deepEqual(sent, ['text', 'image']);
  assert.deepEqual(calls.filter(call => ['action', 'image', 'send', 'receipt'].includes(call)), ['action', 'send', 'receipt', 'action', 'image', 'send', 'receipt']);
});

test('network loss retains an exact receipt without sending again', async () => {
  const { io, calls, receipt } = fixture({ receiptOffline: true });
  await assert.rejects(executeLiveDelivery(io));
  assert.equal(receipt()?.outcome, 'unknown');
  assert.equal(receipt()?.lease_token, 'lease');
  assert.equal(receipt()?.attempt_token, 'attempt');
  assert.equal(calls.filter(call => call === 'send').length, 1);
  assert.equal(calls.includes('pause'), false);
});

test('image bytes must match the approved source hash even when the server repeats the expected hash', async () => {
  const sha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  assert.equal((await verifyLiveImage({ base64: 'YWJj', mime: 'image/png', name: 'resume.png', sha256 }, sha256)).base64, 'YWJj');
  await assert.rejects(verifyLiveImage({ base64: 'YWJk', mime: 'image/png', name: 'resume.png', sha256 }, sha256));
});

test('existing-chat approval executes untouched text and every image without reopening communication', async () => {
  const f = fixture({ executionMode: 'existing_chat', withImage: true, outcome: 'confirmed' });
  f.io.expectedDeliveryId = 'd'; f.io.expectedExecutionMode = 'existing_chat';
  assert.equal((await executeLiveDelivery(f.io)).delivery.status, 'success');
  assert.deepEqual(f.sent, ['text', 'image']);
  assert.equal(f.calls.includes('open'), false);
  assert.deepEqual(f.bodies.find(item => item.path === 'claim').body,
    { delivery_id: 'd', job_url, existing_chat_verified: true });
});

test('existing-chat approval can only be claimed on an exact BOSS chat page with no opener', async () => {
  for (const probe of [
    { page_url: job_url, can_open: true, can_text: true },
    { page_url: 'https://www.zhipin.com/web/geek/chat', can_open: true, can_text: true },
    { page_url: 'https://www.zhipin.com/web/geek/chat', can_open: false, can_text: false },
    ...[undefined, '', 'https://evil.example/web/geek/chat', 'https://user@www.zhipin.com/web/geek/chat',
      'https://www.zhipin.com/web/geek/jobs', 'https://www.zhipin.com/web/geek/chat/'].map(page_url => ({ page_url, can_open: false, can_text: true })),
  ]) {
    const f = fixture({ executionMode: 'existing_chat', withImage: true });
    f.io.page = async command => { f.calls.push(command); assert.equal(command, 'probe'); return { job_url, can_image: true, ...probe }; };
    await assert.rejects(executeLiveDelivery(f.io), /原聊天|会话/);
    assert.deepEqual(f.calls, ['pending', 'probe']);
  }
});

test('existing-chat recovery refuses any previously attempted or nonpending approved action', async () => {
  for (const change of [{ status: 'CONFIRMED' }, { status: 'UNKNOWN' }, { status: 'IN_FLIGHT' },
    { status: 'FAILED' }, { attempts: 1 }, { attempts: '0' }, { attempts: undefined }]) {
    const f = fixture({ executionMode: 'existing_chat', withImage: true });
    Object.assign(f.delivery.actions[0], change);
    await assert.rejects(executeLiveDelivery(f.io), /未执行|动作|恢复/);
    assert.deepEqual(f.calls, ['pending']);
  }
});

test('pending replacement or execution-mode change after identity verification cannot be claimed', async () => {
  for (const expected of [{ expectedDeliveryId: 'other' }, { expectedExecutionMode: 'initial' }]) {
    const f = fixture({ executionMode: 'existing_chat' }); Object.assign(f.io, expected);
    await assert.rejects(executeLiveDelivery(f.io), /改变|变化|不一致/);
    assert.deepEqual(f.calls, ['pending']);
  }
});

test('unknown explicit execution modes never become send targets or start DOM actions', async () => {
  for (const executionMode of ['new_chat', '', null, 'other']) {
    const f = fixture({ executionMode });
    assert.equal(approvedTarget(f.delivery), null);
    await assert.rejects(executeLiveDelivery(f.io), /模式/);
    assert.deepEqual(f.calls, ['pending']);
  }
});

test('a mode mismatch in a claim pauses its lease before any open or send action', async () => {
  for (const [pendingMode, claimedMode] of [['existing_chat', undefined], ['existing_chat', 'other'], [undefined, 'existing_chat']]) {
    const f = fixture({ executionMode: pendingMode, withImage: true });
    const api = f.io.api;
    f.io.api = async (path, body) => {
      const result = await api(path, body);
      if (path === 'claim') return { ...result, delivery: { ...result.delivery, execution_mode: claimedMode } };
      return result;
    };
    await assert.rejects(executeLiveDelivery(f.io), /模式|不一致/);
    assert.deepEqual(f.calls, ['pending', 'probe', 'claim', 'pause']);
    assert.deepEqual(f.sent, []);
  }
});

test('a resumed claim with an attempted, unknown or unexpectedly confirmed action is paused without sending', async () => {
  for (const change of [{ status: 'UNKNOWN' }, { status: 'CONFIRMED' }, { status: 'FAILED' }, { attempts: 1 }]) {
    const f = fixture({ executionMode: 'existing_chat', withImage: true });
    const api = f.io.api;
    f.io.api = async (path, body) => {
      const result = await api(path, body);
      if (path === 'claim') return { ...result, actions: result.actions.map((item, index) => index ? item : { ...item, ...change }) };
      return result;
    };
    await assert.rejects(executeLiveDelivery(f.io), /未执行|动作|恢复/);
    assert.deepEqual(f.calls, ['pending', 'probe', 'claim', 'pause']);
    assert.deepEqual(f.sent, []);
  }
});

test('a resumed flow that leaves the chat after claiming pauses before authorizing any action', async () => {
  const f = fixture({ executionMode: 'existing_chat', withImage: true });
  const page = f.io.page;
  let probes = 0;
  f.io.page = async (command, params) => {
    const result = await page(command, params);
    return command === 'probe' && ++probes > 1 ? { ...result, page_url: job_url, can_open: true } : result;
  };
  await assert.rejects(executeLiveDelivery(f.io), /原聊天|会话/);
  assert.equal(f.calls.includes('action'), false);
  assert.equal(f.calls.includes('open'), false);
  assert.equal(f.calls.at(-1), 'pause');
  assert.deepEqual(f.sent, []);
});

test('approvedTarget preserves only the recognized existing-chat mode and never reauthorizes drafts or expired rows', () => {
  const f = fixture({ executionMode: 'existing_chat' });
  assert.equal(approvedTarget(f.delivery).execution_mode, 'existing_chat');
  assert.equal(Object.hasOwn(approvedTarget(fixture().delivery), 'execution_mode'), false);
  assert.equal(approvedTarget({ ...f.delivery, status: 'draft' }), null);
  assert.equal(approvedTarget({ ...f.delivery, expires_at: '2000-01-01T00:00:00Z' }), null);
});
