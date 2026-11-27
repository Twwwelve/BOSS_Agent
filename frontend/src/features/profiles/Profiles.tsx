import { useEffect, useRef, useState } from 'react';
import { request } from '../../shared/api';
import type { Profile, State } from '../../shared/types';
import PreferencesFields, { preferenceError, preferenceForm, preferenceValues, type PreferenceForm } from './PreferencesFields';
import './Profiles.css';

type Perform = <T>(key: string, action: () => Promise<T>, message?: string) => Promise<T | undefined>;
type Tab = 'files' | 'facts' | 'conditions' | 'greeting';
type Draft = { name: string; editedText?: string; education: number; skills: string; projects: string; greeting: string; preferences: PreferenceForm; tab: Tab };
type Cached = { files: string; draft: Draft };
const fileIds = (profile: Profile) => profile.images.map(image => image.id).join('|');
const accept = '.pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg';

export default function Profiles({ state, pending, perform }: { state: State; pending: string; perform: Perform }) {
  const [selectedId, setSelectedId] = useState('');
  const [query, setQuery] = useState('');
  const [uploaded, setUploaded] = useState<Profile>();
  const input = useRef<HTMLInputElement>(null);
  const cache = useRef(new Map<string, Cached>());
  let profiles = state.profiles.filter(item => item.source !== 'DEMO');
  if (uploaded) {
    profiles = profiles.some(item => item.id === uploaded.id)
      ? profiles.map(item => item.id === uploaded.id && fileIds(item) !== fileIds(uploaded) ? uploaded : item)
      : [uploaded, ...profiles];
  }
  const profile = profiles.find(item => item.id === selectedId) || profiles[0];
  const shown = profiles.filter(item => item.name.toLowerCase().includes(query.trim().toLowerCase()));

  async function upload(files: FileList | File[]) {
    if (!files.length || pending) return;
    const body = new FormData();
    Array.from(files).forEach(file => body.append('files', file));
    const result = await perform<Profile>('upload', () => request('/profiles/upload', 'POST', body), '简历已转换为 PNG');
    if (result) { setUploaded(result); setSelectedId(result.id); }
    if (input.current) input.current.value = '';
  }

  return <div className="profile-layout profile-library">
    <section className="panel profile-library-list">
      <div className="panel-heading"><h2>资料库 <span className="count">{profiles.length}</span></h2>
        <button className="button primary small" disabled={!!pending} onClick={() => input.current?.click()}>＋ 新增简历</button>
      </div>
      <input ref={input} className="visually-hidden" type="file" accept={accept} multiple aria-label="上传简历文件"
        disabled={!!pending} onChange={event => { if (event.target.files) void upload(event.target.files); }} />
      <div className="profile-library-search"><input type="search" aria-label="搜索资料" placeholder="搜索资料" value={query} onChange={event => setQuery(event.target.value)} /></div>
      <div className="profile-list">{shown.map(item => <button key={item.id} aria-pressed={profile?.id === item.id}
        className={`profile-list-item ${profile?.id === item.id ? 'active' : ''}`} onClick={() => setSelectedId(item.id)}>
        <span className="profile-file-mark">CV</span><span><strong>{item.name}</strong><small>{item.images.length} 页 · {item.confirmed ? '可投递' : item.ocr_status === 'failed' ? '识别失败' : '识别中'}</small></span>
        <span className="profile-row-arrow" aria-hidden="true">›</span>
      </button>)}</div>
      {!shown.length && <div className="quiet-state">{query ? '没有找到资料' : '上传第一份简历'}</div>}
      <div className="profile-library-footnote">PDF / PNG / JPG · 统一转为 PNG</div>
    </section>
    <section className="panel profile-editor">
      {profile ? <ProfileEditor key={`${profile.id}:${fileIds(profile)}`} profile={profile} pending={pending} perform={perform}
        fallbackGreeting={state.greeting_preset?.text || ''} cache={cache.current} onFiles={setUploaded} />
        : <div className="profile-library-empty"><span className="profile-empty-mark">CV</span><h2>管理你的投递资料</h2>
          <p>上传简历，保存求职条件和招呼语。</p><button className="button primary" disabled={!!pending} onClick={() => input.current?.click()}>上传简历</button></div>}
    </section>
  </div>;
}

