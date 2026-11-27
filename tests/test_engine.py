import time
from datetime import datetime, timezone, timedelta
import pytest
from backend.persistence.storage import Store, QuotaReached
from backend.domain.models import TaskConfig
from backend.integrations.adapters import fixture_jobs, MockAdapter, TransientFailure, UncertainResult
from backend.agent.workflow import Engine


def setup_task(tmp_path, fault='none', ident='t1', limit=3, daily_limit=10):
    store=Store(tmp_path)
    config=TaskConfig(profile_id='p',fault=fault,limit=limit,daily_limit=daily_limit).model_dump()
    task=dict(id=ident,name='test',status='running',config=config,profile=dict(id='p',text='本科 Python LangGraph',education=2,
        images=[{'id':'page1'},{'id':'page2'}]),model='deepseek-flash',success_count=0,error='',jobs=fixture_jobs(config))
    store.put('task',task)
    did=store.add_delivery(ident,task['jobs'][0],{'grade':'高度匹配','reason':'test'},'你好')
    return store,task,store.deliveries(ident)[0],Engine(store,retry_delays=(0,0),step_delay=0)


def test_partial_is_not_success_and_resume_only_missing(tmp_path):
    store,task,d,e=setup_task(tmp_path,'image_failure')
    with pytest.raises(TransientFailure): e.deliver(task,d)
    assert store.get('task',task['id'])['success_count']==0
    assert [a['status'] for a in store.actions(d['id'])]==['CONFIRMED','CONFIRMED','FAILED']
    assert store.actions(d['id'])[-1]['attempts']==3
    MockAdapter(store,task).resolve()
    # Separate Engine instance models a restarted process using disk ledger.
    Engine(Store(tmp_path),retry_delays=(0,0),step_delay=0).deliver(task,d)
    assert store.get('task',task['id'])['success_count']==1
    assert [a['attempts'] for a in store.actions(d['id'])]==[1,1,4]


def test_lost_receipt_does_not_duplicate(tmp_path):
    store,t,d,e=setup_task(tmp_path,'receipt_lost')
    e.deliver(t,d)
    with store.tx() as db:
        assert db.execute('SELECT count(*) FROM send_log').fetchone()[0]==3
    assert store.get('task',t['id'])['success_count']==1


def test_unknown_stops_and_keeps_reservation(tmp_path):
    store,t,d,e=setup_task(tmp_path,'unknown')
    with pytest.raises(UncertainResult): e.deliver(t,d)
    with pytest.raises(UncertainResult): e.deliver(t,d)
    assert [a['attempts'] for a in store.actions(d['id'])]==[1,1,0]
    assert store.get('task',t['id'])['success_count']==0
    MockAdapter(store,t).resolve()
    e.deliver(t,d)
    assert store.get('task',t['id'])['success_count']==1


def test_finalize_is_idempotent(tmp_path):
    s,t,d,e=setup_task(tmp_path)
    e.deliver(t,d)
    s.finalize(d['id']); s.finalize(d['id'])
    assert s.get('task',t['id'])['success_count']==1


def test_cannot_finalize_without_all_steps(tmp_path):
    s,t,d,e=setup_task(tmp_path)
    s.reserve(d['id'],t['config'])
    s.ensure_actions(d['id'],'hello',t['profile']['images'])
    s.set_action(s.actions(d['id'])[0]['id'],'CONFIRMED')
    with pytest.raises(ValueError): s.finalize(d['id'])


def test_dedup_and_quota_across_tasks(tmp_path):
    s,t,d,e=setup_task(tmp_path,daily_limit=1)
    e.deliver(t,d)
    s,t2,d2,e2=setup_task(tmp_path,ident='t2',daily_limit=1)
    assert s.reserve(d2['id'],t2['config']) is False
    other=s.add_delivery(t2['id'],t2['jobs'][1],{'grade':'可以尝试'},'hi')
    with pytest.raises(QuotaReached): s.reserve(other,t2['config'])


def test_midnight_attribution_does_not_move(tmp_path):
    s,t,d,e=setup_task(tmp_path)
    before=datetime(2026,11,9,15,59,tzinfo=timezone.utc)
    s.reserve(d['id'],t['config'],before)
    s.reserve(d['id'],t['config'],before+timedelta(minutes=2))
    assert s.deliveries()[0]['quota_day']=='2026-11-09'


def test_stopped_partial_job_blocks_new_task(tmp_path):
    s,t,d,e=setup_task(tmp_path,'image_failure')
    with pytest.raises(TransientFailure): e.deliver(t,d)
    s.task_status(t['id'],'stopped')
    s,t2,d2,e2=setup_task(tmp_path,ident='t2')
    assert not s.reserve(d2['id'],t2['config'])


def test_workflow_persists_and_resume_does_not_repeat_analysis(tmp_path):
    s,t,d,e=setup_task(tmp_path,'image_failure')
    s.task_status(t['id'],'ready')
    e.start(t['id']); e.thread.join(10)
    assert s.get('task',t['id'])['status']=='paused'
    assert (tmp_path/'checkpoints.sqlite').exists()
    MockAdapter(s,t).resolve()
    e.start(t['id']); e.thread.join(10)
    assert s.get('task',t['id'])['status']=='completed'
    assert s.get('task',t['id'])['success_count']==2


def test_restart_requires_manual_resume(tmp_path):
    s,t,d,e=setup_task(tmp_path)
    s.recover()
    assert s.get('task',t['id'])['status']=='paused'


def test_pause_finishes_current_action_only(tmp_path):
    s,t,d,e=setup_task(tmp_path)
    class PausingAdapter(MockAdapter):
        def send(self,a):
            super().send(a)
            s.task_status(t['id'],'pausing')
    from backend.agent.workflow import PauseRequested
    with pytest.raises(PauseRequested): e.deliver(t,d,PausingAdapter(s,t))
    assert [a['status'] for a in s.actions(d['id'])]==['CONFIRMED','PENDING','PENDING']


def test_72_hour_expiry(tmp_path):
    s,t,d,e=setup_task(tmp_path)
    e.deliver(t,d)
    future=datetime.now(timezone.utc)+timedelta(hours=73)
    s,t2,d2,e2=setup_task(tmp_path,ident='t2')
    assert s.reserve(d2['id'],t2['config'],future)
