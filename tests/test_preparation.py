import hashlib
from threading import Event
from time import monotonic, sleep

import pytest

from backend.integrations.ai import Analyzer
from backend.services.boss import save_jobs
from backend.domain.models import Assessment, Greeting
from backend.persistence.storage import Store


@pytest.fixture
def service(tmp_path, monkeypatch):
    from backend.agent import preparation

    store = Store(tmp_path)
    assets = tmp_path / 'assets'
    assets.mkdir()
    (assets / 'one.png').write_bytes(b'page one')
    (assets / 'two.jpg').write_bytes(b'page two')
    job = save_jobs(store, [{'url': 'https://www.zhipin.com/job_detail/role.html', 'title': '开发工程师',
                             'company': '测试公司', 'jd': '使用 Python 开发服务', 'location': '杭州·西湖区'}])[0]
    profile = store.put('profile', dict(id='profile', name='开发简历', source='UPLOAD', confirmed=True,
        text='使用 Python 开发数据工具', education=2, images=[
            {'id': name, 'name': name, 'url': f'/api/assets/{name}'} for name in ('one.png', 'two.jpg')]))
    monkeypatch.setattr(preparation, 'get_key', lambda: 'fake-key')
    monkeypatch.setattr('backend.integrations.ai.get_key', lambda: 'fake-key')
    obj = preparation.PreparationService(store, retry_delays=(0, 0))
    yield obj, job, profile
    obj.shutdown()


def input_for(job, profile, **kwargs):
    from backend.agent.preparation import PreparationInput

    return PreparationInput(job_id=job['id'], profile_id=profile['id'], **kwargs)


def wait_for(store, task):
    deadline = monotonic() + 3
    while monotonic() < deadline:
        row = store.get('boss_preparation', task['id'])
        if row['status'] != 'running':
            return row
        sleep(0.01)
    pytest.fail('准备任务未结束')


def matching():
    return Assessment(grade='高度匹配', reason='开发经验匹配', evidence=[{
        'jd_quote': '使用 Python 开发服务', 'profile_quote': '使用 Python 开发数据工具'}])


def test_screening_persists_without_composing_and_reuses_assessment(service, monkeypatch):
    obj, job, profile = service
    calls = []
    monkeypatch.setattr(Analyzer, 'assess_real', lambda self, *args: calls.append('assess') or matching())
    monkeypatch.setattr(Analyzer, 'greeting', lambda self, *args: calls.append('compose') or '您好')
    screened = wait_for(obj.store, obj.start(input_for(job, profile, screen_only=True), 'model'))
    assert screened['status'] == 'screened'
    assert screened['draft_id'] is None
    assert calls == ['assess']
    assert obj.store.all('boss_draft') == []
    task = obj.start(input_for(job, profile, screening_id=screened['id']), 'model')
    ready = wait_for(obj.store, task)
    assert ready['status'] == 'ready'
    assert calls == ['assess', 'compose']
    draft = obj.store.get('boss_draft', ready['draft_id'])
    assert draft['assessment'] == screened['assessment']
    assert draft['images'] == screened['profile_snapshot']['images']
    with pytest.raises(ValueError, match='重新二筛'):
        obj.start(input_for(job, profile, screening_id=screened['id'], cities=['北京']), 'model')
    obj.store.put('boss_job', {**job, 'jd': '岗位要求已经更新'})
    with pytest.raises(ValueError, match='重新二筛'):
        obj.start(input_for(job, profile, screening_id=screened['id']), 'model')


