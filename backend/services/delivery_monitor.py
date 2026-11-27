"""Read-only conversation observations, independent of the sending ledger."""
import hashlib
from typing import Literal

from fastapi import APIRouter
from pydantic import BaseModel, ConfigDict, Field

from backend.persistence.storage import now

MONITOR_PATHS = {'/api/extension/monitor/targets', '/api/extension/monitor/report'}


def monitor_enabled(store):
    try:
        return store.get('boss_monitor_control', 'main').get('enabled') is True
    except KeyError:
        return False


class Observation(BaseModel):
    model_config = ConfigDict(extra='forbid')
    delivery_id: str = Field(min_length=1, max_length=100)
    company: str = Field(min_length=1, max_length=500)
    title: str = Field(min_length=1, max_length=300)
    read: bool = False
    reply: str = Field(default='', max_length=3000)
    message_id: str = Field(default='', max_length=200)


class Report(BaseModel):
    model_config = ConfigDict(extra='forbid')
    status: Literal['ok', 'login_required', 'unavailable']
    observations: list[Observation] = Field(default_factory=list, max_length=30)
    attempted_ids: list[str] = Field(default_factory=list, max_length=30)


def monitor_router(store, bridge):
    router = APIRouter()

    def authenticate(request):
        with store.tx() as db:
            bridge._check_availability_auth(request, db)

    from fastapi import Request

    @router.post('/api/extension/monitor/targets')
    def targets(request: Request):
        authenticate(request)
        # Older extensions must receive no targets before they open any site tab.
        if not monitor_enabled(store):
            return {'enabled': False, 'targets': []}
        records = {item['id']: item for item in store.all('boss_delivery_monitor')}
        deliveries = [item for item in store.all('boss_live_delivery') if item.get('status') == 'success']
        identities = {}
        for item in deliveries:
            identities.setdefault((item.get('company'), item.get('job_title')), set()).add(item.get('job_id', item['id']))
        deliveries = [item for item in deliveries if len(identities[(item.get('company'), item.get('job_title'))]) == 1]
        deliveries.sort(key=lambda item: records.get(item['id'], {}).get('attempted_at', ''))
        drafts = {item['id']: item for item in store.all('boss_draft')}
        return {'targets': [{'delivery_id': item['id'], 'company': item.get('company', ''),
                             'title': item.get('job_title', ''), 'greeting': drafts.get(item.get('draft_id'), {}).get('greeting', '')}
                            for item in deliveries[:30]]}

    @router.post('/api/extension/monitor/report')
    def report(request: Request, body: Report):
        authenticate(request)
        if not monitor_enabled(store):
            return {'message': '监控已关闭'}
        stamp = now()
        with store.tx() as db:
            for ident in set(body.attempted_ids):
                delivery = store.get('boss_live_delivery', ident, db)
                if delivery.get('status') != 'success':
                    continue
                try:
                    row = store.get('boss_delivery_monitor', ident, db)
                except KeyError:
                    row = {'id': ident, 'read': False, 'reply': '', 'seen': True}
                row['attempted_at'] = stamp
                store.put('boss_delivery_monitor', row, db)
            for observation in body.observations:
                delivery = store.get('boss_live_delivery', observation.delivery_id, db)
                # An observation can never complete a send or attach to another company/job.
                if delivery.get('status') != 'success' or observation.company != delivery.get('company') or observation.title != delivery.get('job_title'):
                    continue
                try:
                    row = store.get('boss_delivery_monitor', delivery['id'], db)
                except KeyError:
                    row = {'id': delivery['id'], 'read': False, 'reply': '', 'seen': True}
                row.update(checked_at=stamp, read=row['read'] or observation.read)
                if observation.reply:
                    fingerprint = hashlib.sha256((observation.message_id + observation.reply).encode()).hexdigest()
                    known = row.get('fingerprints', [row['fingerprint']] if row.get('fingerprint') else [])
                    if fingerprint not in known:
                        row.update(reply=observation.reply, fingerprint=fingerprint, reply_at=stamp, seen=False,
                                   event='疑似面试' if any(word in observation.reply for word in ('面试', '约面', '笔试')) else '收到回复')
                        row['fingerprints'] = (known + [fingerprint])[-100:]
                store.put('boss_delivery_monitor', row, db)
            store.put('boss_monitor_status', {'id': 'main', 'checked_at': stamp, 'status': body.status}, db)
        return {'message': '监控状态已同步'}

    @router.post('/api/boss/monitor/disable')
    def disable():
        store.put('boss_monitor_control', {'id': 'main', 'enabled': False, 'disabled_at': now()})
        return {'enabled': False}

    @router.post('/api/boss/monitor/{ident}/seen')
    def seen(ident: str):
        with store.tx() as db:
            row = store.get('boss_delivery_monitor', ident, db)
            row['seen'] = True
            store.put('boss_delivery_monitor', row, db)
        return row

    return router
