import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import BossJobs from '../features/jobs/BossJobs';
import Profiles from '../features/profiles/Profiles';
export { Profiles };
import { request } from '../shared/api';
import type { Action, AgentEvent, Delivery, Profile, State, Task, TaskConfig } from '../shared/types';

type View = 'boss' | 'tasks' | 'profiles' | 'settings';
type IconName = 'grid' | 'user' | 'message' | 'plus' | 'arrow' | 'play' | 'pause' | 'stop' | 'check' | 'close' | 'upload' | 'file' | 'settings' | 'shield' | 'refresh' | 'external' | 'chevron' | 'spark' | 'clock';
const paths: Record<IconName, ReactNode> = {
  grid: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>,
  user: <><circle cx="12" cy="8" r="4" /><path d="M4 21v-2a8 8 0 0 1 16 0v2" /></>,
  message: <path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5H4l-2 2V11.5A8.5 8.5 0 0 1 10.5 3h2a8.5 8.5 0 0 1 8.5 8.5Z M7 9h10M7 13h7" />,
  plus: <path d="M12 5v14M5 12h14" />,
  arrow: <path d="M4 12h16m-6-6 6 6-6 6" />,
  play: <path d="m8 4 12 8-12 8Z" />,
  pause: <><path d="M8 5v14M16 5v14" strokeWidth="3" /></>,
  stop: <rect x="6" y="6" width="12" height="12" rx="1" />,
  check: <path d="m5 12 4 4L19 6" />,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  upload: <path d="M12 16V3m-5 5 5-5 5 5M4 15v5a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-5" />,
  file: <path d="M14 2H5v20h14V7l-5-5Zm0 0v6h5M8 12h8M8 16h6" />,
  settings: <><path d="M4 6h16M4 12h16M4 18h16" /><circle cx="8" cy="6" r="2" fill="currentColor" /><circle cx="16" cy="12" r="2" fill="currentColor" /><circle cx="10" cy="18" r="2" fill="currentColor" /></>,
  shield: <path d="m12 2 8 3v6c0 5-3 8-8 11-5-3-8-6-8-11V5l8-3Zm-4 9 3 3 5-6" />,
  refresh: <path d="M20 8a8 8 0 0 0-14-3L3 8m0-5v5h5M4 16a8 8 0 0 0 14 3l3-3m0 5v-5h-5" />,
  external: <path d="M14 3h7v7m0-7L10 14M10 3H3v18h18v-7" />,
  chevron: <path d="m9 5 7 7-7 7" />,
  spark: <path d="m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5L12 3Z" />,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
};

function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}

const statusLabels: Record<string, string> = {
  draft: '待启动', pending: '待执行', queued: '等待中', ready: '待启动', created: '待启动', running: '运行中',
  paused: '已暂停', pausing: '暂停中', blocked: '等待处理', needs_attention: '需要处理', awaiting_review: '待人工确认',
  completed: '已完成', complete: '已完成', stopped: '已停止', stopping: '停止中', failed: '失败', error: '异常',
  success: '成功', succeeded: '成功', sent: '已发送', skipped: '已跳过', rejected: '未通过', assessed: '已评估',
  sending: '发送中', unknown: '结果未知', uncertain: '结果未知', confirmed: '已确认', retrying: '重试中',
  matched: '匹配通过', filtered: '已过滤', partial: '部分完成', sending_text: '发送文字', sending_images: '发送图片',
  waiting: '等待处理', in_flight: '执行中',
};
const successStatuses = ['success', 'succeeded', 'completed', 'complete', 'confirmed', 'sent', 'CONFIRMED'];
const dangerStatuses = ['failed', 'error', 'blocked', 'needs_attention', 'unknown', 'uncertain', 'awaiting_review', 'waiting', 'FAILED', 'UNKNOWN'];
const actionLabels: Record<string, string> = { text: '开场白', image: '简历图片', greeting: '开场白', send_text: '发送开场白', send_image: '发送简历图片', assessment: '岗位评估', assess: '岗位评估' };
const formatNumber = (n: number) => new Intl.NumberFormat('zh-CN').format(n || 0);
const formatTime = (date: string) => {
  const parsed = new Date(date);
  return Number.isNaN(parsed.getTime()) ? date : parsed.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
};

