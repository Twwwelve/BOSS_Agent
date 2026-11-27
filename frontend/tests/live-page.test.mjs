import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { liveBossPage } from '../../extension/delivery/live-page.js';

const url = 'https://www.zhipin.com/job_detail/example.html';
const own = (id, text = '您好', ack = '未读') => `<li class="message-item item-myself" ${id ? 'data-message-id="' + id + '"' : ''}><span class="text-content">${text}</span><span class="message-status">${ack}</span></li>`;
function fixture({ card = '/job_detail/example.html?private=secret', history = '', detail = '' } = {}) {
  const { document, HTMLElement, Event } = parseHTML(`<html><body>${detail}<section class="chat-box"><div class="chat-job-card"><a href="${card}">同名岗位</a></div><ul class="message-list">${history}</ul><div class="chat-input"><div id="chat-input" contenteditable="true"></div><button class="btn-send">发送</button></div></section></body></html>`);
  HTMLElement.prototype.getClientRects = function () { return this.closest('[hidden]') ? [] : [{}]; };
  globalThis.getComputedStyle = () => ({ visibility: 'visible', opacity: '1' });
  globalThis.Event = Event;
  return document;
}
const textAction = { kind: 'text', text: '您好' };

test('availability distinguishes a closed job from login, unrelated text and an enabled contact entry', async () => {
  const doc = fixture();
  const check = (markup, page = url) => {
    doc.body.innerHTML = markup;
    return liveBossPage('availability', { job_url: url, allow_linked_tab: true }, doc, page);
  };
  assert.deepEqual(await check('<div class="page-error"><p>该职位已关闭</p></div>'), { status: 'closed' });
  assert.deepEqual(await check('<div class="job-banner"><button>立即沟通</button><div class="job-description"><p>职位已下架</p></div></div>'), { status: 'open' });
  assert.deepEqual(await check('<div class="job-banner"><button>继续沟通</button></div>'), { status: 'open' });
  assert.deepEqual(await check('<div class="job-banner"><button disabled>立即沟通</button></div>'), { status: 'unknown' });
  assert.deepEqual(await check('<div class="login-dialog"></div><h2>该职位已关闭</h2>'), { status: 'unknown' });
  assert.deepEqual(await check('<h2>该职位已关闭</h2>', url.replace('example', 'other')), { status: 'unknown' });
});

test('upload receipt follows a single new delivered image after platform re-encoding', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('platform-encoded-file', { headers: { 'content-type': 'image/jpeg' } }));
  globalThis.DataTransfer = class { files = []; items = { add: file => this.files.push(file) }; };
  const sha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  const image = '<li class="message-item item-myself"><div class="message-content"><img src="https://imgaz.bosszhipin.com/new.jpg"><i class="message-status">送达</i></div></li>';
  for (const mode of ['append', 'replace', 'prepend', 'multiple', 'pending', 'failed']) {
    const doc = fixture({ history: own(null, 'old greeting', '送达') });
    doc.querySelector('.chat-input').insertAdjacentHTML('beforeend', '<input type="file" accept="image/*">');
    doc.querySelector('input').onchange = () => {
      const list = doc.querySelector('.message-list');
      if (mode === 'replace') list.innerHTML = own(null, 'old greeting', '送达');
      const bubble = mode === 'pending' ? image.replace('送达', '上传中') : mode === 'failed' ? image.replace('送达', '发送失败') : image;
      list.insertAdjacentHTML(mode === 'prepend' ? 'afterbegin' : 'beforeend', bubble);
      if (mode === 'multiple') list.insertAdjacentHTML('beforeend', image.replace('new.jpg', 'other.jpg'));
    };
    const result = await liveBossPage('send', { job_url: url, action: { id: 'test-image', kind: 'image', sha256,
      image: { base64: 'YWJj', name: 'resume.jpg', mime: 'image/jpeg', sha256 } } }, doc, url, { timeout: 30 });
    assert.equal(result.outcome, mode === 'append' ? 'confirmed' : 'unknown', mode);
    if (mode === 'append') {
      assert.equal(result.proof.image_binding, 'upload_dom');
      assert.equal(result.proof.image_sha256, sha256);
    }
  }
});

