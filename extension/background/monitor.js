import { readConversations } from '../monitor/conversations.js';

export async function syncMonitor(io) {
  const { enabled, targets } = await io.api('monitor/targets');
  if (enabled === false) return { message: '监控已关闭' };
  if (!targets?.length) return { message: '暂无已完成投递' };
  let tab;
  try {
    tab = await io.createTab();
    await io.ready(tab.id);
    const result = await io.read(tab.id, targets);
    if (!result || !['ok', 'login_required', 'unavailable'].includes(result.status)) throw new Error('聊天状态读取失败');
    await io.api('monitor/report', { ...result, attempted_ids: targets.map(item => item.delivery_id) });
    if (result.status === 'login_required') throw new Error('BOSS 登录或验证已失效，请在普通 Edge 完成登录');
    if (result.status === 'unavailable') throw new Error('聊天页面尚未就绪，下次同步会重试');
    return { message: `已同步 ${result.observations.length} 个会话` };
  } catch (error) {
    if (!/登录|验证/.test(error.message || '')) await io.api('monitor/report', { status: 'unavailable', observations: [], attempted_ids: [] }).catch(() => {});
    throw error;
  } finally {
    if (tab) await io.removeTab(tab.id).catch(() => {});
  }
}

export function monitorIO(api) {
  return {
    api,
    createTab: () => chrome.tabs.create({ url: 'https://www.zhipin.com/web/geek/chat', active: false }),
    removeTab: id => chrome.tabs.remove(id),
    ready: async id => {
      for (let index = 0; index < 30; index++) {
        const tab = await chrome.tabs.get(id);
        if (tab.status === 'complete' && tab.url?.startsWith('https://www.zhipin.com/')) {
          await new Promise(resolve => setTimeout(resolve, 1500));
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      throw new Error('聊天页面加载超时');
    },
    read: async (id, targets) => (await chrome.scripting.executeScript({ target: { tabId: id }, func: readConversations, args: [targets] }))[0]?.result,
  };
}
