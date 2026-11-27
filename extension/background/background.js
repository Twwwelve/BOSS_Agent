import { readBossPage } from '../capture/extractor.js';
import { collectList, advanceList } from '../capture/scan-list.js';
import { sampleSalaryFonts, attachSalaryFonts } from '../capture/salary-fonts.js';
import { liveBossPage } from '../delivery/live-page.js';
import { identityPage } from '../verification/chat-identity-page.js';
import { verifyChat } from '../verification/verify-chat.js';
import { verificationErrors, verificationStages, verificationLocation } from '../verification/verification-status.js';
import { approvedTarget, deliveryMessage, executeLiveDelivery, liveRecovery, retryLiveReceipt } from '../delivery/live-send.js';
import { workbenchSender, runWorkbenchCommand } from './workbench.js';
import { inspectReceiptPage } from '../delivery/receipt-inspect.js';
import { executionWindow } from './execution-window.js';
import { backgroundNavigation } from './background-navigation.js';
import { runBatchQueue } from './batch-runner.js';
import { syncMonitor, monitorIO } from './monitor.js';

const BASE = 'http://127.0.0.1:8765';
let busy = false;
let currentRun = null;
let liveRunning = false;
let batchRunning = false;
const batchAlarm = 'boss-agent-batch-watch';
const monitorAlarm = 'boss-agent-delivery-monitor';

async function runMonitor(token) {
  return syncMonitor(monitorIO((path, payload) => api(path, token, payload)));
}
async function restoreMonitor() {
  // Retire alarms created by earlier releases; no automatic site polling.
  await chrome.alarms?.clear(monitorAlarm);
}

let liveStatusGeneration = 0, liveStatusCache = null, liveStatusRequest = null;
// Credentials are inaccessible to any content script.
chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });

async function api(path, token, payload) {
  let response;
  try {
    response = await fetch(BASE + '/api/extension/' + path, {
      method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token, 'X-Boss-Extension': chrome.runtime.id },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(12000),
    });
  } catch { throw new Error('连接工作台失败。请启动 start.cmd；已有待回传数据时可以重试回传。'); }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401) await chrome.storage.local.remove('token');
    throw Object.assign(new Error(typeof body.detail === 'string' ? body.detail : '岗位数据未通过校验，请重新读取。'), { status: response.status });
  }
  return body;
}

async function deliver(payload, token) {
  const result = await api('capture', token, payload);
  await chrome.storage.local.remove('pendingCapture');
  const message = `${result.duplicate ? '已核验' : '已回传'} ${result.scan_count || result.count} 个岗位${payload.page_kind === 'detail' ? '（含 JD）' : ''}${result.incomplete ? `，本批 ${result.incomplete} 个字段待补全或薪资待校准` : ''}`;
  if (!payload.scan_id) await chrome.storage.local.set({ lastResult: message });
  return { ...result, message };
}

async function extract(tabId, mode, options = {}) {
  let results;
  try { results = await chrome.scripting.executeScript({ target: { tabId }, func: readBossPage, args: [null, null, mode, options] }); }
  catch { throw new Error('无法读取此页面，请刷新岗位页并重新打开扩展。'); }
  const data = results[0]?.result;
  if (!data || data.error) {
    const error = new Error(data?.error || '页面暂无可读取的数据。');
    if (data?._diagnostic) error.diagnostic = data._diagnostic;
    throw error;
  }
  return data;
}

async function sendDiagnostic(token, data) {
  if (!data) return false;
  try {
    await api('diagnostic', token, { ...data, reader_version: chrome.runtime.getManifest().version });
    return true;
  } catch { return false; } // Diagnostics must never hide the actual read failure.
}

async function bindSalary(tabId, data) {
  const styles = new Map();
  for (const job of data.jobs) if (job._salary_style) styles.set(job._salary_style, (styles.get(job._salary_style) || '') + job.salary);
  let samples = [];
  if (styles.size) {
    const result = await chrome.scripting.executeScript({ target: { tabId }, func: sampleSalaryFonts,
      args: [[...styles].map(([style, raw]) => ({ style, raw }))] });
    samples = result[0]?.result || [];
  }
  return attachSalaryFonts(data, samples);
}

async function read(tabId, mode, scan = false) {
  return bindSalary(tabId, await extract(tabId, mode, { limit: scan ? 200 : 60, context: scan }));
}

async function sendCapture(data, token, extra = {}) {
  const { _context, _filters, ...evidence } = data;
  const payload = { version: 1, reader_version: chrome.runtime.getManifest().version,
    capture_id: crypto.randomUUID().replaceAll('-', ''), ...evidence, ...extra };
  // Same capture ID is retained after timeout, so retries are idempotent.
  await chrome.storage.local.set({ pendingCapture: payload });
  return deliver(payload, token);
}

function scanProgress(scan, reading = true) {
  const remaining = scan.count - (scan.jdCount || 0) - (scan.jdFailed || 0);
  return `${reading ? '岗位 ' : '已回传 '}${scan.count}${reading ? ' / ' + scan.target : ' 个岗位'} · JD 成功 ${scan.jdCount || 0} · 未读到 ${scan.jdFailed || 0}${remaining > 0 ? ' · ' + (reading ? '待处理 ' : '未尝试 ') + remaining : ''}`;
}

