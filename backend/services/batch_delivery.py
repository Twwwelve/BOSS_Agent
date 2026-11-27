"""Durable, explicitly approved batches; one live delivery is leased at a time."""
import hashlib
import hmac
import json
import secrets
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from backend.agent.preparation import application_draft, application_profile, validate_screening
from backend.domain.models import JobPreferences
from backend.persistence.storage import now, uid
from backend.services.live_delivery import Approval, conflict, hashed
from backend.integrations.notifications import toast

BATCH_PATHS = {'/api/extension/batch/' + name for name in ('claim', 'next', 'report')}
PROFILE_FIELDS = ('id', 'name', 'source', 'confirmed', 'text', 'education', 'skills', 'preferences', 'images')
JOB_FIELDS = ('id', 'url', 'title', 'company', 'salary', 'location', 'jd', 'source')


class BatchInput(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    profile_id: str = Field(min_length=1, max_length=100)
    limit: int = Field(ge=1, le=50)


class BatchConfirmation(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    digest: str = Field(pattern=r'^[a-f0-9]{64}$')
    confirmed: bool


class BatchClaim(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    batch_id: str = Field(pattern=r'^[a-f0-9]{32}$')


class BatchLease(BatchClaim):
    lease_token: str = Field(min_length=20, max_length=100)
    job_id: str | None = Field(default=None, max_length=100)
    availability_check_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')
    error: str = Field(default='', max_length=500)
    delivery_id: str | None = Field(default=None, max_length=100)


class BatchDeliveryService:
    def __init__(self, store, live):
        self.store, self.live = store, live

    @staticmethod
    def rows(db, kind):
        return [json.loads(record[0]) for record in db.execute('SELECT body FROM objects WHERE kind=? ORDER BY rowid DESC', (kind,))]

    def public(self, row):
        value = {key: val for key, val in row.items() if key not in ('lease_hash', 'extension_id', 'profile_snapshot')}
        value['success_count'] = sum(item['status'] == 'success' for item in row['items'])
        value['skipped_count'] = sum(item['status'] == 'skipped' for item in row['items'])
        value['remaining_count'] = sum(item['status'] == 'queued' for item in row['items'])
        return value

    def save(self, row, db):
        try:
            previous = self.store.get('boss_delivery_batch', row['id'], db)
        except KeyError:
            previous = {}
        row['updated_at'] = now()
        self.store.put('boss_delivery_batch', row, db)
        if row['status'] in ('paused', 'completed') and previous.get('status') != row['status']:
            text = '批量投递完成' if row['status'] == 'completed' else '批量投递已暂停，请查看当前岗位'
            self.store.put('event', dict(id=f"batch-{row['id']}-{row['status']}", kind='batch_delivery',
                text=text, important=True, source='BOSS', created_at=now()), db)
            toast('batch_delivery')
        return self.public(row)

    def greeting(self, profile, db):
        if 'greeting' in profile:
            return profile['greeting'].strip()
        try:
            return self.store.get('boss_greeting_preset', 'main', db).get('text', '').strip()
        except KeyError:
            return ''

    def preview(self, body):
        with self.store.tx() as db:
            profile = application_profile(self.store, self.store.get('profile', body.profile_id, db))
            greeting = self.greeting(profile, db)
            if not greeting:
                conflict('请在求职资料中保存预设招呼语')
            for image in profile['images']:
                path = self.live.image_path(image)
                with path.open('rb') as stream:
                    if path.suffix.lower() != '.png' or stream.read(8) != b'\x89PNG\r\n\x1a\n':
                        conflict('请先在求职资料中保存简历，将发送文件统一为 PNG')
            conditions = {**JobPreferences.model_validate(profile.get('preferences') or {}).model_dump(), 'city': '', 'greeting_mode': 'manual'}
            prior = self.rows(db, 'boss_live_delivery')
            seen, items, excluded = set(), [], []
            preparations = sorted(self.rows(db, 'boss_preparation'), key=lambda item: item.get('created_at', ''), reverse=True)
            for screening in preparations:
                if screening['profile_id'] != profile['id'] or screening['job_id'] in seen:
                    continue
                if screening.get('screening_id') and screening['status'] != 'ready':
                    continue
                seen.add(screening['job_id'])
                if screening['status'] not in ('screened', 'ready') or screening.get('assessment', {}).get('grade') not in ('高度匹配', '可以尝试'):
                    continue
                try:
                    job = self.store.get('boss_job', screening['job_id'], db)
                    if job.get('availability') == 'closed':
                        raise ValueError('职位已关闭')
                    if any(record['job_id'] == job['id'] and (record['status'] not in ('cancelled', 'expired')
                           or record.get('open_authorized_at') or any(a.get('attempts', 0) for a in record.get('actions', []))) for record in prior):
                        raise ValueError('该岗位已有投递记录')
                    validate_screening({**screening, 'status': 'screened'}, job, profile, conditions)
                except (ValueError, KeyError) as error:
                    excluded.append({'job_id': screening['job_id'], 'reason': str(error)[:200]})
                    continue
                if len(items) >= body.limit:
                    continue
                draft = application_draft(job, profile, greeting, screening, conditions)
                self.store.put('boss_draft', draft, db)
                items.append(dict(job_id=job['id'], job_url=job['url'], job_title=job['title'], company=job['company'],
                                  screening_id=screening['id'], draft_id=draft['id'], digest=draft['digest'], status='queued', delivery_id=None, error=''))
            row = dict(id=uid(), status='preview', profile_id=profile['id'], profile_name=profile['name'], profile_snapshot=profile,
                       greeting=greeting, images=profile['images'], limit=body.limit, items=items, excluded=excluded[:100], excluded_count=len(excluded),
                       created_at=now(), updated_at=now(), error='', current_delivery_id=None, pause_requested=False,
                       expires_at=(datetime.now(timezone.utc) + timedelta(minutes=15)).isoformat())
            material = json.dumps([row['id'], profile, greeting, items, body.limit], ensure_ascii=False, sort_keys=True)
            row['digest'] = hashlib.sha256(material.encode()).hexdigest()
            # Polling and changed limits create previews, never an unbounded preview history.
            for old in self.rows(db, 'boss_delivery_batch')[19:]:
                if old['status'] == 'preview':
                    used = {record.get('draft_id') for record in prior}
                    for item in old['items']:
                        if item['draft_id'] not in used:
                            db.execute("DELETE FROM objects WHERE kind='boss_draft' AND id=?", (item['draft_id'],))
                    db.execute("DELETE FROM objects WHERE kind='boss_delivery_batch' AND id=?", (old['id'],))
            return self.save(row, db)

    def check_confirmation(self, row, body):
        if body.confirmed is not True or not hmac.compare_digest(row['digest'], body.digest):
            conflict('批量投递材料已变化，请重新预览并确认')

    def start(self, ident, body):
        with self.store.tx() as db:
            row = self.store.get('boss_delivery_batch', ident, db)
            self.check_confirmation(row, body)
            if row['status'] in ('running', 'completed'):
                return self.public(row)
            if row['status'] != 'preview' or datetime.fromisoformat(row['expires_at']) <= datetime.now(timezone.utc):
                conflict('批量预览已过期，请重新预览')
            if not row['items']:
                conflict('没有可投递岗位，请先完成二筛')
            current = application_profile(self.store, self.store.get('profile', row['profile_id'], db))
            if any(current.get(key) != row['profile_snapshot'].get(key) for key in PROFILE_FIELDS) or self.greeting(current, db) != row['greeting']:
                conflict('简历、招呼语或求职条件已变化，请重新预览')
            self.ensure_idle(row['id'], db)
            row.update(status='running', started_at=now(), error='')
            return self.save(row, db)

    def ensure_idle(self, ident, db, exclude_delivery=None):
        self.live.expire_stale(db)
        if any(other['id'] != ident and other['status'] == 'running' for other in self.rows(db, 'boss_delivery_batch')):
            conflict('已有批量投递正在执行')
        if any(item['id'] != exclude_delivery and item['status'] in ('approved', 'claimed', 'sending') for item in self.rows(db, 'boss_live_delivery')):
            conflict('请先处理已有的单岗投递')

    def sync(self, row, db):
        current = row.get('current_delivery_id')
        if current:
            delivery = self.store.get('boss_live_delivery', current, db)
            item = next(item for item in row['items'] if item['delivery_id'] == current)
            if delivery['status'] == 'success':
                item.update(status='success', error='')
                row['current_delivery_id'] = None
            elif delivery['status'] in ('paused', 'unknown', 'expired', 'cancelled'):
                item.update(status=delivery['status'], error=delivery.get('error', ''))
                row.update(status='paused', error=delivery.get('error') or '当前岗位需要处理')
            elif delivery['status'] == 'approved':
                item.update(status='paused' if row['status'] == 'paused' else 'active', error=row.get('error', ''))
        if row['status'] == 'running' and not row.get('current_delivery_id'):
            if row.get('cancel_requested'):
                for item in row['items']:
                    if item['status'] == 'queued':
                        item.update(status='skipped', error='用户停止任务')
                row['status'] = 'cancelled'
            elif not any(item['status'] == 'queued' for item in row['items']):
                row.update(status='completed', completed_at=now(), error='')
            elif row.get('pause_requested'):
                row.update(status='paused', error='已暂停')
        if row['status'] == 'running' and row.get('lease_expires_at') and datetime.fromisoformat(row['lease_expires_at']) <= datetime.now(timezone.utc):
            row.update(status='paused', error='批量执行连接中断，请检查当前岗位后继续')
        if row['status'] == 'paused' and row.get('cancel_requested'):
            for item in row['items']:
                if item['status'] == 'queued':
                    item.update(status='skipped', error='用户停止任务')
            row['status'] = 'cancelled'

    def all(self):
        with self.store.tx() as db:
            self.live.expire_stale(db)
            rows = self.rows(db, 'boss_delivery_batch')
            for row in rows:
                if row['status'] in ('running', 'paused'):
                    previous = json.dumps(row, sort_keys=True)
                    self.sync(row, db)
                    if json.dumps(row, sort_keys=True) != previous:
                        self.save(row, db)
            return [self.public(row) for row in rows if row['status'] != 'preview'][:30]

    def control(self, ident, action, body=None):
        with self.store.tx() as db:
            row = self.store.get('boss_delivery_batch', ident, db)
            self.live.expire_stale(db)
            self.sync(row, db)
            if action == 'resume':
                self.check_confirmation(row, body)
                if row['status'] != 'paused':
                    conflict('当前批次不处于暂停状态')
                if row.get('current_delivery_id'):
                    delivery = self.store.get('boss_live_delivery', row['current_delivery_id'], db)
                    if delivery['status'] not in ('approved', 'expired') or delivery.get('open_authorized_at') or any(a['status'] != 'PENDING' or a['attempts'] for a in delivery['actions']):
                        conflict('请先在单岗投递记录中处理当前岗位及回执，再继续批次')
                    self.ensure_idle(row['id'], db, exclude_delivery=delivery['id'])
                    delivery.update(status='approved', error='', expires_at=(datetime.now(timezone.utc) + timedelta(minutes=15)).isoformat())
                    self.store.put('boss_live_delivery', delivery, db)
                else:
                    self.ensure_idle(row['id'], db)
                row.update(status='running', pause_requested=False, cancel_requested=False, error='')
                for key in ('lease_hash', 'lease_expires_at', 'extension_id'):
                    row.pop(key, None)
            elif action in ('pause', 'cancel'):
                if row['status'] not in ('running', 'paused'):
                    return self.public(row)
                row['pause_requested'] = True
                if action == 'cancel':
                    row['cancel_requested'] = True
                active = self.store.get('boss_live_delivery', row['current_delivery_id'], db) if row.get('current_delivery_id') else None
                if not active or active['status'] not in ('claimed', 'sending'):
                    if action == 'cancel':
                        if active and active['status'] == 'approved' and not active.get('open_authorized_at'):
                            active.update(status='cancelled', error='用户停止批次', updated_at=now())
                            self.store.put('boss_live_delivery', active, db)
                        for item in row['items']:
                            if item['status'] in ('queued', 'active') or active and active['status'] == 'cancelled' and item['delivery_id'] == active['id']:
                                item.update(status='skipped', error='用户停止任务')
                        row['status'] = 'cancelled'
                    else:
                        row.update(status='paused', error='已暂停')
            return self.save(row, db)

    def claim(self, request, body):
        with self.store.tx() as db:
            extension_id = self.live.authenticate(request, db)
            row = self.store.get('boss_delivery_batch', body.batch_id, db)
            self.sync(row, db)
            if row['status'] != 'running' or row.get('lease_hash'):
                conflict('批次未启动、已暂停或已被执行器领取')
            token = secrets.token_urlsafe(32)
            row.update(lease_hash=hashed(token), extension_id=extension_id,
                       lease_expires_at=(datetime.now(timezone.utc) + timedelta(minutes=3)).isoformat())
            return {'batch': self.save(row, db), 'lease_token': token}

    def leased(self, request, body, db):
        extension_id = self.live.authenticate(request, db)
        row = self.store.get('boss_delivery_batch', body.batch_id, db)
        if row.get('extension_id') != extension_id or not hmac.compare_digest(row.get('lease_hash', ''), hashed(body.lease_token)):
            raise HTTPException(403, '批量执行凭据不匹配')
        if datetime.fromisoformat(row['lease_expires_at']) <= datetime.now(timezone.utc):
            conflict('批量执行连接已过期，请检查进度后继续')
        row['lease_expires_at'] = (datetime.now(timezone.utc) + timedelta(minutes=3)).isoformat()
        return row

    def next(self, request, body):
        with self.store.tx() as db:
            row = self.leased(request, body, db)
            self.live.expire_stale(db)
            self.sync(row, db)
            if row['status'] != 'running':
                return {'batch': self.save(row, db)}
            if row.get('current_delivery_id'):
                delivery = self.store.get('boss_live_delivery', row['current_delivery_id'], db)
                return {'batch': self.save(row, db), **({'delivery': self.live.public(delivery)} if delivery['status'] == 'approved' else {'wait': True})}
            for item in row['items']:
                if item['status'] != 'queued':
                    continue
                try:
                    job = self.store.get('boss_job', item['job_id'], db)
                except KeyError:
                    item.update(status='skipped', error='岗位已从岗位库移除')
                    continue
                draft = self.live.checked_draft(item['draft_id'], item['digest'], db)
                if job.get('availability') == 'closed' or any(job.get(key) != draft['job_snapshot'].get(key) for key in JOB_FIELDS):
                    item.update(status='skipped', error='职位已关闭或 JD 已变化，请重新二筛')
                    continue
                if body.job_id != item['job_id'] or not body.availability_check_id:
                    return {'batch': self.save(row, db), 'check_job_id': item['job_id']}
                if job.get('availability_check_id') != body.availability_check_id or job.get('availability') != 'open':
                    row.update(status='paused', error='未能确认当前岗位仍可沟通，请检查后继续')
                    return {'batch': self.save(row, db)}
                # Recheck historical sends at execution time, not only at preview.
                if any(record['job_id'] == item['job_id'] and (record['status'] not in ('cancelled', 'expired') or record.get('open_authorized_at')) for record in self.rows(db, 'boss_live_delivery')):
                    item.update(status='skipped', error='已有投递记录，已跳过')
                    continue
                approval = Approval(draft_id=draft['id'], digest=draft['digest'], confirmed=True)
                delivery = self.live._approve_draft(draft, approval, db, batch_id=row['id'])
                raw = self.store.get('boss_live_delivery', delivery['id'], db)
                raw['batch_id'] = row['id']
                self.store.put('boss_live_delivery', raw, db)
                item.update(status='active', delivery_id=delivery['id'])
                row['current_delivery_id'] = delivery['id']
                return {'batch': self.save(row, db), 'delivery': self.live.public(raw)}
            self.sync(row, db)
            return {'batch': self.save(row, db)}

    def report(self, request, body):
        with self.store.tx() as db:
            row = self.leased(request, body, db)
            if row['status'] in ('completed', 'cancelled') or body.delivery_id and body.delivery_id != row.get('current_delivery_id'):
                return {'batch': self.save(row, db)}
            if row.get('current_delivery_id'):
                delivery = self.store.get('boss_live_delivery', row['current_delivery_id'], db)
                item = next(item for item in row['items'] if item['delivery_id'] == delivery['id'])
                try:
                    job = self.store.get('boss_job', item['job_id'], db)
                except KeyError:
                    job = {'availability': 'closed'}
                if job.get('availability') == 'closed' and delivery['status'] == 'approved' and not delivery.get('open_authorized_at'):
                    delivery.update(status='cancelled', error='职位已关闭', updated_at=now())
                    self.store.put('boss_live_delivery', delivery, db)
                    item.update(status='skipped', error='职位已关闭')
                    row['current_delivery_id'] = None
                elif body.error and delivery['status'] in ('claimed', 'sending'):
                    for action in delivery['actions']:
                        if action['status'] == 'IN_FLIGHT':
                            action.update(status='UNKNOWN', error='扩展执行中断，请核验', interrupted=True)
                    delivery.update(status='unknown' if any(a['status'] == 'UNKNOWN' for a in delivery['actions']) else 'paused', error=body.error, updated_at=now())
                    self.store.put('boss_live_delivery', delivery, db)
                if delivery['status'] != 'success' and row.get('current_delivery_id'):
                    row.update(status='paused', error=delivery.get('error') or body.error or '当前岗位未获得完整送达回执')
                self.sync(row, db)
            elif body.error:
                row.update(status='paused', error=body.error)
            return {'batch': self.save(row, db)}

    def recover(self):
        with self.store.tx() as db:
            for row in self.rows(db, 'boss_delivery_batch'):
                if row['status'] == 'running':
                    self.sync(row, db)
                    if row['status'] != 'completed':
                        row.update(status='paused', error='本地服务已重启，请检查当前岗位后继续')
                    self.save(row, db)


def batch_router(service):
    router = APIRouter()

    @router.post('/api/boss/batch-deliveries/preview')
    def preview(body: BatchInput):
        return service.preview(body)

    @router.post('/api/boss/batch-deliveries/{ident}/start')
    def start(ident: str, body: BatchConfirmation):
        return service.start(ident, body)

    @router.post('/api/boss/batch-deliveries/{ident}/pause')
    def pause(ident: str):
        return service.control(ident, 'pause')

    @router.post('/api/boss/batch-deliveries/{ident}/cancel')
    def cancel(ident: str):
        return service.control(ident, 'cancel')

    @router.post('/api/boss/batch-deliveries/{ident}/resume')
    def resume(ident: str, body: BatchConfirmation):
        return service.control(ident, 'resume', body)

    @router.post('/api/extension/batch/claim')
    def claim(request: Request, body: BatchClaim):
        return service.claim(request, body)

    @router.post('/api/extension/batch/next')
    def next_item(request: Request, body: BatchLease):
        return service.next(request, body)

    @router.post('/api/extension/batch/report')
    def report(request: Request, body: BatchLease):
        return service.report(request, body)

    return router
