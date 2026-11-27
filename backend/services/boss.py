"""Local browser command queue and immutable, unsent application previews.

Only the dedicated worker owns Playwright. HTTP handlers never touch browser
objects, credentials or private BOSS APIs. Commands deliberately exclude sending.
"""
import hashlib
import json
import re
import subprocess
import sys
import threading
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

from backend.persistence.storage import now, uid
from backend.services.salary import ENCODED

HOME = 'https://www.zhipin.com/'
LOGIN = 'https://login.zhipin.com/'
COMMANDS = {'refresh', 'read', 'search', 'open_job', 'login'}
AVAILABILITY_FIELDS = ('availability', 'availability_checked_at', 'availability_check_id')


def boss_url(value):
    """Restrict navigation and discard tracking / login tokens before persisting."""
    parsed = urlsplit(value)
    if parsed.scheme != 'https' or parsed.hostname != 'www.zhipin.com' or parsed.port not in (None, 443) or parsed.username:
        raise ValueError('只允许 BOSS 官方网页')
    return urlunsplit(('https', 'www.zhipin.com', parsed.path or '/', '', ''))


def browser_url(value):
    """Login is a separate official origin, never an accepted job source."""
    parsed = urlsplit(value)
    if (parsed.scheme != 'https' or parsed.hostname not in ('www.zhipin.com', 'login.zhipin.com')
            or parsed.port not in (None, 443) or parsed.username is not None):
        raise ValueError('只允许 BOSS 官方岗位和登录页面')
    return urlunsplit(('https', parsed.hostname, parsed.path or '/', '', ''))


def job_identity(value):
    clean = boss_url(value)
    match = re.fullmatch(r'/job_detail/([A-Za-z0-9_-]+)\.html', urlsplit(clean).path)
    if not match:
        raise ValueError('岗位链接无法识别，请从 BOSS 岗位详情页重新读取')
    return match.group(1), clean


def empty_browser():
    return dict(id='main', status='closed', url='', message='', updated_at=now(), busy=False, operation='')


def classify_page(signals):
    # Positive account evidence is required. A missing login button proves nothing.
    if signals.get('challenge'):
        return 'challenge', '请在专用浏览器中完成安全验证，再检查登录'
    if signals.get('login'):
        return 'login_required', '请在专用浏览器中扫码登录'
    if signals.get('account'):
        return 'authenticated', ''
    return 'ready', '网页已打开，登录状态待核验'


def save_jobs(store, rows, db=None):
    """Keep only DOM-observed canonical jobs; absent list JD never erases detail."""
    saved = []
    for row in rows[:60]:
        try:
            ident, url = job_identity(row.get('url', ''))
        except ValueError:
            continue
        title = str(row.get('title', '')).strip()[:300]
        if not title:
            continue
        try:
            previous = store.get('boss_job', ident, db)
        except KeyError:
            previous = {}
        fields = {key: str(row.get(key, '') or '').strip()[:30000 if key == 'jd' else 500]
                  for key in ('title', 'company', 'salary', 'location', 'jd')}
        fields = {key: value or previous.get(key, '') for key, value in fields.items()}
        salary_evidence = {key: previous[key] for key in ('salary_raw', 'salary_font', 'salary_status') if key in previous}
        if row.get('salary_raw') or row.get('salary'):
            salary_evidence = {key: row.get(key, '') for key in ('salary_raw', 'salary_font', 'salary_status')}
            fields['salary'] = row.get('salary', '')
        if ENCODED.search(fields['salary']):
            salary_evidence.update(salary_raw=fields['salary'], salary_status='pending')
            fields['salary'] = ''
        detail_read_at = now() if str(row.get('jd', '') or '').strip() else previous.get('detail_read_at', '')
        clear_fields = ('jd_cleared_at', 'jd_cleared_reason', 'jd_cleanup_pending')
        detail_provenance = {key: previous[key] for key in ('detail_source_url', 'detail_url', *AVAILABILITY_FIELDS, *clear_fields) if key in previous}
        if str(row.get('jd', '') or '').strip() and previous.get('availability') != 'closed':
            for key in clear_fields:
                detail_provenance.pop(key, None)
        if previous.get('availability') == 'closed':
            fields['jd'] = ''
            detail_provenance.update(jd_cleared_reason='closed', jd_cleared_at=previous.get('jd_cleared_at') or now())
        saved.append(store.put('boss_job', dict(id=ident, url=url, source='BOSS', read_at=now(), detail_read_at=detail_read_at, **detail_provenance, **fields, **salary_evidence), db))
        if fields.get('jd'):
            if db is not None:
                db.execute("DELETE FROM objects WHERE kind='boss_job_removal' AND id=?", (ident,))
            else:
                with store.tx() as conn:
                    conn.execute("DELETE FROM objects WHERE kind='boss_job_removal' AND id=?", (ident,))
    return saved


