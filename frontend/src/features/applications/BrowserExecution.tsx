import { useRef, useState } from 'react';
import type { BossDraft, LiveDelivery } from './SingleApplication';

type DeliveryUpdate = (delivery: LiveDelivery, draft?: BossDraft) => void;

type BrowserTab = { id: number; title: string; kind: string };
type BridgeReply = { error?: string; message?: string; tabs?: BrowserTab[]; pendingReceipt?: boolean; version?: string; checkId?: string; batchId?: string };
type Runtime = { lastError?: { message?: string }; sendMessage: (id: string, message: unknown, callback: (value?: BridgeReply) => void) => void };

async function bridge(message: { type: string; [key: string]: unknown }): Promise<BridgeReply> {
  const response = await fetch('/api/boss/state', { cache: 'no-store' });
  if (!response.ok) throw new Error('工作台连接失败。');
  const state = await response.json();
  if (message.type === 'workbench-check-jobs' && state.extension?.availability_check !== true)
    throw new Error('本地服务仍在运行旧版本。请关闭旧服务后重新运行 start.cmd，再刷新工作台。');
  const id = state.extension?.extension_id;
  const runtime = (window as Window & { chrome?: { runtime?: Runtime } }).chrome?.runtime;
  if (!runtime || !/^[a-p]{32}$/.test(id || '')) throw new Error('请在已配对扩展的 Edge 中打开工作台。');
  return new Promise((resolve, reject) => {
    runtime.sendMessage(id, message, result => {
      if (runtime.lastError || !result) reject(new Error('未连接到扩展，请重新加载扩展后刷新工作台。'));
      else if (result.error) reject(new Error(result.error));
      else resolve(result);
    });
  });
}

function hasConnectorVersion(version = '', minimumPatch = 18) {
  const [major, minor, patch] = version.split('.').map(Number);
  return major > 0 || minor > 6 || minor === 6 && patch >= minimumPatch;
}

export async function checkJobAvailability(jobIds: string[], onProgress?: (done: number, total: number) => void) {
  const { version } = await bridge({ type: 'workbench-status' });
  if (!hasConnectorVersion(version))
    throw new Error('请重新加载岗位连接器至 0.6.18，再启动二筛。');
  if (jobIds.length > 50 && !hasConnectorVersion(version, 23)) throw new Error('请重新加载岗位连接器至 0.6.23，以筛选全部岗位。');
  let checkId: string | undefined;
  for (let offset = 0; offset < jobIds.length; offset += 50) {
    const response = await bridge({ type: 'workbench-check-jobs', jobIds: jobIds.slice(offset, offset + 50), ...(checkId ? { checkId } : {}) });
    if (!response.checkId || !/^[a-f0-9]{32}$/.test(response.checkId) || checkId && response.checkId !== checkId) throw new Error('未收到一致的岗位状态，请重新核验。');
    checkId = response.checkId;
    onProgress?.(Math.min(offset + 50, jobIds.length), jobIds.length);
  }
  return checkId;
}

export async function checkBatchConnector() {
  const state = await bridge({ type: 'workbench-status' });
  if (!hasConnectorVersion(state.version, 21)) throw new Error('请重新加载岗位连接器至 0.6.21，再启动批量投递。');
  if (state.pendingReceipt) throw new Error('请先回传已有发送回执。');
}

export async function startBatchDelivery(batchId: string) {
  return bridge({ type: 'workbench-batch-start', batchId });
}

export async function syncDeliveryMonitor() {
  const status = await bridge({ type: 'workbench-status' });
  if (!hasConnectorVersion(status.version, 24)) throw new Error('请重新加载岗位连接器至 0.6.24，以启用投递监控。');
  return bridge({ type: 'workbench-monitor-sync' });
}

export async function sendApprovedDelivery(deliveryId: string, state?: BridgeReply, onUpdate?: DeliveryUpdate) {
  try {
    const status = state || await bridge({ type: 'workbench-status' });
    if (status.pendingReceipt) throw new Error('请先回传已有回执。');
    if (!hasConnectorVersion(status.version, 20)) throw new Error('请在 Edge 重新加载岗位连接器至 0.6.20，再刷新工作台。');
    return await bridge({ type: 'workbench-send', deliveryId });
  } finally {
    if (onUpdate) {
      try {
        const response = await fetch('/api/boss/state', { cache: 'no-store' });
        if (response.ok) {
          const latest = await response.json();
          const delivery = latest.live_deliveries?.find((item: LiveDelivery) => item.id === deliveryId);
          if (delivery) onUpdate(delivery, latest.drafts?.find((item: BossDraft) => item.id === delivery.draft_id));
        }
      } catch { /* Preserve the execution result when the status refresh is unavailable. */ }
    }
  }
}

