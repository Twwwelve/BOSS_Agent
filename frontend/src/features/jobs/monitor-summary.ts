import type { LiveDelivery } from '../applications/SingleApplication';
import type { MonitorRecord } from './DeliveryMonitor';

const active = new Set(['approved', 'claimed', 'sending']);
const attention = new Set(['paused', 'unknown', 'expired']);
const day = (value: Date) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(value);

export function monitorSummary(deliveries: LiveDelivery[], records: MonitorRecord[], today = new Date(), days = 7) {
  const byId = new Map(records.map(record => [record.id, record]));
  const rows = deliveries.map(delivery => ({ delivery, record: byId.get(delivery.id) }));
  const successful = rows.filter(row => row.delivery.status === 'success');
  const synced = successful.filter(row => row.record?.checked_at);
  const read = synced.filter(row => row.record?.read).length;
  const replied = successful.filter(row => !!row.record?.reply);
  const trend = Array.from({ length: days }, (_, index) => {
    const date = new Date(today.getTime() - (days - 1 - index) * 86400000);
    return { day: day(date), success: 0, other: 0 };
  });
  let undated = 0;
  for (const { delivery } of rows) {
    if (delivery.status === 'cancelled') continue;
    const stamp = delivery.created_at || delivery.completed_at || delivery.updated_at;
    if (!stamp || !Number.isFinite(new Date(stamp).getTime())) { undated++; continue; }
    const bucket = trend.find(item => item.day === day(new Date(stamp)));
    if (bucket) bucket[delivery.status === 'success' ? 'success' : 'other']++;
  }
  return {
    rows, success: successful.length, active: rows.filter(row => active.has(row.delivery.status)).length,
    attention: rows.filter(row => attention.has(row.delivery.status)).length,
    read, replied: replied.length, interviews: replied.filter(row => row.record?.event === '疑似面试').length,
    newReplies: replied.filter(row => !row.record?.seen).length,
    synced: synced.length, pendingSync: successful.length - synced.length,
    readRate: synced.length ? Math.round(read / synced.length * 100) : null,
    replyRate: successful.length ? Math.round(replied.length / successful.length * 100) : null,
    trend, undated,
  };
}