def test_batch_only_matches_jobs_verified_open_in_current_check(service, monkeypatch):
    from backend.agent.preparation import BatchPreparationInput

    obj, job, profile = service
    check_id = 'a' * 32
    opened = obj.store.put('boss_job', {**job, 'availability': 'open', 'availability_check_id': check_id})
    closed = additional_job(obj.store, 'closed')
    obj.store.put('boss_job', {**closed, 'availability': 'closed', 'availability_check_id': check_id})
    stale = additional_job(obj.store, 'stale')
    obj.store.put('boss_job', {**stale, 'availability': 'open', 'availability_check_id': 'b' * 32})
    calls = []
    monkeypatch.setattr(Analyzer, 'assess_real', lambda self, profile, job, conditions: calls.append(job['id']) or matching())
    result = obj.start_batch(BatchPreparationInput(job_ids=[closed['id'], stale['id'], opened['id']],
        screen_only=True, profile_id=profile['id'], availability_check_id=check_id), 'model')
    closed_task, stale_task, opened_task = [wait_for(obj.store, item) for item in result['preparations']]
    assert (closed_task['status'], closed_task['availability']) == ('rejected', 'closed')
    assert (stale_task['status'], stale_task['availability']) == ('rejected', 'unknown')
    assert opened_task['status'] == 'screened'
    assert calls == [opened['id']]
    assert not obj.store.all('boss_draft')

    obj.store.put('boss_job', {**opened, 'availability': 'closed'})
    result = obj.start(input_for(job, profile, screening_id=opened_task['id']), 'model')
    assert wait_for(obj.store, result)['availability'] == 'closed'
    assert not obj.store.all('boss_draft')


def test_refreshing_capture_metadata_keeps_screening_valid_but_changed_jd_does_not(service, monkeypatch):
    obj, job, profile = service
    monkeypatch.setattr(Analyzer, 'assess_real', lambda *_: matching())
    monkeypatch.setattr(Analyzer, 'greeting', lambda *_: '固定招呼语')
    screening = wait_for(obj.store, obj.start(input_for(job, profile, screen_only=True), 'model'))
    obj.store.put('boss_job', {**job, 'read_at': '2026-11-20T00:00:00Z', 'capture_id': 'new-capture', 'reader_version': '0.6.19'})
    ready = wait_for(obj.store, obj.start(input_for(job, profile, screening_id=screening['id']), 'model'))
    assert ready['status'] == 'ready'
    obj.store.put('boss_job', {**job, 'jd': '新的岗位要求'})
    with pytest.raises(ValueError, match='岗位要求已变化'):
        obj.start(input_for(job, profile, screening_id=screening['id']), 'model')


def test_profile_preferences_default_to_preparation_and_snapshot(service, monkeypatch):
    obj, job, profile = service
    preferences = dict(desired_roles=['开发工程师'], cities=['杭州', '深圳'], industries=['软件'],
                       job_type='不限', salary_min=0, salary_max=20000, salary_unit='monthly')
    obj.store.put('profile', {**profile, 'skills': '熟悉 LangGraph', 'preferences': preferences})
    entered, release = Event(), Event()
    seen = []

    def structured(self, operation, schema, instructions, payload):
        seen.append(payload)
        entered.set()
        assert release.wait(3)
        return matching()

    monkeypatch.setattr(Analyzer, 'structured', structured)
    task = obj.start(input_for(job, profile, greeting_mode='manual', manual_greeting='您好'), 'test-model')
    try:
        assert entered.wait(3)
        obj.store.put('profile', {**profile, 'skills': '后续修改', 'preferences': {**preferences, 'cities': ['北京']}})
    finally:
        release.set()
    result = wait_for(obj.store, task)
    assert result['status'] == 'ready'
    assert seen[0]['conditions']['cities'] == ['杭州', '深圳']
    assert seen[0]['conditions']['industries'] == ['软件']
    draft = obj.store.get('boss_draft', result['draft_id'])
    assert draft['profile_snapshot']['skills'] == '熟悉 LangGraph'
    assert draft['profile_snapshot']['preferences'] == preferences
    assert draft['conditions']['salary_max'] == 20000


def test_explicit_empty_preparation_preferences_override_profile(service, monkeypatch):
    obj, job, profile = service
    obj.store.put('profile', {**profile, 'preferences': dict(cities=['北京'], industries=['金融'],
        desired_roles=['销售'], job_type='全职', salary_min=30000, salary_max=40000, salary_unit='monthly')})
    seen = []

    def structured(self, operation, schema, instructions, payload):
        seen.append(payload)
        return matching()

    monkeypatch.setattr(Analyzer, 'structured', structured)
    result = wait_for(obj.store, obj.start(input_for(job, profile, greeting_mode='manual', manual_greeting='您好',
        cities=[], industries=[], desired_roles=[], job_type='不限', salary_min=0, salary_max=0), 'test-model'))
    assert result['status'] == 'ready'
    assert seen[0]['conditions']['cities'] == []
    assert seen[0]['conditions']['industries'] == []
    assert seen[0]['conditions']['desired_roles'] == []
    assert seen[0]['conditions']['salary_min'] == 0


