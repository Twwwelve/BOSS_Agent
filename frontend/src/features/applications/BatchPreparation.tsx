import { useState } from 'react';
import { deliveryLabel, safeBossUrl, type Preparation, type LiveDelivery } from './SingleApplication';
import type { Profile } from '../../shared/types';
import type { DeliveryBatch } from './BatchDelivery';

type Job = { id: string; title: string; company: string; jd: string; url: string; availability?: 'open' | 'closed' | 'unknown' };
type Batch = { id: string; preparations: Preparation[] };
type Props = {
  jobs: Job[];
  allJobs: Job[];
  profiles: Profile[];
  hasKey: boolean;
  pending: string;
  checkProgress?: { done: number; total: number };
  preparations: Preparation[];
  deliveries?: LiveDelivery[];
  batches?: DeliveryBatch[];
  act: <T>(action: string, path: string, body: unknown) => Promise<T | undefined>;
  onOpen: (jobId: string, preparationId: string, deliveryId?: string) => void;
  onReview?: (jobId: string, preparationId: string) => void;
  onAnalyze?: (jobId: string, preparationId: string) => void;
};

const maxBatch = 1000;
function resultLabel(item: Preparation) {
  if (item.availability === 'closed') return '职位已关闭';
  if (item.availability === 'unknown') return '岗位状态待核验';
  if (item.status === 'running') return item.phase === 'queued' ? '排队中' : '处理中';
  if (item.status === 'failed') return item.phase === 'queued' ? '待二筛' : '二筛失败';
  if (item.assessment?.grade === '信息不足') return '信息不足 · 待核对';
  return item.assessment?.grade || '已完成';
}