function Status({ value }: { value: string }) {
  value = value.toLowerCase();
  const tone = successStatuses.includes(value) ? 'green' : dangerStatuses.includes(value) ? 'red' : value === 'running' || value === 'sending' ? 'green' : value === 'paused' || value === 'partial' ? 'amber' : 'neutral';
  return <span className={`status status-${tone}`}><span className={value === 'running' ? 'status-dot pulse' : 'status-dot'} />{statusLabels[value] || value}</span>;
}

function Empty({ icon = 'grid', title, text, children }: { icon?: IconName; title: string; text: string; children?: ReactNode }) {
  return <div className="empty"><span className="empty-icon"><Icon name={icon} size={28} /></span><h3>{title}</h3><p>{text}</p>{children}</div>;
}

export default function App() {
  const [state, setState] = useState<State | null>(null);
  const [view, setView] = useState<View>('boss');
  const [selectedTask, setSelectedTask] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [pending, setPending] = useState('');
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  const [connectionError, setConnectionError] = useState('');
  const loading = useRef(false);

  const refresh = useCallback(async () => {
    if (loading.current) return;
    loading.current = true;
    try {
      const next = await request<State>('/state');
      setState(next);
      setConnectionError('');
    } catch (error) {
      setConnectionError(error instanceof Error ? error.message : '暂时无法连接本地服务');
    } finally { loading.current = false; }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 1500);
    return () => window.clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    if (!notice || notice.error) return;
    const timer = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  async function perform<T>(key: string, action: () => Promise<T>, message?: string): Promise<T | undefined> {
    setPending(key);
    setNotice(null);
    try {
      const result = await action();
      await refresh();
      if (message) setNotice({ text: message, error: false });
      return result;
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : '操作失败，请稍后重试。', error: true });
      return undefined;
    } finally { setPending(''); }
  }

  const task = state?.tasks.find(item => item.id === selectedTask) || state?.tasks.find(item => item.id === state.active_task) || state?.tasks[0];
  const titles: Record<View, [string, string]> = {
    boss: ['BOSS 岗位', ''],
    tasks: ['测试演示', ''],
    profiles: ['求职资料', ''],
    settings: ['设置', ''],
  };

  return <div className={`app-shell view-${view}`}>
    <aside className="sidebar">
      <a className="brand" href="#" onClick={event => { event.preventDefault(); setView('boss'); }}><span className="brand-symbol"><Icon name="spark" size={24} /></span><span>BOSS<span className="brand-light"> Agent</span></span></a>

      <nav aria-label="主导航">
        {([['boss', 'external', 'BOSS 岗位'], ['profiles', 'user', '求职资料'], ['settings', 'settings', '设置']] as const).map(([id, icon, label]) => <button key={id} className={`nav-item ${view === id ? 'active' : ''}`} onClick={() => setView(id)}><Icon name={icon} /><span>{label}</span></button>)}
      </nav>

      <div className="sidebar-bottom"><span className={`connection-dot ${connectionError ? 'offline' : ''}`} /><span>{connectionError ? '本地服务连接中断' : state ? '本地服务已连接' : '正在连接本地服务'}</span></div>
    </aside>

    <main className="main">
      <header className="topbar"><div className="breadcrumb">我的工作空间 <span>/</span> <strong>{titles[view][0]}</strong></div><div className="topbar-right"><span className="local-tag"><Icon name="shield" size={14} /> 本地运行</span><span className="avatar">我</span></div></header>
      <div className="page-body">
        {view === 'tasks' && <div className="safety-banner"><Icon name="shield" size={16} /><strong>MOCK · 固定样例</strong></div>}
        {connectionError && <div role="alert" className="error-banner"><span><strong>连接异常</strong>　{connectionError}{state ? ' 当前显示的是最近一次获取的数据。' : ''}</span><button className="text-button" onClick={() => void refresh()}><Icon name="refresh" size={15} />重试</button></div>}
        {notice && <div role={notice.error ? 'alert' : 'status'} className={`notice ${notice.error ? 'notice-error' : ''}`}><Icon name={notice.error ? 'close' : 'check'} /><span>{notice.text}</span><button className="icon-button" aria-label="关闭提示" onClick={() => setNotice(null)}><Icon name="close" size={16} /></button></div>}
        <div className="page-heading"><div><h1>{titles[view][0]}</h1></div>{view === 'tasks' && <button className="button primary" disabled={!state || !!pending} onClick={() => setShowCreate(true)}><Icon name="plus" />创建投递任务</button>}</div>
        {!state ? <div className="panel"><Empty icon="refresh" title={connectionError ? '暂时无法加载工作空间' : '正在载入工作空间'} text={connectionError ? '请确认后端运行于本机 8765 端口，连接恢复后会自动刷新。' : '正在获取任务、资料与执行记录…'} /></div> : <>
          {view === 'boss' && <BossJobs profiles={state.profiles} hasKey={state.settings.has_key} onProfiles={() => setView('profiles')} />}
          {view === 'tasks' && <>
            <div className="stats-grid">
              <Stat label="投递成功" value={state.tasks.reduce((sum, item) => sum + item.success_count, 0)} unit="个岗位" icon="check" detail="文字与全部简历图片均完成" />
              <Stat label="已评估岗位" value={state.deliveries.filter(item => item.assessment).length} unit="个岗位" icon="spark" detail="匹配结论附带双向证据" />
              <Stat label="进行中任务" value={state.tasks.filter(item => item.status === 'running').length} unit="个任务" icon="play" detail="随时暂停，保留执行进度" />
              <Stat label="需要关注" value={state.tasks.filter(item => dangerStatuses.includes(item.status) || !!item.error).length} unit="项异常" icon="shield" detail="异常处理后需手动继续" />
            </div>
            <div className="workspace-grid">
              <section className="panel task-list-panel"><div className="panel-heading"><h2>我的任务 <span className="count">{state.tasks.length}</span></h2><button className="icon-button" aria-label="新建任务" onClick={() => setShowCreate(true)} disabled={!!pending}><Icon name="plus" /></button></div>
                {state.tasks.length ? <div className="task-list">{state.tasks.map(item => <button key={item.id} className={`task-card ${task?.id === item.id ? 'selected' : ''}`} onClick={() => setSelectedTask(item.id)}><div className="task-card-top"><span className="task-icon"><Icon name="file" size={19} /></span><Status value={item.status} /></div><h3>{item.name}</h3><p>{item.config.keyword || '不限关键词'} <span>·</span> {item.config.city || '不限城市'}</p><div className="task-card-footer"><span>{item.success_count}<small> / {item.config.limit} 成功</small></span><Icon name="arrow" size={16} /></div><div className="progress-track"><span style={{ width: `${Math.min(100, item.success_count / Math.max(1, item.config.limit) * 100)}%` }} /></div></button>)}</div> : <div className="list-empty"><Icon name="file" size={28} /><p>还没有任务</p></div>}

              </section>
              <div className="task-detail">{task ? <TaskDetail task={task} state={state} pending={pending} onAction={(action) => void perform(`task-${action}`, () => request(`/tasks/${task.id}/${action}`, 'POST'), action === 'resolve-demo' ? '故障已解除，请手动继续。' : undefined)} /> : <section className="panel welcome-panel"><h2>暂无模拟任务</h2><button className="button primary" onClick={() => setShowCreate(true)}><Icon name="plus" />创建任务</button></section>}</div>
            </div>
            <EventLog events={state.events.slice(-6).reverse()} compact />
          </>}
          {view === 'profiles' && <Profiles state={state} pending={pending} perform={perform} />}
          {view === 'settings' && <Settings state={state} pending={pending} perform={perform} />}
        </>}

      </div>
    </main>
    {showCreate && state && <CreateTask profiles={state.profiles} hasKey={state.settings.has_key} pending={!!pending} error={notice?.error ? notice.text : ''} onClose={() => setShowCreate(false)} onProfile={() => { setShowCreate(false); setView('profiles'); }} onSubmit={async (config, name) => { const created = await perform<Task>('create-task', () => request<Task>('/tasks', 'POST', { ...config, name }), '任务已创建，可在工作台启动。'); if (created) { setSelectedTask(created.id); setShowCreate(false); } }} />}
  </div>;
}

