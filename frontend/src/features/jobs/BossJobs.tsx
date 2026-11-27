import { useCallback, useEffect, useRef, useState } from 'react';
import { request } from '../../shared/api';
import type { Profile } from '../../shared/types';
import SingleApplication, { deliveryLabel, safeBossUrl } from '../applications/SingleApplication';
import type { BossDraft, LiveDelivery, Preparation } from '../applications/SingleApplication';
import ChatVerification from '../applications/ChatVerification';
import type { ChatVerificationRecord } from '../applications/ChatVerification';
import BatchPreparation from '../applications/BatchPreparation';
import BatchDeliveryWorkspace from '../applications/BatchDeliveryWorkspace';
import ManualReview from '../applications/ManualReview';
import { checkJobAvailability } from '../applications/BrowserExecution';
import type { DeliveryBatch } from '../applications/BatchDelivery';
import './BossJobs.css';
import DeliveryMonitor from './DeliveryMonitor';
import type { MonitorRecord, MonitorStatus } from './DeliveryMonitor';

type BossJob = { id: string; title: string; company: string; salary: string; salary_status?: string; salary_font?: string; location: string; url: string; jd: string; jd_cleared_reason?: 'closed' | 'unmatched'; read_at: string; detail_read_at?: string; availability?: 'open' | 'closed' | 'unknown'; source: 'BOSS' };
type BossState = {
  extension: { paired: boolean; last_capture_at: string | null; last_count: number; last_jd_count?: number; reader_version?: string; last_incomplete?: number; read_problem?: {message: string; read_at: string} | null };
  jobs: BossJob[];
  drafts: BossDraft[];
  greeting_preset?: { text: string; instructions: string };
  preparations?: Preparation[];
  live_deliveries?: LiveDelivery[];
  delivery_batches?: DeliveryBatch[];
  chat_verifications?: ChatVerificationRecord[];
  delivery_monitor?: MonitorRecord[];
  monitor_enabled?: boolean;
  monitor_status?: MonitorStatus | null;
};
type Pairing = { pairing_code: string; expires_at: string };
type JobTab = 'detail' | 'analysis' | 'application';
type Workspace = 'jobs' | 'screening' | 'monitor' | 'batch';
const jobTabs: { id: JobTab; label: string }[] = [
  { id: 'detail', label: '职位描述' }, { id: 'analysis', label: '二筛分析' }, { id: 'application', label: '投递' },
];
const salaryValue = (job: BossJob) => /[\uE000-\uF8FF]/u.test(job.salary) || job.salary_status === 'pending' ? '' : job.salary;
const salaryLabel = (job: BossJob) => salaryValue(job) || (job.salary_status === 'pending' || /[\uE000-\uF8FF]/u.test(job.salary) ? '薪资待校准' : '薪资待读取');
const complete = (job: BossJob) => !!(job.company && salaryValue(job) && job.location);
const time = (value: string) => new Date(value).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
function JobLink({ url, children, primary = false }: { url: string; children: React.ReactNode; primary?: boolean }) {
  const href = safeBossUrl(url);
  return href ? <a className={`job-link ${primary ? 'job-link-primary' : ''}`} href={href} target="_blank" rel="noreferrer">{children} ↗</a> : <span>{children}</span>;
}

