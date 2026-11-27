import { useEffect, useState } from 'react';
import { safeBossUrl } from './SingleApplication';

export type ChatVerificationRecord = {
  run_id: string;
  reader_version: string;
  stage: 'source' | 'begin' | 'wait_detail' | 'detail' | 'bind' | 'chat' | 'complete';
  outcome: 'running' | 'failed' | 'verified';
  code: string;
  page_kind: string;
  created_tab_count: number;
  linked_tab_count: number;
  target_kind: string;
  job_url: string;
  read_at: string;
};

// Kept in step with the extension's fixed codes by chat-verification-ui.test.mjs.
const errors: Record<string, string> = {
  permission_required: '请通过“核验聊天岗位”授权 BOSS 页面访问。',
  source_not_chat: '请回到 BOSS 原聊天标签页，再核验当前岗位。',
  source_changed: '原聊天已经变化，请回到原会话重新核验。',
  ambiguous_tabs: '打开了多个关联标签页，无法确定当前岗位。',
  initial_url_invalid: '查看职位打开的页面不是可核验的岗位详情。',
  detail_timeout: '未找到由原聊天打开的岗位标签页，核验超时。',
  detail_load_timeout: '岗位详情加载超时，请等待页面加载完成后重新核验。',
  detail_changed: '岗位详情发生跳转或变化，请重新核验。',
  other_tab: '已切换到其他标签页，核验已停止。',
  expired: '本次聊天岗位核验已过期，请重新核验。',
  begin_failed: '未找到可用的“查看职位”入口，无法开始核验。',
  detail_rejected: '岗位详情未通过检查，请检查页面登录状态与岗位信息。',
  binding_failed: '原聊天岗位核验失败，请重新核验。',
  chat_rejected: '原聊天与详情岗位不一致，核验已停止。',
  probe_upload_failed: '聊天核验结果未回传工作台，请检查本地服务后重新核验。',
  interrupted: '上次核验中断，请重新核验。',
  unexpected_error: '聊天岗位核验中断，具体阶段已记录。',
};
const stages: Record<ChatVerificationRecord['stage'], string> = {
  source: '检查原聊天', begin: '打开查看职位', wait_detail: '等待岗位详情',
  detail: '检查岗位详情', bind: '核对原会话', chat: '检查发送入口', complete: '核验完成',
};

export default function ChatVerification({ record }: { record?: ChatVerificationRecord }) {
  const [, refresh] = useState(0);
  useEffect(() => {
    if (record?.outcome !== 'running') return;
    const remaining = Date.parse(record.read_at) + 60_001 - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0) return;
    const timer = window.setTimeout(() => refresh(value => value + 1), Math.min(remaining, 60_001));
    return () => window.clearTimeout(timer);
  }, [record?.outcome, record?.read_at]);
  if (!record) return null;
  const timestamp = Date.parse(record.read_at);
  const age = Date.now() - timestamp;
  const recent = Number.isFinite(age) && age >= 0 && age <= 60_000;
  const title = record.outcome === 'verified' ? '聊天岗位曾核验通过'
    : record.outcome === 'failed' ? '聊天岗位核验未通过'
      : recent ? '正在核验聊天岗位' : '核验未完成';
  const reason = record.outcome === 'verified' ? '未执行发送'
    : record.outcome === 'failed' ? errors[record.code] || '核验中断，请在扩展重新核验。'
      : recent ? stages[record.stage] : '未收到最终结果，请在扩展重新核验。';
  const at = Number.isFinite(timestamp) ? new Date(timestamp).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  }) : '时间未知';
  const href = safeBossUrl(record.job_url);
  return <section className="jobs-verification" aria-label="聊天岗位核验">
    <details>
      <summary><strong>{title}</strong><span>{reason}</span><time dateTime={Number.isFinite(timestamp) ? record.read_at : undefined}>{at}</time></summary>
      <dl>
        <div><dt>阶段</dt><dd>{stages[record.stage]}（{record.stage}）</dd></div>
        <div><dt>代码</dt><dd>{record.code || '无'}</dd></div>
        <div><dt>标签页</dt><dd>新增 {record.created_tab_count} · 关联 {record.linked_tab_count}</dd></div>
        <div><dt>来源页面</dt><dd>{record.page_kind}</dd></div>
        <div><dt>新标签初始类型</dt><dd>{record.target_kind}</dd></div>
        <div><dt>扩展版本</dt><dd>{record.reader_version}</dd></div>
      </dl>
      {href && <a className="job-link" href={href} target="_blank" rel="noreferrer">查看核验岗位 ↗</a>}
    </details>
  </section>;
}
