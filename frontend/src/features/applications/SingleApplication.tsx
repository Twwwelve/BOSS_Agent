import { useRef, useState, type ReactNode } from 'react';
import BrowserExecution, { sendApprovedDelivery } from './BrowserExecution';
import type { JobPreferences, Profile } from '../../shared/types';
import { preferenceForm, preferenceValues } from '../profiles/PreferencesFields';

type Job = { id: string; title: string; company: string; url: string; jd: string; availability?: 'open' | 'closed' | 'unknown' };
type Assessment = {
  grade: string;
  reason: string;
  evidence: { jd_quote: string; profile_quote: string }[];
  gaps: string[];
};
type Conditions = JobPreferences & { city: string; greeting_mode?: 'manual' | 'ai' };
export type BossDraft = {
  id: string;
  job_id: string;
  job_title: string;
  company: string;
  job_url: string;
  profile_id: string;
  profile_name: string;
  greeting: string;
  images: Profile['images'];
  created_at: string;
  assessment?: Assessment;
  conditions?: Conditions;
  model?: string;
  digest?: string;
  preparation_id?: string;
  job_snapshot?: Job & { salary?: string; location?: string; read_at?: string; source?: 'BOSS' };
};
export type Preparation = {
  id: string;
  job_id: string;
  profile_id: string;
  status: 'running' | 'ready' | 'screened' | 'rejected' | 'failed';
  availability?: 'closed' | 'unknown';
  screening_id?: string;
  conditions?: Conditions;
  screen_only?: boolean;
  phase: string;
  batch_id?: string;
  batch_index?: number;
  assessment?: Assessment | null;
  draft_id?: string | null;
  error?: string;
  created_at?: string;
};
type Action = {
  id: string;
  kind: 'text' | 'image';
  seq: number;
  status: 'PENDING' | 'IN_FLIGHT' | 'CONFIRMED' | 'FAILED' | 'UNKNOWN';
  attempts: number;
  error?: string;
  confirmation_source?: 'manual' | null;
};
export type LiveDelivery = {
  id: string;
  draft_id: string;
  digest?: string;
  job_id: string;
  job_title?: string;
  company?: string;
  job_url?: string;
  status: 'approved' | 'claimed' | 'sending' | 'paused' | 'unknown' | 'success' | 'expired' | 'cancelled';
  actions: Action[];
  error?: string;
  open_authorized_at?: string;
  execution_mode?: 'existing_chat';
  chat_open_source?: 'user_existing_chat';
  updated_at?: string;
  created_at?: string;
  completed_at?: string | null;
};
type Act = <T>(action: string, path: string, body: unknown) => Promise<T | undefined>;
type Props = {
  job: Job;
  drafts: BossDraft[];
  preparations: Preparation[];
  focusedPreparationId?: string;
  focusedDeliveryId?: string;
  view?: 'analysis' | 'application';
  onView: (view: 'analysis' | 'application') => void;
  deliveries: LiveDelivery[];
  blockingDelivery?: LiveDelivery;
  profiles: Profile[];
  preset?: { text: string; instructions: string };
  hasKey: boolean;
  paired: boolean;
  pending: string;
  onProfiles: () => void;
  act: Act;
};

const phaseLabel: Record<string, string> = {
  queued: '等待匹配',
  assessing: 'DeepSeek 正在匹配 JD 和简历',
  composing: '正在准备招呼语和简历图片',
  recording: '正在保存匹配结果',
};
export const deliveryLabel: Record<LiveDelivery['status'], string> = {
  approved: '已确认，待开始', claimed: '正在核验页面', sending: '正在发送', paused: '已暂停',
  unknown: '结果未知，待核实', success: '投递成功', expired: '确认已过期', cancelled: '投递已取消',
};
const actionLabel: Record<Action['status'], string> = {
  PENDING: '待发送', IN_FLIGHT: '发送中', CONFIRMED: '已收到回执', FAILED: '发送失败', UNKNOWN: '结果未知',
};