test('instant delivered text uses a fresh full timestamp and cleared editor without requiring pending', async () => {
  for (const id of ['instant', null]) {
    const doc = fixture();
    doc.querySelector('button').onclick = () => {
      doc.querySelector('#chat-input').textContent = '';
      doc.querySelector('.message-list').insertAdjacentHTML('beforeend', own(id, '您好', '送达')
        .replace('<li ', `<li data-message-time="${Date.now()}" `));
    };
    const result = await liveBossPage('send', { job_url: url, action: textAction }, doc, url, { timeout: 20 });
    assert.equal(result.outcome, 'confirmed', result.error);
  }
});

test('instant acknowledgement cannot accept missing, old, future or ambiguous timestamps', async () => {
  for (const timestamp of ['', '2025-01-01T00:00:00Z', String(Date.now() + 60000)]) {
    const doc = fixture();
    doc.querySelector('button').onclick = () => {
      doc.querySelector('#chat-input').textContent = '';
      doc.querySelector('.message-list').innerHTML = own('history', '您好', '送达')
        .replace('<li ', `<li data-message-time="${timestamp}" `);
    };
    assert.equal((await liveBossPage('send', { job_url: url, action: textAction }, doc, url, { timeout: 10 })).outcome, 'unknown');
  }
});

test('real DOM without message IDs or timestamps confirms one appended exact bubble after editor clears', async () => {
  const doc = fixture({ history: own(null, 'platform greeting', '送达') });
  doc.querySelector('button').onclick = () => {
    doc.querySelector('#chat-input').textContent = '';
    doc.querySelector('.message-list').insertAdjacentHTML('beforeend', own(null, '您好', '送达'));
  };
  const result = await liveBossPage('send', { job_url: url, action: textAction }, doc, url, { timeout: 20 });
  assert.equal(result.outcome, 'confirmed', result.error);
  assert.equal(result.proof.text_binding, 'fresh_dom');
});

test('fresh DOM fallback refuses replaced history, prepended history and multiple new messages', async () => {
  for (const mode of ['replace', 'prepend', 'multiple']) {
    const doc = fixture({ history: own(null, 'platform greeting', '送达') });
    doc.querySelector('button').onclick = () => {
      doc.querySelector('#chat-input').textContent = '';
      const list = doc.querySelector('.message-list');
      if (mode === 'replace') list.innerHTML = own(null, 'platform greeting', '送达') + own(null);
      else list.insertAdjacentHTML(mode === 'prepend' ? 'afterbegin' : 'beforeend', own(null) + (mode === 'multiple' ? own(null, 'other') : ''));
    };
    assert.equal((await liveBossPage('send', { job_url: url, action: textAction }, doc, url, { timeout: 10 })).outcome, 'unknown');
  }
});

test('text preparation waits for a delayed enabled button and preserves an exact failed draft', async () => {
  for (const reuse of [false, true]) {
    const doc = fixture(), editor = doc.querySelector('#chat-input'), button = doc.querySelector('button');
    let clicks = 0;
    if (reuse) editor.textContent = textAction.text;
    button.classList.add('disabled');
    editor.addEventListener('input', () => setTimeout(() => button.classList.remove('disabled'), 120));
    button.onclick = () => { clicks++; doc.querySelector('.message-list').innerHTML = own('new', '您好', '发送中');
      setTimeout(() => { doc.querySelector('.message-status').textContent = '送达'; }, 5); };
    const result = await liveBossPage('send', { job_url: url, action: { ...textAction, reuse_existing_text: reuse } }, doc, url, { timeout: 100 });
    assert.equal(result.outcome, 'confirmed', result.error);
    assert.equal(clicks, 1); assert.equal(editor.textContent, '您好');
  }
});

test('a preflight retry never resends text already present in chat history', async () => {
  const doc = fixture({ history: own('existing', '您好', '送达') });
  let clicks = 0; doc.querySelector('button').onclick = () => clicks++;
  const result = await liveBossPage('send', { job_url: url, action: { ...textAction, reuse_existing_text: true } }, doc, url);
  assert.equal(result.outcome, 'failed'); assert.match(result.error, /不能重复发送/);
  assert.equal(clicks, 0); assert.equal(doc.querySelector('#chat-input').textContent, '');
});