def test_start_returns_during_assessment_and_records_immutable_draft(service, monkeypatch):
    from backend.agent.preparation import draft_digest

    obj, job, profile = service
    entered, release = Event(), Event()

    def structured(self, operation, schema, instructions, payload):
        assert schema is Assessment
        assert 'job_type' not in payload['job'] and 'education' not in payload['job']
        entered.set()
        assert release.wait(3)
        return matching()

    monkeypatch.setattr(Analyzer, 'structured', structured)
    task = obj.start(input_for(job, profile, city='杭州', greeting_mode='manual', manual_greeting=' 您好！ '), 'test-model')
    try:
        assert task['status'] == 'running'
        assert entered.wait(3)
        assert obj.store.get('boss_preparation', task['id'])['phase'] == 'assessing'
        obj.store.put('profile', {**profile, 'text': '在匹配期间编辑简历'})
        obj.store.put('boss_job', {**job, 'company': '公司名称在匹配期间更新'})
    finally:
        release.set()
    result = wait_for(obj.store, task)
    assert result['status'] == 'ready'
    assert result['assessment'] == matching().model_dump()
    assert result['duration_ms'] >= 0
    draft = obj.store.get('boss_draft', result['draft_id'])
    assert draft['job_snapshot']['company'] == job['company']
    assert draft['profile_snapshot']['text'] == profile['text']
    assert draft['conditions']['city'] == '杭州' and draft['model'] == 'test-model'
    assert draft['greeting'] == '您好！'
    assert [image['sha256'] for image in draft['images']] == [hashlib.sha256(page).hexdigest() for page in (b'page one', b'page two')]
    assert draft['digest'] == draft_digest({**draft, 'status': 'approved', 'digest': 'unused'})
    assert draft['digest'] != draft_digest({**draft, 'greeting': '另一条招呼语'})
    assert draft['digest'] != draft_digest({**draft, 'images': list(reversed(draft['images']))})


@pytest.mark.parametrize('invalid', ['missing-jd', 'not-boss', 'invalid-url', 'missing-company', 'demo', 'unconfirmed', 'image-missing', 'key-missing'])
def test_start_requires_real_material_before_model(service, monkeypatch, invalid):
    from backend.agent import preparation

    obj, job, profile = service
    if invalid in ('missing-jd', 'not-boss', 'invalid-url', 'missing-company'):
        fields = {'missing-jd': {'jd': ''}, 'not-boss': {'source': 'MOCK'},
                  'invalid-url': {'url': 'https://www.zhipin.com/job_detail/other.html'}, 'missing-company': {'company': ''}}
        obj.store.put('boss_job', {**job, **fields[invalid]})
    elif invalid == 'image-missing':
        (obj.store.root / 'assets' / 'two.jpg').unlink()
    elif invalid == 'key-missing':
        monkeypatch.setattr(preparation, 'get_key', lambda: None)
    else:
        obj.store.put('profile', {**profile, **({'source': 'DEMO'} if invalid == 'demo' else {'confirmed': False})})
    monkeypatch.setattr(Analyzer, 'structured', lambda *a: pytest.fail('不应调用 DeepSeek'))
    with pytest.raises(ValueError):
        obj.start(input_for(job, profile), 'test-model')
    assert obj.store.all('boss_preparation') == []


@pytest.mark.parametrize('grade', ['不匹配', '信息不足'])
def test_nonpassing_grade_records_assessment_without_composing(service, monkeypatch, grade):
    obj, job, profile = service

    def structured(self, operation, schema, instructions, payload):
        assert operation == '真实岗位匹配'
        return Assessment(grade=grade, reason='缺少核心工作证据', gaps=['服务开发经历未说明'])

    monkeypatch.setattr(Analyzer, 'structured', structured)
    task = wait_for(obj.store, obj.start(input_for(job, profile), 'test-model'))
    assert task['status'] == 'rejected' and task['assessment']['grade'] == grade
    assert task['draft_id'] is None and obj.store.all('boss_draft') == []


