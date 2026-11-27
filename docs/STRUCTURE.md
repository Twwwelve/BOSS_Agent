# 代码结构与迁移对照

更新：2026-11-19。

## 目录职责

| 目录 | 职责 |
| --- | --- |
| `backend/api/` | FastAPI 应用组装、HTTP 请求转换、生命周期和静态资源挂载 |
| `backend/agent/` | 真实岗位准备和 MOCK 任务的 LangGraph 编排、后台任务调度 |
| `backend/services/` | 岗位/预览、薪资校准、单岗台账与真实批量队列、简历 PNG 标准化；沿用现有路由工厂 |
| `backend/integrations/` | DeepSeek、浏览器扩展桥、本地 OCR、通知、模拟平台和旧浏览器工作进程 |
| `backend/persistence/` | SQLite 事务与业务存储，是所有业务服务共用的持久化入口 |
| `backend/domain/` | Pydantic 数据模型和共享业务契约 |
| `frontend/src/app/` | 应用导航、全局状态、设置和测试演示入口；App 保留 Profiles 的旧导出以兼容现有调用 |
| `frontend/src/features/jobs/` | 真实岗位列表、配对、薪资校准与业务入口 |
| `frontend/src/features/applications/` | 单岗匹配/投递、批量二筛与投递预览/进度、执行桥与聊天核验 |
| `frontend/src/features/profiles/` | 集中资料库、简历文件替换、每份资料的招呼语、求职偏好共用表单与表单转换 |
| `frontend/src/shared/` | HTTP 请求封装与共享类型 |
| `extension/background/` | 后台总调度、工作台命令入口、批量串行执行与中断检查点、后台窗口和导航 |
| `extension/capture/` | 可见 DOM 采集、列表滚动/翻页、薪资字体采样 |
| `extension/delivery/` | 确定性发送流程、页面操作、恢复和只读回执诊断 |
| `extension/verification/` | 目标岗位与已有聊天身份核验及阶段/错误定义 |
| `extension/popup/` | 扩展弹窗的结构、交互与样式 |

`preparation.py` 的核心节点为 assess → compose → record，可按筛选结果跳过节点。`workflow.py` 编排 MOCK 任务并使用 SQLite 图检查点。真实投递由 `live_delivery.py` 保存授权、动作和回执，再由扩展执行页面操作；模型输出不能直接决定发送成功。

## 文件迁移表

| 原路径 | 当前实现路径 |
| --- | --- |
| `backend/main.py` | [`backend/api/main.py`](../backend/api/main.py) |
| `backend/preparation.py` | [`backend/agent/preparation.py`](../backend/agent/preparation.py) |
| `backend/workflow.py` | [`backend/agent/workflow.py`](../backend/agent/workflow.py) |
| `backend/models.py` | [`backend/domain/models.py`](../backend/domain/models.py) |
| `backend/boss.py` | [`backend/services/boss.py`](../backend/services/boss.py) |
| `backend/salary.py` | [`backend/services/salary.py`](../backend/services/salary.py) |
| `backend/live_delivery.py` | [`backend/services/live_delivery.py`](../backend/services/live_delivery.py) |
| `backend/ai.py` | [`backend/integrations/ai.py`](../backend/integrations/ai.py) |
| `backend/extension.py` | [`backend/integrations/extension.py`](../backend/integrations/extension.py) |
| `backend/ocr.py` | [`backend/integrations/ocr.py`](../backend/integrations/ocr.py) |
| `backend/notifications.py` | [`backend/integrations/notifications.py`](../backend/integrations/notifications.py) |
| `backend/adapters.py` | [`backend/integrations/adapters.py`](../backend/integrations/adapters.py) |
| `backend/browser_session.py` | [`backend/integrations/browser_session.py`](../backend/integrations/browser_session.py) |
| `backend/storage.py` | [`backend/persistence/storage.py`](../backend/persistence/storage.py) |
| `frontend/src/App.tsx` | [`frontend/src/app/App.tsx`](../frontend/src/app/App.tsx) |
| `frontend/src/styles.css` | [`frontend/src/app/styles.css`](../frontend/src/app/styles.css) |
| `frontend/src/BossJobs.tsx` | [`frontend/src/features/jobs/BossJobs.tsx`](../frontend/src/features/jobs/BossJobs.tsx) |
| `frontend/src/BossJobs.css` | [`frontend/src/features/jobs/BossJobs.css`](../frontend/src/features/jobs/BossJobs.css) |
| `frontend/src/SingleApplication.tsx` | [`frontend/src/features/applications/SingleApplication.tsx`](../frontend/src/features/applications/SingleApplication.tsx) |
| `frontend/src/BatchPreparation.tsx` | [`frontend/src/features/applications/BatchPreparation.tsx`](../frontend/src/features/applications/BatchPreparation.tsx) |
| `frontend/src/BrowserExecution.tsx` | [`frontend/src/features/applications/BrowserExecution.tsx`](../frontend/src/features/applications/BrowserExecution.tsx) |
| `frontend/src/ChatVerification.tsx` | [`frontend/src/features/applications/ChatVerification.tsx`](../frontend/src/features/applications/ChatVerification.tsx) |
| `frontend/src/PreferencesFields.tsx` | [`frontend/src/features/profiles/PreferencesFields.tsx`](../frontend/src/features/profiles/PreferencesFields.tsx) |
| `frontend/src/api.ts` | [`frontend/src/shared/api.ts`](../frontend/src/shared/api.ts) |
| `frontend/src/types.ts` | [`frontend/src/shared/types.ts`](../frontend/src/shared/types.ts) |
| `extension/background.js` | [`extension/background/background.js`](../extension/background/background.js) |
| `extension/workbench.js` | [`extension/background/workbench.js`](../extension/background/workbench.js) |
| `extension/execution-window.js` | [`extension/background/execution-window.js`](../extension/background/execution-window.js) |
| `extension/background-navigation.js` | [`extension/background/background-navigation.js`](../extension/background/background-navigation.js) |
| `extension/extractor.js` | [`extension/capture/extractor.js`](../extension/capture/extractor.js) |
| `extension/scan-list.js` | [`extension/capture/scan-list.js`](../extension/capture/scan-list.js) |
| `extension/salary-fonts.js` | [`extension/capture/salary-fonts.js`](../extension/capture/salary-fonts.js) |
| `extension/live-send.js` | [`extension/delivery/live-send.js`](../extension/delivery/live-send.js) |
| `extension/live-page.js` | [`extension/delivery/live-page.js`](../extension/delivery/live-page.js) |
| `extension/receipt-inspect.js` | [`extension/delivery/receipt-inspect.js`](../extension/delivery/receipt-inspect.js) |
| `extension/chat-identity-page.js` | [`extension/verification/chat-identity-page.js`](../extension/verification/chat-identity-page.js) |
| `extension/verify-chat.js` | [`extension/verification/verify-chat.js`](../extension/verification/verify-chat.js) |
| `extension/verification-status.js` | [`extension/verification/verification-status.js`](../extension/verification/verification-status.js) |
| `extension/popup.html` | [`extension/popup/popup.html`](../extension/popup/popup.html) |
| `extension/popup.js` | [`extension/popup/popup.js`](../extension/popup/popup.js) |
| `extension/popup.css` | [`extension/popup/popup.css`](../extension/popup/popup.css) |