test('unavailable send button and changed draft never trigger sending', async () => {
  for (const different of [false, true]) {
    const doc = fixture(), button = doc.querySelector('button');
    let clicks = 0; button.onclick = () => clicks++;
    button.classList.add('disabled');
    if (different) doc.querySelector('#chat-input').textContent = '用户其他草稿';
    const result = await liveBossPage('send', { job_url: url, action: { ...textAction, reuse_existing_text: true } }, doc, url, { prepareTimeout: 30 });
    assert.equal(result.outcome, 'failed'); assert.equal(clicks, 0);
    assert.match(result.error, different ? /已有内容/ : /发送按钮仍不可用/);
  }
});

test('chat identity wins over the surrounding detail and a same-title job cannot be sent', async () => {
  const doc = fixture({ card: '/job_detail/another.html' });
  let clicks = 0;
  doc.querySelector('button').onclick = () => clicks++;
  const result = await liveBossPage('send', { job_url: url, action: textAction }, doc, url);
  assert.equal(result.outcome, 'failed');
  assert.equal(clicks, 0);
});

test('probe only reports capabilities and canonical URLs, without chat content or tracking fields', async () => {
  const doc = fixture({ history: own('old', 'private chat') });
  const result = await liveBossPage('probe', {}, doc, url + '?sensitive=yes');
  assert.equal(result.job_url, url);
  assert.equal(result.can_text, true);
  assert.equal(result.can_ack, true);
  assert.equal(JSON.stringify(result).includes('private'), false);
  assert.equal(JSON.stringify(result).includes('sensitive'), false);
  assert.equal(result.diagnostics, undefined);
});

test('a job link in chat history does not establish current conversation identity', async () => {
  const doc = fixture();
  const card = doc.querySelector('.chat-job-card');
  doc.querySelector('.message-list').innerHTML = `<li class="message-item"><div class="job-card">${card.innerHTML}</div></li>`;
  card.remove();
  const result = await liveBossPage('probe', {}, doc, url);
  assert.equal(result.job_url, '');
  assert.equal(result.can_text, false);
});

function explicitToolbarFixture(imageAttributes = 'accept="image/gif,image/jpeg,image/jpg,image/png"') {
  const doc = fixture();
  doc.querySelector('.chat-input').outerHTML = `<div class="editor-container">
    <div id="chat-input" contenteditable="true"></div><button type="send">发送</button></div>
    <div class="btn-sendimg" aria-label="发送图片"><input type="file" ${imageAttributes} hidden></div>`;
  return doc;
}

test('a verified chat recognizes editor-container and its dedicated image toolbar without page actions', async () => {
  const doc = explicitToolbarFixture();
  let actions = 0;
  doc.querySelector('button').onclick = () => actions++;
  doc.querySelector('input').onchange = () => actions++;
  const result = await liveBossPage('probe', {}, doc, 'https://www.zhipin.com/web/geek/chat');
  assert.equal(result.job_url, url);
  assert.equal(result.can_text, true);
  assert.equal(result.can_image, true);
  assert.equal(actions, 0);
  assert.equal(doc.querySelector('#chat-input').textContent, '');
  doc.querySelector('.chat-job-card').remove();
  const unbound = await liveBossPage('probe', {}, doc, 'https://www.zhipin.com/web/geek/chat');
  assert.equal(unbound.job_url, '');
  assert.equal(unbound.can_text, false);
  assert.equal(unbound.can_image, false);
});

test('editor and image toolbar scopes outside the verified conversation do not grant capabilities', async () => {
  const doc = fixture();
  const chat = doc.querySelector('.chat-box');
  doc.querySelector('.chat-input').outerHTML = '<div id="chat-input" contenteditable="true"></div><button type="send">发送</button><input type="file" accept="image/png" hidden>';
  const outer = doc.createElement('div');
  outer.className = 'editor-container btn-sendimg';
  outer.setAttribute('aria-label', '发送图片');
  chat.replaceWith(outer);
  outer.append(chat);
  const result = await liveBossPage('probe', {}, doc, 'https://www.zhipin.com/web/geek/chat');
  assert.equal(result.job_url, url);
  assert.equal(result.can_text, false);
  assert.equal(result.can_image, false);
});