export default function BossJobs({ profiles, hasKey, onProfiles }: { profiles: Profile[]; hasKey: boolean; onProfiles: () => void }) {
  const [state, setState] = useState<BossState | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  const [pending, setPending] = useState('');
  const [checkProgress, setCheckProgress] = useState({ done: 0, total: 0 });
  const [selectedId, setSelectedId] = useState('');
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [workspace, setWorkspace] = useState<Workspace>('monitor');
  const [tab, setTab] = useState<JobTab>('detail');
  const [focusedPreparationId, setFocusedPreparationId] = useState('');
  const [focusedDeliveryId, setFocusedDeliveryId] = useState('');
  const [connectionOpen, setConnectionOpen] = useState(false);
  const [analysisSelection, setAnalysisSelection] = useState<{jobId: string; preparationId: string; review?: boolean} | null>(null);
  const analysisDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = analysisDialog.current;
    if (analysisSelection) dialog?.showModal?.();
    return () => dialog?.close?.();
  }, [analysisSelection]);
  const loading = useRef(false);
  const detailPanel = useRef<HTMLElement>(null);
  const refresh = useCallback(async () => {
    if (loading.current) return;
    loading.current = true;
    try { setState(await request<BossState>('/boss/state')); setError(''); }
    catch (reason) { setError(reason instanceof Error ? reason.message : '读取状态失败'); }
    finally { loading.current = false; }
  }, []);
  useEffect(() => { void refresh(); const timer = window.setInterval(() => void refresh(), 2000); return () => window.clearInterval(timer); }, [refresh]);
  const extension = state?.extension;
  useEffect(() => { if (extension?.paired) { setPairing(null); setConnectionOpen(false); } }, [extension?.paired]);
  async function act<T>(action: string, path: string, body?: unknown): Promise<T | undefined> {
    setPending(action); setNotice(null);
    try {
      if ((path === '/boss/prepare' || path === '/boss/prepare-batch') && body && typeof body === 'object') {
        const input = body as { job_id?: string; job_ids?: string[] };
        const ids = input.job_ids || (input.job_id ? [input.job_id] : []);
        setPending('check-jobs');
        setCheckProgress({ done: 0, total: ids.length });
        const availability_check_id = await checkJobAvailability(ids, (done, total) => setCheckProgress({ done, total }));
        body = { ...input, availability_check_id };
        setPending(action);
      }
      const result = await request<T>(path, 'POST', body);
      await refresh();
      return result;
    }
    catch (reason) { setNotice({ text: reason instanceof Error ? reason.message : '操作失败', error: true }); return undefined; }
    finally { setPending(''); }
  }
  const allJobs = state?.jobs || [];
  const analysisJob = allJobs.find(item => item.id === analysisSelection?.jobId);
  const reviewPreparation = state?.preparations?.find(item => item.id === analysisSelection?.preparationId);
  const allDeliveries = state?.live_deliveries || [];
  const pendingDeliveries = allDeliveries.filter(item => !['success', 'cancelled'].includes(item.status)
    && (item.status !== 'expired' || item.execution_mode === 'existing_chat'));
  const blockingDelivery = pendingDeliveries.find(item => ['approved', 'claimed', 'sending'].includes(item.status));
  const jobs = allJobs.filter(item => item.availability !== 'closed' && !item.jd_cleared_reason && [item.title, item.company, item.location].join(' ').toLowerCase().includes(query.trim().toLowerCase()) && (filter === 'all' || (filter === 'jd' ? !!item.jd : filter === 'missing' ? !complete(item) : !item.jd)));
  const historicalDelivery = allDeliveries.find(item => item.id === focusedDeliveryId && item.job_id === selectedId);
  const historicalDraft = state?.drafts.find(item => item.id === historicalDelivery?.draft_id);
  const historicalJob: BossJob | undefined = historicalDelivery && !allJobs.some(item => item.id === selectedId) ? {
    id: selectedId, title: historicalDelivery.job_title || historicalDraft?.job_title || '历史投递', company: historicalDelivery.company || historicalDraft?.company || '', salary: '', location: '', url: historicalDelivery.job_url || historicalDraft?.job_url || '', jd: '', read_at: '', source: 'BOSS', ...historicalDraft?.job_snapshot,
  } : undefined;
  const job = jobs.find(item => item.id === selectedId) || historicalJob || jobs.find(item => item.jd.trim()) || jobs[0];
  const jobDrafts = (state?.drafts.filter(item => item.job_id === job?.id) || []).sort((a, b) => b.created_at.localeCompare(a.created_at));
  const preparations = (state?.preparations?.filter(item => item.job_id === job?.id) || [])
    .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
  const deliveries = state?.live_deliveries?.filter(item => item.job_id === job?.id) || [];
  function openJob(jobId: string, nextTab: JobTab, preparationId = '', deliveryId = '') {
    setQuery('');
    setFilter('all');
    setSelectedId(jobId);
    setFocusedPreparationId(preparationId);
    setFocusedDeliveryId(deliveryId);
    setWorkspace('jobs');
    setTab(nextTab);
    requestAnimationFrame(() => detailPanel.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }
  return <div className="job-workbench">
    <div className="jobs-topline">
      <nav className="jobs-workspace-nav" aria-label="工作台视图">
        <button type="button" aria-pressed={workspace === 'monitor'} onClick={() => setWorkspace('monitor')}>投递监控{(state?.delivery_monitor || []).some(item => item.reply && !item.seen) && <span className="jobs-nav-count">{state!.delivery_monitor!.filter(item => item.reply && !item.seen).length}</span>}</button>
        <button type="button" aria-pressed={workspace === 'jobs'} onClick={() => setWorkspace('jobs')}>岗位库</button>
        <button type="button" aria-pressed={workspace === 'screening'} onClick={() => setWorkspace('screening')}>批量二筛</button>
        <button type="button" aria-pressed={workspace === 'batch'} onClick={() => setWorkspace('batch')}>批量投递</button>
      </nav>
      <div className="jobs-top-actions">
        {state?.delivery_batches?.some(batch => ['running', 'paused'].includes(batch.status)) && <button className="text-button" type="button" onClick={() => setWorkspace('batch')}>查看批量进度</button>}
        <button className="jobs-connection" type="button" aria-expanded={connectionOpen} onClick={() => setConnectionOpen(open => !open)}><span className={extension?.paired ? 'connected' : ''} />{extension?.paired ? '扩展已连接' : '连接扩展'}</button>
        <JobLink url="https://www.zhipin.com/web/geek/jobs">去 BOSS 选岗位</JobLink>
      </div>
    </div>
    {connectionOpen && <section className="jobs-connection-panel"><div className="jobs-connection-actions"><strong>Edge 岗位连接器</strong>{extension?.paired ? <button className="button" disabled={!!pending} onClick={() => void act('revoke', '/extension/revoke')}>断开扩展</button> : <button className="button primary" disabled={!!pending} onClick={async () => { const result = await act<Pairing>('pair', '/extension/setup'); if (result) setPairing(result); }}>生成配对码</button>}</div>
      {pairing && <div className="jobs-pair-code"><input aria-label="扩展配对码" value={pairing.pairing_code} readOnly onFocus={event => event.target.select()} /><button className="button" onClick={async () => { try { await navigator.clipboard.writeText(pairing.pairing_code); setNotice({ text: '已复制，粘贴到扩展中连接', error: false }); } catch { setNotice({ text: '请选择配对码手动复制', error: true }); } }}>复制</button></div>}
      <details><summary>安装和故障排查</summary><p>在 Edge 的扩展管理页加载项目的 extension 文件夹，将配对码粘贴到扩展中。</p>
        {extension?.read_problem && <p>{extension.read_problem.message}</p>}
        {extension?.last_capture_at && <p>最近采集 {time(extension.last_capture_at)} · {extension.last_count} 个岗位</p>}
        <ChatVerification record={state?.chat_verifications?.[0]} />
      </details></section>}
    {error && <div className="jobs-alert" role="alert"><span>{error}</span><button onClick={() => void refresh()}>重试</button></div>}
    {notice && <div className={`jobs-alert ${notice.error ? '' : 'success'}`} role={notice.error ? 'alert' : 'status'}><span>{notice.text}</span><button onClick={() => setNotice(null)}>关闭</button></div>}
    {workspace === 'monitor' && <DeliveryMonitor enabled={state?.monitor_enabled === true} deliveries={allDeliveries} records={state?.delivery_monitor || []} status={state?.monitor_status} onRefresh={refresh} onOpen={delivery => openJob(delivery.job_id, 'application', '', delivery.id)} />}
    <div hidden={workspace !== 'screening'}><BatchPreparation checkProgress={checkProgress} jobs={jobs} allJobs={allJobs} profiles={profiles} hasKey={hasKey} pending={pending}
      batches={state?.delivery_batches}
      preparations={state?.preparations || []} deliveries={allDeliveries} act={act}
      onOpen={(jobId, prepId, deliveryId) => openJob(jobId, 'application', prepId, deliveryId)}
      onReview={(jobId, preparationId) => { setNotice(null); setAnalysisSelection({ jobId, preparationId, review: true }); }}
      onAnalyze={(jobId, preparationId) => setAnalysisSelection({ jobId, preparationId })} /></div>
    <BatchDeliveryWorkspace visible={workspace === 'batch'} profiles={profiles} batches={state?.delivery_batches || []}
      preparations={state?.preparations || []} paired={!!extension?.paired} preset={state?.greeting_preset} pending={pending} act={act}
      onOpen={(jobId, prepId, deliveryId) => openJob(jobId, 'application', prepId, deliveryId)} />
    {analysisJob && <dialog ref={analysisDialog} className="job-analysis-drawer" onCancel={() => setAnalysisSelection(null)} aria-label={analysisSelection?.review ? '人工审核' : '二筛分析'}>
      <header><div><h2>{analysisSelection?.review ? '人工审核' : analysisJob.title}</h2>{analysisSelection?.review && <h3>{analysisJob.title}</h3>}<span>{[analysisJob.company, analysisJob.location, salaryValue(analysisJob)].filter(Boolean).join(' · ')}</span></div><button className="button" type="button" onClick={() => setAnalysisSelection(null)}>关闭</button></header>
      {analysisSelection?.review && reviewPreparation ? <ManualReview key={reviewPreparation.id} job={analysisJob} preparation={reviewPreparation}
        pending={pending} error={notice?.error ? notice.text : undefined} act={act} onResolved={() => setAnalysisSelection(null)} />
        : <SingleApplication key={`${analysisJob.id}:${analysisSelection?.preparationId}`} job={analysisJob}
        drafts={state?.drafts.filter(item => item.job_id === analysisJob.id) || []}
        preparations={state?.preparations?.filter(item => item.job_id === analysisJob.id) || []}
        focusedPreparationId={analysisSelection?.preparationId} view="analysis"
        onView={next => { if (next === 'application') { openJob(analysisJob.id, 'application', analysisSelection?.preparationId); setAnalysisSelection(null); } }}
        deliveries={allDeliveries.filter(item => item.job_id === analysisJob.id)} blockingDelivery={blockingDelivery}
        profiles={profiles} preset={state?.greeting_preset} hasKey={hasKey} paired={!!extension?.paired} pending={pending} onProfiles={onProfiles} act={act} />}
    </dialog>}
    <div hidden={workspace !== 'jobs'}><div className="jobs-layout">
      <section className="jobs-list-panel" aria-label="岗位列表">
        <div className="jobs-list-tools">
          <input type="search" aria-label="搜索已读取岗位" placeholder="搜索岗位、公司或城市" value={query} onChange={event => setQuery(event.target.value)} />
          <div className="jobs-filter-row">
            <select aria-label="筛选已读取岗位" value={filter} onChange={event => setFilter(event.target.value)}>
              <option value="all">全部岗位</option><option value="jd">JD 已读取</option><option value="unread">JD 待读取</option>
              <option value="missing">字段待补全</option>
            </select><span>{jobs.length} 个岗位</span>
          </div>
        </div>
        <div className="jobs-list">{jobs.map(item => {
          const record = pendingDeliveries.find(delivery => delivery.job_id === item.id) || allDeliveries.find(delivery => delivery.job_id === item.id && delivery.status === 'success');
          const marker = item.availability === 'closed' ? '已关闭' : record ? deliveryLabel[record.status] : item.jd_cleared_reason ? '不匹配 · JD 已清理' : !item.jd ? 'JD 待读' : '';
          return <button key={item.id} type="button" className="job-row" aria-current={item.id === job?.id ? 'true' : undefined} onClick={() => {
            setSelectedId(item.id); setFocusedPreparationId(''); setFocusedDeliveryId(''); setTab('detail');
            if (window.matchMedia?.('(max-width: 820px)').matches)
              requestAnimationFrame(() => detailPanel.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
          }}>
            <span className="job-row-title"><strong>{item.title}</strong><span className="job-row-salary">{salaryLabel(item)}</span></span>
            <span className="job-row-bottom"><span>{item.company || '公司待读取'}{item.location && ` · ${item.location}`}</span>
              {marker && <span className="jd-marker" data-status={item.availability === 'closed' ? 'closed' : record?.status}>{marker}</span>}
            </span>
          </button>;
        })}{!jobs.length && <div className="jobs-empty"><strong>{allJobs.length ? '没有符合筛选条件的岗位' : '暂无岗位'}</strong>{!allJobs.length && <p>在 BOSS 页面使用扩展读取岗位。</p>}</div>}</div>
      </section>
      <section ref={detailPanel} className="jobs-detail-panel" aria-label="岗位详情">{job ? <>
        <header className="job-overview">
          <div className="job-overview-title"><h2>{job.title}</h2><JobLink url={job.url}>原岗位</JobLink></div>
          <div className="job-overview-meta"><span>{job.company || '公司待读取'}</span><span>{job.location || '地点待读取'}</span><strong>{salaryLabel(job)}</strong>
            {job.availability === 'closed' && <span className="jd-marker" data-status="closed">已关闭</span>}
          </div>
          {job.salary_status === 'pending' && job.salary_font && <SalaryCalibration key={job.salary_font} fontId={job.salary_font} onSaved={refresh} />}
        </header>
        <div className="jobs-tabs" role="tablist" aria-label="岗位内容" onKeyDown={event => {
          const index = jobTabs.findIndex(item => item.id === tab);
          const nextIndex = { ArrowLeft: (index + 2) % 3, ArrowRight: (index + 1) % 3, Home: 0, End: 2 }[event.key];
          if (nextIndex === undefined) return;
          event.preventDefault();
          setTab(jobTabs[nextIndex].id);
          event.currentTarget.querySelectorAll('button')[nextIndex]?.focus();
        }}>
          {jobTabs.map(item => <button key={item.id} type="button" id={`job-tab-${item.id}`} role="tab" aria-controls={item.id === 'detail' ? 'job-description-panel' : 'job-workflow-panel'} aria-selected={tab === item.id} tabIndex={tab === item.id ? 0 : -1} onClick={() => setTab(item.id)}>{item.label}</button>)}
        </div>
        <div id="job-description-panel" className="job-description" role="tabpanel" aria-labelledby="job-tab-detail" hidden={tab !== 'detail'}>{job.jd ? <>
          {job.availability !== 'closed' && <div className="job-description-heading"><button className="button primary" type="button" onClick={() => setTab('analysis')}>查看二筛分析</button></div>}
          <div className="job-description-text">{job.jd}</div>
        </> : job.jd_cleared_reason ? <div className="jobs-empty"><strong>JD 已清理</strong><p>{job.jd_cleared_reason === 'closed' ? '岗位已关闭' : '二筛不匹配'}</p></div> : <div className="jobs-empty"><strong>尚未读取职位描述</strong><p>请在原岗位使用扩展补读 JD。</p><JobLink url={job.url}>打开原岗位</JobLink></div>}</div>
        <div id="job-workflow-panel" className="job-preview-content" role="tabpanel" aria-labelledby={`job-tab-${tab === 'analysis' ? 'analysis' : 'application'}`} hidden={tab === 'detail'}>
          <SingleApplication key={`${job.id}:${focusedPreparationId}:${focusedDeliveryId}`} job={job} drafts={jobDrafts} preparations={preparations} focusedPreparationId={focusedPreparationId} focusedDeliveryId={focusedDeliveryId} view={tab === 'analysis' ? 'analysis' : 'application'} onView={setTab} deliveries={deliveries} blockingDelivery={blockingDelivery}
            profiles={profiles} preset={state?.greeting_preset} hasKey={hasKey} paired={!!extension?.paired} pending={pending} onProfiles={onProfiles} act={act} />
        </div>
      </> : <div className="jobs-empty"><strong>选择一个岗位</strong></div>}</section>
    </div></div>
  </div>;
}

function SalaryCalibration({ fontId, onSaved }: { fontId: string; onSaved: () => Promise<void> }) {
  const [length, setLength] = useState(10);
  const [digits, setDigits] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => { let live = true; request<{ id: string; chars: string; digits: string }[]>('/salary/fonts').then(fonts => { const font = fonts.find(item => item.id === fontId); if (font && live) { setLength(font.chars.length); setDigits(font.digits); } }).catch(() => {}); return () => { live = false; }; }, [fontId]);
  return <details className="salary-calibration"><summary>校准薪资数字</summary><img src={`/api/salary/fonts/${fontId}/image`} alt="薪资字形，从左到右读取数字" /><form onSubmit={async event => { event.preventDefault(); setSaving(true); setError(''); try { await request(`/salary/fonts/${fontId}`, 'POST', { digits }); await onSaved(); } catch (reason) { setError(reason instanceof Error ? reason.message : '校准失败'); } finally { setSaving(false); } }}><label>按图从左到右输入 {length} 个数字<input aria-label="薪资字形数字" value={digits} onChange={event => setDigits(event.target.value)} inputMode="numeric" pattern={`[0-9]{${length}}`} maxLength={length} required /></label><button className="button" disabled={saving || digits.length !== length}>{saving ? '保存中…' : '应用校准'}</button></form>{error && <p role="alert">{error}</p>}</details>;
}