function Stat({ label, value, unit, icon }: { label: string; value: number; unit: string; icon: IconName; detail: string }) {
  return <section className="stat-card"><div className="stat-top"><span>{label}</span><span className="stat-icon"><Icon name={icon} size={17} /></span></div><div className="stat-value">{formatNumber(value)}<small>{unit}</small></div></section>;
}

function TaskDetail({ task, state, pending, onAction }: { task: Task; state: State; pending: string; onAction: (action: string) => void }) {
  const deliveries = state.deliveries.filter(item => item.task_id === task.id);
  const [filter, setFilter] = useState('all');
  const running = task.status === 'running';
  const initial = ['draft', 'ready', 'created', 'pending'].includes(task.status);
  const paused = ['paused', 'blocked', 'needs_attention', 'awaiting_review'].includes(task.status);
  const terminal = ['completed', 'stopped', 'failed'].includes(task.status);
  const profile = state.profiles.find(item => item.id === task.config.profile_id);
  const canStart = profile?.confirmed && (task.config.ai_mode !== 'deepseek' || state.settings.has_key);
  const shown = filter === 'all' ? deliveries : deliveries.filter(item => filter === 'success' ? successStatuses.includes(item.status) : dangerStatuses.includes(item.status) || item.status === 'partial');
  return <>
    <section className="panel execution-panel"><div className="execution-heading"><div><div className="inline-heading"><h2>{task.name}</h2><Status value={task.status} /></div><p>{task.config.keyword || '不限关键词'} <span>·</span> {task.config.city || '不限城市'} <span>·</span> {task.config.job_type} <span>·</span> {task.config.ai_mode === 'demo' ? '确定性样例 AI' : 'DeepSeek'}</p></div><div className="task-controls">{initial && <button className="button primary small" disabled={!!pending || !canStart} onClick={() => onAction('start')}><Icon name="play" size={15} />启动</button>}{running && <button className="button small" disabled={!!pending} onClick={() => onAction('pause')}><Icon name="pause" size={15} />暂停</button>}{paused && <button className="button primary small" disabled={!!pending || !canStart} onClick={() => onAction('resume')}><Icon name="play" size={15} />继续</button>}{!terminal && !initial && <button className="button small subtle" disabled={!!pending} onClick={() => onAction('stop')}><Icon name="stop" size={14} />停止</button>}</div></div>
      {initial && !canStart && <div className="inline-warning">启动前请确认关联资料；使用 DeepSeek 时还需配置 API Key。</div>}
      {task.error && <div className="task-error"><Icon name="shield" size={17} /><div><strong>任务需要处理</strong><p>{task.error}</p></div></div>}
      {task.config.fault !== 'none' && paused && <div className="fault-bar"><span>演示故障；解除后需手动继续。</span><button className="button small" disabled={!!pending} onClick={() => onAction('resolve-demo')}>解除演示故障</button></div>}
      <div className="execution-meta"><div><span>关联资料</span><strong>{profile?.name || '资料不存在'}</strong></div><div><span>目标数量</span><strong>{task.config.limit} <small>个岗位</small></strong></div><div><span>每日上限</span><strong>{task.config.daily_limit} <small>次</small></strong></div><div><span>完成进度</span><strong className="green-text">{task.success_count} / {task.config.limit}</strong></div></div>


    </section>
    <section className="panel deliveries-panel"><div className="panel-heading"><h2>岗位与执行记录 <span className="count">{deliveries.length}</span></h2><div className="segmented" aria-label="筛选执行记录">{[['all', '全部'], ['success', '已完成'], ['attention', '需关注']].map(([key, label]) => <button key={key} className={filter === key ? 'active' : ''} onClick={() => setFilter(key)}>{label}</button>)}</div></div>
      {shown.length ? <div className="delivery-list">{shown.map(delivery => <DeliveryCard key={delivery.id} delivery={delivery} actions={state.actions.filter(item => item.delivery_id === delivery.id)} />)}</div> : <Empty icon="file" title={filter === 'all' ? '暂无执行记录' : '暂无符合条件的记录'} text={filter === 'all' ? '启动任务后查看。' : ''} />}
    </section>
  </>;
}