test('dedicated image toolbar still rejects attachments, non-images, multiple selection and ambiguous controls', async () => {
  for (const attributes of ['accept="application/pdf"', 'accept="image/png,application/pdf"',
    'accept="image/png" name="resume"', 'accept="image/png" aria-label="简历附件"',
    'accept="image/png" multiple']) {
    const doc = explicitToolbarFixture(attributes);
    const result = await liveBossPage('probe', {}, doc, 'https://www.zhipin.com/web/geek/chat');
    assert.equal(result.can_text, true, attributes);
    assert.equal(result.can_image, false, attributes);
  }
  const attached = explicitToolbarFixture('accept="image/png"');
  attached.querySelector('.btn-sendimg').setAttribute('aria-label', '发送简历附件');
  assert.equal((await liveBossPage('probe', {}, attached, 'https://www.zhipin.com/web/geek/chat')).can_image, false);
  const duplicate = explicitToolbarFixture('accept="image/png"');
  duplicate.querySelector('.btn-sendimg').insertAdjacentHTML('beforeend', '<input type="file" accept="image/png" hidden>');
  duplicate.querySelector('.editor-container').insertAdjacentHTML('beforeend', '<button type="send">发送</button>');
  const result = await liveBossPage('probe', {}, duplicate, 'https://www.zhipin.com/web/geek/chat');
  assert.equal(result.can_text, false);
  assert.equal(result.can_image, false);
});

test('explicit probe diagnostics describe unfamiliar chat controls without sending or exposing content', async () => {
  const doc = fixture({ history: own('old', 'private-message-123') });
  doc.body.innerHTML = `<section class="new-chat-main"><header class="new-chat-header">
    <div>private-recruiter-name</div><a class="view-job" href="/job_detail/example.html?tracking=secret">查看职位</a>
    </header><div class="new-message-list"><div class="new-bubble"><span>private-message-123</span><i>送达</i></div></div>
    <footer class="new-chat-footer"><textarea class="new-editor">private-input-draft</textarea>
    <input type="file" accept="image/png,image/jpeg" hidden><button class="send-new">发送</button></footer></section>`;
  let clicks = 0;
  doc.querySelector('button').onclick = () => clicks++;
  const result = await liveBossPage('probe', { diagnostics: true }, doc, 'https://www.zhipin.com/web/geek/chat?private=yes');
  assert.equal(result.job_url, '', 'diagnostics must not grant identity to unknown chat markup');
  assert.equal(result.can_text, false);
  assert.equal(clicks, 0);
  assert.equal(result.diagnostics.version, 1);
  const nodes = result.diagnostics.nodes;
  assert(nodes.some(node => node.kind === 'job_link' && node.label === '查看职位' && node.job_url === url));
  assert(nodes.some(node => node.kind === 'editor' && node.tag === 'textarea' && node.parent_classes.includes('new-chat-footer')));
  assert(nodes.some(node => node.kind === 'file' && node.accept === 'image/png,image/jpeg'));
  assert(nodes.some(node => node.kind === 'status' && node.label === '送达'));
  assert(nodes.some(node => node.kind === 'container' && node.class_name === 'new-chat-main'));
  const encoded = JSON.stringify(result);
  for (const secret of ['private-message-123', 'private-recruiter-name', 'private-input-draft', 'tracking=secret', 'private=yes'])
    assert.equal(encoded.includes(secret), false);
  assert.equal(doc.querySelector('textarea').value, 'private-input-draft');
});