@pytest.mark.parametrize('bad_quote', ['仅存在于提示词的文本', ' ', None])
def test_passing_assessment_requires_exact_substantive_quotes(service, monkeypatch, bad_quote):
    obj, job, profile = service
    evidence = [] if bad_quote is None else [{'jd_quote': bad_quote, 'profile_quote': 'Python'}]
    calls = []

    def structured(*args):
        calls.append(1)
        return Assessment(grade='高度匹配', reason='x', evidence=evidence)

    monkeypatch.setattr(Analyzer, 'structured', structured)
    task = wait_for(obj.store, obj.start(input_for(job, profile), 'test-model'))
    assert task['status'] == 'failed' and '证据' in task['error']
    assert len(calls) == 1
    assert obj.store.all('boss_draft') == []


@pytest.mark.parametrize(('conditions', 'job_fields', 'grade'), [
    ({'job_type': '实习'}, {}, '信息不足'),
    ({'job_type': '实习'}, {'jd': '职位类型：全职\n使用 Python 开发服务'}, '不匹配'),
    ({'city': '苏州'}, {}, '不匹配'),
    ({'city': '上海'}, {'location': '浦东新区·张江'}, '信息不足'),
    ({'salary_min': 30000}, {'salary': '15-20K', 'salary_status': 'pending'}, '信息不足'),
    ({'salary_min': 30000}, {'salary': '15-20K·13薪', 'salary_status': 'verified'}, '不匹配'),
    ({'salary_min': 21001}, {'salary': '15-20K', 'salary_status': 'verified'}, '不匹配'),
    ({'salary_min': 30000}, {'salary': '500-800元/天', 'salary_status': 'plain'}, '信息不足'),
    ({}, {'jd': '学历要求：硕士及以上\n使用 Python 开发服务'}, '不匹配'),
])
def test_only_known_hard_facts_can_pass_or_reject_explicit_conditions(service, monkeypatch, conditions, job_fields, grade):
    obj, job, profile = service
    obj.store.put('boss_job', {**job, **job_fields})
    monkeypatch.setattr(Analyzer, 'structured', lambda *a: pytest.fail('硬性条件已决定结果'))
    task = wait_for(obj.store, obj.start(input_for(job, profile, **conditions), 'test-model'))
    assert task['status'] == 'rejected' and task['assessment']['grade'] == grade
    assert obj.store.all('boss_draft') == []


def test_ai_generation_is_reviewed_before_recording(service, monkeypatch):
    obj, job, profile = service
    operations = []

    def structured(self, operation, schema, instructions, payload):
        operations.append(operation)
        if schema is Greeting:
            return Greeting(text='您好！我使用 Python 开发数据工具。', claims=['使用 Python 开发数据工具'])
        return matching()

    monkeypatch.setattr(Analyzer, 'structured', structured)
    task = wait_for(obj.store, obj.start(input_for(job, profile), 'test-model'))
    assert task['status'] == 'ready'
    assert operations == ['真实岗位匹配', '招呼语生成', '招呼语事实复核']


def test_salary_gap_of_exactly_one_thousand_yuan_can_match(service, monkeypatch):
    obj, job, profile = service
    obj.store.put('boss_job', {**job, 'salary': '15-20K', 'salary_status': 'verified'})
    monkeypatch.setattr(Analyzer, 'structured', lambda *a: matching())
    task = wait_for(obj.store, obj.start(input_for(job, profile, salary_min=21000,
                     greeting_mode='manual', manual_greeting='您好！'), 'test-model'))
    assert task['status'] == 'ready'


def test_review_retries_transient_error_without_regenerating_greeting(service, monkeypatch):
    obj, job, profile = service
    operations = []

    def structured(self, operation, schema, instructions, payload):
        operations.append(operation)
        if schema is Greeting:
            return Greeting(text='您好！', claims=[])
        if operation == '招呼语事实复核' and operations.count(operation) == 1:
            raise TimeoutError('temporary provider failure')
        return matching()

    monkeypatch.setattr(Analyzer, 'structured', structured)
    task = wait_for(obj.store, obj.start(input_for(job, profile), 'test-model'))
    assert task['status'] == 'ready'
    assert operations == ['真实岗位匹配', '招呼语生成', '招呼语事实复核', '招呼语事实复核']


