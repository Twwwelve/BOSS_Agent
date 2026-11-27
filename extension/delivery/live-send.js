const MAX_ATTEMPTS = 3;
const ACTIVE = new Set(['claimed', 'sending']);
const sha256Pattern = /^[a-f0-9]{64}$/;
const maxImageBytes = 20 * 1024 * 1024;
const knownExecutionMode = value => value === undefined || value === 'existing_chat';
const retryableText = action => action?.kind === 'text' && action.status === 'FAILED' &&
  Number.isInteger(action.attempts) && action.attempts > 0 && action.attempts < MAX_ATTEMPTS &&
  ['无法核验输入框中的原文或可用的发送按钮。请检查页面。', '输入内容一致，但发送按钮仍不可用，未点击发送。'].includes(action.error);
const resumableActions = actions => Array.isArray(actions) && actions.length > 0 &&
  actions.every(action => action?.status === 'PENDING' && action.attempts === 0 && ['text', 'image'].includes(action.kind)
    || retryableText(action) || action?.kind === 'text' && action.status === 'CONFIRMED' && action.attempts > 0);
function existingChatPage(probe) {
  if (probe?.can_open !== false || typeof probe.page_url !== 'string' ||
      probe.page_url !== probe.page_url.trim()) return false;
  try {
    const url = new URL(probe.page_url);
    return url.origin === 'https://www.zhipin.com' && url.pathname === '/web/geek/chat' && !url.username && !url.password;
  } catch { return false; }
}

// Only public, unexpired backend approval metadata can become a navigation link.
export function approvedTarget(delivery, now = Date.now()) {
  if (delivery?.status !== 'approved' || !knownExecutionMode(delivery.execution_mode) || typeof delivery.expires_at !== 'string' ||
      !(Date.parse(delivery.expires_at) > now) || typeof delivery.job_url !== 'string' ||
      !/^https:\/\/www\.zhipin\.com\/job_detail\/[A-Za-z0-9_-]{1,100}\.html$/.test(delivery.job_url)) return null;
  const label = (value, max) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '';
  return { status: 'approved', expires_at: delivery.expires_at, job_url: delivery.job_url,
    company: label(delivery.company, 200), job_title: label(delivery.job_title, 300),
    ...(delivery.execution_mode === 'existing_chat' ? { execution_mode: 'existing_chat' } : {}) };
}

const recoveryCodes = new Set(['missing_job_identity', 'job_mismatch', 'missing_contact_entry']);
export function liveRecovery(error) {
  const liveTarget = approvedTarget(error?.liveTarget);
  return recoveryCodes.has(error?.code) && liveTarget ? { code: error.code, liveTarget } : {};
}

function preflightError(code, message, liveTarget) {
  const target = [liveTarget.company, liveTarget.job_title].filter(Boolean).join(' · ');
  const error = new Error(`${message}已确认：${target || '当前工作台投递'}。`);
  return Object.assign(error, { code, liveTarget });
}

export async function verifyLiveImage(image, expected) {
  if (!sha256Pattern.test(expected) || image?.sha256 !== expected ||
    !/^image\/(png|jpeg|webp|gif)$/.test(image.mime) || !image.name || typeof image.base64 !== 'string' ||
    !image.base64.length || image.base64.length > Math.ceil(maxImageBytes / 3) * 4) {
    throw new Error('已确认图片资料缺失或格式不受支持。');
  }
  const binary = atob(image.base64);
  if (binary.length > maxImageBytes) throw new Error('已确认图片超过大小限制。');
  const data = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) data[index] = binary.charCodeAt(index);
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)),
    byte => byte.toString(16).padStart(2, '0')).join('');
  if (hash !== expected) throw new Error('收到的图片与已确认文件校验值不一致。');
  return { base64: image.base64, name: image.name, mime: image.mime, sha256: hash };
}

export function deliveryMessage(delivery) {
  if (delivery?.status === 'success') return '已核验：招呼语和所有图片均收到页面回执。';
  if (delivery?.status === 'unknown') return '发送结果未知。请在原会话人工核验；扩展不会重发。';
  if (delivery?.status === 'paused') return '投递已暂停，请在工作台查看逐项状态。';
  return '已回传投递状态，请在工作台查看。';
}

export async function retryLiveReceipt(io, receipt) {
  if (!receipt) throw new Error('没有待回传的发送回执。');
  const result = await io.api('receipt', receipt);
  // A manual callback retry never continues sending. Finalize the interrupted lease.
  if (ACTIVE.has(result.delivery?.status)) {
    const { delivery_id, lease_token } = receipt;
    const paused = await io.api('pause', { delivery_id, lease_token, error: '发送流程曾中断，只补传已有回执。请人工检查剩余动作。' });
    await io.clearReceipt();
    return paused.delivery ? paused : result;
  }
  await io.clearReceipt();
  return result;
}

