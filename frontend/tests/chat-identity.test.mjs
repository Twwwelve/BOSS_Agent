import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { identityPage } from '../../extension/verification/chat-identity-page.js';
import { liveBossPage } from '../../extension/delivery/live-page.js';

const page = 'https://www.zhipin.com/web/geek/chat';
const job = 'https://www.zhipin.com/job_detail/confirmed-job.html';
const key = '__BOSS_AGENT_CHAT_IDENTITY_V1__';
function fixture() {
  globalThis[key]?.clear();
  const { document, HTMLElement, Event } = parseHTML(`<html><body><div class="chat-container"><div class="chat-conversation">
    <div class="top-info-content"><div class="chat-position-content"><div class="left-content">同公司同标题</div>
    <div class="right-content"><span>查看职位</span></div></div></div>
    <div class="chat-record">私密聊天正文</div><div class="chat-controls"><input type="file" accept="image/png" hidden></div>
    <div class="editor-container"><div class="chat-input" contenteditable="true"></div><button type="send">发送</button></div>
    </div></div></body></html>`);
  HTMLElement.prototype.getClientRects = function () { return this.closest('[hidden]') ? [] : [{}]; };
  globalThis.getComputedStyle = () => ({ visibility: 'visible', opacity: '1' });
  globalThis.Event = Event;
  let clicks = 0, sends = 0;
  document.querySelector('.right-content').onclick = () => clicks++;
  document.querySelector('button').onclick = () => sends++;
  return { doc: document, Event, root: document.querySelector('.chat-conversation'),
    top: document.querySelector('.top-info-content'), clicks: () => clicks, sends: () => sends };
}
const begin = f => identityPage('begin', {}, f.doc, page);
const complete = (f, challenge, url = job) => identityPage('complete', { challenge, job_url: url }, f.doc, page);
const probe = f => liveBossPage('probe', {}, f.doc, page);
async function bind(f) {
  const started = begin(f);
  assert.equal(started.ok, true);
  assert.equal(complete(f, started.challenge).ok, true);
  return started;
}

test('view-job click reaches the inner text handler and bubbles to the outer control', () => {
  const f = fixture();
  const wrapper = f.doc.querySelector('.right-content');
  const text = wrapper.querySelector('span');
  const events = [];
  text.addEventListener('click', event => events.push(['inner', event.target === text, event.bubbles]));
  wrapper.addEventListener('click', event => events.push(['outer', event.target === text, event.bubbles]));
  assert.equal(begin(f).ok, true);
  assert.deepEqual(events, [['inner', true, true], ['outer', true, true]]);
  assert.equal(f.clicks(), 1);
  assert.equal(f.sends(), 0);
});

test('two view-job text controls within one wrapper remain ambiguous', () => {
  const f = fixture();
  f.doc.querySelector('.right-content').innerHTML = '<a><span>查看职位</span></a><a><span>查看职位</span></a>';
  assert.equal(begin(f).ok, false);
  assert.equal(f.clicks(), 0);
});

test('nested text resolves to one deepest target while history copies are excluded', () => {
  const f = fixture();
  const wrapper = f.doc.querySelector('.right-content');
  wrapper.innerHTML = '<span><span class="view-job-label">查看职位</span></span>';
  f.doc.querySelector('.chat-record').innerHTML = '<div class="right-content"><span>查看职位</span></div>';
  let target;
  wrapper.addEventListener('click', event => { target = event.target; });
  assert.equal(begin(f).ok, true);
  assert.equal(target?.className, 'view-job-label');
  assert.equal(f.clicks(), 1);
});

test('begin only clicks the fixed view-job control; completion grants scoped identity without sending', async () => {
  const f = fixture();
  const started = begin(f);
  assert.deepEqual(Object.keys(started).sort(), ['challenge', 'expires_at', 'ok']);
  assert.match(started.challenge, /^[a-f0-9]{32}$/);
  assert.ok(Date.parse(started.expires_at) - Date.now() <= 300000);
  assert.equal(f.clicks(), 1);
  assert.equal((await probe(f)).job_url, '');
  const done = complete(f, started.challenge);
  assert.deepEqual(Object.keys(done).sort(), ['expires_at', 'job_url', 'ok']);
  assert.equal(done.job_url, job);
  const result = await probe(f);
  assert.equal(result.job_url, job);
  assert.equal(result.can_text, true);
  assert.equal(result.can_image, true);
  assert.equal(f.sends(), 0);
  assert.equal(f.doc.querySelector('.chat-input').textContent, '');
  assert.equal(JSON.stringify({ started, done, result }).includes('私密聊天'), false);
  assert.equal(JSON.stringify({ started, done, result }).includes('同公司'), false);
});

test('new begin invalidates the previous challenge and completed identity cannot be overwritten', async () => {
  const f = fixture();
  const old = begin(f);
  const current = begin(f);
  assert.notEqual(old.challenge, current.challenge);
  assert.equal(complete(f, old.challenge).ok, false);
  assert.equal((await probe(f)).job_url, '');
  assert.equal(complete(f, current.challenge).ok, true);
  assert.equal(complete(f, current.challenge, job.replace('confirmed', 'other')).ok, false);
  assert.equal((await probe(f)).job_url, job);
});

