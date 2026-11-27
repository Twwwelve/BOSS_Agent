// Fixed messages keep browser exceptions, URLs and page text out of diagnostics.
export const verificationErrors = {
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

export const verificationStages = {
  source: '检查原聊天', begin: '打开查看职位', wait_detail: '等待岗位详情',
  detail: '检查岗位详情', bind: '核对原会话', chat: '检查发送入口', complete: '核验完成',
};

export function verificationLocation(value) {
  try {
    const url = new URL(value);
    if (url.origin !== 'https://www.zhipin.com' || url.username || url.password) return 'unknown';
    if (url.pathname === '/web/geek/chat') return 'chat';
    if (/^\/job_detail\/[A-Za-z0-9_-]{1,100}\.html$/.test(url.pathname)) return 'detail';
    return 'other';
  } catch { return 'unknown'; }
}
