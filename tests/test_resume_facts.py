from backend.services.resume_facts import Facts, extract_facts, apply_facts
from backend.persistence.storage import Store
from backend.integrations.ai import Analyzer, GreetingReviewError
from backend.domain.models import Greeting, Assessment
import pytest


def test_two_column_resume_keeps_projects_and_skills_in_their_sections():
    from backend.integrations.ocr import _layout
    def box(x, y): return [[x, y], [x+140, y], [x+140, y+20], [x, y+20]]
    texts = ['专业技能', '项目经历', 'Python', '岗位助手', 'LangGraph', '负责工具调用']
    boxes = [box(10, 10), box(400, 10), box(10, 50), box(400, 50), box(10, 90), box(400, 90)]
    text = _layout(boxes, texts)
    assert text.index('LangGraph') < text.index('项目经历')
    assert '岗位助手\n负责工具调用' in text


def test_legacy_backfill_preserves_manual_values_and_does_not_need_upload(tmp_path, monkeypatch):
    from backend.integrations.ocr import ResumeOCR
    store = Store(tmp_path)
    (tmp_path / 'assets').mkdir(exist_ok=True)
    (tmp_path / 'assets' / 'old.png').write_bytes(b'fixture')
    store.put('profile', {'id': 'old', 'source': 'UPLOAD', 'confirmed': True, 'education': 3, 'skills': '手工技能', 'text': '本科毕业\nPython\n项目经历\n岗位助手\n使用 LangGraph', 'images': [{'id': 'old.png'}]})
    reader = ResumeOCR(store)
    monkeypatch.setattr(reader, '_schedule', lambda _: None)
    reader.backfill()
    reader._extract('old')
    profile = store.get('profile', 'old')
    assert profile['confirmed'] and profile['education'] == 3 and profile['skills'] == '手工技能'
    assert '岗位助手' in profile['projects'] and profile['resume_layout']['pages'][0]['page'] is None


def test_partial_model_quotes_cannot_drop_project_section_details(tmp_path, monkeypatch):
    text = '项目经历\n项目A\n负责工具调用\n实现异常恢复\n\n项目B\n搭建数据库\n实现索引优化\n专业技能\nPython'
    monkeypatch.setattr('backend.services.resume_facts.model_extract', lambda *_: Facts.model_validate({'projects': [{'value': '项目A', 'quote': '项目A\n负责工具调用'}]}))
    facts = extract_facts(Store(tmp_path), text)
    profile = {}
    apply_facts(profile, text, facts)
    assert '项目B' in profile['projects'] and '实现索引优化' in profile['projects'] and '实现异常恢复' in profile['projects']
    assert '专业技能' not in profile['projects']


def test_explicit_reparse_does_not_reuse_legacy_summary(tmp_path, monkeypatch):
    from backend.integrations.ocr import ResumeOCR
    store = Store(tmp_path)
    (tmp_path / 'assets').mkdir()
    store.put('profile', {'id': 'old', 'source': 'UPLOAD', 'confirmed': True, 'education': 2, 'skills': '', 'text': '旧摘要', 'ocr_status': 'ready', 'images': [{'id': 'old.png'}]})
    store.put('profile_ocr', {'id': 'old', 'pages': [{'image_id': 'old.png', 'text': '旧摘要'}], 'auto_seed': False, 'generation': 'old'})
    reader = ResumeOCR(store)
    monkeypatch.setattr(reader, '_schedule', lambda _: None)
    calls = []
    def recognize(path):
        calls.append(path.name)
        return '项目经历\n完整项目A\n完整职责\n\n完整项目B\n完整成果'
    monkeypatch.setattr('backend.integrations.ocr.read_image', recognize)
    reader.retry('old', reparse=True)
    reader._extract('old')
    profile = store.get('profile', 'old')
    assert calls == ['old.png']
    assert '完整项目B' in profile['projects']
    assert profile['text'] == '旧摘要'  # Preserve user edits separately.
    from backend.integrations.ai import profile_facts
    assert '完整项目B' in profile_facts(profile)


def test_facts_reject_invented_evidence_and_preserve_manual_fields(tmp_path, monkeypatch):
    text = '本科毕业\nPython\n项目经历\n岗位助手\n使用 LangGraph 做工作流编排'
    monkeypatch.setattr('backend.services.resume_facts.model_extract', lambda *_: Facts.model_validate({
        'education': {'value': '博士', 'quote': '虚构博士毕业'},
        'skills': [{'value': 'Rust', 'quote': '熟悉 Rust'}],
        'projects': [{'value': '虚构项目', 'quote': '虚构项目'}]}))
    result = extract_facts(Store(tmp_path), text)
    assert result['education']['value'] == '本科'
    assert 'Rust' not in str(result)
    assert result['projects'][0]['quote'] in text
    profile = {'education': 3, 'skills': '人工技能', 'projects': '人工项目', 'manual_fields': ['education', 'skills', 'projects']}
    apply_facts(profile, text, result)
    assert profile['education'] == 3 and profile['skills'] == '人工技能' and profile['projects'] == '人工项目'


def test_greeting_allows_paraphrasing_but_rejects_fabricated_claims(tmp_path, monkeypatch):
    analyzer = Analyzer(Store(tmp_path), 'deepseek', 'deepseek-flash')
    profile = {'text': '使用 LangGraph 实现任务编排。', 'projects': '使用 LangGraph 实现任务编排。'}
    def model(operation, schema, *args):
        return Greeting(text='你好，我做过 LangGraph 工作流，想聊聊这个岗位。', claims=['使用 LangGraph 实现任务编排。']) if schema is Greeting else Assessment(grade='高度匹配', reason='有据')
    monkeypatch.setattr(analyzer, '_request_model', model)
    assert '工作流' in analyzer.greeting(profile, {'title': 'Agent开发', 'jd': '工作流'}, {'greeting_mode': 'ai'})
    def bad(operation, schema, *args):
        return Greeting(text='我独立负责百万用户系统', claims=['使用 LangGraph 实现任务编排。']) if schema is Greeting else Assessment(grade='不匹配', reason='没有百万用户证据')
    monkeypatch.setattr(analyzer, '_request_model', bad)
    with pytest.raises(GreetingReviewError):
        analyzer.greeting(profile, {'title': 'Agent开发', 'jd': ''}, {'greeting_mode': 'ai'})