async function scanJobDetail(tabId, job, list, interrupted, save, tabOpened) {
  const options = { expected: job.url, contextUrl: list._context, filters: list._filters };
  if (interrupted()) return { kind: 'interrupted' };
  if (tabOpened()) throw new Error('岗位详情打开了其他标签页，已停止。');
  const selected = await extract(tabId, 'select', options);
  if (selected.kind === 'failed') return selected;
  if (!['ready', 'clicked'].includes(selected.kind)) throw new Error('未能确认详情卡片，已停止读取。');
  const deadline = Date.now() + 3500;
  let previous, lastPending;
  while (Date.now() < deadline) {
    if (interrupted()) return { kind: 'interrupted' };
    if (tabOpened()) throw new Error('岗位详情打开了其他标签页，已停止。');
    const detail = await extract(tabId, 'scan-detail', { ...options, previousJds: selected.previousJds });
    if (!detail.pending) {
      if (detail.page_kind !== 'detail' || detail.detail_url !== job.url ||
          detail.jobs?.length !== 1 || detail.jobs[0].url !== job.url || !detail.jobs[0].jd) {
        throw new Error('详情没有与列表岗位一致的唯一链接，已停止读取。');
      }
      const snapshot = JSON.stringify(detail.jobs[0]);
      if (snapshot === previous) {
        if (interrupted()) return { kind: 'interrupted' };
        const evidence = await bindSalary(tabId, detail);
        if (interrupted()) return { kind: 'interrupted' };
        await save(evidence);
        return { kind: detail.page_url === job.url ? 'saved-stop' : 'saved' };
      }
      previous = snapshot;
    } else { previous = undefined; lastPending = detail; }
    await new Promise(resolve => setTimeout(resolve, 225));
  }
  const data = lastPending?._diagnostic ? lastPending : await extract(tabId, 'scan-detail', { ...options, diagnosticOnly: true });
  return { kind: 'failed', reason: lastPending?.reason || '详情在读取时限内未稳定。', _diagnostic: data._diagnostic };
}

async function scanList(tabId, token, run) {
  let newTab = false;
  const created = tab => { if (tab.openerTabId === tabId) newTab = true; };
  chrome.tabs.onCreated?.addListener(created);
  let firstFailure = false, lastDiagnostic, lastDiagnosticSent = false;
  const noteFailure = async result => {
    if (!result._diagnostic) return;
    lastDiagnostic = result._diagnostic;
    if (!firstFailure) {
      firstFailure = true;
      lastDiagnosticSent = await sendDiagnostic(token, lastDiagnostic);
    }
  };
  const progress = async (count, target, { jdCount, jdFailed, lastFailure = '' }) => {
    Object.assign(run, { count, jdCount, jdFailed, lastFailure });
    await chrome.storage.local.set({ scan: { running: true, count, target, jdCount, jdFailed, lastFailure },
      lastResult: scanProgress(run) + (lastFailure ? '。' + lastFailure : '') });
  };
  const save = data => sendCapture(data, token, { scan_id: run.id, scan_target: run.target });
  try {
    await progress(0, run.target, { jdCount: 0, jdFailed: 0 });
    const result = await collectList({
      read: () => read(tabId, 'list', true),
      advance: async (context, filters) => {
        if (newTab) return { error: '岗位详情打开了其他标签页，已停止。' };
        const check = await extract(tabId, 'list', { context: true });
        if (check.page_kind !== 'list' || check._context !== context || check._filters !== filters)
          return { error: '筛选条件或页面已改变，读取已停止。' };
        if (run.cancelled) return { kind: 'end', moved: false };
        const result = await chrome.scripting.executeScript({ target: { tabId }, func: advanceList, args: [context] });
        return result[0]?.result || { error: '页面已关闭，读取停止。' };
      },
      send: (rows, data) => save({ ...data, jobs: rows }),
      detail: (job, data, interrupted) => scanJobDetail(tabId, job, data, interrupted, save, () => newTab),
      failure: noteFailure,
      standalone: data => sendCapture(data, token),
      progress, cancelled: () => run.cancelled, wait: ms => new Promise(resolve => setTimeout(resolve, ms)), now: () => Date.now(),
    }, run.target);
    const reasons = { target: '已达到目标', end: '列表已结束', stalled: '页面未继续加载，可手动滚动后重试', timeout: '达到本次读取时限，可继续读取', cancelled: '已停止', detail: '已读取当前详情', left: '已进入独立详情页，返回原列表可继续读取', jd_failed: '连续 3 个岗位 JD 未读取，已停止' };
    const scan = { running: false, count: result.count, target: run.target, jdCount: result.jdCount, jdFailed: result.jdFailed, lastFailure: result.lastFailure || '' };
    await chrome.storage.local.set({ scan, lastResult: `${reasons[result.reason]} · ${scanProgress(scan, false)}${scan.lastFailure ? '。' + scan.lastFailure : ''}` });
  } catch (error) {
    if (error.diagnostic) await noteFailure({ _diagnostic: error.diagnostic });
    const { count, target, jdCount, jdFailed, lastFailure } = run;
    const scan = { running: false, count, target, jdCount, jdFailed, lastFailure };
    await chrome.storage.local.set({ scan, lastResult: `已暂停 · ${scanProgress(scan, false)}。 ${error.message || '页面读取失败，请重试。'}` });
  } finally {
    if (lastDiagnostic) {
      lastDiagnosticSent = await sendDiagnostic(token, lastDiagnostic);
      const stored = await chrome.storage.local.get('lastResult');
      await chrome.storage.local.set({ lastResult: `${stored.lastResult || ''}${lastDiagnosticSent ? '（详情诊断已回传）' : '（详情诊断回传失败，原读取结果已保留）'}` });
    }
    chrome.tabs.onCreated?.removeListener(created);
    currentRun = null;
  }
}