export default function BrowserExecution({ deliveryId, canSend, running = false, disabled = false, resume = false, showDiagnostics = false, onUpdate }: {
  deliveryId: string; canSend: boolean; running?: boolean; disabled?: boolean; resume?: boolean; showDiagnostics?: boolean;
  onUpdate?: DeliveryUpdate;
}) {
  const [tabs, setTabs] = useState<BrowserTab[]>([]);
  const [tabId, setTabId] = useState('');
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [notice, setNotice] = useState('');
  const [receiptPending, setReceiptPending] = useState(false);
  const [failed, setFailed] = useState(false);
  async function run(type: string) {
    if (inFlight.current || running || disabled) return;
    inFlight.current = true;
    setBusy(true); setNotice(''); setFailed(false);
    try {
      if (type === 'workbench-retry') {
        const result = await bridge({ type });
        setReceiptPending(false); setNotice(result.message || '回执已回传'); return;
      }
      const state = await bridge({ type: 'workbench-status' });
      const available = state.tabs || [];
      setTabs(available); setReceiptPending(!!state.pendingReceipt);
      if (type === 'workbench-send') {
        setNotice('后台投递中…');
        const result = await sendApprovedDelivery(deliveryId, state, onUpdate);
        setNotice(result.message || '已完成');
        return;
      }
      if (type === 'refresh') { setNotice(available.length ? '' : '请在同一 Edge 窗口打开 BOSS 原聊天。'); return; }
      const selected = available.find(tab => String(tab.id) === tabId) || (available.length === 1 ? available[0] : undefined);
      if (!selected) { setNotice(available.length ? '请选择本次使用的 BOSS 页面。' : '请在同一 Edge 窗口打开 BOSS 原聊天。'); return; }
      setTabId(String(selected.id));
      setNotice('正在检查页面…');
      const result = await bridge({ type, tabId: selected.id });
      setNotice(result.message || '已完成');
    } catch (reason) { setFailed(true); setNotice(reason instanceof Error ? reason.message : '执行失败，请核对记录。'); }
    finally { inFlight.current = false; setBusy(false); }
  }
  if (!canSend && !running && !busy && !receiptPending && !showDiagnostics && !failed && !notice) return null;
  return <div className="browser-execution">
    <div className="job-application-actions">
      {(canSend || busy || running) && <button className="button primary" disabled={busy || running || disabled} onClick={() => void run('workbench-send')}>{busy || running ? '后台投递中…' : resume ? '继续原投递' : '开始投递'}</button>}
      {receiptPending && <button className="button" disabled={busy || running || disabled} onClick={() => void run('workbench-retry')}>回传已有回执</button>}
      {(showDiagnostics || failed) && <details><summary>页面检查</summary>
        {tabs.length > 1 && <label className="field">检查页面<select value={tabId} disabled={busy || running || disabled} onChange={event => setTabId(event.target.value)}>
          <option value="">选择 BOSS 页面</option>
          {tabs.map(tab => <option key={tab.id} value={tab.id}>{tab.kind === 'chat' ? '聊天' : '岗位'} · {tab.title} · {tab.id}</option>)}
        </select></label>}
        <div className="job-application-actions">
        <button className="button" disabled={busy || running || disabled} onClick={() => void run('refresh')}>刷新 BOSS 页面</button>
        <button className="button" disabled={busy || running || disabled} onClick={() => void run('workbench-verify')}>核验聊天岗位</button>
        <button className="button" disabled={busy || running || disabled} onClick={() => void run('workbench-probe')}>检查发送入口</button>
        <button className="button" disabled={busy || running || disabled} onClick={() => void run('workbench-receipt-inspect')}>检查图片回执（只读）</button>
      </div></details>}
    </div>
    {notice && <p className="browser-execution-notice" role="status">{notice}</p>}
  </div>;
}
