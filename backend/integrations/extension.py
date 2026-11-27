"""Paired, read-only extension bridge. No browser controls or send commands."""
import hashlib
import hmac
import json
import re
import secrets
from datetime import datetime, timedelta, timezone
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from backend.services.boss import boss_url, job_identity, save_jobs
from backend.persistence.storage import now
from backend.services.salary import SalaryFont, save_fonts, normalize_salary

BRIDGE_PATHS = {'/api/extension/pair', '/api/extension/capture', '/api/extension/diagnostic',
                '/api/extension/availability', '/api/extension/availability/targets'}


def extension_origin(value):
    return bool(re.fullmatch(r'chrome-extension://[a-p]{32}', value or ''))


class JobRow(BaseModel):
    model_config = ConfigDict(extra='forbid', str_strip_whitespace=True)
    url: str = Field(max_length=2000)
    title: str = Field(min_length=1, max_length=300)
    company: str = Field(default='', max_length=500)
    salary: str = Field(default='', max_length=500)
    salary_font: str = Field(default='', pattern=r'^([a-f0-9]{64})?$')
    location: str = Field(default='', max_length=500)
    jd: str = Field(default='', max_length=30000)


class AvailabilityTargets(BaseModel):
    job_ids: list[str] = Field(min_length=1, max_length=1000)


class AvailabilityObservation(BaseModel):
    url: str = Field(max_length=2000)
    status: Literal['open', 'closed', 'unknown']
    check_id: str = Field(pattern=r'^[a-f0-9]{32}$')


class Capture(BaseModel):
    model_config = ConfigDict(extra='forbid')
    version: Literal[1]
    capture_id: str = Field(pattern=r'^[a-f0-9]{32}$')
    page_url: str = Field(max_length=2000)
    page_kind: Literal['list', 'detail']
    detail_url: str = Field(default='', max_length=2000)
    reader_version: str = Field(default='0.2.0', pattern=r'^\d{1,3}\.\d{1,3}\.\d{1,3}$')
    jobs: list[JobRow] = Field(min_length=1, max_length=60)
    salary_fonts: list[SalaryFont] = Field(default_factory=list, max_length=2)
    scan_id: str = Field(default='', pattern=r'^([a-f0-9]{32})?$')
    scan_target: int = Field(default=0, ge=0, le=200)


class DiagnosticNode(BaseModel):
    model_config = ConfigDict(extra='forbid')
    tag: str = Field(max_length=30, pattern=r'^[A-Za-z][A-Za-z0-9:-]{0,29}$')
    class_name: str = Field(default='', max_length=300)
    text: str = Field(default='', max_length=160)
    link: str = Field(default='', max_length=2000)
    job_id: str = Field(default='', pattern=r'^[A-Za-z0-9_-]{0,100}$')
    jd_length: int = Field(default=0, ge=0, le=1_000_000)


class ReadDiagnostic(BaseModel):
    model_config = ConfigDict(extra='forbid')
    reader_version: str = Field(pattern=r'^\d{1,3}\.\d{1,3}\.\d{1,3}$')
    page_url: str = Field(max_length=2000)
    mode: Literal['detail', 'scan-detail', 'select']
    expected_url: str = Field(default='', max_length=2000)
    reason_code: Literal['missing_panel', 'missing_identity', 'ambiguous_identity', 'loading',
                         'collapsed', 'switching', 'card_ambiguous', 'timeout']
    message: str = Field(min_length=1, max_length=300)
    panel_count: int = Field(ge=0, le=50)
    nodes: list[DiagnosticNode] = Field(default_factory=list, max_length=40)


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