const liveBridge = token => ({
  api: (path, body) => api('live/' + path, token, body),
  saveReceipt: receipt => chrome.storage.local.set({ pendingLiveReceipt: receipt }),
  clearReceipt: () => chrome.storage.local.remove('pendingLiveReceipt'),
  progress: message => chrome.storage.local.set({ lastResult: message }),
  wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
});

async function bossTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url?.startsWith('https://www.zhipin.com/')) throw new Error('请先在普通 Edge 登录并打开 BOSS 岗位页面。');
  return tab;
}

async function livePage(tabId, command, args = {}) {
  const result = await chrome.scripting.executeScript({ target: { tabId }, func: liveBossPage, args: [command, args] });
  if (!result[0]?.result) throw new Error('无法检查原 BOSS 标签页，请确认页面仍已打开。');
  return result[0].result;
}

async function uploadVerification(bridge, report) {
  // Persist first: opening the detail tab can close the popup immediately.
  await chrome.storage.local.set({ lastVerificationReport: report, pendingVerificationReport: report });
  try {
    await bridge.api('verification', report);
    await chrome.storage.local.remove('pendingVerificationReport');
    return true;
  } catch { return false; }
}

async function verifyCurrentChat(bridge, background) {
  const currentTab = async () => background
    ? chrome.tabs.get(background.sourceId)
    : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  const report = { run_id: crypto.randomUUID().replaceAll('-', ''), seq: 0,
    reader_version: chrome.runtime.getManifest().version, stage: 'source', outcome: 'running',
    code: '', page_kind: 'unknown', target_kind: 'none', created_tab_count: 0, linked_tab_count: 0, job_url: '' };
  let sourceId, result;
  let navigation;
  let createdObserver;
  const record = async stage => {
    report.stage = stage; report.seq++;
    await chrome.storage.local.set({ lastVerificationReport: { ...report }, lastResult: `核验中 · ${verificationStages[stage]}` });
  };
  await uploadVerification(bridge, { ...report });
  try {
    if (!await chrome.permissions.contains({ origins: ['https://www.zhipin.com/*'] }))
      throw Object.assign(new Error(), { code: 'permission_required' });
    if (background) navigation = await backgroundNavigation(chrome, background.sourceId, background.windowId, tab => {
      background.track(tab.id);
      createdObserver?.(tab);
    });
    result = await verifyChat({
      backgroundWindowId: background?.windowId,
      currentTab: async () => {
        const tab = await currentTab();
        if (sourceId === undefined) { sourceId = tab?.id; report.page_kind = verificationLocation(tab?.url); }
        return tab;
      },
      getTab: id => chrome.tabs.get(id),
      watchCreated: callback => {
        const seen = new Set(), linked = new Set();
        const observe = tab => {
          seen.add(tab.id);
          report.created_tab_count = Math.min(20, seen.size);
          if (tab.openerTabId === sourceId) {
            linked.add(tab.id);
            report.linked_tab_count = Math.min(20, linked.size);
            const value = tab.pendingUrl || tab.url;
            report.target_kind = !value || value === 'about:blank' ? 'blank' : verificationLocation(value) === 'detail' ? 'job' : 'other';
          }
          callback(tab);
        };
        createdObserver = observe;
        chrome.tabs.onCreated.addListener(observe);
        return () => chrome.tabs.onCreated.removeListener(observe);
      },
      watchUpdated: callback => {
        chrome.tabs.onUpdated.addListener(callback);
        return () => chrome.tabs.onUpdated.removeListener(callback);
      },
      progress: ({ stage }) => record(stage),
      page: async (id, command, args) => {
        const values = await chrome.scripting.executeScript({ target: { tabId: id }, func: identityPage, args: [command, args] });
        await navigation?.flush();
        return values[0]?.result;
      },
      probe: id => livePage(id, 'probe', { diagnostics: true }),
      wait: async ms => { await bridge.wait(ms); await navigation?.flush(); },
    });
    try { await bridge.api('probe', { ...result.probe, reader_version: report.reader_version }); }
    catch { throw Object.assign(new Error(), { code: 'probe_upload_failed' }); }
  } catch (error) {
    if (result && Number.isInteger(sourceId)) {
      try { await chrome.scripting.executeScript({ target: { tabId: sourceId }, func: identityPage, args: ['clear', {}] }); }
      catch { /* A closed source cannot retain a usable binding. */ }
    }
    report.seq++; report.outcome = 'failed';
    report.code = Object.hasOwn(verificationErrors, error.code) ? error.code : 'unexpected_error';
    const sent = await uploadVerification(bridge, { ...report });
    const message = `${verificationErrors[report.code]}（诊断${sent ? '已回传' : '待回传'}）`;
    await bridge.progress(message);
    throw Object.assign(new Error(message), { code: report.code });
  } finally { await navigation?.close(); }
  report.seq++; report.stage = 'complete'; report.outcome = 'verified';
  report.job_url = result.job_url;
  const sent = await uploadVerification(bridge, { ...report });
  let message = `当前聊天岗位已核验；未发送文字或图片。${sent ? '' : '核验记录待回传。'}`;
  // Focusing is convenience only; it must not turn a saved success into a failure.
  try {
    const active = await currentTab();
    if (!background && active?.id === result.childId) await chrome.tabs.update(result.sourceId, { active: true });
  } catch { message += '请手动回到原聊天标签页。'; }
  await bridge.progress(message);
  return { message, sourceId: result.sourceId, childId: result.childId, job_url: result.job_url };
}