function DeliveryCard({ delivery, actions }: { delivery: Delivery; actions: Action[] }) {
  const [expanded, setExpanded] = useState(false);
  const assessment = delivery.assessment;
  return <article className={`delivery-card ${expanded ? 'expanded' : ''}`}><button className="delivery-summary" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}><span className={`grade grade-${assessment?.grade?.toLowerCase() || 'none'}`}>{assessment?.grade || '—'}</span><span className="delivery-title"><strong>{delivery.title}</strong><span>{delivery.company}</span></span><Status value={delivery.status} /><span className="expand-icon"><Icon name="chevron" size={16} /></span></button>
    {assessment?.reason && <p className="delivery-reason">{assessment.reason}</p>}
    {expanded && <div className="delivery-details">{assessment && <><div className="section-label"><Icon name="spark" size={15} />匹配证据</div>{assessment.evidence?.length ? <div className="evidence-table"><div className="evidence-head"><span>岗位要求</span><span>资料依据</span></div>{assessment.evidence.map((evidence, index) => <div className="evidence-row" key={index}><blockquote>{evidence.jd_quote}</blockquote><blockquote>{evidence.profile_quote}</blockquote></div>)}</div> : <p className="muted small-text">暂无可引用的匹配证据。</p>}{!!assessment.gaps?.length && <div className="gap-note"><strong>待补足的条件</strong><ul>{assessment.gaps.map((gap, index) => <li key={index}>{gap}</li>)}</ul></div>}</>}
      {delivery.greeting && <><div className="section-label"><Icon name="message" size={15} />开场白</div><div className="greeting-preview">{delivery.greeting}</div></>}
      <div className="section-label"><Icon name="clock" size={15} />分步执行账本</div>{actions.length ? <div className="action-ledger">{[...actions].sort((a, b) => a.seq - b.seq).map(action => <div className="action-row" key={action.id}><span className={`action-mark ${successStatuses.includes(action.status) ? 'done' : ''}`}>{successStatuses.includes(action.status) ? <Icon name="check" size={12} /> : action.seq}</span><div className="action-description"><strong>{actionLabels[action.kind] || action.kind}</strong>{action.error && <p>{action.error}</p>}</div><span className="action-attempts">尝试 {action.attempts} 次</span><Status value={action.status} /></div>)}</div> : <p className="muted small-text">尚未创建发送动作。</p>}
    </div>}
  </article>;
}