@pytest.mark.parametrize(('failure', 'hint', 'expected_operations'), [
    ('quote', '招呼语引用与已确认简历不一致', ['真实岗位匹配', '招呼语生成']),
    ('review', '招呼语未通过事实复核', ['真实岗位匹配', '招呼语生成', '招呼语事实复核']),
])
def test_greeting_content_rejection_is_distinct_and_never_creates_draft(service, monkeypatch, failure, hint, expected_operations):
    obj, job, profile = service
    operations = []

    def structured(self, operation, schema, instructions, payload):
        operations.append(operation)
        if operation == '真实岗位匹配':
            return matching()
        if schema is Greeting:
            return Greeting(text='您好！我使用 Python 开发数据工具。', claims=[
                '不存在的 test-secret 经历' if failure == 'quote' else '使用 Python 开发数据工具'])
        return Assessment(grade='不匹配', reason='model reason containing test-secret')

    monkeypatch.setattr(Analyzer, 'structured', structured)
    task = wait_for(obj.store, obj.start(input_for(job, profile), 'test-model'))
    assert task['status'] == 'failed' and task['phase'] == 'composing'
    assert hint in task['error']
    assert 'test-secret' not in str(task)
    assert operations == expected_operations
    assert task['draft_id'] is None and obj.store.all('boss_draft') == []


def test_invalid_model_output_retries_at_most_three_times(service, monkeypatch):
    from langchain_core.messages import AIMessage
    from langchain_core.runnables import RunnableLambda

    obj, job, profile = service
    calls = []

    def invoke(_input, **kwargs):
        calls.append(1)
        return AIMessage(content='invalid JSON containing test-secret')

    monkeypatch.setattr('backend.integrations.ai.ChatDeepSeek', lambda **kwargs: RunnableLambda(invoke))
    task = wait_for(obj.store, obj.start(input_for(job, profile), 'test-model'))
    assert task['status'] == 'failed' and len(calls) == 3
    assert 'test-secret' not in str(task) and 'test-secret' not in str(obj.store.all('call'))


def test_shutdown_stops_retry_after_inflight_request_returns(service, monkeypatch):
    obj, job, profile = service
    calls = []
    entered, release = Event(), Event()

    def structured(*args):
        calls.append(1)
        entered.set()
        assert release.wait(3)
        raise TimeoutError('temporary provider failure')

    monkeypatch.setattr(Analyzer, 'structured', structured)
    task = obj.start(input_for(job, profile), 'test-model')
    try:
        assert entered.wait(3)
        obj.shutdown()
    finally:
        release.set()
    deadline = monotonic() + 3
    while obj.active_task and monotonic() < deadline:
        sleep(0.01)
    assert obj.active_task is None and len(calls) == 1
    assert obj.store.get('boss_preparation', task['id'])['status'] == 'failed'


def test_explicit_city_matches_address_prefixed_with_city(service, monkeypatch):
    obj, job, profile = service
    obj.store.put('boss_job', {**job, 'location': '杭州市西湖区文三路'})
    monkeypatch.setattr(Analyzer, 'structured', lambda *a: matching())
    task = wait_for(obj.store, obj.start(input_for(job, profile, city='杭州', greeting_mode='manual', manual_greeting='您好！'), 'test-model'))
    assert task['status'] == 'ready'


def test_changed_image_during_matching_cannot_produce_draft(service, monkeypatch):
    obj, job, profile = service

    def structured(*args):
        (obj.store.root / 'assets' / 'two.jpg').write_bytes(b'changed during assessment')
        return matching()

    monkeypatch.setattr(Analyzer, 'structured', structured)
    task = wait_for(obj.store, obj.start(input_for(job, profile, greeting_mode='manual', manual_greeting='您好！'), 'test-model'))
    assert task['status'] == 'failed' and '图片已更改' in task['error']
    assert obj.store.all('boss_draft') == []


