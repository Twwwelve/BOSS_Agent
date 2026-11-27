# 工作台后台投递 · 0.6.17

## 问题与修改

- 原流程主动激活 JD、聊天和工作台；网站自身的 `window.open` 也会获取窗口焦点。
- 工作台进入 claimed/sending 后卸载执行组件，丢失本次操作提示，容易让用户再次点击。
- Chromium `tabs.onCreated` 事件里的 openerTabId 可能尚未赋值，依赖该事件会漏掉关联聊天并等待超时。隔离浏览器已复现。

工作台发起的投递现在使用独立执行窗口、固定标签 ID 和原有岗位身份核验。窗口创建时请求最小化且不获取焦点，导航过程中 Chromium 可能恢复窗口，但不会主动激活工作台之外的窗口。临时 MAIN-world 导航适配器将 `window.open` 和新标签岗位链接转换为扩展创建的后台标签；保留来源标签关系，并在创建后查询确认，不再依赖事件里的初始字段。适配器操作结束即恢复，worker 中断时也有超时恢复。

工作台保留执行组件，显示“后台投递中…”，连续点击使用同步锁拦截，扩展和后端继续执行原有互斥与回执规则。首次沟通、已有会话、自动招呼兼容及未知结果不自动重发的约束保持不变。

执行窗口在浏览器会话内复用，成功后清理自有辅助页，保留最终聊天；未知结果保留页面证据。不会关闭用户移动到其他窗口的标签。

## 验证

- `node --test tests/*.test.mjs`（frontend）：203 项通过。
- `npm run build`：通过，工作台静态资源已构建。
- `.venv/Scripts/python -X utf8 -u -m tests.test_live_browser_flow`：6 个隔离 Chromium + 真实扩展 + 临时后端场景通过。
- 4 个后台场景覆盖首次同页沟通、延迟 `window.open` 后赋值并调用 focus、已有会话、首次模式切换、原生 `_blank` 链接。每次断言工作台标签切换次数为 0，执行窗口获取焦点次数为 0，招呼语及两张合成图片均收到自动回执。
- 并发重复启动、完成后再次启动均拒绝；另外两个原有场景覆盖错岗阻断及跳过已确认文字。
- 测试拦截所有外部请求，只使用合成岗位/文字/图片与临时数据库。没有操作用户 Edge、修改真实投递记录或发送真实消息。

这是已登录浏览器里的后台自动化，需要 Edge 保持运行。没有声称生产 BOSS 页面已验收，也没有启用真实批量投递。下一次新岗位测试前需手动重新加载扩展至 0.6.17 并刷新工作台；已成功投递的旧岗位不要重发。

## 关键代码与 API 依据

- `extension/execution-window.js`：后台窗口生命周期。
- `extension/background-navigation.js`：临时导航适配，禁止新页面抢焦点。
- `extension/background.js`、`extension/verify-chat.js`：绑定页面、核验、发送与回执。
- `frontend/src/BrowserExecution.tsx`、`SingleApplication.tsx`：进度保留、防重复点击。
- [Chrome Windows API](https://developer.chrome.com/docs/extensions/reference/api/windows)：创建不获取焦点的窗口及初始窗口状态。
- [Chrome Tabs API](https://developer.chrome.com/docs/extensions/reference/api/tabs)：后台标签、openerTabId 与标签操作。