function EventLog({ events, compact = false }: { events: AgentEvent[]; compact?: boolean }) {
  return <section className={`panel event-panel ${compact ? 'compact' : ''}`}><div className="panel-heading"><h2><Icon name="clock" size={17} />{compact ? '最近动态' : '消息与事件'}</h2></div>{events.length ? <div className="event-list">{events.map(event => <div className={`event-row ${event.important ? 'important' : ''}`} key={event.id}><span className="event-marker" /><div><span className="event-kind">{event.kind}</span><p>{event.text}</p></div><time>{formatTime(event.created_at)}</time></div>)}</div> : <div className="quiet-state"><Icon name="message" size={20} /><span>暂无消息</span></div>}</section>;
}

type Perform = <T>(key: string, action: () => Promise<T>, message?: string) => Promise<T | undefined>;

export function Settings({ state, pending, perform }: { state: State; pending: string; perform: Perform }) {
  const [apiKey, setApiKey] = useState('');
  const [editing, setEditing] = useState(false);
  const showKey = !state.settings.has_key || editing;
  const tokens = state.calls.reduce((sum, call) => sum + (call.tokens || 0), 0);
  return <div className="settings-page">
    <section className="panel settings-connection"><div className="panel-heading"><h2>模型与密钥</h2><span className={`tiny-badge ${state.settings.has_key ? 'verified' : ''}`}>{state.settings.has_key ? '已配置' : '待配置'}</span></div>
      <div className="settings-connection-grid">
        <div className="settings-model"><span className="model-symbol">D</span><div><h3>DeepSeek</h3><span>deepseek-flash</span></div></div>
        <form className="settings-key" onSubmit={async event => { event.preventDefault(); const result = await perform('settings', () => request('/settings', 'POST', { model: 'deepseek-flash', api_key: apiKey.trim() }), 'API Key 已保存'); if (result) { setApiKey(''); setEditing(false); } }}>
          {showKey ? <><label className="field">API Key<input aria-label="API Key" type="password" value={apiKey} onChange={event => setApiKey(event.target.value)} placeholder="输入 DeepSeek API Key" autoComplete="new-password" spellCheck={false} required /></label><div className="settings-key-actions"><button className="button primary" disabled={!!pending || !apiKey.trim()} type="submit">{pending === 'settings' ? '保存中…' : '保存密钥'}</button>{state.settings.has_key && <button className="button" type="button" disabled={!!pending} onClick={() => { setApiKey(''); setEditing(false); }}>取消</button>}</div></> : <div className="settings-key-saved"><div><Icon name="check" /><strong>API Key 已保存</strong></div><button className="button" type="button" onClick={() => setEditing(true)}>修改密钥</button></div>}
        </form>
      </div>
    </section>
    <section className="panel settings-calls"><div className="panel-heading"><h2>调用记录</h2><span>{formatNumber(tokens)} tokens</span></div>{state.calls.length ? <div className="table-scroll"><table className="calls-table"><thead><tr><th>操作 / 模型</th><th>Tokens</th><th>耗时</th><th>状态</th></tr></thead><tbody>{[...state.calls].reverse().slice(0, 30).map((call, index) => <tr key={index}><td><strong>{call.operation}</strong><small>{call.model}</small></td><td>{formatNumber(call.tokens)}</td><td>{(call.duration_ms / 1000).toFixed(2)} s</td><td><Status value={call.status} /></td></tr>)}</tbody></table></div> : <div className="quiet-state">暂无调用记录</div>}</section>
  </div>;
}