class BossService:
    def __init__(self, store):
        self.store, self.process = store, None
        self.lock = threading.RLock()

    def state(self):
        try:
            state = self.store.get('boss_browser', 'main')
        except KeyError:
            state = empty_browser()
        try:
            age = (datetime.now(timezone.utc) - datetime.fromisoformat(state['updated_at'])).total_seconds()
        except (ValueError, KeyError):
            age = 999
        if age > 75 and state['status'] != 'closed':
            state = {**state, 'status': 'closed', 'busy': False, 'operation': '', 'message': '浏览器连接已断开，请重新打开'}
        return state

    def open(self):
        with self.lock:
            state = self.state()
            if self.process is not None and self.process.poll() is None and state['status'] == 'closed':
                raise ValueError('专用浏览器暂无响应，请关闭该窗口后重新打开')
            if state['status'] != 'closed' and not state.get('worker_exited') and (self.process is None or self.process.poll() is None):
                if state['busy']:
                    return state
                return self.command('login')
            # A previous dead worker's queue must never replay after a restart.
            for command in self.store.all('boss_command'):
                if command['status'] in ('queued', 'running'):
                    self.store.put('boss_command', {**command, 'status': 'cancelled'})
            session_id = uid()
            self.store.put('boss_browser', {**empty_browser(), 'status': 'opening', 'busy': True, 'operation': 'open', 'session_id': session_id})
            root = Path(__file__).resolve().parents[2]
            try:
                with (self.store.root / 'browser.log').open('a', encoding='utf-8') as log:
                    self.process = subprocess.Popen(
                        [sys.executable, '-m', 'backend.integrations.browser_session', str(self.store.root.resolve()), session_id],
                        cwd=root, stdout=log, stderr=log,
                        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            except OSError:
                self.store.put('boss_browser', {**empty_browser(), 'status': 'error', 'worker_exited': True, 'message': '无法启动专用浏览器，请运行 setup.ps1 检查安装'})
                raise ValueError('无法启动专用浏览器，请运行 setup.ps1 检查安装') from None
            return self.state()

    def command(self, operation, payload=None):
        if operation not in COMMANDS:
            raise ValueError('不支持的浏览器操作')
        with self.lock, self.store.tx() as db:
            state = self.state_unlocked(db)
            if state.get('worker_exited') or (self.process is not None and self.process.poll() is not None):
                raise ValueError('专用浏览器已退出，请重新打开')
            if state['status'] in ('closed', 'opening'):
                raise ValueError('请先打开专用浏览器')
            if state.get('busy'):
                raise ValueError('浏览器正在处理上一项操作')
            if state['status'] == 'challenge' and operation != 'refresh':
                raise ValueError('请先在浏览器中处理安全验证，再检查登录')
            command = dict(id=uid(), operation=operation, payload=payload or {}, status='queued', created_at=now(), session_id=state.get('session_id', ''))
            self.store.put('boss_command', command, db)
            self.store.put('boss_browser', {**state, 'busy': True, 'operation': operation, 'command_id': command['id'], 'message': ''}, db)
            return command

    def state_unlocked(self, db):
        try:
            state = self.store.get('boss_browser', 'main', db)
        except KeyError:
            state = empty_browser()
        age = (datetime.now(timezone.utc) - datetime.fromisoformat(state['updated_at'])).total_seconds()
        if age > 75:
            state.update(status='closed', busy=False)
        return state


def create_preview(store, body, analyzer):
    job = store.get('boss_job', body.job_id)
    if job.get('availability') == 'closed':
        raise ValueError('职位已关闭，不能准备投递')
    profile = store.get('profile', body.profile_id)
    if job.get('source') != 'BOSS' or not job.get('jd', '').strip():
        raise ValueError('请先读取真实岗位的完整 JD')
    ident, url = job_identity(job['url'])
    if ident != job['id'] or not job.get('company', '').strip():
        raise ValueError('岗位或公司信息不完整，请重新读取详情')
    if profile.get('source') != 'UPLOAD' or not profile.get('confirmed') or not profile.get('images'):
        raise ValueError('请选择已上传并确认的真实简历')
    images = []
    assets = (store.root / 'assets').resolve()
    for item in profile['images']:
        path = (assets / item['id']).resolve()
        if path.parent != assets or not path.is_file() or path.suffix.lower() not in ('.png', '.jpg', '.jpeg'):
            raise ValueError('简历图片缺失，请重新上传')
        images.append({**item, 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()})
    try:
        greeting = analyzer.greeting(profile, job, body.model_dump()).strip()
    except ValueError:
        raise
    except Exception:
        raise ValueError('DeepSeek 生成失败，请检查配置或稍后重试') from None
    if not greeting or len(greeting) > 2000:
        raise ValueError('招呼语需要为 1 至 2000 字')
    draft = dict(id=uid(), job_id=ident, job_title=job['title'], company=job['company'], job_url=url,
                 profile_id=profile['id'], profile_name=profile['name'], greeting=greeting, images=images,
                 status='pending_confirmation', created_at=now(), job_read_at=job.get('detail_read_at') or job['read_at'])
    draft['digest'] = hashlib.sha256(json.dumps(draft, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
    return store.put('boss_draft', draft)
