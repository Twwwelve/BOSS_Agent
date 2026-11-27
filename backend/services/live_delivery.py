"""One explicitly approved application; per-attempt receipts, never blind replay."""
import base64
import hashlib
import hmac
import json
import re
import secrets
from datetime import datetime, timedelta, timezone
from typing import Annotated, Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StringConstraints, field_validator

from backend.services.boss import boss_url, job_identity
from backend.domain.models import JobPreferences
from backend.agent.preparation import application_draft, application_profile, draft_digest, validate_screening
from backend.persistence.storage import now, uid

LIVE_PATHS = {'/api/extension/live/' + name for name in ('pending', 'claim', 'open', 'action', 'image', 'receipt', 'pause', 'probe', 'verification', 'preflight-error')}


def hashed(value):
    return hashlib.sha256(value.encode('utf-8')).hexdigest()


def conflict(message):
    raise HTTPException(409, message)


class StrictBody(BaseModel):
    model_config = ConfigDict(extra='forbid')


class Approval(StrictBody):
    draft_id: str = Field(min_length=1, max_length=100)
    digest: str = Field(pattern=r'^[a-f0-9]{64}$')
    confirmed: Literal[True]
    platform_greeting_disabled: StrictBool | None = None
    existing_chat_only: StrictBool = False


class ScreenedApproval(StrictBody):
    model_config = ConfigDict(extra='forbid', strict=True, str_strip_whitespace=True)
    screening_id: str = Field(min_length=1, max_length=100)
    job_id: str = Field(min_length=1, max_length=100)
    profile_id: str = Field(min_length=1, max_length=100)
    greeting: str = Field(min_length=1, max_length=2000)
    image_ids: list[Annotated[str, StringConstraints(min_length=1, max_length=200)]] = Field(min_length=1, max_length=8)
    confirmed: Literal[True]


class Claim(StrictBody):
    delivery_id: str = Field(min_length=1, max_length=100)
    job_url: str = Field(max_length=2000)
    existing_chat_verified: StrictBool = False


class PreflightError(StrictBody):
    delivery_id: str = Field(min_length=1, max_length=100)
    job_url: str = Field(max_length=2000)
    error: str = Field(min_length=1, max_length=500)


class ResumeApproval(StrictBody):
    model_config = ConfigDict(extra='forbid', strict=True)
    draft_id: str = Field(min_length=1, max_length=100)
    digest: str = Field(pattern=r'^[a-f0-9]{64}$')
    confirmed: Literal[True]
    existing_chat_only: Literal[True]
    greeting_delivered: StrictBool = False

    @field_validator('confirmed', 'existing_chat_only', mode='before')
    @classmethod
    def explicit_confirmation(cls, value):
        if value is not True:
            raise ValueError('必须明确确认本次原聊天投递')
        return value


class Lease(StrictBody):
    delivery_id: str = Field(min_length=1, max_length=100)
    lease_token: str = Field(min_length=20, max_length=100)


class ImageReview(StrictBody):
    action_id: str = Field(min_length=1, max_length=150)
    draft_id: str = Field(min_length=1, max_length=100)
    digest: str = Field(pattern=r'^[a-f0-9]{64}$')
    delivered_in_chat: StrictBool


class Action(Lease):
    action_id: str = Field(min_length=1, max_length=150)
    job_url: str = Field(max_length=2000)


class OpenChat(Lease):
    job_url: str = Field(max_length=2000)


class ImageRequest(Lease):
    action_id: str = Field(min_length=1, max_length=150)


class Proof(StrictBody):
    message_id: str = Field(min_length=1, max_length=128)
    before_ids: list[str] = Field(max_length=200)
    content_sha256: str = Field(pattern=r'^[a-f0-9]{64}$')
    ack: Literal['sent', 'read', 'unread']
    image_binding: Literal['source_bytes', 'upload_dom'] | None = None
    text_binding: Literal['fresh_dom'] | None = None
    image_sha256: str = Field(default='', pattern=r'^([a-f0-9]{64})?$')


class Receipt(Action):
    attempt_token: str = Field(min_length=20, max_length=100)
    outcome: Literal['confirmed', 'failed', 'unknown']
    proof: Proof | None = None
    error: str = Field(default='', max_length=500)


class Pause(Lease):
    error: str = Field(default='页面状态待核验', max_length=500)