## 兼容与持久化

- `start.cmd` 使用 `backend.api.main:app`；`backend/main.py` 仅转发 `app`、`create_app`，旧启动命令继续可用。内部代码和测试使用新模块路径。
- `backend/browser_session.py` 保留旧 `python -m backend.browser_session` 命令；实际子进程启动使用 `backend.integrations.browser_session`。它是旧专用浏览器诊断路径，日常主链使用 Edge 扩展。
- 兼容入口不承载业务实现，也不从包的 `__init__.py` 反向导入。旧启动脚本退役后可删除这两个转发文件。
- 默认项目根目录推导已适配新增包层级。`BOSS_AGENT_DATA`、项目根 `data/`、`business.sqlite`、`checkpoints.sqlite` 和 `assets/` 保持原位置及格式。LangGraph 状态保存的是原有字典数据；本次未改状态字段、节点名或检查点格式。
- OCR 子进程仍通过绝对文件路径在隔离解释器执行；迁移后的 `backend/integrations/ocr.py` 不依赖包导入即可运行识别子进程。
- 扩展仍加载整个 `extension/`。manifest 指向 `background/background.js` 和 `popup/popup.html`；弹窗来源校验、后台相对导入及隔离测试复制路径同步更新。升级后在 Edge 扩展页重新加载扩展。
- 历史验证报告与历史方案保留原时间点的路径，查当前实现请使用上表；`docs/WORKFLOW.md` 和 README 使用当前路径。

## 验证命令

```powershell
.\.venv\Scripts\python.exe -m pytest -q
Set-Location frontend
node --test tests/*.test.mjs
npm.cmd run build
```

`pytest.ini` 将默认发现范围固定在 `tests/`，避免扫描 `work/` 历史测试产物。浏览器集成测试通过 `BOSS_AGENT_BROWSER_FIXTURE_TEST=1` 启用；原生 OCR 测试通过 `--native-ocr` 启用。它们只操作隔离页面或测试图片，不向真实招聘方发送内容。

## 本次迁移验证结果

- Python 全量回归：341 项通过；启用了 `BOSS_AGENT_BROWSER_FIXTURE_TEST=1` 和 `--native-ocr`，包含隔离浏览器、原生 OCR、进程恢复和入口兼容测试，无跳过项。
- Node 测试：212 项通过；包含前端交互、扩展执行链及 manifest/弹窗资源/后台模块引用检查。
- `npm.cmd run build`：TypeScript 检查与 Vite 生产构建通过。
- `backend.api.main:app` 与 `backend.main:app` 均从项目外工作目录启动，使用独立数据与随机本机端口；业务 API、前端首页和 JS/CSS 静态资源返回成功。
- 将迁移前测试生成的 `business.sqlite` 和 `checkpoints.sqlite` 复制到隔离目录，用新 `Engine` 恢复成功；禁止重新分析/生成的测试替身没有被调用，成功数量及发送日志数量不变。
- 41 项源码迁移映射逐一核验；Python 语法与当前文档链接有效。

Windows 沙箱会阻塞 TestClient 所需的本机 `socketpair`，因此 Python 回归和 HTTP/浏览器冒烟检查在获准的沙箱外环境运行，使用隔离数据与空凭据后端。上述检查未向真实招聘方发送消息；真实平台发送的验收范围沿用原记录。
