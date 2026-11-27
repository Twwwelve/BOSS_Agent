// The workbench controls execution. It never supplies send contents or credentials.
import { approvedTarget } from '../delivery/live-send.js';

const origins = new Set(['http://127.0.0.1:8765', 'http://127.0.0.1:5173']);
export function workbenchSender(sender) {
  try {
    const url = new URL(sender.url), tab = new URL(sender.tab?.url);
    return !sender.id && (sender.frameId === undefined || sender.frameId === 0) &&
      Number.isInteger(sender.tab?.id) && !url.username && !url.password &&
      origins.has(url.origin) && tab.origin === url.origin &&
      (!sender.origin || sender.origin === url.origin);
  } catch { return false; }
}

export async function runWorkbenchCommand(message, deps) {
  if (!message || typeof message !== 'object') throw new Error('无效的工作台指令。');
  const fields = {
    'workbench-status': ['type'], 'workbench-send': ['type', 'deliveryId', 'tabId'],
    'workbench-probe': ['type', 'tabId'], 'workbench-verify': ['type', 'tabId'], 'workbench-receipt-inspect': ['type', 'tabId'],
    'workbench-retry': ['type'],
    'workbench-check-jobs': ['type', 'jobIds', 'checkId'],
    'workbench-batch-start': ['type', 'batchId'],
    'workbench-monitor-sync': ['type'],
  }[message.type];
  if (!fields || Object.keys(message).some(key => !fields.includes(key))) throw new Error('不支持的工作台指令。');
  if (!deps.paired) throw new Error('请先配对扩展。');
  const permitted = await deps.hasPermission();
  if (!permitted) throw new Error('请在扩展的「连接工作台」中授权 BOSS 页面访问。');
  if (message.type === 'workbench-monitor-sync') return deps.execute({ type: 'monitor-sync' });
  if (message.type === 'workbench-batch-start') {
    if (!/^[a-f0-9]{32}$/.test(message.batchId || '')) throw new Error('无效的批量投递编号。');
    if (deps.pendingReceipt) throw new Error('请先回传已有发送回执。');
    return deps.execute({ type: 'batch-start', batchId: message.batchId });
  }
  if (message.type === 'workbench-retry') return deps.execute({ type: 'live-retry' });
  if (message.type === 'workbench-check-jobs') {
    const ids = message.jobIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 1000 || !ids.every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(id)))
      throw new Error('需要 1–1000 个有效岗位才能核验。');
    if (message.checkId !== undefined && !/^[a-f0-9]{32}$/.test(message.checkId)) throw new Error('无效的核验编号。');
    return deps.execute({ type: 'check-jobs', jobIds: [...new Set(ids)], ...(message.checkId ? { checkId: message.checkId } : {}) });
  }
  if (message.type === 'workbench-send') {
    const pending = await deps.pending();
    if (!approvedTarget(pending) || typeof message.deliveryId !== 'string' || pending.id !== message.deliveryId)
      throw new Error('这笔投递尚未确认、已过期或已执行，请刷新工作台。');
    if (message.tabId === undefined) return deps.execute({ type: 'live-send', deliveryId: pending.id, managedTarget: pending });
  }
  const tabs = (await deps.listTabs()).filter(tab => /^https:\/\/www\.zhipin\.com\/(?:web\/geek\/chat(?:[/?#]|$)|job_detail\/)/.test(tab.url || ''));
  if (message.type === 'workbench-status') return {
    version: deps.version, tabs: tabs.map(tab => ({ id: tab.id, title: String(tab.title || 'BOSS 页面').slice(0, 160),
      kind: tab.url.includes('/web/geek/chat') ? 'chat' : 'detail' })),
    pendingReceipt: !!deps.pendingReceipt,
  };
  if (!Number.isInteger(message.tabId) || !tabs.some(tab => tab.id === message.tabId)) throw new Error('请选择已打开的 BOSS 原聊天或岗位页。');
  return deps.execute({ type: { 'workbench-send': 'live-send', 'workbench-probe': 'live-probe',
    'workbench-verify': 'live-verify', 'workbench-receipt-inspect': 'live-receipt-inspect' }[message.type], sourceTabId: message.tabId,
    ...(message.type === 'workbench-send' ? { deliveryId: message.deliveryId } : {}) });
}