class ProbeNode(StrictBody):
    model_config = ConfigDict(extra='forbid', strict=True)
    kind: Literal['container', 'editor', 'file', 'control', 'job_link', 'status']
    tag: str = Field(default='', max_length=30, pattern=r'^(?:[A-Za-z][A-Za-z0-9:-]*)?$')
    class_name: str = Field(default='', max_length=300)
    parent_classes: list[Annotated[str, StringConstraints(max_length=300)]] = Field(default_factory=list, max_length=4)
    label: Literal['', '查看职位', '查看岗位', '发送', '立即沟通', '继续沟通', '送达', '已送达', '已读', '未读', '发送成功', '发送中', '上传中', '发送失败'] = ''
    input_type: str = Field(default='', max_length=30, pattern=r'^[a-zA-Z-]*$')
    accept: str = Field(default='', max_length=120)
    editable: bool = False
    job_url: str = Field(default='', max_length=2000)

    @field_validator('accept')
    @classmethod
    def validate_accept(cls, value):
        item = r'(?:[A-Za-z0-9!#$&^_.+-]+/(?:[A-Za-z0-9!#$&^_.+-]+|\*)|\.[A-Za-z0-9]+)'
        if value and any(not re.fullmatch(item, part.strip()) for part in value.split(',')):
            raise ValueError('仅允许 MIME 类型或文件扩展名列表')
        return value

    @field_validator('job_url')
    @classmethod
    def canonical_job_url(cls, value):
        if value and urlsplit(value).username is not None:
            raise ValueError('岗位链接不能包含用户凭据')
        return job_identity(value)[1] if value else ''


class ProbeDiagnostics(StrictBody):
    model_config = ConfigDict(extra='forbid', strict=True)
    version: Literal[1] = 1
    nodes: list[ProbeNode] = Field(default_factory=list, max_length=60)


class ProbeControls(StrictBody):
    """Observed DOM structure, never a substitute for verified job identity."""
    model_config = ConfigDict(extra='forbid', strict=True)
    chat_found: bool = False
    job_card_found: bool = False
    editor_found: bool = False
    image_input_found: bool = False
    send_button_found: bool = False
    view_job_available: bool = False


class Probe(StrictBody):
    page_url: str = Field(max_length=2000)
    job_url: str = Field(default='', max_length=2000)
    can_open: bool
    can_text: bool
    can_image: bool
    can_ack: bool
    notes: list[str] = Field(default_factory=list, max_length=10)
    reader_version: str = Field(default='0.5.0', max_length=20)
    diagnostics: ProbeDiagnostics | None = None
    controls: ProbeControls | None = None


class ChatVerification(StrictBody):
    """Bounded read-only progress; never an approval, lease, or send receipt."""
    model_config = ConfigDict(extra='forbid', strict=True)
    run_id: str = Field(pattern=r'^[a-f0-9]{32}$')
    reader_version: str = Field(max_length=20)
    stage: Literal['source', 'begin', 'wait_detail', 'detail', 'bind', 'chat', 'complete']
    outcome: Literal['running', 'failed', 'verified']
    seq: int = Field(ge=0, le=50)
    code: str = Field(default='', pattern=r'^[a-z_]{0,64}$')
    page_kind: Literal['unknown', 'chat', 'detail', 'other'] = 'unknown'
    created_tab_count: int = Field(default=0, ge=0, le=20)
    linked_tab_count: int = Field(default=0, ge=0, le=20)
    target_kind: Literal['none', 'blank', 'job', 'other'] = 'none'
    job_url: str = Field(default='', max_length=2000)

    @field_validator('job_url')
    @classmethod
    def canonical_job_url(cls, value):
        if value and urlsplit(value).username is not None:
            raise ValueError('岗位链接不能包含用户凭据')
        return job_identity(value)[1] if value else ''


