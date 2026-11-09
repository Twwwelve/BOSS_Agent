# BOSS Agent implementation ledger

Approved: 2026-11-09. Build the 15-hour reduced demo, not the entire backlog.

Architecture: local React + FastAPI, LangChain/DeepSeek structured analysis,
LangGraph SQLite checkpoints, independent SQLite delivery/action ledger.
Real sending remains unavailable until platform capabilities and test recipient
are verified. Mock transport and deterministic demo analysis are separately labeled.

- [x] Domain/storage: immutable task snapshots, reservations, successful + reserved quota, per-action receipts.
- [x] Workflow: grade routing, evidence validation, ordered text/images, finite retries, pause/stop/restart.
- [x] API: local-only mutations, confirmed profiles, upload/PDF processing, keyring secrets, events.
- [x] React: configuration, evidence, step ledger, notification center and fault demonstration.
- [x] Verification: 50 pytest checks, TypeScript build, HTTP smoke, browser screenshots.

First vertical demo is complete. This is not the full approved product: live BOSS read/send/receipts,
live DeepSeek calls with a user key, real chat monitoring, full rules UI and distribution remain unverified/deferred.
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