function CreateTask({ profiles, hasKey, pending, error, onClose, onSubmit, onProfile }: { profiles: Profile[]; hasKey: boolean; pending: boolean; error: string; onClose: () => void; onSubmit: (config: TaskConfig, name: string) => Promise<void>; onProfile: () => void }) {
  const confirmedProfiles = profiles.filter(profile => profile.confirmed);
  const [name, setName] = useState('我的求职计划');
  const [config, setConfig] = useState<TaskConfig>({ profile_id: confirmedProfiles[0]?.id || '', limit: 3, daily_limit: 10, mode: 'MOCK', ai_mode: 'demo', greeting_mode: 'ai', manual_greeting: '', keyword: 'Python', city: '北京', job_type: '全职', education_min: 0, salary_min: 0, salary_max: 0, fault: 'none' });
  const [validation, setValidation] = useState('');
  const modalRef = useRef<HTMLDivElement>(null);
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const set = <K extends keyof TaskConfig>(key: K, value: TaskConfig[K]) => setConfig(current => ({ ...current, [key]: value }));
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    modalRef.current?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !pendingRef.current) onClose();
      if (event.key === 'Tab' && modalRef.current) {
        const elements = Array.from(modalRef.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]'));
        const first = elements[0], last = elements[elements.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    };
    document.addEventListener('keydown', keydown);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.removeEventListener('keydown', keydown); document.body.style.overflow = overflow; previous?.focus(); };
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (config.salary_max > 0 && config.salary_max < config.salary_min) { setValidation('薪资上限不能小于下限。'); return; }
    if (config.greeting_mode === 'manual' && !config.manual_greeting.trim()) { setValidation('请填写手动开场白。'); return; }
    if (!config.profile_id) { setValidation('请先选择一份已确认的资料。'); return; }
    setValidation('');
    await onSubmit(config, name.trim());
  }
  return <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !pending) onClose(); }}><div className="modal" role="dialog" aria-modal="true" aria-labelledby="create-title" tabIndex={-1} ref={modalRef}><div className="modal-header"><div><h2 id="create-title">创建投递任务</h2></div><button className="icon-button" aria-label="关闭创建任务" onClick={onClose} disabled={pending}><Icon name="close" size={21} /></button></div><form onSubmit={event => void submit(event)}><div className="modal-body"><div className="modal-mode"><Icon name="shield" size={17} /><span><strong>MOCK</strong> · 固定样例，不发送真实消息</span></div>{!confirmedProfiles.length && <div className="inline-warning">还没有已确认的资料。<button type="button" className="text-button" onClick={onProfile}>去准备资料 <Icon name="arrow" size={14} /></button></div>}<div className="form-row"><label className="field">任务名称<input value={name} onChange={event => setName(event.target.value)} required maxLength={80} /></label><label className="field">关联资料<select value={config.profile_id} onChange={event => set('profile_id', event.target.value)} required><option value="" disabled>选择已确认的资料</option>{confirmedProfiles.map(profile => <option value={profile.id} key={profile.id}>{profile.name}</option>)}</select></label></div><div className="form-section-title"><span>01</span>岗位筛选</div><div className="form-row"><label className="field">岗位关键词<input value={config.keyword} onChange={event => set('keyword', event.target.value)} placeholder="例如 Python、前端工程师" /></label><label className="field">城市<input value={config.city} onChange={event => set('city', event.target.value)} placeholder="例如 北京" /></label></div><div className="form-row"><label className="field">工作类型<select value={config.job_type} onChange={event => set('job_type', event.target.value as TaskConfig['job_type'])}><option>全职</option><option>实习</option></select></label><div className="field">学历筛选<span className="field-help">按资料中的最高学历筛选</span></div></div><div className="form-row"><label className="field">{config.job_type === '实习' ? '月薪下限（实习暂不筛选）' : '月薪下限（元）'}<input type="number" disabled={config.job_type === '实习'} min={0} step={1000} value={config.salary_min} onChange={event => set('salary_min', Number(event.target.value))} /><span className="field-help">0 表示不限</span></label><label className="field">期望月薪上限（仅记录）<input type="number" disabled={config.job_type === '实习'} min={0} step={1000} value={config.salary_max} onChange={event => set('salary_max', Number(event.target.value))} /><span className="field-help">单位：元/月；仅记录期望，不排除更高薪资岗位。</span></label></div><div className="form-section-title"><span>02</span>投递策略</div><div className="form-row"><label className="field">目标成功数量<input type="number" min={1} max={100} value={config.limit} onChange={event => set('limit', Number(event.target.value))} required /></label><label className="field">每日投递上限<input type="number" min={1} max={100} value={config.daily_limit} onChange={event => set('daily_limit', Number(event.target.value))} required /></label></div><label className="field">评估与生成模式<select value={config.ai_mode} onChange={event => set('ai_mode', event.target.value as TaskConfig['ai_mode'])}><option value="demo">确定性样例 · 无模型调用</option><option value="deepseek" disabled={!hasKey}>DeepSeek · {hasKey ? '使用已配置的 API Key' : '需先在设置中配置 API Key'}</option></select><span className="field-help">{config.ai_mode === 'demo' ? '确定性样例，不调用模型。' : '调用 DeepSeek。'}</span></label><label className="field">开场白<select value={config.greeting_mode} onChange={event => set('greeting_mode', event.target.value as TaskConfig['greeting_mode'])}><option value="ai">根据资料生成</option><option value="manual">手动填写</option></select></label>{config.greeting_mode === 'manual' && <label className="field">手动开场白<textarea rows={3} value={config.manual_greeting} onChange={event => set('manual_greeting', event.target.value)} required placeholder="你好，我对这个岗位很感兴趣…" /></label>}<details className="advanced-settings"><summary><Icon name="settings" size={16} />演示故障注入<span>可选</span></summary><label className="field">验证异常恢复<select value={config.fault} onChange={event => set('fault', event.target.value as TaskConfig['fault'])}><option value="none">无 · 正常流程</option><option value="image_failure">图片发送失败</option><option value="receipt_lost">回执丢失</option><option value="unknown">发送结果未知</option></select><span className="field-help">解除故障后手动继续。</span></label></details>{(validation || error) && <div className="inline-warning" role="alert">{validation || error}</div>}</div><div className="modal-footer"><span><Icon name="shield" size={14} />创建后手动启动</span><div><button type="button" className="button" onClick={onClose} disabled={pending}>取消</button><button type="submit" className="button primary" disabled={pending || !confirmedProfiles.length || !name.trim()}>{pending ? '正在创建…' : '创建任务'}<Icon name="arrow" size={16} /></button></div></div></form></div></div>;
}
