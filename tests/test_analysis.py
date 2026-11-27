import pytest
from backend.integrations.ai import Analyzer
from backend.persistence.storage import Store
from backend.domain.models import TaskConfig


@pytest.mark.parametrize('degree,minimum,salary,skills,expected',[
    (2,2,20000,'Python LangGraph','高度匹配'),
    (2,2,20000,'Python','可以尝试'),
    (2,2,20000,'Java','信息不足'),
    (2,3,20000,'Python LangGraph','不匹配'),
    (0,2,20000,'Python LangGraph','信息不足'),
    (3,2,20000,'Python LangGraph','高度匹配'),
    (1,2,20000,'Python LangGraph','不匹配'),
    (4,3,20000,'Python','可以尝试'),
    (2,2,14000,'Python','可以尝试'),
    (2,2,13999,'Python','不匹配'),
    (2,2,None,'Python','可以尝试'),
    (2,2,15000,'Python','可以尝试'),
    (3,3,50000,'Python LangGraph','高度匹配'),
    (1,1,20000,'Python','可以尝试'),
    (0,0,20000,'Python','可以尝试'),
    (4,4,20000,'LangGraph','可以尝试'),
    (2,2,13000,'Python LangGraph','不匹配'),
    (3,4,20000,'Python','不匹配'),
    (0,3,20000,'Java','信息不足'),
    (2,2,20000,'Python LangGraph Kubernetes','高度匹配'),
])
def test_labeled_demo_baseline(tmp_path,degree,minimum,salary,skills,expected):
    a=Analyzer(Store(tmp_path),'demo')
    job={'jd':'Python LangGraph 工作','job_type':'全职','education':minimum,'salary_max':salary}
    result=a.assess({'education':degree,'text':skills},job,TaskConfig(profile_id='x').model_dump())
    assert result.grade==expected
    assert all(e.jd_quote in job['jd'] and e.profile_quote in skills for e in result.evidence)


@pytest.mark.parametrize('message,kind',[
    ('明天可以面试吗？','面试邀请'),('面试改到周五','面试改期'),('面试取消','面试取消'),
    ('目前暂不安排面试','普通回复'),('岗位不合适','拒绝'),('请发简历','索要材料'),
    ('明天有空吗？','待确认'),('收到，谢谢','普通回复'),('方便电话聊聊吗','待确认'),('请补充简历','索要材料'),
])
def test_demo_message_baseline(tmp_path,message,kind):
    result=Analyzer(Store(tmp_path),'demo').classify(message)
    assert result.kind==kind
    assert result.important==(kind!='普通回复')


def test_deepseek_evidence_must_exist(tmp_path,monkeypatch):
    from backend.domain.models import Assessment
    a=Analyzer(Store(tmp_path),'deepseek')
    monkeypatch.setattr(a,'structured',lambda *args:Assessment(grade='高度匹配',reason='bad',evidence=[{'jd_quote':'幻觉','profile_quote':'幻觉'}]))
    with pytest.raises(ValueError,match='原文'):
        a.assess({'education':2,'text':'Python'},{'jd':'Python','job_type':'全职','education':2,'salary_max':20000},TaskConfig(profile_id='x').model_dump())