test('diagnostics can see plain view-job controls and frame boundaries without guessing identity', async () => {
  const doc = fixture();
  doc.body.innerHTML = `<section class="im-main"><div class="op-job">查看职位</div>
    <span class="op-job-secondary">查看岗位</span><iframe src="https://www.zhipin.com/chat?token=private-frame-token"></iframe>
    <span>private-message-content</span></section>`;
  const result = await liveBossPage('probe', { diagnostics: true }, doc, 'https://www.zhipin.com/web/geek/chat');
  assert.equal(result.job_url, '');
  assert.equal(result.can_text, false);
  assert(result.diagnostics.nodes.some(node => node.kind === 'job_link' && node.tag === 'div' && node.class_name === 'op-job' && node.label === '查看职位' && node.job_url === ''));
  assert(result.diagnostics.nodes.some(node => node.kind === 'job_link' && node.tag === 'span' && node.label === '查看岗位'));
  assert(result.diagnostics.nodes.some(node => node.kind === 'container' && node.tag === 'iframe'));
  assert.equal(JSON.stringify(result).includes('private-frame-token'), false);
  assert.equal(JSON.stringify(result).includes('private-message-content'), false);
});

test('probe diagnostics are bounded and do not include unrelated navigation or unsafe job links', async () => {
  const doc = fixture();
  doc.body.innerHTML = '<section class="new-chat-main">' +
    '<a href="https://evil.example/job_detail/example.html">查看职位</a>' +
    '<a href="https://www.zhipin.com/settings?secret=yes">私人页面导航</a>' +
    '<input type="password" value="private-password">' +
    '<div class="chat-editor" contenteditable="true">private-draft</div>'.repeat(100) + '</section>';
  const result = await liveBossPage('probe', { diagnostics: true }, doc, 'https://www.zhipin.com/web/geek/chat');
  assert(result.diagnostics.nodes.length <= 60);
  assert(result.diagnostics.nodes.every(node => node.class_name.length <= 300 && node.parent_classes.length <= 4));
  assert.equal(JSON.stringify(result).includes('evil.example'), false);
  assert.equal(JSON.stringify(result).includes('private-password'), false);
  assert.equal(JSON.stringify(result).includes('private-draft'), false);
});

test('image confirmation tracks the exact outgoing preview bytes into the acknowledged own bubble', async () => {
  const media = (id, src) => `<li class="message-item item-myself" data-message-id="${id}"><span class="image-content"><img src="${src}"></span><span class="message-status">已读</span></li>`;
  const doc = fixture({ history: media('old', 'https://cdn.example/old.png') });
  doc.querySelector('.chat-input').insertAdjacentHTML('beforeend', '<input id="image-file" type="file" accept="image/*" hidden><input id="resume-file" name="resume" type="file" accept="image/*" aria-label="简历附件">');
  globalThis.DataTransfer = class {
    files = [];
    items = { add: file => this.files.push(file) };
  };
  const image = doc.querySelector('#image-file');
  image.onchange = () => {
    assert.equal(image.files[0].name, 'resume.png');
    doc.querySelector('.message-list').insertAdjacentHTML('beforeend', media('new', 'data:image/png;base64,YWJj').replace('已读', '上传中'));
    setTimeout(() => {
      doc.querySelector('[data-message-id="new"] img').setAttribute('src', 'https://cdn.example/new.png');
      doc.querySelector('[data-message-id="new"] .message-status').textContent = '已读';
    }, 5);
  };
  doc.querySelector('#resume-file').onchange = () => assert.fail('resume gate was used');
  const sha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  const result = await liveBossPage('send', { job_url: url, action: { kind: 'image', sha256, image: { base64: 'YWJj', name: 'resume.png', mime: 'image/png', sha256 } } }, doc, url, { timeout: 50 });
  assert.equal(result.outcome, 'confirmed', result.error);
  assert.equal(result.proof.content_sha256, sha256);
  assert.equal(result.proof.ack, 'read');
  assert.equal(result.proof.image_binding, 'source_bytes');
  assert.equal(result.proof.image_sha256, sha256);
});

test('an unrelated acknowledged HTTPS image cannot confirm the approved image', async () => {
  const doc = fixture();
  doc.querySelector('.chat-input').insertAdjacentHTML('beforeend', '<input type="file" accept="image/*">');
  globalThis.DataTransfer = class {
    files = [];
    items = { add: file => this.files.push(file) };
  };
  doc.querySelector('input').onchange = () => {
    doc.querySelector('.message-list').insertAdjacentHTML('beforeend',
      '<li class="message-item item-myself" data-message-id="other"><span class="image-content"><img src="https://cdn.example/other.png"></span><span class="message-status">已读</span></li>');
  };
  const sha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  const result = await liveBossPage('send', { job_url: url, action: { kind: 'image', sha256, image: { base64: 'YWJj', name: 'resume.png', mime: 'image/png', sha256 } } }, doc, url, { timeout: 20 });
  assert.equal(result.outcome, 'unknown');
  assert.match(result.error, /新消息:1，送达:1，本地预览:0，原图匹配:0/);
});