class LiveDeliveryService:
    def __init__(self, store, bridge):
        self.store, self.bridge = store, bridge

    @staticmethod
    def public(row):
        result = {key: value for key, value in row.items() if key not in ('lease_hash', 'extension_id')}
        result['actions'] = [{key: action.get(key) for key in ('id', 'kind', 'seq', 'status', 'attempts', 'error', 'confirmation_source')} for action in row['actions']]
        return result

    def all(self):
        with self.store.tx() as db:
            self.expire_stale(db)
            return [self.public(json.loads(row[0])) for row in db.execute("SELECT body FROM objects WHERE kind='boss_live_delivery' ORDER BY rowid DESC")]

    def expire_stale(self, db):
        rows = [json.loads(row[0]) for row in db.execute("SELECT body FROM objects WHERE kind='boss_live_delivery'")]
        current = datetime.now(timezone.utc)
        for row in rows:
            if row['status'] == 'approved' and datetime.fromisoformat(row['expires_at']) <= current:
                row.update(status='expired', error='确认已过期，请重新核对后确认', updated_at=now())
                self.store.put('boss_live_delivery', row, db)
                continue
            deadline = row.get('lease_expires_at')
            if row['status'] in ('claimed', 'sending') and deadline and datetime.fromisoformat(deadline) <= current:
                for action in row['actions']:
                    if action['status'] == 'IN_FLIGHT':
                        action.update(status='UNKNOWN', error='执行连接超时，须核验', interrupted=True)
                row.update(status='unknown' if any(action['status'] == 'UNKNOWN' for action in row['actions']) else 'paused',
                           error='扩展执行连接超时，已暂停；不会自动重新发送', updated_at=now())
                self.store.put('boss_live_delivery', row, db)

    @staticmethod
    def renew(row):
        row['lease_expires_at'] = (datetime.now(timezone.utc) + timedelta(minutes=3)).isoformat()

    def authenticate(self, request, db):
        ident, supplied = self.bridge.credential(request)
        auth = self.bridge.auth(db)
        if ident != auth.get('extension_id') or not hmac.compare_digest(auth.get('token_hash', ''), supplied):
            raise HTTPException(401, '连接已失效，请重新配对扩展')
        return ident

    def image_path(self, image):
        assets = (self.store.root / 'assets').resolve()
        try:
            path = (assets / image['id']).resolve()
            if path.parent != assets or path.suffix.lower() not in ('.png', '.jpg', '.jpeg') or not path.is_file():
                conflict('简历图片缺失，请重新生成预览')
            if not 0 < path.stat().st_size <= 20 * 1024 * 1024:
                conflict('简历图片尺寸不支持，请重新上传')
            if hashlib.sha256(path.read_bytes()).hexdigest() != image['sha256']:
                conflict('简历图片已更改，请重新生成并确认')
        except (OSError, KeyError, ValueError):
            conflict('简历图片无法校验，请重新生成预览')
        return path

    def checked_draft(self, ident, digest, db):
        draft = self.store.get('boss_draft', ident, db)
        if not hmac.compare_digest(draft.get('digest', ''), digest) or draft_digest(draft) != digest:
            conflict('预览内容已变化，请重新核对')
        if (not draft.get('preparation_id') or draft.get('assessment', {}).get('grade') not in ('高度匹配', '可以尝试')
                or not draft.get('job_snapshot', {}).get('jd') or draft.get('profile_snapshot', {}).get('source') != 'UPLOAD'):
            conflict('请先完成真实岗位匹配并生成待确认预览')
        job_id, url = job_identity(draft['job_url'])
        if job_id != draft['job_id'] or draft['job_snapshot'].get('id') != job_id:
            conflict('预览岗位身份不一致')
        if not draft.get('greeting', '').strip() or not 1 <= len(draft.get('images', [])) <= 8:
            conflict('招呼语或简历图片不完整')
        for image in draft['images']:
            self.image_path(image)
        return draft

    def approve(self, body):
        with self.store.tx() as db:
            self.expire_stale(db)
            draft = self.checked_draft(body.draft_id, body.digest, db)
            return self._approve_draft(draft, body, db)

    def approve_screened(self, body):
        with self.store.tx() as db:
            self.expire_stale(db)
            screening = self.store.get('boss_preparation', body.screening_id, db)
            job = self.store.get('boss_job', body.job_id, db)
            self.require_open_job(body.job_id, db)
            profile = application_profile(self.store, self.store.get('profile', body.profile_id, db))
            conditions = JobPreferences.model_validate(profile.get('preferences') or {}).model_dump()
            conditions.update(city='', greeting_mode='manual')
            validate_screening(screening, job, profile, conditions)
            if body.image_ids != [image['id'] for image in profile['images']]:
                conflict('已核对的简历图片已变化，请刷新后重新确认')
            # Repeated confirmation of the same reviewed material reuses its original draft.
            draft_id = hashed(json.dumps([screening['id'], body.greeting], ensure_ascii=False))
            try:
                draft = self.store.get('boss_draft', draft_id, db)
            except KeyError:
                draft = application_draft(job, profile, body.greeting, screening, conditions)
                draft['id'] = draft_id
                draft['digest'] = draft_digest(draft)
                self.store.put('boss_draft', draft, db)
            approval = Approval(draft_id=draft_id, digest=draft['digest'], confirmed=True)
            return self._approve_draft(self.checked_draft(draft_id, approval.digest, db), approval, db)

    def _approve_draft(self, draft, body, db, batch_id=None):
        self.require_open_job(draft['job_id'], db)
        for record in db.execute("SELECT body FROM objects WHERE kind='boss_delivery_batch'"):
            batch = json.loads(record[0])
            if batch['status'] == 'running' and batch['id'] != batch_id:
                conflict('批量投递正在执行，请先暂停或结束批次')
        rows = [json.loads(row[0]) for row in db.execute("SELECT body FROM objects WHERE kind='boss_live_delivery'")]
        cutoff = datetime.now(timezone.utc) - timedelta(hours=72)
        for row in rows:
            if row['draft_id'] == draft['id'] and row['status'] not in ('expired', 'cancelled'):
                return self.public(row)  # Approval is idempotent, not a second send.
            if row['status'] in ('approved', 'claimed', 'sending'):
                conflict('已有一份投递等待执行或正在执行，请先处理')
            if row['job_id'] == draft['job_id']:
                if row['status'] == 'expired' and row.get('execution_mode') == 'existing_chat':
                    conflict('原聊天继续确认已过期，请重新核对此次投递后继续')
                if row['status'] == 'success' and datetime.fromisoformat(row['completed_at']) > cutoff:
                    conflict('同一岗位成功后 72 小时内不重复投递')
                if row['status'] in ('paused', 'unknown'):
                    conflict('该岗位存在未完成投递，须先核验，不能重新发送')
        ident = uid()
        actions = self.expected_actions(ident, draft)
        for action in actions:
            action.update(status='PENDING', attempts=0, error='', receipts={})
        row = dict(id=ident, draft_id=draft['id'], digest=draft['digest'], job_id=draft['job_id'], job_url=draft['job_url'],
                   job_title=draft['job_title'], company=draft['company'], status='approved', actions=actions,
                   created_at=now(), updated_at=now(), completed_at=None, error='',
                   expires_at=(datetime.now(timezone.utc)+timedelta(minutes=15)).isoformat(),
                   platform_greeting_disabled=body.platform_greeting_disabled is True)
        if body.existing_chat_only:
            # The user already opened this chat. The extension must still verify
            # its exact job before claiming, and cannot start communication.
            row.update(execution_mode='existing_chat', open_authorized_at=row['created_at'],
                       chat_open_source='user_existing_chat')
        self.store.put('boss_live_delivery', row, db)
        return self.public(row)

    @staticmethod
    def expected_actions(ident, draft):
        actions = [dict(id=f'{ident}:0', kind='text', seq=0, sha256=hashed(draft['greeting']))]
        actions.extend(dict(id=f'{ident}:{index+1}', kind='image', seq=index+1,
                            image_id=image['id'], sha256=image['sha256'])
                       for index, image in enumerate(draft['images']))
        return actions

    def require_open_job(self, job_id, db):
        try:
            self.store.get('boss_job_removal', job_id, db)
        except KeyError:
            pass
        else:
            conflict('岗位已关闭或二筛不匹配，已从岗位库移除，不能继续发送')
        try:
            job = self.store.get('boss_job', job_id, db)
        except KeyError:
            return  # Older records can outlive the collection they came from.
        if job.get('availability') == 'closed':
            conflict('BOSS 显示职位已关闭，无法投递')
        from backend.integrations.ai import excluded_commercial_role
        if exclusion := excluded_commercial_role(job):
            conflict(exclusion.reason)

    def check_action_bindings(self, row, draft, *, untouched=False, greeting_delivered=False):
        """Bind every original action to its immutable reviewed material."""
        if any(row.get(key) != draft.get(key) for key in ('job_id', 'job_url', 'job_title', 'company', 'digest')) or row.get('draft_id') != draft['id']:
            conflict('原投递与已确认材料不一致，不能继续')
        expected = self.expected_actions(row['id'], draft)
        actions = row.get('actions')
        if not isinstance(actions, list) or len(actions) != len(expected):
            conflict('原投递步骤不完整或已变化，不能继续')
        for action, binding in zip(actions, expected):
            if (not isinstance(action, dict) or type(action.get('seq')) is not int or
                    any(action.get(key) != value for key, value in binding.items()) or
                    (action.get('kind') == 'text' and 'image_id' in action)):
                conflict('原投递步骤与材料不一致，不能继续')
            retryable_text = (action.get('kind') == 'text' and action.get('status') == 'FAILED'
                              and type(action.get('attempts')) is int and 0 < action['attempts'] < 3
                              and action.get('error') in ('无法核验输入框中的原文或可用的发送按钮。请检查页面。',
                                                         '输入内容一致，但发送按钮仍不可用，未点击发送。')
                              and isinstance(action.get('attempt_hash'), str)
                              and re.fullmatch(r'[a-f0-9]{64}', action['attempt_hash'])
                              and isinstance(action.get('receipts'), dict)
                              and action.get('attempt_hash') in action.get('receipts', {})
                              and not (set(action) - (set(binding) | {'status', 'attempts', 'error', 'receipts', 'attempt_hash'})))
            completed_text = (action['kind'] == 'text' and type(action.get('attempts')) is int and action['attempts'] > 0
                              and action.get('status') == 'CONFIRMED'
                              and (action.get('confirmation_source') == 'manual' or action.get('proof', {}).get('content_sha256') == action['sha256']))
            reviewed_text = (greeting_delivered and action['kind'] == 'text' and action.get('status') == 'UNKNOWN'
                             and type(action.get('attempts')) is int and action['attempts'] > 0
                             and not action.get('interrupted') and isinstance(action.get('receipts'), dict)
                             and isinstance(action.get('attempt_hash'), str) and action['attempt_hash'] in action['receipts'])
            if untouched and not (retryable_text or completed_text or reviewed_text) and (set(action) - (set(binding) | {'status', 'attempts', 'error', 'receipts'}) or
                              action.get('status') != 'PENDING' or type(action.get('attempts')) is not int or
                              action['attempts'] != 0 or action.get('error', '') != '' or
                              action.get('receipts', {}) != {}):
                conflict('已有发送尝试或回执，须人工核验，不能重新发送')

    def resume(self, ident, body):
        with self.store.tx() as db:
            row = self.store.get('boss_live_delivery', ident, db)
            self.require_open_job(row['job_id'], db)
            # Never turn an active lease into a new approval in this endpoint.
            if row['status'] in ('claimed', 'sending'):
                conflict('投递仍在执行，不能重新确认继续')
            self.expire_stale(db)
            row = self.store.get('boss_live_delivery', ident, db)
            existing = row.get('execution_mode') == 'existing_chat'
            duplicate = row['status'] == 'approved' and existing
            reviewing = row['status'] == 'unknown' and existing and body.greeting_delivered
            if row['status'] != 'paused' and not duplicate and not reviewing and not (row['status'] == 'expired' and existing):
                conflict('当前投递状态不允许继续')
            if not row.get('open_authorized_at') or row.get('completed_at'):
                conflict('仅能继续已打开且尚未完成的原聊天投递')
            if row.get('draft_id') != body.draft_id or row.get('digest') != body.digest:
                conflict('必须重新核对本次投递的原草稿与全部材料')
            draft = self.checked_draft(body.draft_id, body.digest, db)
            self.check_action_bindings(row, draft, untouched=True, greeting_delivered=reviewing)
            if reviewing and row['actions'][0]['status'] != 'UNKNOWN':
                conflict('只可核对原聊天中已送达的招呼语')
            cutoff = datetime.now(timezone.utc) - timedelta(hours=72)
            for item in db.execute("SELECT body FROM objects WHERE kind='boss_live_delivery'"):
                other = json.loads(item[0])
                if other['id'] == ident:
                    continue
                if other['status'] in ('approved', 'claimed', 'sending'):
                    conflict('已有一份投递等待执行或正在执行，请先处理')
                if other['job_id'] == row['job_id'] and other['status'] == 'success' and datetime.fromisoformat(other['completed_at']) > cutoff:
                    conflict('同一岗位成功后 72 小时内不重复投递')
            if duplicate:
                return self.public(row)  # Does not extend approval or mint another lease.
            for key in ('lease_hash', 'extension_id', 'lease_expires_at', 'existing_chat_verified_at'):
                row.pop(key, None)
            timestamp = now()
            if reviewing:
                text = row['actions'][0]
                text.update(status='CONFIRMED', confirmation_source='manual', confirmed_at=timestamp, error='')
            row.update(status='approved', execution_mode='existing_chat', resumed_at=timestamp,
                       resume_count=row.get('resume_count', 0) + 1, updated_at=timestamp, error='',
                       expires_at=(datetime.now(timezone.utc) + timedelta(minutes=15)).isoformat())
            self.store.put('boss_live_delivery', row, db)
            return self.public(row)

    def edit(self, ident, greeting):
        with self.store.tx() as db:
            original = self.store.get('boss_draft', ident, db)
            if not original.get('preparation_id'):
                conflict('请先匹配并生成真实岗位预览')
            self.checked_draft(ident, original['digest'], db)
            draft = {**original, 'id': uid(), 'greeting': greeting.strip(), 'created_at': now(), 'status': 'pending_confirmation',
                     'edited_from': ident, 'greeting_edited': True}
            if not draft['greeting']:
                raise ValueError('招呼语不能为空')
            draft['digest'] = draft_digest(draft)
            self.store.put('boss_draft', draft, db)
            return draft

    def pending(self, request):
        with self.store.tx() as db:
            self.authenticate(request, db)
            self.expire_stale(db)
            rows = [json.loads(row[0]) for row in db.execute("SELECT body FROM objects WHERE kind='boss_live_delivery' ORDER BY rowid DESC")]
            for row in rows:
                if row['status'] == 'approved':
                    return {'delivery': self.public(row)}
            return {'delivery': None}

    def cancel(self, ident):
        with self.store.tx() as db:
            row = self.store.get('boss_live_delivery', ident, db)
            if row.get('open_authorized_at') or any(action['status'] in ('IN_FLIGHT', 'UNKNOWN', 'CONFIRMED') for action in row['actions']):
                conflict('已有可能发送的内容，必须先核验，不能取消后重新发送')
            row.update(status='cancelled', error='', updated_at=now())
            self.store.put('boss_live_delivery', row, db)
            return self.public(row)

    def allow_new_chat(self, ident, body):
        with self.store.tx() as db:
            self.expire_stale(db)
            row = self.store.get('boss_live_delivery', ident, db)
            self.require_open_job(row['job_id'], db)
            if (row['status'] not in ('approved', 'expired') or row.get('execution_mode') != 'existing_chat'
                    or row.get('chat_open_source') != 'user_existing_chat'
                    or row.get('existing_chat_verified_at') or row.get('lease_hash') or row.get('completed_at')
                    or not row.get('open_authorized_at') or row['open_authorized_at'] != row.get('created_at')
                    or any(action['status'] != 'PENDING' or action['attempts'] != 0 for action in row['actions'])):
                conflict('只有尚未执行的首次会话确认可以切换投递方式')
            draft = self.checked_draft(body.draft_id, body.digest, db)
            self.check_action_bindings(row, draft, untouched=True)
            cutoff = datetime.now(timezone.utc) - timedelta(hours=72)
            for record in db.execute("SELECT body FROM objects WHERE kind='boss_live_delivery' AND id<>?", (ident,)):
                other = json.loads(record[0])
                if other['status'] in ('approved', 'claimed', 'sending'):
                    conflict('已有一份投递等待执行或正在执行，请先处理')
                if other['job_id'] == row['job_id'] and (other['status'] in ('paused', 'unknown') or
                        other['status'] == 'success' and datetime.fromisoformat(other['completed_at']) > cutoff):
                    conflict('该岗位已有发送记录，不能重新发起沟通')
            for key in ('execution_mode', 'chat_open_source', 'open_authorized_at'):
                row.pop(key)
            row.update(status='approved', error='', updated_at=now(),
                       expires_at=(datetime.now(timezone.utc) + timedelta(minutes=15)).isoformat())
            return self.public(self.store.put('boss_live_delivery', row, db))

    def claim(self, request, body):
        with self.store.tx() as db:
            extension_id = self.authenticate(request, db)
            row = self.store.get('boss_live_delivery', body.delivery_id, db)
            self.require_open_job(row['job_id'], db)
            if row.get('batch_id'):
                batch = self.store.get('boss_delivery_batch', row['batch_id'], db)
                if batch['status'] != 'running' or batch.get('pause_requested'):
                    conflict('批次已暂停或正在暂停，不再领取新岗位')
            if row['status'] != 'approved':
                conflict('该投递已领取或结束，不能重复执行')
            if datetime.fromisoformat(row['expires_at']) <= datetime.now(timezone.utc):
                conflict('确认已过期，请重新核对后确认')
            if job_identity(body.job_url)[1] != row['job_url']:
                conflict('当前页面不是已确认的岗位')
            draft = self.checked_draft(row['draft_id'], row['digest'], db)
            if row.get('execution_mode') == 'existing_chat':
                if not body.existing_chat_verified or not row.get('open_authorized_at'):
                    conflict('必须在已核验的原聊天领取继续投递，不能重新打开沟通')
                self.check_action_bindings(row, draft, untouched=True)
                row['existing_chat_verified_at'] = now()
            token = secrets.token_urlsafe(32)
            row.update(status='claimed', lease_hash=hashed(token), extension_id=extension_id, updated_at=now())
            row['error'] = ''
            self.renew(row)
            self.store.put('boss_live_delivery', row, db)
            return {'delivery': self.public(row), 'lease_token': token, 'job': draft['job_snapshot'],
                    'greeting': draft['greeting'], 'images': draft['images'], 'actions': self.public(row)['actions']}

    def leased(self, request, body, db):
        ident = self.authenticate(request, db)
        self.expire_stale(db)
        row = self.store.get('boss_live_delivery', body.delivery_id, db)
        if row.get('extension_id') != ident or not hmac.compare_digest(row.get('lease_hash', ''), hashed(body.lease_token)):
            raise HTTPException(403, '投递领取凭据不匹配')
        if hasattr(body, 'job_url') and job_identity(body.job_url)[1] != row['job_url']:
            conflict('会话岗位与确认岗位不一致')
        return row

    @staticmethod
    def find_action(row, ident):
        action = next((item for item in row['actions'] if item['id'] == ident), None)
        if action is None:
            conflict('发送步骤不属于此投递')
        return action

    def begin(self, request, body):
        with self.store.tx() as db:
            row = self.leased(request, body, db)
            if row['status'] not in ('claimed', 'sending'):
                conflict('投递已暂停或结束，不能继续发送')
            draft = self.checked_draft(row['draft_id'], row['digest'], db)
            if row.get('execution_mode') == 'existing_chat':
                if not row.get('open_authorized_at') or not row.get('existing_chat_verified_at'):
                    conflict('原聊天核验已失效，不能继续发送')
                self.check_action_bindings(row, draft)
            action = self.find_action(row, body.action_id)
            first = next((item for item in row['actions'] if item['status'] != 'CONFIRMED'), None)
            if action is not first or action['status'] not in ('PENDING', 'FAILED') or action['attempts'] >= 3:
                conflict('步骤顺序或状态不允许发送；结果未知时不能重试')
            token = secrets.token_urlsafe(32)
            action.update(status='IN_FLIGHT', attempts=action['attempts']+1, attempt_hash=hashed(token), error='')
            row.update(status='sending', updated_at=now())
            self.renew(row)
            self.store.put('boss_live_delivery', row, db)
            payload = {key: action[key] for key in ('id', 'kind', 'seq', 'sha256')}
            if action['kind'] == 'text':
                payload['text'] = draft['greeting']
            else:
                payload['image_id'] = action['image_id']
            return {'action': payload, 'attempt_token': token}

    def open_chat(self, request, body):
        with self.store.tx() as db:
            row = self.leased(request, body, db)
            self.require_open_job(row['job_id'], db)
            if row.get('execution_mode') == 'existing_chat':
                conflict('此次仅允许在原聊天继续，不能再次开始沟通')
            if row['status'] != 'claimed' or row.get('open_authorized_at'):
                conflict('投递已取消、已打开或不允许开始沟通')
            self.checked_draft(row['draft_id'], row['digest'], db)
            row.update(status='sending', open_authorized_at=now(), updated_at=now())
            self.renew(row)
            self.store.put('boss_live_delivery', row, db)
            return {'delivery': self.public(row)}

    def image(self, request, body):
        with self.store.tx() as db:
            row = self.leased(request, body, db)
            action = self.find_action(row, body.action_id)
            if row['status'] != 'sending' or action['kind'] != 'image' or action['status'] != 'IN_FLIGHT':
                conflict('当前步骤不能读取简历图片')
            draft = self.checked_draft(row['draft_id'], row['digest'], db)
            image = next(item for item in draft['images'] if item['id'] == action['image_id'])
            path = self.image_path(image)
            raw = path.read_bytes()
            if hashlib.sha256(raw).hexdigest() != action['sha256']:
                conflict('图片内容已经变化，停止发送')
            return {'base64': base64.b64encode(raw).decode(), 'mime': 'image/png' if path.suffix.lower() == '.png' else 'image/jpeg',
                    'name': image['name'], 'sha256': action['sha256']}

    def receipt(self, request, body):
        with self.store.tx() as db:
            row = self.leased(request, body, db)
            action = self.find_action(row, body.action_id)
            attempt = hashed(body.attempt_token)
            receipt_body = body.model_dump(exclude={'lease_token', 'attempt_token'})
            # Preserve fingerprints of queued receipts created before 0.6.13.
            if receipt_body.get('proof') and receipt_body['proof'].get('text_binding') is None:
                receipt_body['proof'].pop('text_binding', None)
            fingerprint = hashed(json.dumps(receipt_body, sort_keys=True, ensure_ascii=False))
            previous = action['receipts'].get(attempt)
            if previous:
                if previous != fingerprint:
                    conflict('同一发送尝试的回执冲突，请人工核验')
                return {'delivery': self.public(row)}
            late = action['status'] == 'UNKNOWN' and row['status'] == 'unknown' and action.get('interrupted') is True
            if action.get('attempt_hash') != attempt or not (action['status'] == 'IN_FLIGHT' and row['status'] == 'sending' or late):
                conflict('回执没有对应的正在执行步骤')
            if body.outcome == 'confirmed':
                proof = body.proof
                if not proof or proof.message_id in proof.before_ids or proof.content_sha256 != action['sha256']:
                    conflict('回执未证明本次新消息及正确内容')
                if action['kind'] == 'image' and (proof.image_binding not in ('source_bytes', 'upload_dom') or proof.image_sha256 != action['sha256']):
                    conflict('图片回执未关联到本次已确认的原图')
                if any(item.get('proof', {}).get('message_id') == proof.message_id for item in row['actions'] if item is not action):
                    conflict('同一个消息回执不能重复确认多个步骤')
                action.update(status='CONFIRMED', proof=proof.model_dump(), confirmed_at=now(), error='')
                if all(item['status'] == 'CONFIRMED' for item in row['actions']):
                    row.update(status='success', completed_at=now(), error='')
            elif body.outcome == 'failed':
                action.update(status='FAILED', error=body.error or '发送前检查失败')
                if action['attempts'] >= 3:
                    row.update(status='paused', error='发送前检查连续失败，已暂停')
            else:
                action.update(status='UNKNOWN', error=body.error or '发送结果未知')
                row.update(status='unknown', error='发送结果未知，请核验聊天记录，不可自动重发')
            action['receipts'][attempt] = fingerprint
            if late and row['status'] != 'success' and body.outcome != 'unknown':
                row.update(status='paused', error='已补回中断前的回执，其余步骤保持暂停')
            row['updated_at'] = now()
            if row['status'] == 'sending':
                self.renew(row)
            self.store.put('boss_live_delivery', row, db)
            return {'delivery': self.public(row)}

    def review_image(self, ident, body):
        if body.delivered_in_chat is not True:
            conflict('请核对原聊天中的简历图片和送达状态')
        with self.store.tx() as db:
            row = self.store.get('boss_live_delivery', ident, db)
            draft = self.checked_draft(body.draft_id, body.digest, db)
            self.check_action_bindings(row, draft)
            action = self.find_action(row, body.action_id)
            if action['kind'] != 'image':
                conflict('仅可核验简历图片')
            if action['status'] == 'CONFIRMED' and action.get('confirmation_source') == 'manual':
                return self.public(row)
            if (row['status'] != 'unknown' or not row.get('open_authorized_at') or action['status'] != 'UNKNOWN'
                    or action['attempts'] < 1 or action.get('attempt_hash') not in action['receipts']):
                conflict('这张图片没有可人工核验的发送回传')
            stamp = now()
            action.update(status='CONFIRMED', confirmation_source='manual', confirmed_at=stamp,
                          review_basis='chat_image_delivered', original_result_error=action['error'], error='')
            if all(item['status'] == 'CONFIRMED' for item in row['actions']):
                row.update(status='success', completed_at=stamp, error='')
            else:
                row['error'] = '已人工核验此图片，其余步骤须继续核对'
            row['updated_at'] = stamp
            self.store.put('boss_live_delivery', row, db)
            return self.public(row)

    def pause(self, request, body):
        with self.store.tx() as db:
            row = self.leased(request, body, db)
            if row['status'] not in ('success', 'expired', 'cancelled'):
                for action in row['actions']:
                    if action['status'] == 'IN_FLIGHT':
                        action.update(status='UNKNOWN', error='执行中断，须核验', interrupted=True)
                row.update(status='unknown' if any(item['status'] == 'UNKNOWN' for item in row['actions']) else 'paused', error=body.error, updated_at=now())
                self.store.put('boss_live_delivery', row, db)
            return {'delivery': self.public(row)}

    def preflight_error(self, request, body):
        with self.store.tx() as db:
            self.authenticate(request, db)
            row = self.store.get('boss_live_delivery', body.delivery_id, db)
            if job_identity(body.job_url)[1] != row['job_url']:
                conflict('执行检查不属于本次确认岗位')
            # Never overwrite the outcome of a claimed or completed execution.
            if row['status'] == 'approved':
                row.update(error=body.error, updated_at=now())
                self.store.put('boss_live_delivery', row, db)
            return {'delivery': self.public(row)}

    def recover(self):
        # Persisted in-flight actions never become eligible again after restart.
        with self.store.tx() as db:
            rows = [json.loads(row[0]) for row in db.execute("SELECT body FROM objects WHERE kind='boss_live_delivery'")]
            for row in rows:
                if row['status'] in ('claimed', 'sending'):
                    for action in row['actions']:
                        if action['status'] == 'IN_FLIGHT':
                            action.update(status='UNKNOWN', error='服务重启，须核验', interrupted=True)
                    row.update(status='unknown' if any(item['status'] == 'UNKNOWN' for item in row['actions']) else 'paused', error='服务已重启，投递暂停且不会自动重发', updated_at=now())
                    self.store.put('boss_live_delivery', row, db)