async function handleLive(message, stored) {
  const bridge = liveBridge(stored.token);
  if (message.type === 'live-verify') {
    return verifyCurrentChat(bridge);
  }
  if (message.type === 'live-verification-retry') {
    const report = stored.pendingVerificationReport;
    if (!report) throw new Error('没有待回传的核验记录。');
    if (!await uploadVerification(bridge, report)) throw new Error('核验记录仍未回传，请检查工作台连接。');
    const text = report.outcome === 'failed' ? verificationErrors[report.code] || verificationErrors.unexpected_error :
      report.outcome === 'verified' ? '聊天岗位已核验；未发送文字或图片。' : '上次核验尚未完成，请重新核验。';
    const message = `${text}（诊断已回传）`;
    await bridge.progress(message);
    return { message };
  }
  if (message.type === 'live-retry') {
    const result = await retryLiveReceipt(bridge, stored.pendingLiveReceipt);
    const message = deliveryMessage(result.delivery);
    await bridge.progress(message);
    return { message };
  }
  if (message.type === 'live-send' && stored.pendingLiveReceipt)
    throw new Error('先重试回传上次发送回执。扩展不会自动重发。');
  const tab = await bossTab();
  if (message.type === 'live-receipt-inspect') {
    if (verificationLocation(tab.url) !== 'chat') throw new Error('请在原聊天检查已发送图片。');
    const verified = await verifyCurrentChat(bridge);
    if (verified.sourceId !== tab.id) throw new Error('原聊天已切换，请重新检查。');
    const result = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: inspectReceiptPage });
    const notes = result[0]?.result;
    if (!Array.isArray(notes)) throw new Error('未能读取回执诊断。');
    const probe = await livePage(tab.id, 'probe', { diagnostics: true });
    await bridge.api('probe', { ...probe, notes, reader_version: chrome.runtime.getManifest().version });
    return { message: notes.map(note => note.replace(/，sha256:[a-f0-9]{64}/g, '，内容摘要已回传').replace(/，pixels:[a-f0-9]{64}/g, '')).join('；') + '。仅检查，未发送或修改回执。' };
  }
  if (message.type === 'live-probe') {
    const probe = await livePage(tab.id, 'probe', { diagnostics: true });
    await bridge.api('probe', { ...probe, reader_version: chrome.runtime.getManifest().version });
    const details = [
      probe.can_open && '沟通按钮', probe.can_text && '文字发送入口',
      probe.can_image && '专用图片入口', probe.can_ack && '已显示的消息回执',
    ].filter(Boolean);
    const observed = probe.controls?.chat_found ? [
      probe.controls.editor_found && '聊天输入框', probe.controls.image_input_found && '图片入口',
      probe.controls.send_button_found && '发送按钮',
    ].filter(Boolean) : [];
    const resultMessage = observed.length && !probe.job_url
      ? `已找到${observed.join('、')}；岗位身份待核验。${probe.notes?.[0] || ''}`
      : [probe.notes?.[0], details.length ? '识别到：' + details.join('、') : '未识别到可用的发送控件。'].filter(Boolean).join(' ');
    await bridge.progress(resultMessage);
    return { message: resultMessage };
  }
  // A resumed application always verifies the existing conversation immediately
  // before claiming. The detail tab opened for this read-only check is accounted
  // for before installing the send-time navigation guard below.
  const approved = (await bridge.api('pending'))?.delivery;
  if (!approvedTarget(approved)) throw new Error('没有等待发送的有效确认投递，请在工作台重新核对材料。');
  if (message.deliveryId && message.deliveryId !== approved.id) throw new Error('待发送投递已改变，请刷新工作台。');
  let verificationChild;
  if (approved.execution_mode === 'existing_chat') {
    if (verificationLocation(tab.url) !== 'chat') throw new Error('请回到原聊天页继续投递；不会再次发起沟通。');
    const verified = await verifyCurrentChat(bridge);
    if (verified.sourceId !== tab.id) throw new Error('核验期间原聊天标签页已切换，未执行投递。');
    verificationChild = verified.childId;
  }
  let newChatTab = false;
  await chrome.storage.local.remove('liveIssue');
  const created = other => { if (other.openerTabId === tab.id) newChatTab = true; };
  const knownTabs = new Set((await chrome.tabs.query({})).map(item => item.id));
  chrome.tabs.onCreated?.addListener(created);
  liveRunning = true;
  try {
    // Edge can return the activated tab before its active state is reflected in
    // query(). Only wait for our verified detail tab to yield to its source.
    if (verificationChild !== undefined) {
      for (let checks = 0; ; checks++) {
        const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (active?.id === tab.id) break;
        if (active?.id !== verificationChild || checks >= 10)
          throw new Error('岗位已核验，原聊天标签页未恢复为当前页，尚未开始上传。');
        await bridge.wait(80);
      }
    }
    const result = await executeLiveDelivery({
      ...bridge,
      expectedDeliveryId: approved.id,
      expectedExecutionMode: approved.execution_mode || 'initial',
      page: (command, args) => livePage(tab.id, command, args),
      tabChanged: async () => {
        const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
        const tabs = await chrome.tabs.query({});
        return newChatTab || active?.id !== tab.id || tabs.some(item => !knownTabs.has(item.id));
      },
    });
    const message = deliveryMessage(result.delivery);
    await bridge.progress(message);
    return { message };
  } catch (error) {
    await chrome.storage.local.remove('liveIssue');
    await bridge.progress(error.message || '投递已暂停，请在工作台核验。');
    if (verificationChild !== undefined) {
      try {
        const probe = await livePage(tab.id, 'probe', { diagnostics: true });
        await bridge.api('probe', { ...probe, reader_version: chrome.runtime.getManifest().version,
          notes: [String(error.message || '核验后执行中止。').slice(0, 500), ...(probe.notes || [])].slice(0, 10) });
      } catch { /* Keep the original failure even when diagnostics cannot be uploaded. */ }
    }
    throw error;
  } finally {
    liveRunning = false;
    chrome.tabs.onCreated?.removeListener(created);
  }
}