@pytest.mark.parametrize('exc_type', [RuntimeError, ValueError])
def test_raw_provider_errors_are_not_persisted(service, monkeypatch, exc_type):
    obj, job, profile = service
    calls = []

    def fail(*args):
        calls.append(1)
        raise exc_type('provider exception containing test-secret')

    monkeypatch.setattr(Analyzer, 'structured', fail)
    task = wait_for(obj.store, obj.start(input_for(job, profile), 'test-model'))
    assert task['status'] == 'failed' and 'DeepSeek' in task['error']
    assert 'test-secret' not in str(task)
    assert len(calls) == 1
    assert obj.store.all('boss_draft') == []


@pytest.mark.parametrize(('status', 'hint', 'attempts', 'phase'), [
    (401, '请在设置中检查 DeepSeek API Key', 1, 'assessing'),
    (401, '请在设置中检查 DeepSeek API Key', 1, 'composing'),
    (402, '账户余额不足', 1, 'assessing'),
    (403, '请求被拒绝', 1, 'assessing'),
    (404, '请检查设置中的模型名称', 1, 'assessing'),
    (429, '请求受到限流', 3, 'assessing'),
])
def test_known_provider_status_explains_failure_without_sensitive_details(service, monkeypatch, status, hint, attempts, phase):
    import httpx
    from openai import APIStatusError, AuthenticationError

    obj, job, profile = service
    calls = []
    provider_response = httpx.Response(status, request=httpx.Request('POST', 'https://api.deepseek.com/chat/completions'),
                                        headers={'x-request-id': 'private-request-id'})
    provider_error = AuthenticationError if status == 401 else APIStatusError

    def structured(self, operation, schema, instructions, payload):
        if phase == 'composing' and operation == '真实岗位匹配':
            return matching()
        calls.append(operation)
        raise provider_error('message-secret', response=provider_response, body={'code': 'body-secret'})

    monkeypatch.setattr(Analyzer, 'structured', structured)
    task = wait_for(obj.store, obj.start(input_for(job, profile), 'test-model'))
    assert task['status'] == 'failed' and task['phase'] == phase
    assert hint in task['error'] and f'HTTP {status}' in task['error']
    assert not any(secret in str(task) for secret in ('message-secret', 'body-secret', 'private-request-id'))
    assert len(calls) == attempts and obj.store.all('boss_draft') == []


@pytest.mark.parametrize(('failure', 'hint'), [('timeout', '请求超时'), ('network', '无法连接 DeepSeek')])
def test_network_error_explains_failure_after_retries(service, monkeypatch, failure, hint):
    import httpx
    from openai import APIConnectionError, APITimeoutError

    obj, job, profile = service
    calls = []
    request = httpx.Request('POST', 'https://api.deepseek.com/chat/completions')

    def fail(*args):
        calls.append(1)
        if failure == 'timeout':
            raise APITimeoutError(request)
        raise APIConnectionError(message='provider-secret', request=request)

    monkeypatch.setattr(Analyzer, 'structured', fail)
    task = wait_for(obj.store, obj.start(input_for(job, profile), 'test-model'))
    assert task['status'] == 'failed' and len(calls) == 3
    assert hint in task['error'] and 'provider-secret' not in str(task)


def test_recovery_marks_interrupted_task_failed_without_resuming(service, monkeypatch):
    obj, _, _ = service
    obj.store.put('boss_preparation', dict(id='interrupted', status='running', phase='composing'))
    monkeypatch.setattr(Analyzer, 'structured', lambda *a: pytest.fail('不应重放任务'))
    obj.recover()
    assert obj.store.get('boss_preparation', 'interrupted')['status'] == 'failed'
    assert obj.store.all('boss_draft') == []


def additional_job(store, suffix, **fields):
    return save_jobs(store, [{
        'url': f'https://www.zhipin.com/job_detail/{suffix}.html', 'title': f'开发工程师 {suffix}',
        'company': '测试公司', 'location': '杭州·西湖区', 'jd': '使用 Python 开发服务', **fields,
    }])[0]