class ExtensionBridge:
    def __init__(self, store):
        self.store = store

    def auth(self, db=None):
        try:
            return self.store.get('extension_auth', 'main', db)
        except KeyError:
            return {'id': 'main'}

    def _check_availability_auth(self, request, db):
        ident, supplied = self.credential(request)
        auth = self.auth(db)
        if ident != auth.get('extension_id') or not hmac.compare_digest(auth.get('token_hash', ''), supplied):
            raise HTTPException(401, '连接已失效，请重新配对扩展')

    def availability_targets(self, request, body):
        with self.store.tx() as db:
            self._check_availability_auth(request, db)
            return {'jobs': [{'id': ident, 'url': job_identity(self.store.get('boss_job', ident, db)['url'])[1]}
                             for ident in dict.fromkeys(body.job_ids)]}

    def observe_availability(self, request, body):
        with self.store.tx() as db:
            self._check_availability_auth(request, db)
            ident, url = job_identity(body.url)
            job = self.store.get('boss_job', ident, db)
            if job['url'] != url:
                raise ValueError('岗位状态与原岗位链接不符')
            status = 'closed' if body.status == 'unknown' and job.get('availability') == 'closed' else body.status
            job.update(availability=status, availability_checked_at=now(), availability_check_id=body.check_id)
            self.store.put('boss_job', job, db)
            if status == 'closed':
                rows = db.execute("SELECT body FROM objects WHERE kind='boss_live_delivery' AND json_extract(body, '$.job_id')=? AND json_extract(body, '$.status')='approved'", (ident,)).fetchall()
                for raw, in rows:
                    delivery = json.loads(raw)
                    previously_started = delivery.get('open_authorized_at') or any(action['attempts'] for action in delivery['actions'])
                    delivery.update(status='paused' if previously_started else 'cancelled', error='BOSS 显示职位已关闭', updated_at=now())
                    self.store.put('boss_live_delivery', delivery, db)
        return {'id': ident, 'status': status}

    def status(self):
        auth = self.auth()
        try:
            last = self.store.get('extension_status', 'main')
        except KeyError:
            last = {}
        try:
            problem = self.store.get('extension_diagnostic', 'main')
            problem = None if problem.get('resolved') else {key: problem[key] for key in ('message', 'reason_code', 'reader_version', 'read_at')}
        except KeyError:
            problem = None
        return {'paired': bool(auth.get('token_hash')), 'availability_check': True, 'extension_id': auth.get('extension_id', ''), 'last_capture_at': last.get('last_capture_at'),
                'last_count': last.get('last_count', 0), 'last_jd_count': last.get('last_jd_count', 0), 'page_kind': last.get('page_kind'),
                'reader_version': last.get('reader_version', ''), 'last_incomplete': last.get('incomplete', 0), 'read_problem': problem}

    def diagnose(self, request, body):
        ident, supplied = self.credential(request)
        with self.store.tx() as db:
            auth = self.auth(db)
            if ident != auth.get('extension_id') or not hmac.compare_digest(auth.get('token_hash', ''), supplied):
                raise HTTPException(401, '连接已失效，请重新配对扩展')
            item = body.model_dump()
            item['page_url'] = boss_url(item['page_url'])
            if urlsplit(item['page_url']).path not in ('/web/geek/jobs', '/web/geek/job', '/web/geek/job-recommend'):
                job_identity(item['page_url'])
            if item['expected_url']:
                item['expected_url'] = job_identity(item['expected_url'])[1]
            for node in item['nodes']:
                if node['link']:
                    node['link'] = job_identity(node['link'])[1]
            # Keep one bounded diagnostic; this is never job evidence or a send command.
            self.store.put('extension_diagnostic', dict(id='main', read_at=now(), resolved=False, **item), db)
        return {'status': 'recorded'}

    def credential(self, request):
        ident = request.headers.get('x-boss-extension', '')
        origin = request.headers.get('origin')
        if not re.fullmatch(r'[a-p]{32}', ident) or (origin and origin != 'chrome-extension://' + ident):
            raise HTTPException(403, '扩展来源不匹配')
        auth = request.headers.get('authorization', '')
        if not auth.startswith('Bearer ') or not 1 <= len(auth[7:]) <= 200:
            raise HTTPException(401, '请重新配对扩展')
        return ident, digest(auth[7:])

    def setup(self):
        code = secrets.token_urlsafe(32)
        expires = (datetime.now(timezone.utc) + timedelta(minutes=10)).isoformat()
        # Generating a new code revokes the old extension immediately.
        self.store.put('extension_auth', {'id': 'main', 'pairing_hash': digest(code), 'expires_at': expires})
        return {'pairing_code': code, 'expires_at': expires}

    def pair(self, request):
        ident, supplied = self.credential(request)
        with self.store.tx() as db:
            auth = self.auth(db)
            if (not hmac.compare_digest(auth.get('pairing_hash', ''), supplied)
                    or datetime.fromisoformat(auth['expires_at']) <= datetime.now(timezone.utc)):
                raise HTTPException(401, '配对码无效或已过期，请在工作台重新生成')
            token = secrets.token_urlsafe(32)
            self.store.put('extension_auth', {'id': 'main', 'extension_id': ident,
                           'token_hash': digest(token), 'paired_at': now()}, db)
        return {'token': token}

    def _scan(self, body, ident, page_url, detail_url, seen, db):
        if not body.scan_id:
            return None
        try:
            scan = self.store.get('extension_scan', body.scan_id, db)
        except KeyError:
            if body.page_kind == 'detail':
                raise ValueError('请先回传同次读取的岗位列表') from None
            return {'id': body.scan_id, 'target': body.scan_target, 'extension_id': ident,
                    'page_url': page_url, 'job_ids': [], 'jd_job_ids': []}
        if scan.get('extension_id') != ident:
            raise ValueError('同次读取的扩展身份不一致，请重新读取岗位列表')
        if scan['target'] != body.scan_target:
            raise ValueError('同次读取的目标数量不一致')
        if page_url != scan['page_url'] and page_url != detail_url:
            raise ValueError('同次读取的页面不一致')
        if body.page_kind == 'detail' and not seen.issubset(scan['job_ids']):
            raise ValueError('详情岗位未在同次读取的岗位列表中')
        return scan

    def ingest(self, request, body):
        ident, supplied = self.credential(request)
        with self.store.tx() as db:
            auth = self.auth(db)
            if ident != auth.get('extension_id') or not hmac.compare_digest(auth.get('token_hash', ''), supplied):
                raise HTTPException(401, '连接已失效，请重新配对扩展')
            page_url = boss_url(body.page_url)
            rows = [row.model_dump() for row in body.jobs]
            seen = set()
            for row in rows:
                job_id, row['url'] = job_identity(row['url'])
                if job_id in seen:
                    raise ValueError('同批次包含重复岗位')
                seen.add(job_id)
                if body.page_kind == 'list' and row['jd']:
                    raise ValueError('请从岗位详情页读取 JD')
            detail_url = None
            if body.page_kind == 'detail':
                detail_url = job_identity(body.detail_url)[1] if body.detail_url else page_url
                if len(rows) != 1 or rows[0]['url'] != detail_url or not rows[0]['jd']:
                    raise ValueError('详情页链接与岗位不一致，或 JD 为空')
                if page_url != detail_url:
                    if urlsplit(page_url).path not in ('/web/geek/jobs', '/web/geek/job', '/web/geek/job-recommend') or not body.detail_url:
                        raise ValueError('仅允许从岗位列表的明确详情链接读取内嵌 JD')
            if bool(body.scan_id) != bool(body.scan_target):
                raise ValueError('列表读取任务编号或目标数量不合法')
            scan = self._scan(body, ident, page_url, detail_url, seen, db)
            # Fingerprint the submitted evidence, independent of later font calibration.
            fingerprint = digest(json.dumps({'page_url': page_url, 'page_kind': body.page_kind, 'jobs': rows,
                'fonts': [font.model_dump() for font in body.salary_fonts], 'scan_id': body.scan_id, 'scan_target': body.scan_target}, sort_keys=True, ensure_ascii=False))
            try:
                previous = self.store.get('extension_capture', body.capture_id, db)
            except KeyError:
                previous = None
            if previous:
                if previous['digest'] != fingerprint:
                    raise HTTPException(409, '同一读取编号的数据不一致，请重新读取页面')
                return {'count': previous['count'], 'duplicate': True, 'incomplete': previous.get('incomplete', 0),
                        'scan_count': len(scan['job_ids']) if scan else previous.get('scan_count', previous['count']),
                        'scan_jd_count': len(scan['jd_job_ids']) if scan else int(body.page_kind == 'detail')}
            scan_count = len(rows)
            scan_jd_count = int(body.page_kind == 'detail')
            if scan:
                key = 'jd_job_ids' if body.page_kind == 'detail' else 'job_ids'
                scan[key] = sorted(set(scan[key]) | seen)
                scan_count = len(scan['job_ids'])
                if scan_count > body.scan_target:
                    raise ValueError('读取结果超过设置数量')
                scan_jd_count = len(scan['jd_job_ids'])
                self.store.put('extension_scan', scan, db)
            save_fonts(self.store, body.salary_fonts, db)
            rows = [normalize_salary(self.store, row, db) for row in rows]
            incomplete = sum(not all(row[key] for key in ('company', 'salary', 'location')) for row in rows)
            saved = save_jobs(self.store, rows, db)
            stamp = now()
            for job in saved:
                job.update(capture_method='edge_extension', source_url=page_url, capture_id=body.capture_id, reader_version=body.reader_version)
                if body.page_kind == 'detail':
                    job.update(detail_source_url=page_url, detail_url=job['url'])
                self.store.put('boss_job', job, db)
            self.store.put('extension_capture', {'id': body.capture_id, 'digest': fingerprint, 'count': len(saved),
                'scan_count': scan_count, 'scan_jd_count': scan_jd_count, 'incomplete': incomplete, 'received_at': stamp}, db)
            self.store.put('extension_status', {'id': 'main', 'last_capture_at': stamp, 'last_count': scan_count,
                'last_jd_count': scan_jd_count, 'page_kind': body.page_kind, 'incomplete': incomplete, 'reader_version': body.reader_version}, db)
            if body.page_kind == 'detail':
                try:
                    problem = self.store.get('extension_diagnostic', 'main', db)
                except KeyError:
                    problem = None
                if problem:
                    self.store.put('extension_diagnostic', {**problem, 'resolved': True}, db)
        return {'count': len(saved), 'duplicate': False, 'incomplete': incomplete, 'scan_count': scan_count, 'scan_jd_count': scan_jd_count}


def extension_router(bridge):
    router = APIRouter(prefix='/api/extension')

    @router.post('/setup')
    def setup():
        return bridge.setup()

    @router.post('/revoke')
    def revoke():
        bridge.store.put('extension_auth', {'id': 'main'})
        return {'status': 'revoked'}

    @router.post('/pair')
    def pair(request: Request):
        return bridge.pair(request)

    @router.post('/capture')
    def capture(request: Request, body: Capture):
        return bridge.ingest(request, body)

    @router.post('/diagnostic')
    def diagnostic(request: Request, body: ReadDiagnostic):
        return bridge.diagnose(request, body)

    @router.post('/availability/targets')
    def availability_targets(request: Request, body: AvailabilityTargets):
        return bridge.availability_targets(request, body)

    @router.post('/availability')
    def availability(request: Request, body: AvailabilityObservation):
        return bridge.observe_availability(request, body)

    return router