test('complete rejects noncanonical URLs and an absent challenge', () => {
  for (const url of ['http://www.zhipin.com/job_detail/a.html', 'https://evil.example/job_detail/a.html',
    'https://www.zhipin.com@evil.example/job_detail/a.html', job + '?x=1', job + '#anchor', job + '\n',
    '/job_detail/a.html', 'https://www.zhipin.com/web/geek/chat', 'javascript:alert(1)']) {
    const f = fixture();
    const started = begin(f);
    assert.equal(complete(f, started.challenge, url).ok, false, url);
  }
  const f = fixture();
  assert.equal(complete(f, 'not-created').ok, false);
});

test('header mutation including a same-text replacement or reverted change rejects completion synchronously', () => {
  for (const mutate of [f => { f.top.innerHTML = f.top.innerHTML; }, f => {
    const text = f.doc.querySelector('.left-content');
    text.textContent = '另一个岗位'; text.textContent = '同公司同标题';
  }]) {
    const f = fixture();
    const started = begin(f);
    mutate(f);
    assert.equal(complete(f, started.challenge).ok, false);
  }
});

test('expired challenges and same-tab navigation cannot complete', () => {
  const f = fixture();
  const started = begin(f);
  const realNow = Date.now;
  try {
    Date.now = () => Date.parse(started.expires_at) + 1;
    assert.equal(complete(f, started.challenge).ok, false);
  } finally { Date.now = realNow; }
  const next = begin(f);
  assert.equal(identityPage('complete', { challenge: next.challenge, job_url: job }, f.doc, job).ok, false);
});

test('trusted interaction invalidates a binding while synthetic events do not', async () => {
  for (const type of ['click', 'keydown']) {
    const f = fixture();
    await bind(f);
    f.doc.dispatchEvent(new f.Event(type, { bubbles: true }));
    assert.equal((await probe(f)).job_url, job);
    const trusted = new f.Event(type, { bubbles: true });
    Object.defineProperty(trusted, 'isTrusted', { value: true });
    f.doc.dispatchEvent(trusted);
    assert.equal((await probe(f)).job_url, '');
  }
});

test('a disconnected source, replacement header, second chat or hidden source cannot retain binding', async () => {
  for (const mutate of [f => f.root.remove(), f => { f.top.outerHTML = f.top.outerHTML; },
    f => f.doc.body.insertAdjacentHTML('beforeend', f.root.outerHTML), f => f.root.setAttribute('hidden', '')]) {
    const f = fixture();
    await bind(f);
    mutate(f);
    assert.equal((await probe(f)).job_url, '');
    assert.equal(f.sends(), 0);
  }
});

test('ordinary message updates do not read chat bodies or invalidate unchanged header identity', async () => {
  const f = fixture();
  await bind(f);
  const history = f.doc.querySelector('.chat-record');
  history.textContent = '新的私密消息';
  Object.defineProperty(history, 'innerText', { get() { throw new Error('must not inspect message body'); } });
  assert.equal((await probe(f)).job_url, job);
});

test('changing only the recruiter presence icon source preserves the bound job', async () => {
  const f = fixture();
  f.top.insertAdjacentHTML('afterbegin', '<div class="user-info-wrap"><img class="chat-online-stats" src="online.svg"></div>');
  await bind(f);
  f.doc.querySelector('.chat-online-stats').setAttribute('src', 'offline.svg');
  assert.equal((await probe(f)).job_url, job);
  f.doc.querySelector('.left-content').textContent = '另一个岗位';
  assert.equal((await probe(f)).job_url, '');
});

test('a visible href conflict is explicitly rejected, never hidden by the identity bridge', async () => {
  const f = fixture();
  await bind(f);
  f.doc.querySelector('.chat-position-content').insertAdjacentHTML('beforeend', '<a href="/job_detail/other-job.html">查看职位</a>');
  const result = await probe(f);
  assert.equal(result.job_url, '');
  assert.match(result.notes[0], /不一致/);
  assert.equal(result.can_text, false);
  const attempt = await liveBossPage('send', { job_url: job, action: { kind: 'text', text: '禁止发送' } }, f.doc, page);
  assert.equal(attempt.outcome, 'failed');
  assert.equal(f.sends(), 0);
  assert.equal(f.doc.querySelector('.chat-input').textContent, '');
});

test('a bound same-title conversation cannot send to a different confirmed job', async () => {
  const f = fixture();
  await bind(f);
  const result = await liveBossPage('send', { job_url: job.replace('confirmed', 'other'), action: { kind: 'text', text: '禁止发送' } }, f.doc, page);
  assert.equal(result.outcome, 'failed');
  assert.equal(f.sends(), 0);
  assert.equal(f.doc.querySelector('.chat-input').textContent, '');
});

test('ambiguous view controls, history cards and blocked pages never click', () => {
  for (const mutate of [f => f.doc.querySelector('.chat-position-content').insertAdjacentHTML('beforeend', '<button>查看职位</button>'),
    f => f.doc.querySelector('.chat-record').append(f.top),
    f => f.doc.body.insertAdjacentHTML('beforeend', '<div class="login-dialog">请登录</div>')]) {
    const f = fixture(); mutate(f);
    assert.equal(begin(f).ok, false);
    assert.equal(f.clicks(), 0);
  }
});

test('clear removes current binding and permits a fresh independent challenge', async () => {
  const f = fixture(); await bind(f);
  assert.deepEqual(identityPage('clear', {}, f.doc, page), { ok: true });
  assert.equal((await probe(f)).job_url, '');
  assert.equal(begin(f).ok, true);
});
