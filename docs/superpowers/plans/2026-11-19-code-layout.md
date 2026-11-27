# 核心职责目录迁移实施计划

**目标：** 实际迁移源码，保持 HTTP 契约、任务快照、业务数据库与启动方式兼容。

**实现方式：** 在当前工作区顺序执行，保留用户已有改动。只调整模块位置和相关引用，不改发送策略或数据库格式。

## 迁移映射

| 原位置 | 新目录 | 文件 |
| --- | --- | --- |
| backend/ | backend/api/ | main.py（原入口保留薄转发） |
| backend/ | backend/agent/ | preparation.py、workflow.py |
| backend/ | backend/domain/ | models.py |
| backend/ | backend/services/ | boss.py、salary.py、live_delivery.py |
| backend/ | backend/integrations/ | ai.py、extension.py、ocr.py、notifications.py、adapters.py、browser_session.py |
| backend/ | backend/persistence/ | storage.py |
| frontend/src/ | frontend/src/app/ | App.tsx、styles.css |
| frontend/src/ | frontend/src/features/jobs/ | BossJobs.tsx、BossJobs.css |
| frontend/src/ | frontend/src/features/applications/ | SingleApplication.tsx、BatchPreparation.tsx、BrowserExecution.tsx、ChatVerification.tsx |
| frontend/src/ | frontend/src/features/profiles/ | PreferencesFields.tsx |
| frontend/src/ | frontend/src/shared/ | api.ts、types.ts |
| extension/ | extension/background/ | background.js、workbench.js、execution-window.js、background-navigation.js |
| extension/ | extension/capture/ | extractor.js、scan-list.js、salary-fonts.js |
| extension/ | extension/delivery/ | live-send.js、live-page.js、receipt-inspect.js |
| extension/ | extension/verification/ | chat-identity-page.js、verify-chat.js、verification-status.js |
| extension/ | extension/popup/ | popup.html、popup.js、popup.css |

## 执行与验证

- [x] 记录 Python/Node 全量测试基线，区分环境问题与迁移问题。
- [x] 移动后端模块，更新内部导入、patch 目标、子进程模块路径、项目根目录推导；包初始化保持无副作用。
- [x] 移动前端与扩展模块，更新相对导入、manifest 和隔离浏览器测试的复制路径。
- [x] 保留 `backend.main:app`；旧浏览器模块入口保留薄转发。持久记录仅保存业务数据，已有数据不批量修改。
- [x] 更新当前架构文档；历史验证记录保留，使用迁移对照文档解释旧路径。
- [x] 运行 Python 全量测试、Node 全量测试、TypeScript/Vite 构建；用隔离数据目录独立启动正常入口并请求 API/静态页面。
- [x] 根据可用环境运行隔离浏览器与原生 OCR 测试；报告跳过或环境限制。

## 关键兼容点

- `main.py`、`boss.py` 的 `__file__` 根目录推导增加一层；数据仍默认放项目根 `data/`。
- `BossService` 启动模块改为 `backend.integrations.browser_session`。
- OCR 通过绝对文件路径和 `-I` 启动本地子进程，迁移后仍支持直接文件执行。
- 扩展通过函数注入页面，无需新增 web-accessible resources；manifest 后台与弹窗入口必须同步。
- MOCK 图检查点与业务状态格式保持不变；真实投递的待处理/未知动作不执行外部发送验证。

## 完成记录

已移动 41 个源码文件，更新内部导入、测试引用、扩展 manifest、弹窗来源校验与启动脚本。保留两个 Python 旧入口转发；数据路径和持久化格式保持不变。

最终验证：Python 341 项通过（包含显式启用的浏览器和原生 OCR），Node 212 项通过，TypeScript/Vite 构建通过。新旧 ASGI 入口的独立进程 HTTP/静态资源冒烟通过，迁移前图检查点与业务台账的恢复兼容验证通过。详见 `docs/STRUCTURE.md`。

基线记录：Node 初始 209 项通过；Python 最初默认扫描误入历史 work 目录，修正为 tests 范围后，在沙箱外取得 331 项通过、4 项跳过及 1 项既有失败。期间保留了项目并行产生的 0.6.19 变更和对应测试更新，最终以当前源码重新执行全部验证。
