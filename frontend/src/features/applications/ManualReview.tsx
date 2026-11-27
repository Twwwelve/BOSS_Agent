import { useRef, useState } from 'react';
import { MatchResult, type Preparation } from './SingleApplication';

type Props = {
  job: { jd: string };
  preparation: Preparation;
  pending: string;
  error?: string;
  act: <T>(action: string, path: string, body: unknown) => Promise<T | undefined>;
  onResolved: () => void;
};

const reasons = ['不接受大小周', '不接受频繁出差', '岗位方向不合适', '薪资不合适', '工作地点不合适', '其他'];

export default function ManualReview({ job, preparation, pending, error, act, onResolved }: Props) {
  const [rejecting, setRejecting] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [other, setOther] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState(false);
  const locked = useRef(false);
  const busy = !!pending || submitting;

  async function submit(decision: 'approve' | 'reject') {
    if (busy || locked.current || decision === 'reject' && selected.includes('其他') && !other.trim()) return;
    locked.current = true;
    setSubmitting(true);
    setFailed(false);
    try {
      const result = await act<Preparation>(decision === 'approve' ? 'review-screening' : 'reject-screening',
        `/boss/preparations/${encodeURIComponent(preparation.id)}/review`, decision === 'approve' ? { confirmed: true } : {
          confirmed: true, decision: 'reject', reasons: selected, other_reason: selected.includes('其他') ? other.trim() : '',
        });
      if (result) onResolved();
      else setFailed(true);
    } catch { setFailed(true); }
    finally { locked.current = false; setSubmitting(false); }
  }

  return <section className="manual-review" aria-label="审核内容" aria-busy={busy}>
    <section aria-label="匹配分析"><h3>匹配分析</h3>
      {preparation.assessment && <MatchResult assessment={preparation.assessment} hideGrade />}
    </section>
    <details className="manual-review-jd"><summary>职位描述</summary><div>{job.jd}</div></details>
    {rejecting && <section className="review-rejection" role="group" aria-label="拒绝待确认岗位">
      <h3>拒绝原因（可不选）</h3>
      <div className="review-reasons">{reasons.map(reason => <button type="button" className="button" key={reason}
        aria-pressed={selected.includes(reason)} disabled={busy} onClick={() => setSelected(old => old.includes(reason) ? old.filter(value => value !== reason) : [...old, reason])}>{reason}</button>)}</div>
      {selected.includes('其他') && <label className="field">其他原因<textarea aria-label="其他拒绝原因" rows={2} maxLength={500} required
        value={other} disabled={busy} onChange={event => setOther(event.target.value)} /></label>}
      <div className="review-rejection-actions"><button type="button" className="button" disabled={busy} onClick={() => setRejecting(false)}>取消</button>
        <button type="button" className="button primary" disabled={busy || selected.includes('其他') && !other.trim()} onClick={() => void submit('reject')}>{submitting ? '正在保存…' : selected.length ? '确认拒绝' : '直接拒绝'}</button></div>
    </section>}
    {(error || failed) && <p role="alert">{error || '审核未保存，请重试'}</p>}
    {!rejecting && <footer className="manual-review-actions"><button className="button" type="button" disabled={busy} onClick={() => setRejecting(true)}>拒绝</button>
      <button className="button primary" type="button" disabled={busy} onClick={() => void submit('approve')}>{submitting ? '正在保存…' : '通过，加入可投递'}</button></footer>}
  </section>;
}