def test_batch_endpoint_uses_one_snapshot_and_prepares_only_passing_jobs(service, monkeypatch):
    from fastapi.testclient import TestClient
    from backend.api.main import create_app

    obj, first, profile = service
    second = additional_job(obj.store, 'second')
    third = additional_job(obj.store, 'third')
    obj.store.put('profile', {**profile, 'preferences': {'cities': ['杭州']}})
    entered, release = Event(), Event()
    seen = []

    def assess(self, operation, schema, instructions, payload):
        assert operation == '真实岗位匹配'  # Manually supplied greeting needs no generated text.
        seen.append(payload['conditions']['cities'])
        if len(seen) == 1:
            entered.set()
            assert release.wait(5)
            return matching()
        return Assessment(grade='信息不足' if len(seen) == 2 else '不匹配', reason='经验待核对')

    monkeypatch.setattr(Analyzer, 'structured', assess)
    with TestClient(create_app(obj.store.root)) as client:
        headers = {'X-Requested-With': 'BossAgent'}
        response = client.post('/api/boss/prepare-batch', headers=headers, json={
            'job_ids': [first['id'], second['id'], third['id']], 'profile_id': profile['id'],
            'greeting_mode': 'manual', 'manual_greeting': '您好',
        })
        assert response.status_code == 200, response.text
        batch = response.json()
        try:
            assert entered.wait(3)
            blocked = client.post('/api/boss/prepare', headers=headers, json={
                'job_id': first['id'], 'profile_id': profile['id'],
            })
            assert blocked.status_code == 400
            obj.store.put('profile', {**profile, 'preferences': {'cities': ['北京']}})
        finally:
            release.set()
        tasks = [wait_for(obj.store, item) for item in batch['preparations']]
        assert [item['batch_index'] for item in tasks] == [0, 1, 2]
        assert {item['batch_id'] for item in tasks} == {batch['id']}
        assert [item['status'] for item in tasks] == ['ready', 'rejected', 'rejected']
        assert [item['assessment']['grade'] for item in tasks] == ['高度匹配', '信息不足', '不匹配']
        assert seen == [['杭州']] * 3
        state = client.get('/api/boss/state').json()
        assert len(state['drafts']) == 1 and state['drafts'][0]['greeting'] == '您好'
        assert state['live_deliveries'] == []


def test_batch_failure_keeps_prior_draft_and_stops_remaining_model_calls(service, monkeypatch):
    from backend.agent.preparation import BatchPreparationInput

    obj, first, profile = service
    second = additional_job(obj.store, 'second')
    third = additional_job(obj.store, 'third')
    calls = []

    def assess(self, operation, schema, instructions, payload):
        calls.append(payload['job']['title'])
        if payload['job']['title'] == first['title']:
            return matching()
        raise TimeoutError()

    monkeypatch.setattr(Analyzer, 'structured', assess)
    batch = obj.start_batch(BatchPreparationInput(job_ids=[first['id'], second['id'], third['id']],
        profile_id=profile['id'], greeting_mode='manual', manual_greeting='您好'), 'test-model')
    complete, failed, unstarted = [wait_for(obj.store, item) for item in batch['preparations']]
    assert complete['status'] == 'ready' and complete['draft_id']
    assert failed['status'] == 'failed' and '超时' in failed['error']
    assert unstarted['status'] == 'failed' and unstarted['phase'] == 'queued' and '未运行' in unstarted['error']
    assert calls == [first['title'], second['title'], second['title'], second['title']]


def test_batch_validates_every_job_before_scheduling_any(service, monkeypatch):
    from pydantic import ValidationError
    from backend.agent.preparation import BatchPreparationInput

    obj, valid, profile = service
    no_jd = additional_job(obj.store, 'no_jd', jd='')
    monkeypatch.setattr(Analyzer, 'structured', lambda *a: pytest.fail('不应调用模型'))
    for invalid in ([valid['id'], valid['id']], [str(index) for index in range(1001)]):
        with pytest.raises(ValidationError):
            BatchPreparationInput(job_ids=invalid, profile_id=profile['id'])
    with pytest.raises(ValueError, match='完整 JD'):
        obj.start_batch(BatchPreparationInput(job_ids=[valid['id'], no_jd['id']], profile_id=profile['id']), 'test-model')
    assert obj.store.all('boss_preparation') == []