async function checkJobAvailability(jobIds, token, checkId) {
  const { jobs } = await api('availability/targets', token, { job_ids: jobIds });
  const check_id = checkId || crypto.randomUUID().replaceAll('-', '');
  const window = await chrome.windows.create({ url: 'about:blank', state: 'minimized', focused: false });
  if (!Number.isInteger(window?.id)) throw new Error('无法打开岗位状态核验窗口。');
  const [tab] = await chrome.tabs.query({ windowId: window.id, active: true });
  if (!Number.isInteger(tab?.id)) throw new Error('无法打开岗位状态核验页面。');
  try {
    // Reuse one tab and read only the exact canonical detail requested by the workbench.
    for (const { url } of jobs) {
      await chrome.tabs.update(tab.id, { url });
      let status = 'unknown', previous;
      const deadline = Date.now() + 4500;
      do {
        await new Promise(resolve => setTimeout(resolve, 300));
        const page = await chrome.tabs.get(tab.id);
        if (page.windowId !== window.id) throw new Error('岗位核验页面已移出执行窗口。');
        if (page.status !== 'complete' || page.pendingUrl) continue;
        if (page.url?.split(/[?#]/)[0] !== url) break;
        const result = await livePage(tab.id, 'availability', { job_url: url, allow_linked_tab: true }).catch(() => null);
        if (result?.status && result.status !== 'unknown' && result.status === previous) { status = result.status; break; }
        previous = result?.status;
      } while (Date.now() < deadline);
      await api('availability', token, { url, status, check_id });
    }
    return { checkId: check_id };
  } finally {
    const page = await chrome.tabs.get(tab.id).catch(() => null);
    if (page?.windowId === window.id) await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

async function executeManagedDelivery(command, stored) {
  if (stored.pendingLiveReceipt) throw new Error('请先回传已有回执。');
  const delivery = command.managedTarget;
  const target = approvedTarget(delivery);
  if (!target || delivery.id !== command.deliveryId) throw new Error('投递确认已失效。');
  const bridge = liveBridge(stored.token);
  let execution, windowId;
  const isResume = target.execution_mode === 'existing_chat';
  const validTab = async id => {
    const tab = await chrome.tabs.get(id).catch(() => null);
    return tab?.windowId === windowId && execution.owns(id);
  };
  let tabId;
  let completed = false;
  let stage = '打开岗位';
  const probe = async id => {
    const state = await livePage(id, 'probe', { allow_linked_tab: true, diagnostics: true });
    const problem = state.notes?.find(note => /^BOSS 页面(?:需要|提示)/.test(note));
    if (problem?.includes('职位已关闭') && state.page_url === target.job_url) {
      await api('availability', stored.token, { url: target.job_url, status: 'closed',
        check_id: crypto.randomUUID().replaceAll('-', '') }).catch(() => {});
    }
    if (problem) throw new Error(problem);
    return state;
  };
  const waitForPage = async (select, inspect) => {
    for (let tries = 0; tries < 60; tries++) {
      const tab = await select();
      // A site-created tab may briefly be complete at about:blank before its
      // real navigation commits. Do not report that transition as a bad job.
      if (tab?.status === 'complete' && tab.url && tab.url !== 'about:blank' && !tab.pendingUrl) {
        const kind = verificationLocation(tab.url);
        if (!['chat', 'detail'].includes(kind)) throw new Error('BOSS 页面已跳转，请在 Edge 检查登录或安全验证。');
        const result = await inspect(tab, kind);
        if (result) return result;
      }
      await bridge.wait(500);
    }
    throw new Error('未能核验对应的 BOSS 页面，请检查岗位是否仍可沟通。');
  };
  const openConversation = async (identity, existingOnly = false) => {
    stage = '打开聊天';
    const sourceId = tabId;
    const navigation = await backgroundNavigation(chrome, sourceId, windowId, tab => {
      execution.track(tab.id);
      observe(tab);
    });
    const linked = new Set();
    const observe = child => {
      if (child.openerTabId === sourceId && child.windowId === windowId) linked.add(child.id);
    };
    chrome.tabs.onCreated.addListener(observe);
    try {
      if (!await validTab(sourceId)) throw new Error('后台执行页面已关闭或移出执行窗口。');
      const opened = await livePage(sourceId, existingOnly ? 'open-existing' : 'open', { ...identity, allow_linked_tab: true });
      if (!opened.opened) throw new Error(opened.error || '无法打开会话。');
      let continued = false, continueReadyAt;
      await waitForPage(async () => {
        await navigation.flush();
        if (linked.size > 1) throw new Error('BOSS 打开了多个标签页，无法确定投递会话。');
        const next = linked.values().next().value ?? sourceId;
        if (!await validTab(next)) throw new Error('后台聊天页面已关闭或移出执行窗口。');
        return chrome.tabs.get(next);
      }, async (tab, kind) => {
        const state = await probe(tab.id);
        if (linked.size > 1 || (linked.size === 1 && !linked.has(tab.id))) return false;
        if (state.job_url && state.job_url !== target.job_url) throw new Error('当前会话不属于已确认岗位。');
        if (state.can_open && kind === 'detail') {
          // A first contact may only create the relationship and leave the JD
          // showing “继续沟通”. Enter that newly created chat once, after giving
          // an automatic navigation time to finish. Never repeat initial contact.
          if (opened.entry === 'initial' && !continued && tab.id === sourceId && linked.size === 0
              && state.job_url === target.job_url && state.can_continue) {
            continueReadyAt ??= Date.now();
            if (Date.now() - continueReadyAt >= 1000) {
              continued = true;
              const entered = await livePage(sourceId, 'open-existing', { ...identity, allow_linked_tab: true });
              if (!entered.opened) throw new Error(entered.error || '已建立会话，但无法进入聊天。');
            }
          } else continueReadyAt = undefined;
          return false;
        }
        continueReadyAt = undefined;
        tabId = tab.id;
        if (!state.job_url && kind === 'chat' && state.controls?.view_job_available) {
          // Wait for the complete editor before binding. Binding a placeholder
          // header during SPA hydration invalidates the identity immediately.
          if (!state.controls.editor_found || !state.controls.send_button_found || !state.controls.image_input_found) return false;
          stage = '核对聊天岗位';
          const context = { windowId, sourceId: tab.id, track: execution.track };
          let verified;
          try { verified = await verifyCurrentChat(bridge, context); }
          catch (error) {
            // A chat header can still be rendering on the first check. Retry
            // only the read-only identity check, never the communicate click.
            if (error.code !== 'binding_failed' || !await validTab(tab.id)) throw error;
            await bridge.wait(500);
            verified = await verifyCurrentChat(bridge, context);
          }
          if (verified.sourceId !== tab.id || verified.job_url !== target.job_url)
            throw new Error('聊天对应的岗位与已确认岗位不一致。');
        } else if (state.job_url !== target.job_url || !state.can_image && !state.can_text) return false;
        if (linked.size > 1 || !await validTab(tabId)) throw new Error('会话核验期间后台页面发生变化。');
        return true;
      });
      stage = '发送与回执';
      return opened;
    } finally { chrome.tabs.onCreated.removeListener(observe); await navigation.close(); }
  };
  try {
    execution = await executionWindow(chrome);
    windowId = execution.id;
    if (isResume) {
      const chats = (await chrome.tabs.query({ windowId })).filter(tab => execution.owns(tab.id) && verificationLocation(tab.url) === 'chat' && tab.status === 'complete');
      const matches = [];
      for (const chat of chats) {
        const observed = await probe(chat.id).catch(() => null);
        if (observed?.job_url === target.job_url && !observed.can_open) matches.push(chat.id);
      }
      if (matches.length > 1) throw new Error('发现多个已核验的同岗位聊天，请保留一个后重试。');
      if (matches.length === 1) {
        tabId = matches[0];
      }
    }
    if (tabId === undefined) {
      const reusable = (await chrome.tabs.query({ windowId })).find(tab => execution.owns(tab.id)
        && (tab.id === execution.initialTabId || tab.url === target.job_url));
      const opened = reusable || await chrome.tabs.create({ url: 'about:blank', windowId, active: false });
      tabId = opened.id;
      execution.track(tabId);
      await chrome.tabs.update(tabId, { url: target.job_url });
      await waitForPage(async () => {
        if (!await validTab(tabId)) throw new Error('后台执行页面已改变，投递已停止。');
        const tab = await chrome.tabs.get(tabId);
        return tab.url === 'about:blank' ? null : tab;
      }, async tab => {
        const state = await probe(tab.id);
        if (state.job_url && state.job_url !== target.job_url) throw new Error('岗位已跳转到其他职位。');
        if (isResume && state.job_url === target.job_url && state.can_open && !state.can_continue)
          throw new Error('岗位只有「立即沟通」入口，本次确认仅允许使用已有会话。');
        return state.job_url === target.job_url && (state.can_open || state.can_text || state.can_image);
      });
      if (isResume) await openConversation({ job_url: target.job_url }, true);
    }
    stage = '发送与回执';
    const result = await executeLiveDelivery({
      ...bridge, expectedDeliveryId: delivery.id, expectedExecutionMode: target.execution_mode || 'initial',
      page: (name, args) => livePage(tabId, name, { ...args, allow_linked_tab: true }),
      tabChanged: async () => !await validTab(tabId),
      openConversation,
    });
    const message = deliveryMessage(result.delivery);
    completed = result.delivery?.status === 'success';
    await bridge.progress(message);
    return { message };
  } catch (error) {
    const message = `${stage}失败：${String(error.message || '页面未就绪').slice(0, 440)}`;
    await bridge.api('preflight-error', { delivery_id: delivery.id, job_url: target.job_url, error: message }).catch(() => {});
    // Preserve a bounded structural diagnostic. This does not send or read messages.
    if (Number.isInteger(tabId)) {
      const observed = await livePage(tabId, 'probe', { allow_linked_tab: true, diagnostics: true }).catch(() => null);
      if (observed) await bridge.api('probe', { ...observed, reader_version: chrome.runtime.getManifest().version,
        notes: [message, ...(observed.notes || [])].slice(0, 10) }).catch(() => {});
    }
    throw new Error(message);
  } finally {
    // Never activate a tab in the user's window, including on failure.
    await execution?.finish(completed ? tabId : undefined).catch(() => {});
  }
}

async function launchBatch(batchId, stored) {
  if (batchRunning) throw new Error('批量投递正在执行。');
  if (!stored.token || stored.pendingLiveReceipt) throw new Error('请先连接扩展并回传已有回执。');
  const { activeBatchRun } = await chrome.storage.session.get('activeBatchRun');
  if (activeBatchRun && activeBatchRun.batch_id !== batchId) throw new Error('还有一个批量任务待处理。');
  batchRunning = true;
  try {
    const checkpoint = activeBatchRun || { batch_id: batchId, stage: 'between',
      lease_token: (await api('batch/claim', stored.token, { batch_id: batchId })).lease_token };
    await chrome.storage.session.set({ activeBatchRun: checkpoint });
    await chrome.alarms.create(batchAlarm, { periodInMinutes: 0.5 });
    const io = {
      claim: () => { throw new Error('批次已领取'); },
      persist: value => chrome.storage.session.set({ activeBatchRun: value }),
      clear: async () => { await chrome.storage.session.remove('activeBatchRun'); await chrome.alarms.clear(batchAlarm); },
      next: body => api('batch/next', stored.token, body),
      report: body => api('batch/report', stored.token, body),
      check: jobId => checkJobAvailability([jobId], stored.token),
      execute: async delivery => {
        const latest = await chrome.storage.local.get(['pendingLiveReceipt']);
        if (latest.pendingLiveReceipt) throw new Error('请先回传已有发送回执。');
        return executeManagedDelivery({ deliveryId: delivery.id, managedTarget: delivery }, stored);
      },
      wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
    };
    // Detach from the workbench message: closing or refreshing that tab does
    // not own the lifetime of the queue. The alarm only recovers checkpoints.
    void runBatchQueue(io, batchId, checkpoint).then(batch => chrome.storage.local.set({
      lastResult: batch?.status === 'completed' ? `批量投递完成 · 成功 ${batch.success_count || 0} 个` : `批量投递已停止 · ${batch?.error || batch?.status || '请查看工作台'}`,
    })).catch(error => chrome.storage.local.set({ lastResult: error.message || '批量投递已中断，请查看工作台' }))
      .finally(() => { batchRunning = false; invalidateLiveStatus(); });
    return { message: '已启动后台批量投递', batchId };
  } catch (error) { batchRunning = false; throw error; }
}

async function restoreBatchAlarm() {
  if (!chrome.storage.session || !chrome.alarms?.get) return;
  const { activeBatchRun } = await chrome.storage.session.get('activeBatchRun');
  if (activeBatchRun && !await chrome.alarms.get(batchAlarm)) await chrome.alarms.create(batchAlarm, { periodInMinutes: 0.5 });
}
chrome.alarms?.onAlarm?.addListener(async alarm => {
  if (alarm.name !== batchAlarm || batchRunning || busy || currentRun || liveRunning) return;
  const { activeBatchRun } = await chrome.storage.session.get('activeBatchRun');
  if (!activeBatchRun) { await chrome.alarms.clear(batchAlarm); return; }
  const stored = await chrome.storage.local.get(['token', 'pendingLiveReceipt']);
  await launchBatch(activeBatchRun.batch_id, stored).catch(error => chrome.storage.local.set({ lastResult: error.message }));
});
chrome.runtime.onStartup?.addListener(() => { void restoreBatchAlarm(); });
void restoreBatchAlarm();
void restoreMonitor();
chrome.alarms?.onAlarm?.addListener(async alarm => {
  if (alarm.name === monitorAlarm) await chrome.alarms.clear(monitorAlarm);
});

function invalidateLiveStatus() {
  liveStatusGeneration++;
  liveStatusCache = liveStatusRequest = null;
}

async function currentLiveStatus(stored) {
  const blocked = () => !stored.token ? 'unpaired' : stored.pendingLiveReceipt ? 'receipt_pending' :
    busy || liveRunning || currentRun || batchRunning ? 'busy' : '';
  const unavailable = liveState => ({ canSend: false, liveTarget: null, liveState });
  if (blocked()) return unavailable(blocked());
  const generation = liveStatusGeneration;
  if (!liveStatusCache || liveStatusCache.token !== stored.token || Date.now() - liveStatusCache.checkedAt >= 5000) {
    if (!liveStatusRequest) {
      let request;
      request = (async () => {
        let result;
        try {
          const response = await api('live/pending', stored.token);
          result = { target: approvedTarget(response?.delivery), offline: false };
        } catch { result = { target: null, offline: true }; }
        if (generation === liveStatusGeneration)
          liveStatusCache = { ...result, token: stored.token, checkedAt: Date.now() };
      })().finally(() => { if (liveStatusRequest === request) liveStatusRequest = null; });
      liveStatusRequest = request;
    }
    await liveStatusRequest;
  }
  if (blocked()) return unavailable(blocked());
  if (generation !== liveStatusGeneration || !liveStatusCache) return unavailable('checking');
  // This is display state only: executeLiveDelivery independently fetches approval again.
  const liveTarget = approvedTarget(liveStatusCache.target);
  return { canSend: !!liveTarget, liveTarget, liveState: liveTarget ? 'approved' : liveStatusCache.offline ? 'offline' : 'none' };
}

async function handle(message) {
  const stored = await chrome.storage.local.get(['token', 'lastResult', 'pendingCapture', 'scan', 'pendingLiveReceipt', 'liveIssue', 'pendingVerificationReport']);
  if (message.type === 'status') return { paired: !!stored.token, pending: !!stored.pendingCapture, pendingLiveReceipt: !!stored.pendingLiveReceipt,
    ...await currentLiveStatus(stored), version: chrome.runtime.getManifest?.().version || '',
    pendingVerificationReport: !!stored.pendingVerificationReport,
    running: !!currentRun, liveRunning, busy, message: stored.pendingLiveReceipt && !liveRunning ? '有待回传的发送回执。请点击重试回传。' :
      stored.scan?.running && !currentRun && !liveRunning ? `读取已中断 · ${scanProgress(stored.scan, false)}。请重新开始或重试回传。` : stored.lastResult || '' };
  if (message.type === 'stop') {
    if (currentRun) currentRun.cancelled = true;
    return { message: '正在停止…' };
  }
  if (message.type === 'pair') {
    const code = String(message.code || '').trim();
    if (code.length < 20 || code.length > 100) throw new Error('请粘贴工作台生成的配对码。');
    const result = await api('pair', code);
    await chrome.storage.local.set({ token: result.token });
    await restoreMonitor();
    return { message: '已配对。打开 BOSS 岗位页面后点击读取。' };
  }
  if (!stored.token) throw new Error('请先在工作台生成配对码并连接。');
  if (['live-send', 'live-probe', 'live-retry', 'live-verify', 'live-verification-retry'].includes(message.type)) return handleLive(message, stored);
  if (message.type === 'retry') {
    if (!stored.pendingCapture) throw new Error('没有待回传数据。');
    const result = await deliver(stored.pendingCapture, stored.token);
    if (stored.pendingCapture.scan_id) {
      const scan = { ...stored.scan, running: false, count: result.scan_count || result.count,
        target: stored.pendingCapture.scan_target, jdCount: result.scan_jd_count ?? stored.scan?.jdCount ?? 0 };
      result.message = `已核验上次回传 · ${scanProgress(scan, false)}`;
      await chrome.storage.local.set({ scan, lastResult: result.message });
    }
    return result;
  }
  if (!['capture', 'scan'].includes(message.type)) throw new Error('不支持的操作。');
  if (stored.pendingCapture) throw new Error('先重试上次回传，再开始新的读取。');
  const tab = await bossTab();
  if (message.type === 'scan') {
    const target = Number(message.target);
    if (!Number.isInteger(target) || target < 1 || target > 200) throw new Error('读取数量应为 1–200。');
    currentRun = { id: crypto.randomUUID().replaceAll('-', ''), target, count: 0, jdCount: 0, jdFailed: 0, cancelled: false };
    void scanList(tab.id, stored.token, currentRun);
    return { message: `开始读取，目标 ${target} 个。` };
  }
  try {
    return await sendCapture(await read(tab.id, message.mode === 'detail' ? 'detail' : 'list'), stored.token);
  } catch (error) {
    if (error.diagnostic) {
      const sent = await sendDiagnostic(stored.token, error.diagnostic);
      await chrome.storage.local.set({ lastResult: `${error.message}（详情诊断${sent ? '已回传' : '回传失败'}）` });
    }
    throw error;
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  // Only our popup can invoke this bridge. No webpage message listeners.
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup/popup.html')) return false;
  const control = ['status', 'stop'].includes(message.type);
  if (!control && (busy || currentRun || batchRunning)) { respond({ error: currentRun ? '正在读取，可点击停止。' : '扩展正在处理其他操作。' }); return false; }
  if (!control) { busy = true; invalidateLiveStatus(); }
  handle(message).then(result => respond(result)).catch(error => respond({ error: error.message || '操作失败，请重试。', ...liveRecovery(error) })).finally(() => {
    if (!control) { busy = false; invalidateLiveStatus(); }
  });
  return true;
});

// Exact local origin, explicit command, and the same authenticated execution path.
chrome.runtime.onMessageExternal?.addListener((message, sender, respond) => {
  if (!workbenchSender(sender)) return false;
  const readOnly = message?.type === 'workbench-status';
  if (!readOnly && (busy || currentRun || liveRunning || batchRunning)) {
    respond({ error: '正在处理其他操作，请等待当前任务完成。' }); return false;
  }
  if (!readOnly) { busy = true; invalidateLiveStatus(); }
  (async () => {
    const stored = await chrome.storage.local.get(['token', 'pendingLiveReceipt', 'pendingVerificationReport']);
    return runWorkbenchCommand(message, {
      version: chrome.runtime.getManifest().version, paired: !!stored.token, pendingReceipt: stored.pendingLiveReceipt,
      listTabs: () => chrome.tabs.query({}),
      hasPermission: () => chrome.permissions.contains({ origins: ['https://www.zhipin.com/*'] }),
      pending: async () => (await api('live/pending', stored.token))?.delivery,
      execute: async command => {
        if (command.type === 'monitor-sync') return runMonitor(stored.token);
        if (command.type === 'batch-start') return launchBatch(command.batchId, stored);
        if (command.type === 'check-jobs') return checkJobAvailability(command.jobIds, stored.token, command.checkId);
        if (command.managedTarget) return executeManagedDelivery(command, stored, sender.tab);
        if (!Number.isInteger(command.sourceTabId)) return handleLive(command, stored);
        const source = await chrome.tabs.get(command.sourceTabId);
        if (!source.url?.startsWith('https://www.zhipin.com/')) throw new Error('BOSS 页面已改变。');
        if (source.windowId !== sender.tab.windowId) throw new Error('请在同一 Edge 窗口打开工作台和 BOSS 页面。');
        await chrome.tabs.update(source.id, { active: true });
        const activated = await bossTab();
        if (activated.id !== source.id) throw new Error('BOSS 页面未激活，请重试。');
        try { return await handleLive(command, stored); }
        finally {
          const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (active?.id === source.id) await chrome.tabs.update(sender.tab.id, { active: true }).catch(() => {});
        }
      },
    });
  })().then(respond).catch(error => respond({ error: error.message || '操作失败，请检查工作台记录。' }))
    .finally(() => { if (!readOnly) { busy = false; invalidateLiveStatus(); } });
  return true;
});