export async function executeLiveDelivery(io) {
  const pending = (await io.api('pending'))?.delivery;
  if (!pending) throw new Error('没有等待发送的已确认投递，请先在工作台核对并确认。');
  if (pending.status !== 'approved' || !(Date.parse(pending.expires_at) > Date.now()))
    throw new Error('投递确认已过期或不再等待发送，请返回工作台核验。');
  if (!knownExecutionMode(pending.execution_mode)) throw new Error('投递执行模式不受支持，请返回工作台核验。');
  const existingChat = pending.execution_mode === 'existing_chat';
  if (io.expectedDeliveryId !== undefined && io.expectedDeliveryId !== pending.id ||
      io.expectedExecutionMode !== undefined && io.expectedExecutionMode !== (existingChat ? 'existing_chat' : 'initial'))
    throw new Error('核验期间待发送投递或执行模式已改变，请重新核对。');
  if (existingChat && !resumableActions(pending.actions))
    throw new Error('已有动作需要核对，请查看工作台。');
  const target = approvedTarget(pending);
  if (!target) throw new Error('已确认投递的岗位链接无效，请返回工作台重新核对。');
  const job_url = pending.job_url;
  const identity = { job_url };
  const initial = await io.page('probe', {});
  if (!initial.job_url)
    throw preflightError('missing_job_identity', existingChat ? '未识别到原聊天的岗位身份，请在原聊天重新核验。' : '未识别到当前页面的岗位身份，请打开已确认岗位详情。', target);
  if (initial.job_url !== job_url)
    throw preflightError('job_mismatch', existingChat ? '当前岗位与已确认岗位不一致，请返回原聊天重新核验。' : '当前岗位与已确认岗位不一致，请打开下方岗位链接。', target);
  if (existingChat && !existingChatPage(initial))
    throw new Error('恢复投递只能在已核验的原聊天中发送，请返回原聊天；不会再次打开沟通。');
  const includesImages = delivery => delivery.actions?.some(action => action.kind === 'image' && action.status !== 'CONFIRMED');
  const needsText = !existingChat || pending.actions.some(action => action.kind === 'text' && action.status !== 'CONFIRMED');
  if (needsText && !(initial.can_open || initial.can_text))
    throw preflightError('missing_contact_entry', existingChat ? '原聊天的文字发送入口不可用。' : '岗位已匹配，但未识别到沟通或文字发送入口，请检查页面登录、验证或限制提示。', target);
  if (!initial.can_open && includesImages(pending) && !initial.can_image)
    throw new Error('当前会话未识别到专用图片上传入口，尚未发送。');
  if (await io.tabChanged()) throw new Error('原 BOSS 标签页或窗口已切换。');
  const claim = await io.api('claim', { delivery_id: pending.id, job_url,
    ...(existingChat ? { existing_chat_verified: true } : {}) });
  const scope = { delivery_id: pending.id, lease_token: claim?.lease_token };
  let receiptPending = false;
  const pause = async error => io.api('pause', { ...scope, error: error.slice(0, 500) });
  try {
    if (!scope.lease_token || claim.delivery?.id !== pending.id || claim.job?.url !== job_url ||
      !Array.isArray(claim.actions) || !claim.actions.length || !Array.isArray(claim.images))
      throw new Error('工作台返回的投递与已确认的岗位不一致。');
    if (claim.delivery.execution_mode !== pending.execution_mode)
      throw new Error('工作台返回的投递执行模式与本次确认不一致。');
    if (existingChat && (!resumableActions(claim.actions) || !resumableActions(claim.delivery.actions)))
      throw new Error('本次恢复含有已执行或待核验的动作，不能继续发送。');
    if (existingChat && [claim.actions, claim.delivery.actions].some(actions => actions.length !== pending.actions.length ||
      pending.actions.some(original => !actions.some(action => action.id === original.id && action.kind === original.kind &&
        action.seq === original.seq && action.status === original.status && action.attempts === original.attempts))))
      throw new Error('领取后的发送步骤与工作台确认的记录不一致。');
    if (!existingChat && initial.can_open) {
      await io.progress('正在打开已确认岗位的会话…');
      if (await io.tabChanged()) throw new Error('原 BOSS 标签页或窗口已切换。');
      await io.api('open', { ...scope, job_url });
      const opened = await (io.openConversation ? io.openConversation(identity) : io.page('open', identity));
      if (!opened.opened) throw new Error(opened.error || '无法打开当前岗位的会话。');
      for (let tries = 0; ; tries++) {
        if (await io.tabChanged()) throw new Error('沟通打开了其他标签页或原页已关闭。请在 BOSS 手动检查。');
        const probe = await io.page('probe', {});
        if (probe.job_url && probe.job_url !== job_url) throw new Error('当前会话属于其他岗位，已暂停。');
        if (probe.job_url === job_url && probe.can_text && !probe.can_open && (!includesImages(claim) || probe.can_image)) break;
        if (tries >= 20) throw new Error(probe.notes?.[0] || '当前聊天没有可验证的岗位链接、文字或图片发送入口。');
        await io.wait(350);
      }
    }
    let last;
    for (const original of [...claim.actions].sort((a, b) => a.seq - b.seq)) {
      if (original.status === 'CONFIRMED') continue;
      if (!['PENDING', 'FAILED'].includes(original.status) || !['text', 'image'].includes(original.kind))
        throw new Error('存在未核验的动作，请先在工作台检查。');
      for (let attempt = Number(original.attempts) || 0; attempt < MAX_ATTEMPTS; attempt++) {
        if (await io.tabChanged()) throw new Error('原 BOSS 标签页或窗口已切换。请检查后继续。');
        const probe = await io.page('probe', {});
        if (existingChat && !existingChatPage(probe))
          throw new Error('当前页面已离开核验过的原聊天，恢复投递已暂停。');
        if (probe.job_url !== job_url || original.kind === 'text' && !probe.can_text)
          throw new Error(probe.notes?.[0] || '当前聊天没有可验证的岗位链接或文字发送入口。');
        if (original.kind === 'image' && !probe.can_image)
          throw new Error('当前会话未识别到专用图片上传入口。');
        await io.progress(`正在核验${original.kind === 'text' ? '招呼语' : '简历图片'}发送回执…`);
        const key = { ...scope, job_url, action_id: original.id };
        const step = await io.api('action', key);
        const action = step?.action;
        if (!step?.attempt_token || action?.id !== original.id || action.kind !== original.kind ||
          action.seq !== original.seq) throw new Error('工作台返回了不匹配的发送动作。');
        const receiptKey = { ...key, attempt_token: step.attempt_token };
        let result;
        let instruction;
        try {
          if (action.kind === 'text') {
            if (typeof action.text !== 'string' || action.text !== claim.greeting)
              throw new Error('招呼语已改变，无法使用原确认。');
            instruction = { kind: 'text', text: action.text, sha256: action.sha256,
              ...(retryableText(original) ? { reuse_existing_text: true } : {}) };
          } else {
            const image = claim.images.find(item => item.id === action.image_id);
            if (!image || image.sha256 !== action.sha256) throw new Error('图片清单与已确认的投递不一致。');
            const file = await io.api('image', { ...scope, action_id: original.id });
            instruction = { kind: 'image', sha256: action.sha256, image: await verifyLiveImage(file, image.sha256) };
          }
          if (await io.tabChanged()) throw new Error('原 BOSS 标签页或窗口已切换。');
          if (existingChat) {
            const latest = await io.page('probe', {});
            const ready = original.kind === 'text' ? latest.can_text : latest.can_image;
            if (!existingChatPage(latest) || latest.job_url !== job_url || !ready)
              throw new Error('发送前原聊天身份或文字、图片入口已变化，恢复投递已暂停。');
          }
        } catch (error) {
          result = { outcome: 'failed', stop: true, error: error.message || '准备发送内容失败。' };
        }
        if (instruction && !result) {
          // A service worker crash after this write can only result in an UNKNOWN callback.
          await io.saveReceipt({ ...receiptKey, outcome: 'unknown', error: '扩展在页面动作附近中断，须人工核验。' });
          receiptPending = true;
          try {
            result = await io.page('send', { ...identity, action: instruction });
          } catch {
            result = { outcome: 'unknown', error: '页面发送动作已启动，但扩展未收到结果。请人工核验。' };
          }
        }
        if (!['confirmed', 'failed', 'unknown'].includes(result?.outcome) || (result.outcome === 'confirmed' && !result.proof))
          result = { outcome: 'unknown', error: '未收到可用的页面回执。请人工核验。' };
        const receipt = { ...receiptKey, outcome: result.outcome,
          ...(result.outcome === 'confirmed' ? { proof: result.proof } : {}),
          error: String(result.error || '').slice(0, 500) };
        await io.saveReceipt(receipt);
        receiptPending = true;
        last = await io.api('receipt', receipt);
        await io.clearReceipt();
        receiptPending = false;
        if (result.outcome === 'unknown' || !ACTIVE.has(last.delivery?.status)) return last;
        if (result.outcome === 'confirmed') break;
        if (result.stop) return await pause(receipt.error || '页面发送前检查未通过。');
      }
    }
    if (last?.delivery?.status === 'success') return last;
    return await pause('部分动作没有可验证回执。请在工作台检查。');
  } catch (error) {
    if (receiptPending) throw new Error('发送回执尚未回传。请使用“重试回传发送回执”，该按钮不会重发。');
    if (scope.lease_token) await pause(error.message || '投递流程已暂停。').catch(() => {});
    throw error;
  }
}
