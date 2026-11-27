"""Assess real jobs and prepare application drafts without sending them."""
import hashlib
import json
from functools import partial
from threading import Event, Lock, Thread
from time import monotonic
from typing import Annotated, Literal, TypedDict

from langgraph.graph import END, START, StateGraph
from openai import APIConnectionError, APIResponseValidationError, APIStatusError, APITimeoutError
from pydantic import BaseModel, Field, model_validator

from backend.integrations.ai import (Analyzer, AssessmentEvidenceError, GreetingEvidenceError, GreetingReviewError,
                        ModelOutputError, PASSING_GRADES, get_key)
from backend.services.boss import job_identity
from backend.domain.models import JobPreferences
from backend.persistence.storage import now, uid
from backend.services.jd_retention import clear_ineligible_jd


MAX_PREPARATION_BATCH = 1000
JobId = Annotated[str, Field(min_length=1, max_length=100)]


class PreparationOptions(JobPreferences):
    screen_only: bool = False
    profile_id: str = Field(min_length=1, max_length=100)
    city: str = Field(default='', max_length=80)
    greeting_mode: Literal['ai', 'manual'] = 'ai'
    manual_greeting: str = Field(default='', max_length=2000)
    greeting_instructions: str = Field(default='', max_length=800)
    availability_check_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')

    @model_validator(mode='after')
    def validate_manual_greeting(self):
        if not self.screen_only and self.greeting_mode == 'manual' and not self.manual_greeting.strip():
            raise ValueError('手动招呼语不能为空')
        return self


class PreparationInput(PreparationOptions):
    job_id: JobId
    screening_id: str | None = Field(default=None, max_length=100)


class BatchPreparationInput(PreparationOptions):
    job_ids: list[JobId] = Field(min_length=1, max_length=MAX_PREPARATION_BATCH)

    @model_validator(mode='after')
    def validate_job_ids(self):
        if len(self.job_ids) != len(set(self.job_ids)):
            raise ValueError('批量匹配不能包含重复岗位')
        return self


def preparation_config(body, profile):
    """Omitted fields inherit this profile; explicit empty values remove a limit."""
    preferences = JobPreferences.model_validate(profile.get('preferences') or {}).model_dump()
    for key in JobPreferences.model_fields:
        if key in body.model_fields_set:
            preferences[key] = getattr(body, key)
    city = body.city.strip()
    # The old single-city API remains an explicit override, including city=''.
    if 'cities' not in body.model_fields_set and 'city' in body.model_fields_set:
        preferences['cities'] = [city] if city else []
    preferences = JobPreferences.model_validate(preferences).model_dump()
    config = body.model_dump(exclude={'job_id', 'job_ids', 'profile_id'})
    config.update(preferences)
    config['city'] = city if 'city' in body.model_fields_set else ''
    return config


def draft_digest(draft):
    material = {key: value for key, value in draft.items() if key not in ('digest', 'status')}
    return hashlib.sha256(json.dumps(material, ensure_ascii=False, sort_keys=True).encode('utf-8')).hexdigest()


def application_draft(job, profile, greeting, preparation, conditions):
    draft = dict(id=uid(), job_id=job['id'], job_title=job['title'], company=job['company'], job_url=job['url'],
                 profile_id=profile['id'], profile_name=profile['name'], greeting=greeting, images=profile['images'],
                 status='pending_confirmation', created_at=now(), job_read_at=job.get('detail_read_at') or job.get('read_at', ''),
                 assessment=preparation['assessment'], job_snapshot=job, profile_snapshot=profile, conditions=conditions,
                 model=preparation['model'], preparation_id=preparation['id'])
    draft['digest'] = draft_digest(draft)
    return draft


