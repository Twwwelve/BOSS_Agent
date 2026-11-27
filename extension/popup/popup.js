const status = document.querySelector('#status');
const target = document.querySelector('#target');
let pending = false, errorUntil = 0, sequence = 0;

async function state() {
  const current = ++sequence;
  const result = await chrome.runtime.sendMessage({ type: 'status' });
  if (current !== sequence || pending) return;
  if (result.error) throw new Error(result.error);
  const unavailable = result.running || result.busy || result.liveRunning;
  if (/^\d+\.\d+\.\d+$/.test(result.version || '')) document.querySelector('#version').textContent = `v${result.version}`;
  for (const id of ['capture', 'retry']) document.querySelector('#' + id).disabled = !result.paired || unavailable;
  target.disabled = !!unavailable;
  document.querySelector('#stop').hidden = !result.running;
  document.querySelector('#stop').disabled = !result.running;
  document.querySelector('#retry').hidden = !result.pending || result.running;
  document.querySelector('#pair-form button').disabled = !!unavailable;
  document.querySelector('#authorize').disabled = !!unavailable;
  document.querySelector('#pairing').open = !result.paired;
  if (Date.now() > errorUntil) {
    status.className = '';
    status.textContent = result.liveRunning ? '工作台正在执行投递' : result.pendingLiveReceipt ? '发送回执待回传，请打开工作台。'
      : result.message || (result.paired ? '已连接' : '请先连接工作台');
  }
}
async function run(message) {
  if (pending) return;
  pending = true; ++sequence;
  document.querySelectorAll('button').forEach(button => { button.disabled = true; });
  status.textContent = '处理中…';
  try {
    const result = await chrome.runtime.sendMessage(message);
    status.textContent = result.error || result.message;
    status.className = result.error ? 'error' : '';
    errorUntil = Date.now() + (result.error ? 7000 : 800);
    if (!result.error && message.type === 'pair') document.querySelector('#code').value = '';
  } catch { status.textContent = '扩展连接中断，请重新打开。'; errorUntil = Date.now() + 7000; }
  finally { pending = false; await state().catch(() => {}); }
}
document.querySelector('#capture').addEventListener('click', () => { if (target.reportValidity()) void run({ type: 'scan', target: Number(target.value) }); });

document.querySelector('#stop').addEventListener('click', () => void run({ type: 'stop' }));
document.querySelector('#retry').addEventListener('click', () => void run({ type: 'retry' }));
document.querySelector('#authorize').addEventListener('click', async () => {
  const granted = await chrome.permissions.request({ origins: ['https://www.zhipin.com/*'] });
  status.textContent = granted ? '已授权，可在工作台执行投递。' : '未授权，岗位采集仍可使用。';
  errorUntil = Date.now() + 7000;
});
document.querySelector('#pair-form').addEventListener('submit', event => {
  event.preventDefault(); void run({ type: 'pair', code: document.querySelector('#code').value });
});
state().catch(() => { status.textContent = '请重新打开扩展。'; });
setInterval(() => state().catch(() => {}), 1000);
