import pytest

from backend.integrations.ai import Analyzer, AssessmentEvidenceError, real_hard_conditions
from backend.domain.models import Assessment, Greeting


def job(**fields):
    return dict(title='Python 开发工程师', company='测试公司', jd='使用 Python 开发服务',
                location='广州·天河区', salary='15-25K', salary_status='plain', **fields)


def conditions(**fields):
    return {'job_type': '不限', 'city': '', 'salary_min': 0, **fields}


@pytest.mark.parametrize('title', [
    'Ai 大模型工程师（实习岗）',
    '模型训练实习助理',
    'AI实习生-广州',
    'AI开发（实习）',
    '后台开发实习生（AI应用/AIAgent/Skills）',
])
def test_explicit_internship_title_variants_pass_type_filter(title):
    actual = {**job(), 'title': title}
    assert real_hard_conditions({}, actual, conditions(job_type='实习')) is None


@pytest.mark.parametrize(('title', 'jd'), [
    ('模型开发工程师', '岗位福利：实习期满转正。'),
    ('AI开发（不招实习生）', '使用 Python 开发服务'),
    ('AI开发（非实习岗）', '使用 Python 开发服务'),
    ('不招实习生', '使用 Python 开发服务'),
    ('实习生导师', '负责指导实习生'),
    ('实习生 导师（Python）', '负责指导实习生'),
    ('实习生培训讲师', '负责指导实习生'),
    ('实习生-导师', '负责指导实习生'),
    ('实习生（导师）', '负责指导实习生'),
    ('AI开发（不是实习岗）', '使用 Python 开发服务'),
    ('AI开发（全职/实习岗）', '使用 Python 开发服务'),
    ('AI实习生/全职', '使用 Python 开发服务'),
])
def test_negated_or_supervisory_titles_and_benefits_do_not_establish_internship(title, jd):
    actual = {**job(), 'title': title, 'jd': jd}
    result = real_hard_conditions({}, actual, conditions(job_type='实习'))
    assert result.grade == '信息不足'
    assert '未核实岗位是全职还是实习' in result.gaps


@pytest.mark.parametrize(('jd', 'expected_type', 'grade'), [
    ('工作类型：全职', '实习', '不匹配'),
    ('工作类型：全职', '全职', None),
    ('工作类型：实习\n职位类型：全职', '实习', '信息不足'),
])
def test_explicit_labeled_types_override_title_and_conflicts_remain_unknown(jd, expected_type, grade):
    actual = {**job(), 'title': 'AI开发实习岗', 'jd': jd}
    result = real_hard_conditions({}, actual, conditions(job_type=expected_type))
    assert (result.grade if result else None) == grade


def test_multiple_cities_are_alternatives_and_no_city_is_unrestricted():
    candidate = {'text': 'Python', 'education': 2}
    assert real_hard_conditions(candidate, job(), conditions(cities=['深圳', '广州市'])) is None
    assert real_hard_conditions(candidate, job(), conditions(cities=[])) is None
    result = real_hard_conditions(candidate, job(), conditions(cities=['深圳', '上海']))
    assert result.grade == '不匹配'


@pytest.mark.parametrize(('salary', 'unit', 'minimum', 'grade'), [
    ('100-180元/天', 'daily', 180, None),
    ('100-180元/天', 'daily', 181, '不匹配'),
    ('100-180元/天', 'monthly', 4000, '信息不足'),
    ('15-25K', 'daily', 150, '信息不足'),
    ('15-25K', 'monthly', 26000, None),
    ('15-25K', 'monthly', 26001, '不匹配'),
])
def test_salary_units_are_not_silently_converted(salary, unit, minimum, grade):
    actual = {**job(), 'salary': salary}
    result = real_hard_conditions({}, actual, conditions(salary_min=minimum, salary_unit=unit))
    assert (result.grade if result else None) == grade


def test_skills_are_match_evidence_but_preferences_are_not(monkeypatch):
    profile = {'text': '本科毕业', 'education': 2, 'skills': '使用 Python 开发服务',
               'preferences': {'industries': ['医疗'], 'desired_roles': ['高级架构师']}}
    analyzer = Analyzer(None, 'deepseek')
    payloads = []

    def response(operation, schema, instructions, payload):
        payloads.append(payload)
        return Assessment(grade='高度匹配', reason='技能相关', evidence=[
            {'jd_quote': '使用 Python 开发服务', 'profile_quote': '使用 Python 开发服务'}])

    monkeypatch.setattr(analyzer, 'structured', response)
    result = analyzer.assess_real(profile, job(), conditions(industries=['医疗']))
    assert result.grade == '高度匹配'
    assert '使用 Python 开发服务' in payloads[0]['profile']
    assert '医疗' not in payloads[0]['profile'] and '高级架构师' not in payloads[0]['profile']
    assert payloads[0]['conditions']['industries'] == ['医疗']

    monkeypatch.setattr(analyzer, 'structured', lambda *args: Assessment(grade='高度匹配', reason='错误引用期望', evidence=[
        {'jd_quote': '使用 Python 开发服务', 'profile_quote': '高级架构师'}]))
    with pytest.raises(AssessmentEvidenceError):
        analyzer.assess_real(profile, job(), conditions())


def test_greeting_can_cite_confirmed_skills_and_reviews_same_facts(monkeypatch):
    profile = {'text': '本科毕业', 'skills': '熟悉 Python', 'preferences': {'industries': ['医疗']}}
    analyzer = Analyzer(None, 'deepseek')
    inputs = []

    def response(operation, schema, instructions, payload):
        inputs.append(payload)
        if schema is Greeting:
            return Greeting(text='您好，我熟悉 Python，期待沟通。', claims=['熟悉 Python'])
        return Assessment(grade='高度匹配', reason='技能有据')

    monkeypatch.setattr(analyzer, 'structured', response)
    assert '熟悉 Python' in analyzer.greeting(profile, job(), {'greeting_mode': 'ai'})
    assert len(inputs) == 2
    assert all('熟悉 Python' in value['profile'] and '医疗' not in value['profile'] for value in inputs)