def _snapshot_images(store, images):
    assets = (store.root / 'assets').resolve()
    snapshots = []
    for item in images:
        try:
            path = (assets / item['id']).resolve()
            if path.parent != assets or not path.is_file() or path.suffix.lower() not in ('.png', '.jpg', '.jpeg'):
                raise ValueError()
            with path.open('rb') as image:
                digest = hashlib.file_digest(image, 'sha256').hexdigest()
        except (KeyError, OSError, ValueError, RuntimeError):
            raise ValueError('简历图片缺失，请重新上传') from None
        snapshots.append({**item, 'sha256': digest})
    return snapshots


def application_profile(store, profile):
    if (profile.get('source') != 'UPLOAD' or profile.get('confirmed') is not True
            or not profile.get('images') or not profile.get('text', '').strip()):
        raise ValueError('请选择已上传并确认的真实简历')
    return {**profile, 'images': _snapshot_images(store, profile['images'])}


def validate_screening(screening, job, profile, conditions):
    from backend.integrations.ai import excluded_commercial_role
    if exclusion := excluded_commercial_role(job):
        raise ValueError(exclusion.reason)
    if screening.get('status') != 'screened' or screening['job_id'] != job['id'] or screening['profile_id'] != profile['id']:
        raise ValueError('这份二筛结果不属于当前岗位和简历，请重新二筛')
    job_fields = ('id', 'url', 'title', 'company', 'salary', 'location', 'jd', 'source')
    previous = screening.get('job_snapshot') or {}
    if any(previous.get(key) != job.get(key) for key in job_fields):
        raise ValueError('岗位要求已变化，请重新二筛')
    profile_fields = ('id', 'name', 'source', 'text', 'education', 'skills', 'preferences')
    previous = screening.get('profile_snapshot') or {}
    if any(previous.get(key) != profile.get(key) for key in profile_fields):
        raise ValueError('简历内容或图片已变化，请重新二筛')
    if ('projects' in previous or 'projects' in profile.get('manual_fields', [])) and (previous.get('projects') or '') != (profile.get('projects') or ''):
        raise ValueError('项目经历已变化，请重新二筛')
    def original_images(images):
        return [image['conversion']['source'] if image.get('conversion', {}).get('png_sha256') == image.get('sha256') and image.get('sha256') else image for image in images]
    if previous.get('images') != profile.get('images') and original_images(previous.get('images', [])) != original_images(profile.get('images', [])):
        raise ValueError('简历内容或图片已变化，请重新二筛')
    if any(screening['conditions'].get(key) != conditions[key] for key in (*JobPreferences.model_fields, 'city')):
        raise ValueError('求职条件已变化，请重新二筛')


class _Stopped(Exception):
    pass


class _PreparationError(Exception):
    """Only application-owned error text may be shown or persisted."""


def _retryable_model_error(exc):
    if isinstance(exc, (TimeoutError, APIConnectionError, APIResponseValidationError, ModelOutputError)):
        return True
    if isinstance(exc, APIStatusError):
        if exc.status_code == 429 and exc.code in ('insufficient_quota', 'billing_hard_limit_reached'):
            return False
        return exc.status_code in (408, 409, 429) or 500 <= exc.status_code < 600
    return False


_DEEPSEEK_STATUS_HINTS = {
    401: 'API Key 未通过认证，请在设置中检查 DeepSeek API Key',
    402: 'DeepSeek 账户余额不足，请检查账户余额',
    403: 'DeepSeek 请求被拒绝，请检查账户权限',
    404: '请求的资源不可用，请检查设置中的模型名称',
    408: 'DeepSeek 请求超时，请稍后重试',
    429: 'DeepSeek 请求受到限流，请稍后重试',
}


def _model_failure(exc, stage, fallback):
    if isinstance(exc, APIStatusError) and (hint := _DEEPSEEK_STATUS_HINTS.get(exc.status_code)):
        detail = f'{hint}（HTTP {exc.status_code}）'
    elif isinstance(exc, (TimeoutError, APITimeoutError)):
        detail = 'DeepSeek 请求超时，请稍后重试'
    elif isinstance(exc, APIConnectionError):
        detail = '无法连接 DeepSeek，请检查网络后重试'
    else:
        detail = fallback
    return _PreparationError(f'DeepSeek {stage}失败。{detail}')