function ProfileEditor({ profile, pending, perform, fallbackGreeting, cache, onFiles }: {
  profile: Profile; pending: string; perform: Perform; fallbackGreeting: string; cache: Map<string, Cached>; onFiles: (profile: Profile) => void;
}) {
  const cached = cache.get(profile.id);
  const [draft, setDraft] = useState<Draft>(() => cached?.files === fileIds(profile) ? cached.draft : {
    name: profile.name, education: profile.education, skills: profile.skills || '', projects: profile.projects || '', greeting: profile.greeting ?? fallbackGreeting,
    preferences: preferenceForm(profile), tab: 'files',
  });
  const [saved, setSaved] = useState<Profile>();
  const [dragging, setDragging] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const previousProfile = useRef(profile);
  const [greetingMode, setGreetingMode] = useState<'manual' | 'ai'>('manual');
  const [generating, setGenerating] = useState(false);
  useEffect(() => {
    const old = previousProfile.current;
    setDraft(draft => ({ ...draft, name: draft.name === old.name ? profile.name : draft.name, education: draft.education === old.education ? profile.education : draft.education, skills: draft.skills === (old.skills || '') ? profile.skills || '' : draft.skills, projects: draft.projects === (old.projects || '') ? profile.projects || '' : draft.projects }));
    previousProfile.current = profile; setSaved(undefined);
  }, [profile.text, profile.ocr_status, profile.education, profile.skills, profile.projects]);
  const current = saved && fileIds(saved) === fileIds(profile) ? saved : profile;
  const text = draft.editedText ?? current.text;
  const validation = preferenceError(draft.preferences);
  const dirty = draft.name !== current.name || text !== current.text || draft.education !== current.education
    || draft.projects !== (current.projects || '') || draft.skills !== (current.skills || '') || draft.greeting !== (current.greeting ?? fallbackGreeting)
    || JSON.stringify(preferenceValues(draft.preferences)) !== JSON.stringify(preferenceValues(preferenceForm(current)));
  const generationNeedsSave = draft.education !== current.education || draft.skills !== (current.skills || '') || draft.projects !== (current.projects || '') || JSON.stringify(preferenceValues(draft.preferences)) !== JSON.stringify(preferenceValues(preferenceForm(current)));
  const legacyFiles = profile.images.some(image => !image.id.toLowerCase().endsWith('.png'));
  const canSave = !pending && !validation && !!draft.name.trim() && !!text.trim() && profile.images.length > 0 && (dirty || !current.confirmed || legacyFiles);
  const ocrPending = profile.ocr_status === 'pending' || profile.ocr_status === 'running';
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft(old => ({ ...old, [key]: value }));
  useEffect(() => { cache.set(profile.id, { files: fileIds(profile), draft }); }, [cache, profile.id, profile.images, draft]);

  async function replace(files: FileList | File[]) {
    if (!files.length || pending) return;
    const body = new FormData();
    Array.from(files).forEach(file => body.append('files', file));
    const result = await perform<Profile>('replace-profile-files', () => request(`/profiles/${encodeURIComponent(profile.id)}/files`, 'POST', body), '简历已替换，正在识别');
    if (result) {
      // Keep unsaved conditions and greeting, but never reuse the old resume text.
      cache.set(profile.id, { files: fileIds(result), draft: { ...draft, editedText: undefined, tab: 'files' } });
      onFiles(result);
    }
    if (input.current) input.current.value = '';
  }

  return <form onSubmit={async event => {
    event.preventDefault();
    if (!canSave) return;
    const result = await perform<Profile>('save-profile', () => request(`/profiles/${encodeURIComponent(profile.id)}`, 'PUT', {
      name: draft.name.trim(), text, education: draft.education, skills: draft.skills.trim(), projects: draft.projects.trim(), greeting: draft.greeting.trim(),
      preferences: preferenceValues(draft.preferences), confirmed: true,
    }), '资料已保存');
    if (result) {
      setSaved(result);
      setDraft(old => ({ ...old, name: result.name, editedText: result.text, education: result.education, skills: result.skills || '', projects: result.projects || '',
        greeting: result.greeting || '', preferences: preferenceForm(result) }));
      if (fileIds(result) !== fileIds(profile)) {
        cache.set(profile.id, { files: fileIds(result), draft: { ...draft, name: result.name, editedText: result.text } });
        onFiles(result);
      }
    }
  }}>
    <div className="profile-editor-header">
      <label className="profile-title-field">资料名称<input aria-label="资料名称" value={draft.name} onChange={event => set('name', event.target.value)} required maxLength={100} /></label>
      <span className={`tiny-badge ${current.confirmed && !dirty ? 'verified' : ''}`} role="status">{dirty ? '未保存' : current.confirmed ? '已保存 · 可投递' : current.ocr_status === 'failed' ? '识别失败' : '识别中'}</span>
    </div>
    <div className="profile-editor-tabs" role="tablist" aria-label="编辑资料">
      {([['files', '简历文件'], ['facts', '能力与经历'], ['conditions', '求职偏好'], ['greeting', '招呼语']] as const).map(([key, label]) =>
        <button key={key} id={`profile-${profile.id}-${key}-tab`} type="button" role="tab" aria-selected={draft.tab === key}
          aria-controls={`profile-${profile.id}-${key}`} onClick={() => set('tab', key)}>{label}</button>)}
    </div>
    <fieldset className="profile-editor-fields profile-editor-content" disabled={!!pending}>
      <section role="tabpanel" id={`profile-${profile.id}-files`} aria-labelledby={`profile-${profile.id}-files-tab`} hidden={draft.tab !== 'files'}>
        <div className="profile-section-toolbar"><h3>发送文件 <span>{profile.images.length} 页 · {legacyFiles ? '保存后转为 PNG' : 'PNG'}</span></h3>
          <button className="button small" type="button" onClick={() => input.current?.click()}>替换简历</button></div>
        <input ref={input} className="visually-hidden" type="file" accept={accept} multiple aria-label="替换简历文件"
          onChange={event => { if (event.target.files) void replace(event.target.files); }} />
        <div className={`profile-file-preview ${dragging ? 'dragging' : ''}`}
          onDragOver={event => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)}
          onDrop={event => { event.preventDefault(); setDragging(false); void replace(event.dataTransfer.files); }}>
          <div className="image-grid">{profile.images.map((image, index) => {
            const href = image.url.startsWith('/api/assets/') ? image.url : undefined;
            return <a key={image.id} className="resume-image" href={href} target="_blank" rel="noreferrer">
              {href && <img src={href} alt={`简历第 ${index + 1} 页：${image.name}`} loading="lazy" />}<span>第 {index + 1} 页</span>
            </a>;
          })}</div>
        </div>
        {ocrPending && <p className="profile-ocr-status" role="status">正在识别简历文字…</p>}
        {profile.ocr_status === 'failed' && <div className="inline-warning" role="status">{profile.ocr_error || '识别未完成，可手动填写简历内容。'}
          <button className="text-button" type="button" onClick={() => void perform('ocr-retry', () => request(`/profiles/${encodeURIComponent(profile.id)}/ocr/retry`, 'POST'))}>重新识别</button></div>}
      </section>
      <section role="tabpanel" id={`profile-${profile.id}-facts`} aria-labelledby={`profile-${profile.id}-facts-tab`} hidden={draft.tab !== 'facts'}>
        <div className="profile-section-toolbar"><h3>简历资料</h3><button type="button" className="text-button" disabled={ocrPending} onClick={() => void perform('reparse', () => request(`/profiles/${encodeURIComponent(profile.id)}/parse`, 'POST'))}>{ocrPending ? '识别中…' : '重新识别'}</button></div>
        <div className="form-row"><label className="field">本人最高学历<select value={draft.education} onChange={event => set('education', Number(event.target.value))}>
          <option value={0}>未确认</option><option value={1}>大专</option><option value={2}>本科</option><option value={3}>硕士</option><option value={4}>博士</option></select></label></div>
        <label className="field">技能特长<textarea aria-label="技能特长" rows={3} value={draft.skills} maxLength={4000} onChange={event => set('skills', event.target.value)} placeholder="Python、LangChain、FastAPI" /></label>
        <label className="field">项目与工作经历<textarea aria-label="项目经历" rows={10} value={draft.projects} maxLength={12000} onChange={event => set('projects', event.target.value)} placeholder="识别后自动填入完整项目与工作经历" /></label>
      </section>
      <section role="tabpanel" id={`profile-${profile.id}-conditions`} aria-labelledby={`profile-${profile.id}-conditions-tab`} hidden={draft.tab !== 'conditions'}>
        <PreferencesFields value={draft.preferences} onChange={value => set('preferences', value)} />
      </section>
      <section role="tabpanel" id={`profile-${profile.id}-greeting`} aria-labelledby={`profile-${profile.id}-greeting-tab`} hidden={draft.tab !== 'greeting'}>
        <div className="profile-greeting-modes"><button type="button" className="button" aria-pressed={greetingMode === 'manual'} onClick={() => setGreetingMode('manual')}>自己写</button><button type="button" className="button" aria-pressed={greetingMode === 'ai'} onClick={() => setGreetingMode('ai')}>AI 生成</button></div>
        {greetingMode === 'ai' && <button type="button" className="button primary" disabled={generating || ocrPending || generationNeedsSave} onClick={async () => { setGenerating(true); try { const result = await perform<{text: string}>('profile-greeting', () => request(`/profiles/${encodeURIComponent(profile.id)}/generate-greeting`, 'POST', {})); if (result) set('greeting', result.text); } finally { setGenerating(false); } }}>{generating ? '正在结合项目生成…' : generationNeedsSave ? '先保存资料再生成' : '结合简历项目生成'}</button>}
        <label className="field">预设招呼语<textarea aria-label="预设招呼语" rows={7} maxLength={2000} value={draft.greeting} onChange={event => set('greeting', event.target.value)} placeholder="您好，这是我的简历，希望有进一步沟通的机会。" /></label>
        <div className="profile-greeting-meta"><span>投递时选择「使用预设」自动带入</span><span>{draft.greeting.length} / 2000</span></div>
      </section>
    </fieldset>
    <div className="profile-editor-footer">
      <span>{validation || (!text.trim() ? '请等待识别完成，或补充简历文字' : dirty ? '有未保存的修改' : current.confirmed ? '已自动识别，可直接使用' : '正在识别')}</span>
      <button className="button primary" type="submit" disabled={!canSave}>{pending === 'save-profile' ? '保存中…' : '保存资料'}</button>
    </div>
  </form>;
}