test('image receipt follows a hash-matched preview through an ID change in the same bubble', async () => {
  const doc = fixture({ history: '<li class="message-item item-myself"><div class="message-content"><img src="https://cdn.example/old.jpg"><i class="message-status">已读</i></div></li>' });
  doc.querySelector('.chat-input').insertAdjacentHTML('beforeend', '<input type="file" accept="image/*">');
  globalThis.DataTransfer = class {
    files = [];
    items = { add: file => this.files.push(file) };
  };
  doc.querySelector('input').onchange = () => {
    const list = doc.querySelector('.message-list');
    list.insertAdjacentHTML('beforeend', '<li class="message-item item-myself"><div class="message-content"><img src="data:image/png;base64,YWJj"><i class="message-status">上传中</i></div></li>');
    const outgoing = list.lastElementChild;
    setTimeout(() => {
      outgoing.setAttribute('data-message-id', 'server-id');
      outgoing.querySelector('img').setAttribute('src', 'https://cdn.example/new.jpg');
      outgoing.querySelector('i').textContent = '送达';
    }, 10);
  };
  const sha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  const result = await liveBossPage('send', { job_url: url, action: { kind: 'image', sha256, image: { base64: 'YWJj', name: 'resume.png', mime: 'image/png', sha256 } } }, doc, url, { timeout: 100 });
  assert.equal(result.outcome, 'confirmed', result.error);
  assert.equal(result.proof.image_sha256, sha256);
  assert.equal(result.proof.ack, 'sent');
});

test('a removed local preview cannot establish proof for another acknowledged bubble', async () => {
  const doc = fixture();
  doc.querySelector('.chat-input').insertAdjacentHTML('beforeend', '<input type="file" accept="image/*">');
  globalThis.DataTransfer = class {
    files = [];
    items = { add: file => this.files.push(file) };
  };
  doc.querySelector('input').onchange = () => {
    const list = doc.querySelector('.message-list');
    list.insertAdjacentHTML('beforeend', '<li class="message-item item-myself"><div class="message-content"><img src="data:image/png;base64,YWJj"><i class="message-status">上传中</i></div></li>');
    const preview = list.lastElementChild;
    setTimeout(() => {
      preview.remove();
      list.insertAdjacentHTML('beforeend', '<li class="message-item item-myself" data-message-id="different"><div class="message-content"><img src="https://cdn.example/different.jpg"><i class="message-status">送达</i></div></li>');
    }, 10);
  };
  const sha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  const result = await liveBossPage('send', { job_url: url, action: { kind: 'image', sha256, image: { base64: 'YWJj', name: 'resume.png', mime: 'image/png', sha256 } } }, doc, url, { timeout: 60 });
  assert.equal(result.outcome, 'unknown');
  assert.match(result.error, /新消息:1，送达:1，本地预览:1，原图匹配:1/);
});