export function safeBossUrl(value: string) {
  try {
    const url = new URL(value);
    return url.origin === 'https://www.zhipin.com' && !url.username && !url.password ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function imageUrl(value: string) {
  return value.startsWith('/api/assets/') ? value : undefined;
}

function isMatchedDraft(draft: BossDraft) {
  const grade = draft.assessment?.grade;
  return !!draft.preparation_id && !!draft.digest && (grade === '高度匹配' || grade === '可以尝试');
}

export function MatchResult({ assessment, hideGrade = false }: { assessment: Assessment; hideGrade?: boolean }) {
  return <div className="job-match">
    {!hideGrade && <strong>{assessment.grade}</strong>}
    <p>{assessment.reason}</p>
    {((assessment.evidence || []).length > 0 || (assessment.gaps || []).length > 0) && <details className="job-match-details"><summary>匹配依据与待补充信息</summary>
    {(assessment.evidence || []).length > 0 && <ul className="job-match-evidence">
      {(assessment.evidence || []).map(({ jd_quote, profile_quote }, index) => <li key={index}>
        <div><span>JD 原文</span> <q>{jd_quote}</q></div>
        <div><span>资料原文</span> <q>{profile_quote}</q></div>
      </li>)}
    </ul>}
    {(assessment.gaps || []).length > 0 && <div className="job-match-gaps"><b>待补充信息</b><ul>{(assessment.gaps || []).map((gap, index) => <li key={index}>{gap}</li>)}</ul></div>}
    </details>}
  </div>;
}

function sameConditions(left: JobPreferences, right: JobPreferences) {
  return (['desired_roles', 'cities', 'industries'] as const).every(key =>
    JSON.stringify([...left[key]].sort()) === JSON.stringify([...right[key]].sort()))
    && (['job_type', 'salary_min', 'salary_max', 'salary_unit'] as const).every(key => left[key] === right[key]);
}

function allReceiptsConfirmed(delivery: LiveDelivery, draft?: BossDraft) {
  const actions = [...delivery.actions].sort((a, b) => a.seq - b.seq);
  return !!draft?.images.length && actions.length === draft.images.length + 1
    && actions[0].kind === 'text' && actions.slice(1).every(action => action.kind === 'image')
    && actions.every(action => action.status === 'CONFIRMED');
}

function resumableOpenedDelivery(delivery: LiveDelivery) {
  return !!delivery.open_authorized_at
    && (delivery.status === 'paused' || (['unknown', 'expired'].includes(delivery.status) && delivery.execution_mode === 'existing_chat'))
    && delivery.actions.length > 0 && delivery.actions.every(action => (action.status === 'PENDING' && action.attempts === 0)
      || (action.kind === 'text' && action.attempts > 0 && (action.status === 'CONFIRMED' || (delivery.status === 'unknown' && action.status === 'UNKNOWN')))
      || (action.kind === 'text' && action.status === 'FAILED' && Number.isInteger(action.attempts)
        && action.attempts > 0 && action.attempts < 3 && ['无法核验输入框中的原文或可用的发送按钮。请检查页面。',
          '输入内容一致，但发送按钮仍不可用，未点击发送。'].includes(action.error || '')));
}

function canResumeOriginal(delivery: LiveDelivery, draft?: BossDraft) {
  if (!resumableOpenedDelivery(delivery) || !draft || !isMatchedDraft(draft)
    || delivery.draft_id !== draft.id || delivery.job_id !== draft.job_id
    || delivery.job_url !== draft.job_url || delivery.digest !== draft.digest) return false;
  const actions = [...delivery.actions].sort((left, right) => left.seq - right.seq);
  return draft.images.length > 0 && actions.length === draft.images.length + 1
    && actions.every((action, index) => action.seq === index && action.kind === (index === 0 ? 'text' : 'image'));
}

export default function SingleApplication({ job, drafts, preparations, focusedPreparationId, focusedDeliveryId, view = 'application', onView, deliveries, blockingDelivery, profiles, preset, hasKey, paired, pending, onProfiles, act }: Props) {
  const eligible = profiles.filter(profile => profile.source === 'UPLOAD' && profile.confirmed && profile.images.length > 0);
  const focusedPreparation = preparations.find(item => item.id === focusedPreparationId);
  const [profileId, setProfileId] = useState(() => {
    const prior = deliveries.find(item => item.id === focusedDeliveryId) || deliveries.find(resumableOpenedDelivery);
    return drafts.find(item => item.id === prior?.draft_id)?.profile_id || focusedPreparation?.profile_id || drafts[0]?.profile_id || '';
  });
  const [reviewVersion, setReviewVersion] = useState(0);
  const [manualGreeting, setManualGreeting] = useState<string>();
  const [greetingMode, setGreetingMode] = useState<'preset' | 'ai'>('preset');
  const [greetingInstructions, setGreetingInstructions] = useState('');
  const [presetNotice, setPresetNotice] = useState('');
  const [savedProfilePreset, setSavedProfilePreset] = useState<{ profileId: string; text: string }>();
  const [selectedDraftId, setSelectedDraftId] = useState('');
  const [receiptDeliveryId, setReceiptDeliveryId] = useState('');
  const [newPreparation, setNewPreparation] = useState<Preparation>();
  const [newDraft, setNewDraft] = useState<BossDraft>();
  const [newDelivery, setNewDelivery] = useState<LiveDelivery>();
  const confirming = useRef(false);
  const [executingDeliveryId, setExecutingDeliveryId] = useState('');
  const [confirmingSend, setConfirmingSend] = useState(false);
  const [sendNotice, setSendNotice] = useState('');
  const [sendFailed, setSendFailed] = useState(false);
  const profile = eligible.find(item => item.id === profileId) || eligible[0];
  const conditions = preferenceValues(preferenceForm(profile));
  const preparation = newPreparation
    ? preparations.find(item => item.id === newPreparation.id) || newPreparation
    : preparations.find(item => item.id === focusedPreparationId) || preparations[0];
  const analysisTask = [preparation, ...preparations].find(item => item && profile && item.profile_id === profile.id
    && (item.screen_only || item.assessment));
  const screening = analysisTask?.status === 'screened' ? analysisTask
    : preparations.find(item => item.id === analysisTask?.screening_id && item.status === 'screened');
  const reuseScreening = !!screening?.conditions && !screening.conditions.city && sameConditions(conditions, screening.conditions);
  const visibleDrafts = newDraft && !drafts.some(item => item.id === newDraft.id) ? [newDraft, ...drafts] : drafts;
  const visibleDeliveries = newDelivery && !deliveries.some(item => item.id === newDelivery.id)
    ? [newDelivery, ...deliveries]
    : deliveries.map(item => newDelivery?.id === item.id && (newDelivery.status === 'cancelled'
      || (!!newDelivery.updated_at && (!item.updated_at || Date.parse(newDelivery.updated_at) > Date.parse(item.updated_at)))) ? newDelivery : item);
  const activeDelivery = visibleDeliveries.find(item => !['success', 'expired', 'cancelled'].includes(item.status));
  const originalDelivery = visibleDeliveries.find(item => item.job_id === job.id && resumableOpenedDelivery(item));
  const requestedDelivery = visibleDeliveries.find(item => item.id === focusedDeliveryId);
  const latestPreparedDraft = preparation?.status === 'ready'
    ? visibleDrafts.find(item => item.preparation_id === preparation.id || item.id === preparation.draft_id)
    : undefined;
  const defaultDraftId = requestedDelivery?.draft_id || activeDelivery?.draft_id || (preparation ? latestPreparedDraft?.id : visibleDrafts[0]?.id);
  const latestCompleted = visibleDeliveries.find(item => item.status === 'success');
  const draft = visibleDrafts.find(item => item.id === (requestedDelivery?.draft_id || originalDelivery?.draft_id || selectedDraftId || defaultDraftId || latestCompleted?.draft_id));
  const resumeDelivery = originalDelivery && canResumeOriginal(originalDelivery, draft) ? originalDelivery : undefined;
  const retryDelivery = resumeDelivery?.status === 'paused' ? resumeDelivery : undefined;
  const otherDelivery = visibleDeliveries.some(item => !['success', 'expired', 'cancelled'].includes(item.status)
    && (resumeDelivery ? item.id !== resumeDelivery.id : item.draft_id !== draft?.id));
  const featuredDelivery = requestedDelivery || activeDelivery || originalDelivery || visibleDeliveries.find(item => item.draft_id === draft?.id && item.status === 'success');
  const editable = !featuredDelivery;
  const externalBlocker = blockingDelivery && ['approved', 'claimed', 'sending'].includes(blockingDelivery.status)
    && blockingDelivery.job_id !== job.id ? blockingDelivery : undefined;
  const draftProfile = eligible.find(item => item.id === draft?.profile_id);
  const draftConditionsChanged = !!draft?.conditions && !resumeDelivery && !!draftProfile &&
    !sameConditions(preferenceValues(preferenceForm(draftProfile)), preferenceValues(preferenceForm({ preferences: draft.conditions })));
  const draftInputsChanged = !!draft && (draft.profile_id !== profile?.id || draftConditionsChanged);
  const busy = confirmingSend || !!pending || preparation?.status === 'running';
  const analysisDraft = visibleDrafts.find(item => item.profile_id === profile?.id && item.assessment);
  const assessment = analysisTask?.assessment || analysisDraft?.assessment;

  async function savePreset(fields: { text: string } | { instructions: string }) {
    const perProfile = 'text' in fields && profile;
    const saved = await act('save-preset', perProfile ? `/profiles/${encodeURIComponent(profile.id)}/greeting` : '/boss/greeting-preset/save', fields);
    if (saved) {
      if (perProfile && 'text' in fields) setSavedProfilePreset({ profileId: profile.id, text: fields.text });
      setPresetNotice('预设已保存');
    }
  }

  function selectDraft(next: BossDraft) {
    setNewDraft(next);
    setSelectedDraftId(next.id);
  }

  function updateDelivery(delivery: LiveDelivery, original?: BossDraft) {
    setNewDelivery(delivery);
    if (original) setNewDraft(original);
    setSendNotice('');
  }

  async function confirmAndSend(action: string, path: string, body: unknown) {
    if (confirming.current) return;
    confirming.current = true;
    setConfirmingSend(true);
    setSendNotice('');
    setSendFailed(false);
    try {
      const delivery = await act<LiveDelivery>(action, path, body);
      if (!delivery) return;
      setNewDelivery(delivery);
      if (delivery.status !== 'approved') return;
      setExecutingDeliveryId(delivery.id);
      setSendNotice('后台投递中…');
      let refreshed = false;
      const result = await sendApprovedDelivery(delivery.id, undefined, (latest, original) => {
        refreshed = true;
        updateDelivery(latest, original);
      });
      setSendNotice(refreshed ? '' : result.message || '已回传投递结果');
    } catch (reason) {
      setSendFailed(true);
      setSendNotice(reason instanceof Error ? reason.message : '投递未完成，请查看回执。');
    } finally {
      confirming.current = false;
      setConfirmingSend(false);
      setExecutingDeliveryId('');
    }
  }

  const presetGreeting = (savedProfilePreset?.profileId === profile?.id ? savedProfilePreset?.text : profile?.greeting ?? preset?.text)?.trim() || '';
  const generating = preparation?.status === 'running' && !preparation.screen_only;
  const aiDraft = visibleDrafts.find(item => item.profile_id === profile?.id && isMatchedDraft(item)
    && item.conditions?.greeting_mode === 'ai' && sameConditions(conditions, item.conditions));
  const directPreview: BossDraft | undefined = editable && profile && reuseScreening && screening && job.availability !== 'closed'
    ? greetingMode === 'ai' && aiDraft ? aiDraft : { id: screening.id, job_id: job.id, job_title: job.title, company: job.company, job_url: job.url,
        profile_id: profile.id, profile_name: profile.name, images: profile.images,
        greeting: greetingMode === 'preset' ? manualGreeting ?? presetGreeting : '', created_at: '' }
    : undefined;

  const greetingControls = <>
    <div className="job-greeting-source" role="group" aria-label="招呼语来源">
      {(['preset', 'ai'] as const).map(mode => <button key={mode} type="button" aria-pressed={greetingMode === mode} disabled={busy} onClick={() => {
        setGreetingMode(mode);
        if (mode === 'preset') setManualGreeting(undefined);
        setPresetNotice('');
        setReviewVersion(version => version + 1);
      }}>{mode === 'preset' ? '使用预设' : 'AI 生成'}</button>)}
    </div>
    {greetingMode === 'ai' && screening && profile && <form className="job-preview-form" onSubmit={async event => {
      event.preventDefault();
      if (busy || !hasKey) return;
      const result = await act<Preparation>('prepare', '/boss/prepare', {
        job_id: job.id, profile_id: profile.id, greeting_mode: 'ai',
        greeting_instructions: greetingInstructions, screening_id: screening.id,
      });
      if (result) {
        setSelectedDraftId('');
        setNewPreparation(result);
        setReviewVersion(version => version + 1);
      }
    }}>
      <label className="field">生成要求（选填）<textarea rows={2} value={greetingInstructions} onChange={event => setGreetingInstructions(event.target.value)} disabled={busy} maxLength={800} /></label>
      <div className="job-application-actions">
        {preset?.instructions && <button className="text-button" type="button" disabled={busy} onClick={() => setGreetingInstructions(preset.instructions)}>使用预设要求</button>}
        <button className="text-button" type="button" disabled={busy || !greetingInstructions.trim()} onClick={() => void savePreset({ instructions: greetingInstructions })}>保存生成要求</button>
        <button className="button" type="submit" disabled={busy || !hasKey}>{generating ? '生成中…' : aiDraft ? '重新生成' : '生成招呼语'}</button>
      </div>
      {!hasKey && <p>请在设置中配置 DeepSeek API Key。</p>}
    </form>}
  </>;

  const progress = (delivery: LiveDelivery) => <DeliveryProgress key={delivery.id} delivery={delivery}
    executing={executingDeliveryId === delivery.id}
    retryDisabled={busy || !paired || !!externalBlocker || visibleDeliveries.some(item => item.id !== delivery.id
      && !['success', 'expired', 'cancelled'].includes(item.status))}
    onUpdate={updateDelivery}
    feedback={featuredDelivery?.id === delivery.id ? sendNotice : ''}
    feedbackFailed={sendFailed}
    draft={visibleDrafts.find(item => item.id === delivery.draft_id)} pending={pending} closed={job.availability === 'closed'}
    showMaterials={receiptDeliveryId === delivery.id}
    onSelect={() => setReceiptDeliveryId(current => current === delivery.id ? '' : delivery.id)}
    onRetry={async () => {
      const original = visibleDrafts.find(item => item.id === delivery.draft_id);
      if (!original || delivery.status !== 'paused' || !canResumeOriginal(delivery, original) || busy || !paired || externalBlocker
        || visibleDeliveries.some(item => item.id !== delivery.id && !['success', 'expired', 'cancelled'].includes(item.status))) return;
      await confirmAndSend('resume', `/boss/live/${encodeURIComponent(delivery.id)}/resume`, {
        draft_id: original.id, digest: original.digest, confirmed: true, existing_chat_only: true,
      });
    }}
    onAllowNewChat={async () => {
      const original = visibleDrafts.find(item => item.id === delivery.draft_id);
      if (!original?.digest) return;
      await confirmAndSend('allow-new-chat', `/boss/live/${encodeURIComponent(delivery.id)}/allow-new-chat`, {
        draft_id: original.id, digest: original.digest, confirmed: true,
      });
    }}
    onReviewImage={async actionId => {
      const original = visibleDrafts.find(item => item.id === delivery.draft_id);
      if (!original?.digest) return;
      const result = await act<LiveDelivery>('review-image', `/boss/live/${encodeURIComponent(delivery.id)}/review-image`, {
        action_id: actionId, draft_id: original.id, digest: original.digest, delivered_in_chat: true,
      });
      if (result) {
        setNewDelivery(result);
        setSelectedDraftId(original.id);
      }
    }}
    onCancel={async () => {
      const result = await act<LiveDelivery>('cancel', `/boss/live/${encodeURIComponent(delivery.id)}/cancel`, {});
      if (result) setNewDelivery(result);
    }} />;
  if (view === 'analysis') return <section className="job-analysis" aria-label="二筛分析">
    {job.availability === 'closed' ? <p className="job-missing-note" role="status">职位已关闭，已从可投递岗位中排除。</p> : <>
      <form className="job-analysis-controls" onSubmit={async event => {
        event.preventDefault();
        if (busy || !profile || !job.jd.trim() || !job.company || !hasKey) return;
        const result = await act<Preparation>('prepare', '/boss/prepare', { job_id: job.id, profile_id: profile.id, screen_only: true });
        if (result) { setSelectedDraftId(''); setNewPreparation(result); }
      }}>
        <label className="field">匹配简历<select value={profile?.id || ''} disabled={busy} onChange={event => setProfileId(event.target.value)}>
          <option value="" disabled>选择已确认简历</option>
          {eligible.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
        </select></label>
        <button className="button" type="submit" disabled={busy || !profile || !hasKey || !job.jd.trim() || !job.company}>{pending === 'check-jobs' ? '核验岗位中…' : analysisTask?.status === 'running' ? '二筛中…' : assessment ? '重新二筛' : '开始二筛'}</button>
        {(reuseScreening || editable && !!draft && isMatchedDraft(draft) && !draftInputsChanged || featuredDelivery) && <button className="button primary" type="button" onClick={() => onView('application')}>{featuredDelivery ? '查看投递' : '准备投递'}</button>}
      </form>
      {!profile && <button className="text-button" type="button" onClick={onProfiles}>上传并确认简历</button>}
      {!hasKey && <p>请在设置中配置 DeepSeek API Key。</p>}
      {!job.jd.trim() && <p>请先读取岗位 JD。</p>}
      {job.jd.trim() && !job.company && <p>请先补读公司名称。</p>}
      {analysisTask?.status === 'running' && <p role="status">{phaseLabel[analysisTask.phase] || '正在二筛'}</p>}
      {analysisTask?.error && <p className="job-missing-note" role="alert">{analysisTask.error}</p>}
      {assessment && analysisTask?.status !== 'running' && <MatchResult assessment={assessment} />}
    </>}
  </section>;

  if (job.availability === 'closed') return <>
    <p className="job-missing-note" role="status">职位已关闭，已从可投递岗位中排除。</p>
    {visibleDeliveries.map(progress)}
  </>;

  return <>
    {featuredDelivery && progress(featuredDelivery)}
    {!featuredDelivery && sendNotice && <p className={sendFailed ? 'job-missing-note' : 'browser-execution-notice'} role={sendFailed ? 'alert' : 'status'}>{sendNotice}</p>}
    {externalBlocker && editable && <div className="job-missing-note" role="status">请先在「投递监控」处理 {externalBlocker.company} · {externalBlocker.job_title}。</div>}
    {editable && !reuseScreening && !(draft && isMatchedDraft(draft) && !draftInputsChanged) && <div className="job-application-empty">
      <p>二筛通过后可以准备投递。</p>
      <button className="button primary" type="button" onClick={() => onView('analysis')}>前往二筛</button>
    </div>}
    {directPreview && screening && <DraftReview
      key={JSON.stringify([screening.id, greetingMode, reviewVersion, directPreview.greeting, directPreview.images.map(image => image.id)])}
      draft={directPreview} direct={!directPreview.digest} paired={paired} busy={busy} pending={pending} inputMismatch={false}
      greetingControls={greetingControls} greetingReady={greetingMode === 'preset' || !!aiDraft && !generating}
      blockedTarget={externalBlocker} locked={false} otherDelivery={otherDelivery}
      onEdit={async text => {
        if (greetingMode === 'preset') { setPresetNotice(''); setManualGreeting(text); return; }
        const result = await act<BossDraft>('edit', `/boss/drafts/${encodeURIComponent(directPreview.id)}/edit`, { greeting: text });
        if (result) selectDraft(result);
      }}
      onSavePreset={directPreview.greeting && directPreview.greeting !== presetGreeting
        ? () => savePreset({ text: directPreview.greeting }) : undefined}
      onApprove={async () => {
        if (greetingMode === 'ai') {
          if (!aiDraft || generating) return;
          await confirmAndSend('approve', '/boss/approve', { draft_id: aiDraft.id, digest: aiDraft.digest, confirmed: true });
          return;
        }
        await confirmAndSend('approve', '/boss/approve-screened', {
          screening_id: screening.id, job_id: directPreview.job_id, profile_id: directPreview.profile_id,
          greeting: directPreview.greeting, image_ids: directPreview.images.map(image => image.id), confirmed: true,
        });
      }}
    />}
    {greetingMode === 'ai' && generating && <p role="status">{phaseLabel[preparation.phase] || '正在生成招呼语'}</p>}
    {greetingMode === 'ai' && preparation?.error && !preparation.screen_only && <p className="job-missing-note" role="alert">{preparation.error}</p>}
    {originalDelivery && !resumeDelivery && <p className="job-missing-note">原投递材料或动作记录不完整，无法继续，请先核对记录。</p>}
    {!directPreview && draft && (editable || !retryDelivery && resumeDelivery?.id === featuredDelivery?.id && !!resumeDelivery) && <DraftReview key={`${draft.id}:${draft.digest || ''}:${resumeDelivery?.id || ''}:${resumeDelivery?.updated_at || ''}:${profile?.id}:${JSON.stringify(conditions)}:${reviewVersion}`} draft={draft} paired={paired} busy={busy} pending={pending}
      inputMismatch={draftInputsChanged} blockedTarget={externalBlocker}
      onAdopt={draftProfile && !draftConditionsChanged ? () => {
        setProfileId(draft.profile_id);
        setReviewVersion(version => version + 1);
      } : undefined}
      locked={!!originalDelivery || visibleDeliveries.some(item => item.draft_id === draft.id && !['expired', 'cancelled'].includes(item.status))}
      otherDelivery={otherDelivery}
      resumeDelivery={resumeDelivery}
      onEdit={async text => {
        if (!isMatchedDraft(draft)) return;
        const result = await act<BossDraft>('edit', `/boss/drafts/${encodeURIComponent(draft.id)}/edit`, { greeting: text });
        if (result) selectDraft(result);
      }}
      onUsePreset={editable && presetGreeting && draft.greeting !== presetGreeting ? async () => {
        const result = await act<BossDraft>('edit', `/boss/drafts/${encodeURIComponent(draft.id)}/edit`, { greeting: presetGreeting });
        if (result) selectDraft(result);
      } : undefined}
      onSavePreset={editable && draft.greeting !== presetGreeting ? () => savePreset({ text: draft.greeting }) : undefined}
      onApprove={async () => {
        if (!isMatchedDraft(draft) || draftInputsChanged || externalBlocker) return;
        await confirmAndSend('approve', '/boss/approve', {
          draft_id: draft.id, digest: draft.digest, confirmed: true,
        });
      }}
      onResume={async () => {
        if (!resumeDelivery || !canResumeOriginal(resumeDelivery, draft) || draftInputsChanged || externalBlocker || otherDelivery || busy) return;
        await confirmAndSend('resume', `/boss/live/${encodeURIComponent(resumeDelivery.id)}/resume`, {
          draft_id: draft.id, digest: draft.digest, confirmed: true, existing_chat_only: true,
          ...(resumeDelivery.status === 'unknown' ? { greeting_delivered: true } : {}),
        });
      }}
    />}
    {presetNotice && editable && <p role="status">{presetNotice}</p>}
    {visibleDeliveries.some(delivery => delivery.id !== featuredDelivery?.id) && <details className="job-history">
      <summary>历史投递</summary>
      {visibleDeliveries.filter(delivery => delivery.id !== featuredDelivery?.id).map(progress)}
    </details>}
  </>;
}

function DraftReview({ draft, direct = false, paired, busy, pending, locked, otherDelivery, inputMismatch, blockedTarget, resumeDelivery, onAdopt, onEdit, onApprove, onResume, onUsePreset, onSavePreset, greetingControls, greetingReady = true }: {
  draft: BossDraft;
  direct?: boolean;
  greetingControls?: ReactNode;
  greetingReady?: boolean;
  paired: boolean;
  busy: boolean;
  pending: string;
  locked: boolean;
  otherDelivery: boolean;
  inputMismatch: boolean;
  blockedTarget?: LiveDelivery;
  resumeDelivery?: LiveDelivery;
  onAdopt?: () => void;
  onEdit: (text: string) => Promise<void>;
  onApprove: () => Promise<void>;
  onResume?: () => Promise<void>;
  onUsePreset?: () => void | Promise<void>;
  onSavePreset?: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(direct && greetingReady && !draft.greeting);
  const [greeting, setGreeting] = useState(draft.greeting);
  const [reviewed, setReviewed] = useState(false);
  const [existingChatOnly, setExistingChatOnly] = useState(false);
  const imageOnly = ['UNKNOWN', 'CONFIRMED'].includes(resumeDelivery?.actions[0]?.status || '');
  const [loaded, setLoaded] = useState<Record<number, boolean>>({});
  const href = safeBossUrl(draft.job_url);
  const matched = direct || isMatchedDraft(draft);
  const imagesReady = draft.images.length > 0 && draft.images.every((image, index) => !!imageUrl(image.url) && !!loaded[index]);
  const canApprove = reviewed && (!resumeDelivery || existingChatOnly) && !!href && !!draft.company && !!draft.greeting.trim()
    && greetingReady && matched && paired && !busy && !editing && (!locked || !!resumeDelivery) && !otherDelivery && !inputMismatch && !blockedTarget && imagesReady;

  return <section className="job-draft">
    <div className="job-draft-header"><h3>核对发送内容</h3><span>{resumeDelivery ? '待重新确认' : locked ? '已确认' : matched ? '待确认' : '仅预览'}</span></div>
    <p><strong>{draft.job_title}</strong> · {draft.company} · {draft.profile_name}
      {href && <> · <a className="job-link" href={href} target="_blank" rel="noreferrer">原岗位 ↗</a></>}
    </p>
    {inputMismatch && (!locked || resumeDelivery) && <div className="job-missing-note" role="status">
      <p>投递信息已变更，请重新二筛或切回原简历。</p>
      {onAdopt && <button className="button" type="button" disabled={busy} onClick={onAdopt}>使用此草稿的材料</button>}
    </div>}
    <h4>招呼语</h4>
    {greetingControls}
    {!greetingReady ? null : editing ? <form className="job-greeting-edit" onSubmit={event => {
      event.preventDefault();
      if (!busy && !locked && greeting.trim() && greeting.trim() !== draft.greeting) void onEdit(greeting.trim());
    }}>
      <label className="field">修改招呼语<textarea rows={4} value={greeting} onChange={event => setGreeting(event.target.value)} maxLength={2000} required /></label>
      <div className="job-application-actions">
        <button className="button" disabled={busy || locked || !greeting.trim() || greeting.trim() === draft.greeting}>{pending === 'edit' ? '保存中…' : '应用招呼语'}</button>
        {draft.greeting && <button className="text-button" type="button" disabled={busy} onClick={() => { setGreeting(draft.greeting); setEditing(false); }}>取消修改</button>}
      </div>
    </form> : <>
      <div className="job-draft-text">{draft.greeting}</div>
      {matched && !locked && <div className="job-application-actions job-edit-button">
        <button className="text-button" type="button" disabled={busy} onClick={() => { setReviewed(false); setEditing(true); }}>编辑招呼语</button>
        {onUsePreset && <button className="text-button" type="button" disabled={busy} onClick={() => { setReviewed(false); void onUsePreset(); }}>使用预设</button>}
        {onSavePreset && <button className="text-button" type="button" disabled={busy} onClick={() => void onSavePreset()}>保存为预设</button>}
      </div>}
    </>}
    <h4>简历图片 · {draft.images.length} 张 · 按下列顺序发送</h4>
    <div className="job-draft-images">{draft.images.map((image, index) => {
      const src = imageUrl(image.url);
      return <figure key={`${index}-${image.id}`}>
        {src && <a href={src} target="_blank" rel="noreferrer"><img src={src} alt={`${index + 1}. ${image.name}`}
          onLoad={() => setLoaded(current => ({ ...current, [index]: true }))}
          onError={() => setLoaded(current => ({ ...current, [index]: false }))} /></a>}
        <figcaption>{index + 1}. {image.name}{(!src || loaded[index] === false) && ' · 无法加载'}</figcaption>
      </figure>;
    })}</div>
    {!matched && <p>请先完成二筛并生成发送材料。</p>}
    {matched && (!locked || resumeDelivery) && !editing && <div className="job-confirmation">
      <label><input type="checkbox" checked={reviewed} disabled={busy || !imagesReady || !greetingReady} onChange={event => setReviewed(event.target.checked)} /><span>已核对岗位、招呼语和全部 {draft.images.length} 张简历图片</span></label>
      {resumeDelivery && <label><input type="checkbox" checked={existingChatOnly} disabled={busy} onChange={event => setExistingChatOnly(event.target.checked)} /><span>{imageOnly ? '已核对上方招呼语在原聊天显示送达，只补发尚未发送的简历图片' : '仅在原聊天发送以上招呼语和全部简历图片'}</span></label>}
      {!resumeDelivery && <p className="job-confirmation-note">首次投递 · BOSS 可能先发送平台自动招呼。</p>}
      {!paired && <p>请先连接 Edge 扩展。</p>}
      {otherDelivery && <p>此岗位已有投递记录，请查看上方进度。</p>}
      <button className="button primary" type="button" disabled={!canApprove} onClick={() => {
        if (!canApprove) return;
        void (resumeDelivery ? onResume?.() : onApprove());
      }}>{pending === 'approve' || pending === 'resume' ? '确认中…' : imageOnly ? '确认并补发简历图片' : resumeDelivery ? '确认并继续投递' : '确认并投递'}</button>
    </div>}
  </section>;
}

function DeliveryProgress({ delivery, draft, pending, closed, executing, retryDisabled, showMaterials, onSelect, onCancel, onReviewImage, onAllowNewChat, onRetry, onUpdate, feedback, feedbackFailed }: {
  delivery: LiveDelivery;
  draft?: BossDraft;
  pending: string;
  closed: boolean;
  executing: boolean;
  retryDisabled: boolean;
  showMaterials: boolean;
  onSelect: () => void;
  onCancel: () => Promise<void>;
  onReviewImage: (actionId: string) => Promise<void>;
  onAllowNewChat: () => Promise<void>;
  onRetry: () => Promise<void>;
  onUpdate: (delivery: LiveDelivery, draft?: BossDraft) => void;
  feedback: string;
  feedbackFailed: boolean;
}) {
  const [reviewActionId, setReviewActionId] = useState('');
  const actions = [...delivery.actions].sort((a, b) => a.seq - b.seq);
  const confirmed = actions.filter(action => action.status === 'CONFIRMED').length;
  const allConfirmed = allReceiptsConfirmed(delivery, draft);
  const status = delivery.status === 'success' && !allConfirmed ? '回执待核实' : deliveryLabel[delivery.status];
  const retryable = delivery.status === 'paused' && canResumeOriginal(delivery, draft);
  const failure = delivery.error || (feedbackFailed ? feedback : '');
  const canCancel = !delivery.open_authorized_at && ['approved', 'claimed', 'paused'].includes(delivery.status)
    && actions.every(action => action.status === 'PENDING' || action.status === 'FAILED');
  const canAllowNewChat = !closed && !!draft?.digest && ['approved', 'expired'].includes(delivery.status) &&
    delivery.execution_mode === 'existing_chat' && delivery.chat_open_source === 'user_existing_chat' &&
    actions.length > 0 && actions.every(action => action.status === 'PENDING' && action.attempts === 0);
  return <section className="job-application-state" aria-label="实际发送进度">
    <div className="job-draft-header"><h3>投递进度</h3>{draft && <button className="text-button" type="button" onClick={onSelect} aria-expanded={showMaterials}>{showMaterials ? '收起发送内容' : '查看发送内容'}</button>}</div>
    <p role="status"><strong>{status}</strong> · {confirmed}/{actions.length} 项已确认</p>
    {canAllowNewChat && <div className="job-draft-header">
      <span>仅允许通过已有会话发送</span>
      <button className="button" type="button" disabled={!!pending} onClick={() => void onAllowNewChat()}>改为首次投递</button>
    </div>}
    {['approved', 'claimed', 'sending', 'paused', 'unknown', 'success'].includes(delivery.status) && <BrowserExecution key={delivery.id}
      deliveryId={delivery.id} canSend={!closed && delivery.status === 'approved'} resume={delivery.execution_mode === 'existing_chat'} running={executing || ['claimed', 'sending'].includes(delivery.status)} disabled={!!pending} showDiagnostics={delivery.status === 'paused' || delivery.status === 'unknown'} onUpdate={onUpdate} />}
    {retryable && <div className="job-application-actions">
      <button className="button primary" type="button" disabled={closed || executing || retryDisabled || !!pending} onClick={() => void onRetry()}>重试未完成步骤</button>
      <span>已保留确认材料{confirmed > 0 && '，已送达的内容会跳过'}</span>
    </div>}
    {delivery.status === 'unknown' && <p className="job-next-step">部分内容可能已发出，请先核对原聊天的送达状态。</p>}
    {(delivery.status === 'expired' || delivery.status === 'cancelled') && <p>下一步：重新核对草稿和全部图片后确认。</p>}
    {failure && <p className="job-missing-note" role="alert">{failure}</p>}
    {!failure && feedback && <p role="status">{feedback}</p>}
    <ol className="job-delivery-actions">
      {actions.map((action, index) => <li key={action.id}>
        <span>{action.kind === 'text' ? '招呼语' : `简历图片 ${index}`}</span>
        <span>{action.confirmation_source === 'manual' ? '已人工核对送达' : actionLabel[action.status]}</span>
        {action.error && <details className="job-action-error"><summary>查看原因</summary>{action.error}</details>}
        {delivery.status === 'unknown' && action.kind === 'image' && action.status === 'UNKNOWN' && action.attempts > 0 && draft?.digest &&
          <div className="job-action-error">
            <label><input type="checkbox" checked={reviewActionId === action.id} disabled={!!pending}
              onChange={event => setReviewActionId(event.target.checked ? action.id : '')} /> 已在原聊天核对这张图片及「送达」状态</label>
            <button className="button" type="button" disabled={!!pending || reviewActionId !== action.id}
              onClick={() => void onReviewImage(action.id)}>记录人工核验</button>
          </div>}
      </li>)}
    </ol>
    {draft && showMaterials && <section className="job-sent-materials" aria-label="发送内容">
      <h4>招呼语</h4><div className="job-draft-text">{draft.greeting}</div>
      <h4>{draft.profile_name} · {draft.images.length} 张简历图片</h4>
      <div className="job-draft-images">{draft.images.map((image, index) => {
        const src = imageUrl(image.url);
        return src && <figure key={`${index}-${image.id}`}><a href={src} target="_blank" rel="noreferrer"><img src={src} alt={`简历图片 ${index + 1}`} /></a></figure>;
      })}</div>
    </section>}
    {canCancel && <button className="button job-edit-button" type="button" disabled={!!pending}
      onClick={() => { if (!pending) void onCancel(); }}>{pending === 'cancel' ? '正在取消…' : '取消此次投递'}</button>}
  </section>;
}
