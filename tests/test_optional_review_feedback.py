import pytest
from fastapi.testclient import TestClient
from backend.api.main import create_app
from backend.domain.models import Assessment, JobPreferences
from backend.integrations.ai import Analyzer, real_hard_conditions
from backend.services.review_feedback import feedback_examples
from tests.test_boss import uploaded_profile
from tests.test_extension import LOCAL
from backend.agent.preparation import application_profile


@pytest.mark.parametrize('title', ['AI销售顾问', '电话销售', '直播带货主播', '主播', '销售工程师'])
def test_commercial_roles_are_rejected_before_model(title):
    result = real_hard_conditions({}, {'title': title, 'jd': '负责销售或直播'}, {})
    assert result.grade == '不匹配'


@pytest.mark.parametrize('title', ['医疗Agent开发实习生', '工业人工智能研发工程师', '销售预测算法工程师', '数字人主播算法工程师', '销售数据分析师'])
def test_cross_industry_technical_roles_are_not_keyword_rejected(title):
    assert real_hard_conditions({}, {'title': title, 'jd': '开发 Agent 工作流'}, {**JobPreferences().model_dump(), 'city': ''}) is None


@pytest.mark.parametrize('reasons,other', [([], ''), (['不接受大小周', '不接受频繁出差'], ''), (['其他'], '不考虑长期驻场')])
def test_optional_rejection_deletes_job_and_only_reasoned_feedback_is_learned(tmp_path, reasons, other):
    with TestClient(create_app(tmp_path)) as client:
        store = client.app.state.store
        profile = uploaded_profile(client)
        profile = application_profile(store, store.get('profile', profile['id']))
        job = {'id': 'job', 'source': 'BOSS', 'url': 'https://www.zhipin.com/job_detail/job.html', 'title': 'AI销售顾问', 'company': '公司', 'jd': '岗位实行大小周，需要频繁出差', 'salary': '100-200元/天', 'location': '广州'}
        store.put('boss_job', job)
        row = {'id': 'review', 'job_id': 'job', 'profile_id': profile['id'], 'status': 'rejected', 'assessment': {'grade': '信息不足', 'reason': '安排待确认'}, 'job_snapshot': job, 'profile_snapshot': profile, 'conditions': {**profile.get('preferences', JobPreferences().model_dump()), 'city': ''}}
        store.put('boss_preparation', row)
        body = {'confirmed': True, 'decision': 'reject', 'reasons': reasons, 'other_reason': other}
        result = client.post('/api/boss/preparations/review/review', headers=LOCAL, json=body)
        assert result.status_code == 200, result.text
        assert result.json()['manual_review']['decision'] == 'reject'
        with pytest.raises(KeyError): store.get('boss_job', 'job')
        saved = feedback_examples(store, profile['id'])
        assert len(saved) == bool(reasons)
        if saved:
            assert saved[0]['reasons'] == reasons
            assert 'jd' not in saved[0] and '公司' not in str(saved[0])
        assert feedback_examples(store, 'another-profile') == []
        assert client.post('/api/boss/preparations/review/review', headers=LOCAL, json=body).status_code == 200
        assert len(feedback_examples(store, profile['id'])) == bool(reasons)


def test_other_requires_text_without_changing_anything(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        result = client.post('/api/boss/preparations/absent/review', headers=LOCAL,
            json={'confirmed': True, 'decision': 'reject', 'reasons': ['其他']})
        assert result.status_code == 422
        assert not client.app.state.store.all('boss_review_feedback')


def test_matching_receives_only_current_profile_feedback(tmp_path, monkeypatch):
    from backend.persistence.storage import Store
    store = Store(tmp_path)
    store.put('boss_review_feedback', {'id': 'own', 'profile_id': 'p', 'reasons': ['不接受大小周']})
    store.put('boss_review_feedback', {'id': 'foreign', 'profile_id': 'other', 'reasons': ['薪资不合适']})
    analyzer = Analyzer(store, 'deepseek')
    def request(operation, schema, instructions, payload):
        assert [row['id'] for row in payload['review_examples']] == ['own']
        assert '单次拒绝不是全行业禁令' in instructions
        return Assessment(grade='可以尝试', reason='技术方向相关', evidence=[{'jd_quote': 'Python', 'profile_quote': 'Python'}])
    monkeypatch.setattr(analyzer, '_request_model', request)
    result = analyzer.assess_real({'id': 'p', 'text': 'Python'}, {'title': '工业Agent开发', 'jd': 'Python'}, {**JobPreferences().model_dump(), 'city': ''})
    assert result.grade == '可以尝试'
