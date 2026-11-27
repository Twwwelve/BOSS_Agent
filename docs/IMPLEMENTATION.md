# BOSS Agent implementation ledger

## 核心职责目录迁移（2026-11-19）

当前源码位置与完整旧→新路径对照见 [STRUCTURE.md](STRUCTURE.md)。正式启动为 `backend.api.main:app`，旧 `backend.main:app` 保留兼容；旧浏览器 CLI 入口也保留转发。运行数据路径、HTTP 路由和数据库格式未迁移。以下历史里程碑中的平铺文件名指当时位置，请按迁移表定位当前实现。

## 求职资料偏好（2026-11-10）

新增 `JobPreferences`、`ProfileUpdate` 的技能/偏好字段及旧资料默认值。旧客户端省略新字段不会清空已保存偏好；新客户端可显式清空。`preparation.py` 从资料继承未指定的条件，显式空数组/0/不限覆盖默认，保存完整材料与条件快照。`ai.py` 仅将简历正文和技能作为能力事实，期望岗位/行业不会通过事实引用校验。

前端 `PreferencesFields.tsx` 共用于资料与单岗位匹配，支持多岗位/城市/行业、全职/实习、月薪/日薪。资料切换会更新默认条件，后台轮询保留手动编辑，修改条件会重置草稿确认。原 MOCK 的任务条件未改变。

当前城市识别保守：缺少明确城市边界的详细地址仍可能返回信息不足；不将所有地址格式宣称已验证。

Approved: 2026-11-09. Build the 15-hour reduced demo, not the entire backlog.

Architecture: local React + FastAPI, LangChain/DeepSeek structured analysis,
LangGraph SQLite checkpoints, independent SQLite delivery/action ledger.
The single-job approval and extension executor are implemented. Real sending is not
yet accepted: a concrete job, greeting and all images must be confirmed by the user
before the first external action. Mock transport and demo analysis remain separate.

- [x] Domain/storage: immutable task snapshots, reservations, successful + reserved quota, per-action receipts.
- [x] Workflow: grade routing, evidence validation, ordered text/images, finite retries, pause/stop/restart.
- [x] API: local-only mutations, confirmed profiles, upload/PDF processing, keyring secrets, events.
- [x] React: configuration, evidence, step ledger, notification center and fault demonstration.
- [x] Verification: 50 pytest checks, TypeScript build, HTTP smoke, browser screenshots.

First vertical demo is complete. This is not the full approved product: live BOSS read/send/receipts,
live DeepSeek calls with a user key, real chat monitoring, full rules UI and distribution remain unverified/deferred.
The sections below record later milestones; the latest implementation is described last.
UI smoke artifacts: work/ui-paused.png, ui-completed.png, ui-events.png, ui-smoke-result.json.

Files: backend/models.py (schemas); storage.py (transactions); ai.py (model and
demo analyzers); adapters.py (mock receipts and read-only browser opening);
workflow.py (graph + worker); main.py (HTTP + lifecycle); tests/test_engine.py.

Run tests: `.venv/Scripts/python -m pytest -q`. Expected assertions include
partial != success, repeat finalize == one count, receipt-lost != duplicate send,
unknown == pause, task stop terminal, 72-hour dedupe, day attribution fixed at reservation.
Frontend: `npm run build` in frontend. Server: `.venv/Scripts/python -m uvicorn backend.main:app --host 127.0.0.1 --port 8765`.

Review milestones independently. Do not require another approval for implementation.
User approval of development is not approval to send test applications to arbitrary recruiters.

## Live connection work (2026-11-10)

- Added `boss.py`: serialized browser commands, session ownership, canonical job URLs,
  immutable unsent previews with per-image hashes. Real send endpoint remains HTTP 409.
- Added DOM-only list/detail capture in `browser_session.py`; no private APIs or cookies exported.
- Login origin is `login.zhipin.com`; job origin remains restricted to `www.zhipin.com`.
- Tried a project-owned Chromium installation/profile (now a legacy diagnostic path).
- UI defaults to BOSS jobs; removed repeated explanatory copy and decorative panels.
- Live verification is incomplete: the dedicated page navigates to login and then returns
  to `about:blank` after roughly 5 seconds. Reproduced with Edge and Chromium. This is
  NOT proven to be Edge profile switching. User desktop launch reproduced the same issue.
  Do not treat a navigation response or the login URL as a visible QR code.
- The user's ordinary Edge successfully displays the official login page (user screenshot).

## Extension bridge (2026-11-10)

- Normal Edge + `extension/` MV3 is now the primary entry. The dedicated worker is no longer opened by the launcher and its controls are removed from the workbench. Existing backend and mock workflow remain.
- Popup → isolated-world DOM extraction → service-worker loopback POST → `backend/extension.py` → SQLite → workbench polling.
- Ten-minute one-use pairing code; hashed server-side tokens, extension-ID binding, explicit revocation, narrow bridge CORS. Other mutation routes retain their local-origin guard.
- Strict payload schema, canonical BOSS URLs, 60-job limit, capped body, atomic import, batch digest/idempotency and no list overwrite of existing JD. Connection credentials never carry BOSS cookies or DeepSeek keys.
- Manual read only. No content script auto-injection, page-world hooks, hidden API calls, automatic navigation, or sending. A failed upload can retry the same persisted batch.
- Current parser supports visible list cards with canonical links and standalone detail pages. SPA popups without an observable canonical job URL are not guessed. Real BOSS layout compatibility awaits user installation and capture.
- Backend regression: 75 passing tests; extension tests: 5 passing (4 DOM fixtures, 1 worker transport/retry); TypeScript/Vite build passed. Local UI loaded with extension pairing controls and live backend. No real jobs imported in that smoke test.

## Single-job application (2026-11-10, 0.5.0)

- Real list capture is verified: 50 jobs in one scan, 52 historical unique jobs, 50 salaries calibrated against the actual font image, and one complete JD. See VALIDATION.md for exact evidence.
- `preparation.py`: asynchronous LangGraph assess/compose/record stages using LangChain/DeepSeek. Passing assessments require literal JD/profile evidence; unknown information does not become invented facts. Matching conditions include job type, city and a 1,000 RMB monthly salary tolerance.
- Prepared drafts bind the job, confirmed uploaded profile, greeting, all image hashes, assessment, conditions, model and timestamps. Changed text becomes a new draft; old confirmation cannot authorize changed material.
- `live_delivery.py`: atomic single-job approval, 15-minute expiry, extension-bound claim and 3-minute execution lease, ordered text/image actions, separate attempt tokens and idempotent receipts. Same-job success blocks new applications for 72 hours; partial/unknown actions block automatic repeats.
- Opening communication is explicitly authorized and recorded before clicking. Once authorized, cancellation cannot falsely promise that nothing happened. Known pre-send failures allow at most three attempts; unknown outcomes and interrupted leases pause for reconciliation.
- Image confirmation requires a local outgoing preview with the exact approved bytes and a stable message identity transitioning to acknowledgement. Text requires its own fresh outgoing transition. Old history, unrelated images or a mere click cannot count as success.
- The UI displays matching evidence, editable greeting, all ordered images and per-action status. Both material review and disabled platform auto-greeting are explicit user confirmations. Extension initialization and probing never send.
- Verification: 128 Python tests, 39 Node tests, TypeScript/Vite production build passed. Independent review findings on false receipts, cancellation/open races and lost responses were fixed and re-reviewed.
- Real verification remains incomplete: official DeepSeek requests returned HTTP 401; a read-only 0.5.0 probe identified a real job and communication opener, but chat input/image/ack controls have not been observed. No live approval or actual send has occurred.
