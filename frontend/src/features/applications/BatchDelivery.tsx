import { useEffect, useState } from 'react';
import { request } from '../../shared/api';
import type { Profile } from '../../shared/types';
import { checkBatchConnector, startBatchDelivery } from './BrowserExecution';
import type { Preparation } from './SingleApplication';

export type DeliveryBatch = {
  id: string; digest: string; status: 'preview' | 'running' | 'paused' | 'completed' | 'cancelled';
  profile_id: string; profile_name: string; greeting: string; images: Profile['images']; limit: number;
  success_count: number; skipped_count: number; remaining_count: number; excluded_count: number;
  error: string; pause_requested: boolean; cancel_requested?: boolean; current_delivery_id?: string;
  items: { job_id: string; job_title: string; company: string; screening_id: string; delivery_id?: string; status: string; error: string }[];
};
type Act = <T>(action: string, path: string, body: unknown) => Promise<T | undefined>;

export default function BatchDelivery({ profile, batches, preparations, paired, pending, act, onOpen, preset, enabled = true }: {
  enabled?: boolean; profile?: Profile; batches: DeliveryBatch[]; preparations: Preparation[]; paired: boolean; pending: string; act: Act;
  onOpen: (jobId: string, preparationId: string, deliveryId?: string) => void; preset?: { text: string };
}) {
  const [limit, setLimit] = useState('10');
  const [preview, setPreview] = useState<DeliveryBatch>();
  const [started, setStarted] = useState<DeliveryBatch>();
  const [loading, setLoading] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState<Record<string, boolean>>({});
  const [revision, setRevision] = useState(0);
  const active = batches.find(batch => batch.status === 'running') || batches.find(batch => batch.status === 'paused')
    || (started && (batches.find(batch => batch.id === started.id) || started));
  const isActive = active && ['running', 'paused'].includes(active.status);
  const greeting = profile?.greeting ?? preset?.text ?? '';
  const passing = preparations.filter(item => item.profile_id === profile?.id && ['screened', 'ready'].includes(item.status)
    && ['高度匹配', '可以尝试'].includes(item.assessment?.grade || ''));
  const validLimit = Number.isInteger(Number(limit)) && Number(limit) >= 1 && Number(limit) <= 50;
  const materialKey = JSON.stringify([profile?.id, profile?.confirmed, profile?.text, profile?.skills, profile?.preferences, profile?.images, greeting, limit,
    passing.map(item => [item.id, item.status, item.created_at])]);

  useEffect(() => {
    setPreview(undefined); setLoaded({}); setError(''); setLoading(false);
    if (!enabled || !paired || !profile || !greeting.trim() || !validLimit || !passing.length || isActive) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setLoading(true);
      void request<DeliveryBatch>('/boss/batch-deliveries/preview', 'POST', { profile_id: profile.id, limit: Number(limit) })
        .then(value => { if (!cancelled && Array.isArray(value.items)) setPreview(value); })
        .catch(reason => { if (!cancelled) setError(reason.message || '批量预览失败'); })
        .finally(() => { if (!cancelled) setLoading(false); });
    }, 350);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [materialKey, paired, !!isActive, revision, enabled]); // Stable business values, rather than polling object identities.

  const busy = !!pending || executing;
  const imagesReady = !!preview?.images.length && preview.images.every(image => loaded[image.id]);
  async function launch(batch: DeliveryBatch, resume = false) {
    if (busy) return;
    setExecuting(true); setError('');
    try {
      await checkBatchConnector();
      const value = await act<DeliveryBatch>(resume ? 'batch-resume' : 'batch-start',
        `/boss/batch-deliveries/${encodeURIComponent(batch.id)}/${resume ? 'resume' : 'start'}`, { digest: batch.digest, confirmed: true });
      if (!value) return;
      setStarted(value);
      if (value.status !== 'running') return;
      try { await startBatchDelivery(value.id); }
      catch (reason) {
        const paused = await act<DeliveryBatch>('batch-pause', `/boss/batch-deliveries/${encodeURIComponent(value.id)}/pause`, {});
        if (paused) setStarted(paused);
        throw reason;
      }
    } catch (reason) { setError(reason instanceof Error ? reason.message : '后台批量投递未启动'); }
    finally { setExecuting(false); }
  }
  const statusText = { preview: '待确认', running: '后台投递中', paused: '已暂停', completed: '已完成', cancelled: '已停止' };

  return <section className="batch-delivery" aria-label="真实批量投递">
    {isActive && active ? <>
      <div className="batch-delivery-progress" role="status"><strong>{executing ? '正在启动后台执行器…' : active.pause_requested && active.status === 'running' ? '当前岗位结束后停止' : statusText[active.status]}</strong>
        <span>成功 {active.success_count} / {active.items.length} · 跳过 {active.skipped_count} · 待投 {active.remaining_count}</span>
        <progress value={active.success_count + active.skipped_count} max={active.items.length || 1} />
      </div>
      <div className="job-application-actions">
        {active.status === 'running' && <button className="button" type="button" title="当前岗位完成后暂停，不再开始下一个岗位" disabled={busy || active.pause_requested} onClick={async () => {
          const value = await act<DeliveryBatch>('batch-pause', `/boss/batch-deliveries/${active.id}/pause`, {}); if (value) setStarted(value);
        }}>暂停批量投递</button>}
        {active.status === 'paused' && <button className="button primary" type="button" disabled={busy} onClick={() => void launch(active, true)}>继续批量投递</button>}
        <button className="text-button" type="button" title="当前岗位完成后停止，跳过剩余岗位" disabled={busy || !!active.cancel_requested} onClick={async () => {
          const value = await act<DeliveryBatch>('batch-stop', `/boss/batch-deliveries/${active.id}/cancel`, {}); if (value) setStarted(value);
        }}>停止任务</button>
      </div>
      {active.error && <p className="job-missing-note" role="status">{active.error}</p>}
      <details><summary>岗位进度与发送材料</summary>
        <p className="job-draft-text">{active.greeting}</p>
        <ul className="batch-delivery-items">{active.items.map(item => <li key={item.job_id}>
          <span><strong>{item.job_title}</strong><small>{item.company}{item.error && ` · ${item.error}`}</small></span>
          <span>{({ queued: '等待投递', active: '正在投递', success: '投递成功', skipped: '已跳过', paused: '需处理', unknown: '回执待核对', expired: '已过期', cancelled: '已停止' } as Record<string, string>)[item.status] || item.status}</span>
          {item.delivery_id && <button className="text-button" type="button" onClick={() => onOpen(item.job_id, item.screening_id, item.delivery_id)}>查看投递</button>}
        </li>)}</ul>
      </details>
    </> : <>
      {active && <p role="status">{statusText[active.status]} · 成功 {active.success_count} / {active.items.length} · 跳过 {active.skipped_count}</p>}
      <div className="batch-delivery-config"><label className="field">投递数量上限<input type="number" min={1} max={50} step={1} value={limit} disabled={busy} onChange={event => setLimit(event.target.value)} /></label>
        <span>{loading ? '正在检查可投递岗位…' : preview ? `本次 ${preview.items.length} 个岗位` : ''}</span>
        <button className="text-button" type="button" disabled={busy || loading} onClick={() => setRevision(value => value + 1)}>刷新预览</button></div>
      {!paired && <p>请先连接岗位扩展。</p>}
      {profile && !greeting.trim() && <p>请先在求职资料中保存预设招呼语。</p>}
      {!validLimit && <p role="alert">数量上限为 1–50。</p>}
      {preview && <>
        <details className="batch-material-details"><summary>查看发送材料</summary><div className="batch-delivery-materials"><div><h3>{preview.profile_name} · 预设招呼语</h3><p className="job-draft-text">{preview.greeting}</p></div>
          <div className="job-draft-images">{preview.images.map((image, index) => image.url.startsWith('/api/assets/') && <figure key={image.id}>
            <a href={image.url} target="_blank" rel="noreferrer"><img src={image.url} alt={`批量投递简历第 ${index + 1} 页`} onLoad={() => setLoaded(old => ({ ...old, [image.id]: true }))} onError={() => setLoaded(old => ({ ...old, [image.id]: false }))} /></a><figcaption>第 {index + 1} 页 · PNG</figcaption>
          </figure>)}</div></div></details>
        <details><summary>查看本次 {preview.items.length} 个岗位{preview.excluded_count > 0 && ` · 排除 ${preview.excluded_count} 个不可投岗位`}</summary>
          <ul className="batch-delivery-items">{preview.items.map(item => <li key={item.job_id}><strong>{item.job_title}</strong><span>{item.company}</span></li>)}</ul>
        </details>
        <button className="button primary" type="button" disabled={busy || loading || !preview.items.length || !imagesReady} onClick={() => void launch(preview)}>
          {executing ? '正在启动…' : `确认并批量投递 ${preview.items.length} 个`}
        </button>
      </>}
    </>}
    {error && <p className="job-missing-note" role="alert">{error}</p>}
  </section>;
}