def live_router(service):
    router = APIRouter()

    @router.post('/api/boss/approve')
    def approve(body: Approval):
        return service.approve(body)

    @router.post('/api/boss/approve-screened')
    def approve_screened(body: ScreenedApproval):
        return service.approve_screened(body)

    class Edit(StrictBody):
        greeting: str = Field(min_length=1, max_length=2000)

    @router.post('/api/boss/drafts/{ident}/edit')
    def edit(ident: str, body: Edit):
        return service.edit(ident, body.greeting)

    @router.post('/api/boss/live/{ident}/cancel')
    def cancel(ident: str):
        return service.cancel(ident)

    @router.post('/api/boss/live/{ident}/allow-new-chat')
    def allow_new_chat(ident: str, body: Approval):
        return service.allow_new_chat(ident, body)

    @router.post('/api/boss/live/{ident}/resume')
    def resume(ident: str, body: ResumeApproval):
        return service.resume(ident, body)

    @router.post('/api/boss/live/{ident}/review-image')
    def review_image(ident: str, body: ImageReview):
        return service.review_image(ident, body)

    @router.post('/api/extension/live/pending')
    def pending(request: Request):
        return service.pending(request)

    @router.post('/api/extension/live/claim')
    def claim(request: Request, body: Claim):
        return service.claim(request, body)

    @router.post('/api/extension/live/action')
    def action(request: Request, body: Action):
        return service.begin(request, body)

    @router.post('/api/extension/live/open')
    def open_chat(request: Request, body: OpenChat):
        return service.open_chat(request, body)

    @router.post('/api/extension/live/image')
    def image(request: Request, body: ImageRequest):
        return service.image(request, body)

    @router.post('/api/extension/live/receipt')
    def receipt(request: Request, body: Receipt):
        return service.receipt(request, body)

    @router.post('/api/extension/live/pause')
    def pause(request: Request, body: Pause):
        return service.pause(request, body)

    @router.post('/api/extension/live/preflight-error')
    def preflight_error(request: Request, body: PreflightError):
        return service.preflight_error(request, body)

    @router.post('/api/extension/live/probe')
    def probe(request: Request, body: Probe):
        with service.store.tx() as db:
            service.authenticate(request, db)
            result = body.model_dump()
            result.update(id='main', page_url=boss_url(body.page_url), job_url=job_identity(body.job_url)[1] if body.job_url else '', read_at=now())
            if any(len(note) > 500 for note in body.notes):
                raise ValueError('检查说明过长')
            service.store.put('boss_send_probe', result, db)
        return {'message': '发送页面检查已回传', 'probe': result}

    @router.post('/api/extension/live/verification')
    def verification(request: Request, body: ChatVerification):
        with service.store.tx() as db:
            service.authenticate(request, db)
            try:
                previous = service.store.get('boss_chat_verification', body.run_id, db)
            except KeyError:
                previous = None
            # A delayed progress upload must not erase a later stage or terminal result.
            if previous and (previous['seq'] >= body.seq or previous['outcome'] != 'running'):
                return {'message': '聊天核验记录已保留', 'verification': previous, 'ignored': True}
            result = dict(body.model_dump(), id=body.run_id, read_at=now())
            service.store.put('boss_chat_verification', result, db)
            db.execute("DELETE FROM objects WHERE kind='boss_chat_verification' AND id IN "
                       "(SELECT id FROM objects WHERE kind='boss_chat_verification' ORDER BY rowid DESC LIMIT -1 OFFSET 10)")
        return {'message': '聊天核验记录已回传', 'verification': result, 'ignored': False}

    return router