test('without a stable history baseline remote images still require exact bytes', async t => {
  const urlInChat = 'https://imgaz.bosszhipin.com/fixture.jpg?sig=private';
  let deliveredBytes = 'abc';
  const fetchImage = t.mock.method(globalThis, 'fetch', async (source, options) => {
    assert.equal(source, urlInChat);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.referrerPolicy, 'no-referrer');
    return new Response(deliveredBytes, { headers: { 'content-type': 'image/jpeg' } });
  });
  const sha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  const action = { kind: 'image', sha256, image: { base64: 'YWJj', name: 'resume.jpg', mime: 'image/jpeg', sha256 } };
  globalThis.DataTransfer = class {
    files = [];
    items = { add: file => this.files.push(file) };
  };
  async function send() {
    const doc = fixture();
    doc.querySelector('.chat-input').insertAdjacentHTML('beforeend', '<input type="file" accept="image/*">');
    doc.querySelector('input').onchange = () => {
      doc.querySelector('.message-list').insertAdjacentHTML('beforeend', `<li class="message-item item-myself" data-message-id="server"><div class="message-content"><img src="${urlInChat}"><i class="message-status">送达</i></div></li>`);
    };
    return liveBossPage('send', { job_url: url, action }, doc, url, { timeout: 60 });
  }
  const matching = await send();
  assert.equal(matching.outcome, 'confirmed', matching.error);
  assert.equal(matching.proof.image_sha256, sha256);
  assert.equal(matching.proof.ack, 'sent');
  assert(!JSON.stringify(matching).includes('private'));
  deliveredBytes = 'different';
  const mismatched = await send();
  assert.equal(mismatched.outcome, 'unknown');
  assert.match(mismatched.error, /原图匹配:0，已读取送达图片:1/);
  assert.equal(fetchImage.mock.callCount(), 2);
});

test('a re-rendered old message and a new id-less identical bubble do not prove a send', async () => {
  const doc = fixture({ history: own('old') });
  doc.querySelector('button').onclick = () => {
    doc.querySelector('.message-list').innerHTML = own('old') + own(null);
  };
  const result = await liveBossPage('send', { job_url: url, action: textAction }, doc, url, { timeout: 20 });
  assert.equal(result.outcome, 'unknown', result.error);
});

test('a newly inserted own message requires matching text, stable identity and explicit acknowledgement', async () => {
  const doc = fixture({ history: own('old') });
  doc.querySelector('button').onclick = () => {
    doc.querySelector('.message-list').insertAdjacentHTML('beforeend', own('pending', '其他文字', '发送中') + own('different', '其他文字') + own('new', '您好', '发送中'));
    setTimeout(() => { doc.querySelector('[data-message-id="new"] .message-status').textContent = '未读'; }, 5);
  };
  const result = await liveBossPage('send', { job_url: url, action: textAction }, doc, url, { timeout: 50 });
  assert.equal(result.outcome, 'confirmed', result.error);
  assert.equal(result.proof.ack, 'unread');
  assert.equal(result.proof.before_ids.length, 1);
  assert.equal(result.proof.before_ids.includes(result.proof.message_id), false);
});

test('the observed BOSS delivered label confirms only the new matching pending message', async () => {
  const doc = fixture({ history: own('old', 'platform automatic greeting', '送达') });
  doc.querySelector('button').onclick = () => {
    doc.querySelector('.message-list').insertAdjacentHTML('beforeend', own('new', '您好', '发送中'));
    setTimeout(() => { doc.querySelector('[data-message-id="new"] .message-status').textContent = '送达'; }, 5);
  };
  const result = await liveBossPage('send', { job_url: url, action: textAction }, doc, url, { timeout: 50 });
  assert.equal(result.outcome, 'confirmed', result.error);
  assert.equal(result.proof.ack, 'sent');
  assert.equal(result.proof.before_ids.length, 1);
  assert(!result.proof.before_ids.includes(result.proof.message_id));
});

test('late-loaded acknowledged history cannot confirm a text click that produced no outgoing bubble', async () => {
  const doc = fixture();
  doc.querySelector('button').onclick = () => {
    doc.querySelector('.message-list').insertAdjacentHTML('beforeend', own('late-history'));
  };
  const result = await liveBossPage('send', { job_url: url, action: textAction }, doc, url, { timeout: 20 });
  assert.equal(result.outcome, 'unknown');
});

test('an old full timestamp rules out a replayed pending-to-ack text bubble', async () => {
  const doc = fixture();
  doc.querySelector('button').onclick = () => {
    doc.querySelector('.message-list').insertAdjacentHTML('beforeend', own('late', '您好', '发送中').replace('<li ', '<li data-message-time="2025-01-01T00:00:00Z" '));
    setTimeout(() => { doc.querySelector('[data-message-id="late"] .message-status').textContent = '未读'; }, 5);
  };
  const result = await liveBossPage('send', { job_url: url, action: textAction }, doc, url, { timeout: 20 });
  assert.equal(result.outcome, 'unknown');
});