class _GraphState(TypedDict, total=False):
    task_id: str
    started: float
    job: dict
    profile: dict
    config: dict
    model: str
    assessment: dict
    greeting: str
    availability_result: tuple[str, str, str] | None


class PreparationService:
    def __init__(self, store, retry_delays=(2, 5)):
        self.store = store
        self.lock = Lock()
        self.active_task = None
        self.active_ids = ()
        self.stopping = Event()
        self.retry_delays = tuple(retry_delays)[:2]
        graph = StateGraph(_GraphState)
        graph.add_node('assess', self._assess)
        graph.add_node('compose', self._compose)
        graph.add_node('record', self._record)
        graph.add_conditional_edges(START, self._entry, {'compose': 'compose', 'assess': 'assess', 'record': 'record'})
        graph.add_conditional_edges('assess', self._after_assessment, {'compose': 'compose', 'record': 'record'})
        graph.add_edge('compose', 'record')
        graph.add_edge('record', END)
        # The business ledger is authoritative; interrupted work is never replayed.
        self.graph = graph.compile()

    def start(self, body: PreparationInput, model: str):
        return self._start(body, [body.job_id], model)[0]

    def start_batch(self, body: BatchPreparationInput, model: str):
        batch_id = uid()
        tasks = self._start(body, body.job_ids, model, batch_id=batch_id)
        return {'id': batch_id, 'preparations': tasks}

    def _start(self, body, job_ids, model, *, batch_id=None):
        with self.lock:
            if self.stopping.is_set():
                raise ValueError('准备服务正在停止，请稍后重试')
            if any(self.store.get('boss_preparation', ident)['status'] == 'running' for ident in self.active_ids):
                raise ValueError('已有匹配任务在运行，请等待该任务结束')
            with self.store.tx() as db:
                jobs = [self.store.get('boss_job', ident, db) for ident in job_ids]
                for index, job in enumerate(jobs):
                    if not self._availability_rejection(job, body.availability_check_id):
                        jobs[index] = self._checked_job(job)
                profile = self.store.get('profile', body.profile_id, db)
            profile = application_profile(self.store, profile)
            if not get_key() and any(not self._availability_rejection(job, body.availability_check_id) for job in jobs):
                raise ValueError('请先配置 DeepSeek API Key')
            config = preparation_config(body, profile)
            screening = None
            if getattr(body, 'screening_id', None):
                screening = self.store.get('boss_preparation', body.screening_id)
                if body.screen_only:
                    raise ValueError('岗位、简历或条件已变化，请重新二筛')
                validate_screening(screening, jobs[0], profile, config)
            conditions = {key: config[key] for key in (*JobPreferences.model_fields, 'city', 'greeting_mode')}
            stamp = now()
            tasks, states = [], []
            with self.store.tx() as db:
                for index, job in enumerate(jobs):
                    task = dict(id=uid(), job_id=job['id'], profile_id=profile['id'], model=model, conditions=conditions,
                                status='running', phase='queued', assessment=None, draft_id=None, error='',
                                created_at=stamp, updated_at=stamp, duration_ms=None)
                    if batch_id:
                        task.update(batch_id=batch_id, batch_index=index)
                    if body.screen_only:
                        task.update(screen_only=True, job_snapshot=job, profile_snapshot=profile)
                    if screening:
                        task['screening_id'] = screening['id']
                    self.store.put('boss_preparation', task, db)
                    tasks.append(task)
                    states.append(dict(task_id=task['id'], job=job, profile=profile, config=config, model=model))
                    if screening:
                        states[-1]['assessment'] = screening['assessment']
            self.active_ids = tuple(task['id'] for task in tasks)
            self.active_task = self.active_ids[0]
            try:
                Thread(target=self._run_queue, args=(states,), name='boss-preparation', daemon=True).start()
            except RuntimeError:
                tasks = [self._fail(task['id'], '无法启动准备任务，请稍后重试') for task in tasks]
                self.active_task = None
                self.active_ids = ()
            return tasks

    @staticmethod
    def _availability_rejection(job, check_id):
        if job.get('availability') == 'closed':
            return 'closed', '不匹配', 'BOSS 显示职位已关闭'
        if check_id and (job.get('availability_check_id') != check_id or job.get('availability') != 'open'):
            return 'unknown', '信息不足', '未能核验岗位是否开放，请检查 BOSS 登录状态或稍后重试'
        return None

    @staticmethod
    def _entry(state):
        if state.get('availability_result'):
            return 'record'
        return 'compose' if state.get('assessment') else 'assess'

    @staticmethod
    def _checked_job(job):
        if job.get('source') != 'BOSS' or (job.get('availability') != 'closed' and not job.get('jd', '').strip()):
            raise ValueError('请先读取真实岗位的完整 JD')
        ident, url = job_identity(job.get('url', ''))
        if ident != job['id'] or not job.get('title', '').strip() or not job.get('company', '').strip():
            raise ValueError('岗位或公司信息不完整，请重新读取详情')
        return {**job, 'url': url}

    def recover(self):
        with self.lock:
            for task in self.store.all('boss_preparation'):
                if task['status'] == 'running' and task['id'] not in self.active_ids:
                    self._fail(task['id'], '应用已重启，请重新匹配并生成')

    def shutdown(self):
        with self.lock:
            self.stopping.set()
            for ident in self.active_ids:
                self._fail(ident, '应用已停止，请重新匹配并生成')

    def _running(self, ident, db):
        task = self.store.get('boss_preparation', ident, db)
        if task['status'] != 'running':
            raise _Stopped()
        return task

    def _phase(self, state, phase, **fields):
        with self.store.tx() as db:
            task = self._running(state['task_id'], db)
            task.update(phase=phase, updated_at=now(), **fields)
            self.store.put('boss_preparation', task, db)

    def _fail(self, ident, error, started=None):
        with self.store.tx() as db:
            task = self.store.get('boss_preparation', ident, db)
            if task['status'] == 'running':
                task.update(status='failed', error=error, updated_at=now())
                if started is not None:
                    task['duration_ms'] = round((monotonic() - started) * 1000)
                self.store.put('boss_preparation', task, db)
            return task

    def _run_queue(self, states):
        first_id = states[0]['task_id']
        try:
            for index, state in enumerate(states):
                if self.stopping.is_set():
                    break
                state['started'] = monotonic()
                if not self._run(state):
                    for remaining in states[index + 1:]:
                        self._fail(remaining['task_id'], '前一个岗位匹配失败，本项未运行')
                    break
        finally:
            with self.lock:
                if self.active_task == first_id:
                    self.active_task = None
                    self.active_ids = ()

    def _run(self, state):
        ident = state['task_id']
        try:
            job = self.store.get('boss_job', state['job']['id'])
            state['availability_result'] = self._availability_rejection(job, state['config']['availability_check_id'])
            self.graph.invoke(state)
            return True
        except _Stopped:
            pass
        except _PreparationError as exc:
            self._fail(ident, str(exc), state['started'])
        except Exception:
            self._fail(ident, '准备任务失败，请重新匹配并生成', state['started'])
        return False

    def _request_model(self, state, request, *args):
        for attempt in range(len(self.retry_delays) + 1):
            if self.stopping.is_set():
                raise _Stopped()
            with self.store.tx() as db:
                self._running(state['task_id'], db)
            try:
                return request(*args)
            except Exception as exc:
                if attempt == len(self.retry_delays) or not _retryable_model_error(exc):
                    raise
            if self.stopping.wait(self.retry_delays[attempt]):
                raise _Stopped()

    def _analyzer(self, state):
        return Analyzer(self.store, 'deepseek', state['model'], retry_model=partial(self._request_model, state))

    def _assess(self, state):
        self._phase(state, 'assessing')
        conditions = {key: state['config'][key] for key in (*JobPreferences.model_fields, 'city')}
        try:
            result = self._analyzer(state).assess_real(state['profile'], state['job'], conditions)
        except _Stopped:
            raise
        except AssessmentEvidenceError:
            raise _PreparationError('DeepSeek 匹配证据无法在 JD 和简历原文定位') from None
        except Exception as exc:
            raise _model_failure(exc, '匹配', '请检查配置或稍后重试') from None
        return {'assessment': result.model_dump()}

    @staticmethod
    def _after_assessment(state):
        return 'compose' if state['assessment']['grade'] in PASSING_GRADES and not state['config'].get('screen_only') else 'record'

    def _compose(self, state):
        self._phase(state, 'composing', assessment=state['assessment'])
        try:
            greeting = self._analyzer(state).greeting(state['profile'], state['job'], state['config']).strip()
        except _Stopped:
            raise
        except GreetingEvidenceError:
            raise _PreparationError('招呼语引用与已确认简历不一致，请重新生成或手动填写') from None
        except GreetingReviewError:
            raise _PreparationError('招呼语未通过事实复核，请重新生成或手动填写') from None
        except Exception as exc:
            raise _model_failure(exc, '招呼语生成或复核', '请稍后重试或手动填写') from None
        if not greeting or len(greeting) > 2000:
            raise _PreparationError('招呼语需要为 1 至 2000 字')
        return {'greeting': greeting}

    def _record(self, state):
        rejection = state.get('availability_result')
        assessment = ({'grade': rejection[1], 'reason': rejection[2], 'evidence': [], 'gaps': []}
                      if rejection else state['assessment'])
        self._phase(state, 'recording', assessment=assessment)
        draft = None
        job, profile = state['job'], state['profile']
        if assessment['grade'] in PASSING_GRADES:
            try:
                unchanged = _snapshot_images(self.store, profile['images']) == profile['images']
            except ValueError:
                unchanged = False
            if not unchanged:
                raise _PreparationError('简历图片已更改或缺失，请重新确认后生成')
        with self.store.tx() as db:
            task = self._running(state['task_id'], db)
            current = self.store.get('boss_job', job['id'], db)
            rejection = self._availability_rejection(current, state['config']['availability_check_id']) or rejection
            if rejection:
                availability, grade, reason = rejection
                task.update(availability=availability, assessment=dict(grade=grade, reason=reason, evidence=[], gaps=[]))
                assessment = task['assessment']
            if assessment['grade'] in PASSING_GRADES and not state['config'].get('screen_only'):
                draft = application_draft(job, profile, state['greeting'], task, task['conditions'])
                self.store.put('boss_draft', draft, db)
            task.update(status='ready' if draft else 'rejected', phase='done', draft_id=draft['id'] if draft else None,
                        duration_ms=round((monotonic() - state['started']) * 1000), updated_at=now())
            if state['config'].get('screen_only') and assessment['grade'] in PASSING_GRADES:
                task['status'] = 'screened'
            self.store.put('boss_preparation', task, db)
            if current.get('availability') == 'closed':
                task.setdefault('job_snapshot', job)
                self.store.put('boss_preparation', task, db)
                clear_ineligible_jd(self.store, current, db, 'closed')
            elif assessment['grade'] == '不匹配' and current.get('jd') == job.get('jd'):
                task.setdefault('job_snapshot', job)
                self.store.put('boss_preparation', task, db)
                clear_ineligible_jd(self.store, current, db, 'unmatched')
            elif current.get('jd_cleanup_pending'):
                clear_ineligible_jd(self.store, current, db, current['jd_cleanup_pending'])
        return {}
