import { useState, useRef } from 'react';
import { request } from '../../shared/api';
import { syncDeliveryMonitor } from '../applications/BrowserExecution';
import { deliveryLabel, type LiveDelivery } from '../applications/SingleApplication';
import { monitorSummary } from './monitor-summary';
import './DeliveryMonitor.css';

export type MonitorRecord = { id: string; checked_at?: string; read: boolean; reply: string; reply_at?: string; event?: string; seen: boolean };
export type MonitorStatus = { checked_at: string; status: 'ok' | 'login_required' | 'unavailable' };
const date = (value?: string) => value ? new Date(value).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';

export default function DeliveryMonitor({ deliveries, records, status, enabled = false, onRefresh, onOpen }: {
  enabled?: boolean; deliveries: LiveDelivery[]; records: MonitorRecord[]; status?: MonitorStatus | null;
  onRefresh: () => Promise<void>; onOpen: (delivery: LiveDelivery) => void;
}) {
  const [filter, setFilter] = useState('all');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [trendDays, setTrendDays] = useState(7);
  const [query, setQuery] = useState('');
  const details = useRef<HTMLElement>(null);
  const selectMetric = (value: string) => { setFilter(value); setQuery(''); requestAnimationFrame(() => details.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })); };
  const summary = monitorSummary(deliveries, records, new Date(), trendDays);
  const { rows } = summary;
  const tabs = [{ id: 'all', label: '全部', count: rows.length },
    { id: 'reply', label: '有回复', count: rows.filter(row => row.record?.reply).length },
    { id: 'read', label: '已读', count: summary.read },
    { id: 'success', label: '已投递', count: summary.success },
    { id: 'active', label: '进行中', count: summary.active },
    { id: 'unsynced', label: '待同步', count: summary.pendingSync },
    { id: 'interview', label: '疑似面试', count: summary.interviews },
    { id: 'attention', label: '需处理', count: rows.filter(row => ['paused', 'unknown', 'expired'].includes(row.delivery.status)).length }];
  const shown = rows.filter(({ delivery, record }) => {
    if (![delivery.job_title, delivery.company, record?.reply].join(' ').toLowerCase().includes(query.trim().toLowerCase())) return false;
    return filter === 'all' || (filter === 'reply' ? !!record?.reply : filter === 'read' ? !!record?.read : filter === 'success' ? delivery.status === 'success' : filter === 'unsynced' ? delivery.status === 'success' && !record?.checked_at : filter === 'active' ? ['approved', 'claimed', 'sending'].includes(delivery.status) : filter === 'interview' ? record?.event === '疑似面试' : ['paused', 'unknown', 'expired'].includes(delivery.status));
  });
  const priorities = rows.filter(row => row.record?.reply && !row.record.seen || ['paused', 'unknown', 'expired'].includes(row.delivery.status))
    .sort((a, b) => Number(b.record?.event === '疑似面试') - Number(a.record?.event === '疑似面试') || (b.record?.reply_at || b.delivery.updated_at || '').localeCompare(a.record?.reply_at || a.delivery.updated_at || ''));
  const maximum = Math.max(1, ...summary.trend.map(item => item.success + item.other));
  const metrics = [
    { label: '投递成功', value: summary.success, filter: 'success', detail: `投递总数 ${rows.length}`, tone: 'green' },
    { label: '招聘者已读', value: summary.read, filter: 'read', detail: summary.readRate === null ? '等待同步' : `已同步已读率 ${summary.readRate}%`, tone: '' },
    { label: '收到回复', value: summary.replied, filter: 'reply', detail: `${summary.newReplies} 条未查看`, tone: 'blue' },
    { label: '疑似面试', value: summary.interviews, filter: 'interview', detail: '面试 / 笔试消息', tone: '' },
    { label: '投递进行中', value: summary.active, filter: 'active', detail: '排队与发送', tone: '' },
    { label: '需要处理', value: summary.attention, filter: 'attention', detail: '暂停 / 回执待核验', tone: 'amber' },
  ];
  return <section className="delivery-monitor monitor-dashboard" aria-label="投递监控">
    <div className="monitor-heading"><h2>投递监控</h2><div><span role="status">{!enabled ? '监控已关闭' : busy ? '同步中…' : status?.status === 'login_required' ? 'BOSS 需要登录' : status?.status === 'unavailable' ? '聊天页面未就绪' : status ? `最近同步 ${date(status.checked_at)}` : '等待首次同步'}</span>
      <button className="button" disabled={busy} onClick={async () => { setBusy(true); setNotice(''); try { if (enabled) { const result = await syncDeliveryMonitor(); setNotice(result.message || '已同步'); } } catch (error) { setNotice(error instanceof Error ? error.message : '同步失败'); } finally { await onRefresh(); setBusy(false); } }}>{busy ? '刷新中…' : enabled ? '同步状态' : '刷新记录'}</button></div></div>
    {notice && <div className="jobs-alert" role="status">{notice}</div>}
    <div className="monitor-metrics" aria-label="投递概览">{metrics.map(metric => <button type="button" key={metric.filter} className={`monitor-metric ${metric.tone}`} aria-pressed={filter === metric.filter} onClick={() => selectMetric(metric.filter)}>
      <span className="monitor-metric-label">{metric.label}<span aria-hidden="true">↗</span></span><strong>{metric.value}</strong><span>{metric.detail}</span>
    </button>)}</div>
    <div className="monitor-charts">
      <section className="monitor-widget monitor-trend" aria-label="投递趋势"><header><h3>投递趋势</h3><div className="monitor-range">{[7, 30].map(days => <button type="button" key={days} aria-pressed={trendDays === days} onClick={() => setTrendDays(days)}>{days} 天</button>)}</div></header>
        <div className="monitor-chart-legend"><span><i />成功 {summary.trend.reduce((sum, item) => sum + item.success, 0)}</span><span><i />未完成 {summary.trend.reduce((sum, item) => sum + item.other, 0)}</span></div>
        <div className={`monitor-bar-chart ${trendDays === 30 ? 'monthly' : ''}`} role="img" aria-label={`近${trendDays}天投递趋势：${summary.trend.map(item => `${item.day} 成功${item.success} 未完成${item.other}`).join('；')}`}>
          {summary.trend.map((item, index) => <div className="monitor-bar-column" key={item.day} title={`${item.day}：成功 ${item.success}，未完成 ${item.other}`}><span className="monitor-bar-value">{item.success + item.other || ''}</span><div className="monitor-bar-track"><div className="monitor-bar-stack" style={{ height: `${(item.success + item.other) / maximum * 100}%` }}><span className="other" style={{ flex: item.other }} /><span className="success" style={{ flex: item.success }} /></div></div><span className="monitor-bar-date">{trendDays === 7 || index % 5 === 0 || index === summary.trend.length - 1 ? item.day.slice(5).replace('-', '/') : ''}</span></div>)}
        </div>
        {summary.undated > 0 && <div className="monitor-chart-note">无时间记录 {summary.undated} 笔</div>}
      </section>
      <section className="monitor-widget monitor-communication" aria-label="沟通概览"><header><h3>沟通进展</h3><span>已投递 {summary.success}</span></header>
        <div className="monitor-rates"><div><strong>{summary.readRate === null ? '—' : `${summary.readRate}%`}</strong><span>已读率 · 已同步会话</span></div><div><strong>{summary.replyRate === null ? '—' : `${summary.replyRate}%`}</strong><span>回复率 · 成功投递</span></div></div>
        {[{ label: '已同步', value: summary.synced }, { label: '已读', value: summary.read }, { label: '有回复', value: summary.replied }].map(item => <div className="monitor-stage" key={item.label}><span>{item.label}</span><div><span style={{ width: `${summary.success ? Math.min(100, item.value / summary.success * 100) : 0}%` }} /></div><strong>{item.value}</strong></div>)}
        <button className="monitor-sync-backlog" type="button" onClick={() => selectMetric('unsynced')}>待同步 <strong>{summary.pendingSync}</strong><span aria-hidden="true">↗</span></button>
      </section>
    </div>
    <section className="monitor-widget monitor-priorities" aria-label="待处理动态"><header><h3>待处理动态</h3><span>{priorities.length} 项</span></header>
      {priorities.length ? <div className="monitor-priority-list">{priorities.slice(0, 4).map(({ delivery, record }) => <button type="button" key={delivery.id} onClick={() => onOpen(delivery)}><span className={`monitor-priority-dot ${record?.reply ? 'reply' : 'warning'}`} /><div><strong>{record?.reply ? record.event || '新回复' : deliveryLabel[delivery.status]} · {delivery.company}</strong><span>{record?.reply || delivery.error || delivery.job_title}</span></div><time>{date(record?.reply_at || delivery.updated_at)}</time><span aria-hidden="true">↗</span></button>)}</div> : <div className="monitor-quiet">暂无需要处理的消息</div>}
    </section>
    <section ref={details} className="monitor-widget monitor-details" aria-label="投递明细"><header><h3>投递明细</h3><input type="search" aria-label="搜索投递记录" placeholder="搜索岗位或公司" value={query} onChange={event => setQuery(event.target.value)} /></header>
    <div className="jobs-tabs" aria-label="监控分类">{tabs.map(tab => <button key={tab.id} aria-pressed={filter === tab.id} onClick={() => setFilter(tab.id)}>{tab.label} {tab.count}</button>)}</div>
    <div className="monitor-table"><table><thead><tr><th>岗位 / 公司</th><th>发送</th><th>沟通</th><th>最新回复</th><th>操作</th></tr></thead><tbody>{shown.map(({ delivery, record }) => <tr key={delivery.id}>
      <td><strong>{delivery.job_title}</strong><span>{delivery.company}</span></td>
      <td><span>{deliveryLabel[delivery.status]}</span><span>{delivery.actions.filter(action => action.status === 'CONFIRMED').length}/{delivery.actions.length} 项已送达</span></td>
      <td><span className={`monitor-status ${record?.reply && !record.seen ? 'new' : ''}`}>{record?.reply ? record.event || '有回复' : record?.read ? '已读' : record?.checked_at ? '暂无已读回执' : '待同步'}</span>{record?.checked_at && <span>{date(record.checked_at)}</span>}</td>
      <td className="monitor-reply">{record?.reply ? <details><summary>{record.reply.slice(0, 60)}</summary><p>{record.reply}</p></details> : '—'}</td>
      <td><button className="text-button" onClick={() => onOpen(delivery)}>查看投递</button>{record?.reply && !record.seen && <button className="text-button" onClick={async () => { try { await request(`/boss/monitor/${delivery.id}/seen`, 'POST'); await onRefresh(); } catch { setNotice('标记失败，请重试'); } }}>标为已看</button>}<a className="text-button" href="https://www.zhipin.com/web/geek/chat" target="_blank" rel="noreferrer">去沟通 ↗</a></td>
    </tr>)}</tbody></table></div>
    {!shown.length && <div className="jobs-empty">暂无投递记录</div>}
    </section>
  </section>;
}
