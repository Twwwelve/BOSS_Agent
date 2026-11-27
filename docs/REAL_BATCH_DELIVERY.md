# 真实批量投递

入口：工作台 → BOSS 岗位 → 批量投递。批量二筛单独负责匹配和人工审核，审核通过结果自动供投递页预览使用。

每批 1–50 个岗位，默认上限 10。预览由服务器重新检查二筛结果，展示本批岗位、选定资料的预设招呼语及全部 PNG 图片。点击一次「确认并批量投递」后，队列独立于工作台标签页运行。Edge 和本地服务须保持运行，无需手工切到招聘网站。

## 执行链

1. `BatchDelivery.tsx` 请求预览。`BatchDeliveryService.preview` 检查资料、PNG 文件内容和 SHA-256，过滤关闭、二筛失效及已有真实投递记录的岗位，按上限冻结材料和逐岗草稿。没有模型生成，也没有发送。
2. 用户确认批次摘要。服务器校验资料未变化，仅将该队列标为运行，不提前创建全部投递授权。
3. 扩展 `batch-runner.js` 领取批次执行凭据。每个岗位先通过原有只读检查获取最新可沟通状态，再由服务器事务性生成一笔单岗授权。
4. `executeManagedDelivery` 复用 0.6.20 的首次沟通、后台导航、岗位身份、文字/图片发送及回执代码。服务器只有在单岗文字和全部图片均 CONFIRMED 后才推进队列。
5. 完成或异常进入应用消息记录；桌面通知沿用 `BOSS_AGENT_NOTIFICATIONS=1` 开关。

## 暂停、停止与恢复

- 暂停时不领取新岗位；已经领取的当前岗位完成后停止。未领取的授权由单岗 claim 接口检查批次状态，阻止继续发送。
- 关闭、JD 变化、已有投递记录：跳过；无法确认岗位状态、登录或限制、异常和未知回执：暂停。
- 未知或已打开的失败会话先到单岗投递记录核对。批次不会重新生成材料或自动重发。处理成功后，可继续原批次。
- 停止会跳过剩余岗位，保留已发送及未知记录。服务重启会暂停运行批次，保留全部进度。
- 首版自动队列只处理未投过的岗位；历史成功超过 72 小时也不会自动再次海投。同一岗位 72 小时去重仍由原单岗台账保留。

## 后台生命周期

后端 SQLite 保存队列、不可变草稿和逐项回执。批次执行凭据与单岗执行凭据分开，且不出现在工作台状态中。扩展的 `storage.session` 保存阶段检查点，`alarms` 在 service worker 恢复时补处理检查点：发生于发送附近的中断只补报状态，绝不重放页面发送。

该设计依据 Chromium 的 [service worker 生命周期](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle)和 [alarms API](https://developer.chrome.com/docs/extensions/reference/api/alarms)。不依赖常驻网页或无限保活。

扩展版本为 0.6.21，新增 alarms 权限；不需要重新配对。

## 验证

- `tests/test_batch_delivery.py`：数量上限、快照、顺序、真实单岗回执、去重、关闭、暂停/恢复/停止、服务恢复及凭据校验。
- `frontend/tests/batch-runner.test.mjs`：串行执行、网络中断、只补报和防重放。
- `frontend/tests/application-workflow.test.mjs`：图片加载后一次确认，只启动对应批次。
- `test_real_batch_delivery_with_closed_workbench`：隔离 Chromium 和模拟 BOSS 页面，从工作台实际按钮发起，3 个候选限投 2 个；关闭工作台后完成两岗，每岗 1 条文字和 2 张 PNG，各执行一次并自动确认回执。

本次联调没有发送真实招聘消息。上线后由用户核对实际队列并启动。

2026-11-21：批量投递独立为 BOSS 岗位页签，由 `BatchDeliveryWorkspace.tsx` 管理资料选择。执行中的批次固定使用其原资料；切换页签不卸载执行组件，保留数量和批次状态。隐藏投递页不请求新预览，重新进入时刷新可投递集合。后端队列和授权接口保持兼容。