export default function BatchPreparation({ jobs, allJobs, profiles, hasKey, pending, checkProgress, preparations, deliveries = [], batches = [], act, onOpen, onAnalyze, onReview }: Props) {
  const [profileId, setProfileId] = useState('');
  const [limit, setLimit] = useState('all');
  const [resultFilter, setResultFilter] = useState('passed');
  const [submitted, setSubmitted] = useState<Batch>();
  const eligibleProfiles = profiles.filter(profile => profile.source === 'UPLOAD' && profile.confirmed && profile.images.length && profile.text.trim());
  const profile = eligibleProfiles.find(item => item.id === profileId) || eligibleProfiles[0];
  const eligibleJobs = jobs.filter(job => job.availability !== 'closed' && job.jd.trim() && job.title.trim() && job.company.trim() && safeBossUrl(job.url));
  const validLimit = limit === 'all' || Number.isInteger(Number(limit)) && Number(limit) >= 1 && Number(limit) <= maxBatch;
  const selected = validLimit ? eligibleJobs.slice(0, limit === 'all' ? maxBatch : Number(limit)) : [];
  const latest = preparations.reduce<Preparation | undefined>((recent, item) =>
    item.profile_id === profile?.id && item.batch_id && (!recent || (item.created_at || '') > (recent.created_at || '')) ? item : recent, undefined);
  const latestBatch = submitted?.id || latest?.batch_id;
  const stored = new Map(latestBatch ? preparations.filter(item => item.batch_id === latestBatch).map(item => [item.id, item]) : []);
  const batchItems = (submitted ? submitted.preparations.map(item => stored.get(item.id) || item) : [...stored.values()])
    .sort((a, b) => (a.batch_index ?? 0) - (b.batch_index ?? 0));
  const busy = !!pending || preparations.some(item => item.status === 'running') || batchItems.some(item => item.status === 'running')
    || batches.some(batch => ['running', 'paused'].includes(batch.status));
  const canStart = !busy && hasKey && !!profile && selected.length > 0;
  const skipped = batchItems.filter(item => item.status === 'failed' && item.phase === 'queued').length;
  const finished = batchItems.filter(item => item.status !== 'running').length - skipped;
  const checking = pending === 'check-jobs';
  const enqueuing = pending === 'batch-prepare';
  const progressTotal = checking || enqueuing ? checkProgress?.total || selected.length : batchItems.length;
  const progressDone = checking ? checkProgress?.done || 0 : enqueuing ? 0 : finished;
  const jobsById = new Map(allJobs.map(job => [job.id, job]));
  const isClosed = (item: Preparation) => jobsById.get(item.job_id)?.availability === 'closed' || item.availability === 'closed';
  const saved = new Map<string, Preparation>();
  for (const item of [...preparations].sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''))) {
    if (item.screening_id && item.status !== 'ready') continue;
    if (item.profile_id === profile?.id && !saved.has(item.job_id)) saved.set(item.job_id, item);
  }
  const deliveryFor = (item: Preparation) => deliveries.find(delivery => delivery.job_id === item.job_id && delivery.status === 'success')
    || deliveries.find(delivery => delivery.job_id === item.job_id && !['cancelled', 'expired'].includes(delivery.status));
  const category = (item: Preparation) => {
    const delivery = deliveryFor(item);
    if (delivery?.status === 'success') return 'delivered';
    if (isClosed(item)) return 'rejected';
    if (delivery) return 'processing';
    return ['screened', 'ready'].includes(item.status) ? 'passed'
      : item.assessment?.grade === '信息不足' ? 'review' : item.status === 'rejected' ? 'rejected' : 'processing';
  };
  const results = [...saved.values()].filter(item => jobsById.has(item.job_id) && !isClosed(item) && item.assessment?.grade !== '不匹配');

  return <section className="jobs-batch" aria-label="批量匹配">
    <header className="jobs-batch-heading"><h2>批量二筛</h2></header>
      <form onSubmit={async event => {
        event.preventDefault();
        if (!canStart || !profile) return;
        const result = await act<Batch>('batch-prepare', '/boss/prepare-batch', {
          job_ids: selected.map(job => job.id), profile_id: profile.id,
          screen_only: true,
        });
        if (result) setSubmitted(result);
      }}>
        <div className="jobs-batch-fields">
          <label className="field">简历<select name="profile_id" required value={profile?.id || ''} disabled={busy} onChange={event => setProfileId(event.target.value)}>
            <option value="" disabled>请选择已确认简历</option>
            {eligibleProfiles.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label>
          <label className="field">岗位上限<input name="limit" type="text" inputMode="numeric" placeholder="全部" value={limit === 'all' ? '' : limit} disabled={busy} onChange={event => setLimit(event.target.value || 'all')} /></label>
          <button className="text-button" type="button" disabled={busy} onClick={() => setLimit('all')}>全部岗位</button>
          <button className="button primary" type="submit" disabled={!canStart}>{pending === 'check-jobs' ? '检查岗位状态…' : pending === 'batch-prepare' ? '正在入队…' : preparations.some(item => item.status === 'running') ? '正在筛选…' : limit === 'all' ? `筛选全部 ${selected.length} 个岗位` : `筛选 ${selected.length} 个岗位`}</button>
        </div>
        {!hasKey && <p>请先在设置中配置 DeepSeek API Key。</p>}
      </form>
    {(['check-jobs', 'batch-prepare'].includes(pending) || batchItems.some(item => item.status === 'running')) && <div className="batch-delivery-progress" role="status" aria-live="polite"><strong>{pending === 'check-jobs' ? '正在核验岗位状态…' : batchItems.some(item => item.status === 'running' && item.phase === 'assessing') ? 'DeepSeek 正在分析岗位…' : '正在筛选岗位…'}</strong><span>{checking ? '已核验' : '已处理'} {progressDone}/{progressTotal}</span><progress max={progressTotal || 1} value={progressDone} /></div>}
    <section className="jobs-batch-results" aria-label="二筛岗位库">

      <div className="jobs-tabs" role="tablist" aria-label="已保存岗位分类">
        {[['passed', '可投递'], ['review', '待确认'], ['rejected', '未通过'], ['processing', '待处理'], ['delivered', '已投递']].map(([key, label]) =>
          <button key={key} role="tab" aria-selected={resultFilter === key} onClick={() => setResultFilter(key)}>{label} {results.filter(item => category(item) === key).length}</button>)}
      </div>
      <ul>
        {results.filter(item => category(item) === resultFilter).map(item => {
          const job = jobsById.get(item.job_id);
          const delivery = deliveryFor(item);
          const passed = category(item) === 'passed';
          const review = category(item) === 'review';
          const inspect = () => (onAnalyze || onOpen)(item.job_id, item.id);
          return <li key={item.id} className={review ? 'pending-review-row' : undefined}>
            <div><strong>{job?.title || item.job_id}</strong><span>{job?.company}</span></div>
            {!review && <span className="jd-marker" data-status={delivery?.status || (isClosed(item) ? 'closed' : passed ? 'success' : undefined)}>{delivery ? deliveryLabel[delivery.status] : isClosed(item) ? '职位已关闭' : resultLabel(item)}</span>}
            <div className="job-application-actions">
              {review ? <button className="button" type="button" disabled={busy || !job} onClick={() => (onReview || onAnalyze || onOpen)(item.job_id, item.id)}>人工审核</button>
                : !delivery && item.status === 'failed' ? <button className="button" type="button" disabled={busy || !job || !profile || !hasKey} onClick={() => {
                  if (job && profile && !busy) void act<Preparation>('prepare', '/boss/prepare', { job_id: job.id, profile_id: profile.id, screen_only: true });
                }}>{item.phase === 'queued' ? '开始二筛' : '重新二筛'}</button>
                : <button className="text-button" type="button" disabled={!job || item.status === 'running'} onClick={inspect}>查看分析</button>}
              {(delivery || passed) && <button className="button" type="button" disabled={!job} onClick={() => delivery
                ? onOpen(item.job_id, item.id, delivery.id) : onOpen(item.job_id, item.id)}>{delivery ? '查看进度' : '准备投递'}</button>}
            </div>

          </li>;
        })}
      </ul>
      {!results.some(item => category(item) === resultFilter) && <p>暂无岗位</p>}
    </section>
  </section>;
}
