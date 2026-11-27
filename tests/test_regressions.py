import pytest
from tests.test_engine import setup_task
from backend.integrations.adapters import MockAdapter, TransientFailure
from backend.agent.workflow import Engine


def test_stop_wins_over_last_failure(tmp_path, monkeypatch):
    s,t,d,e=setup_task(tmp_path,'image_failure')
    original=MockAdapter.send
    def send(self,action):
        if action['seq']==2 and s.actions(d['id'])[-1]['attempts']==3:
            e.control(t['id'],'stop')
        return original(self,action)
    monkeypatch.setattr(MockAdapter,'send',send)
    s.task_status(t['id'],'ready')
    e.start(t['id']);e.thread.join(10)
    assert s.get('task',t['id'])['status']=='stopped'
    with pytest.raises(ValueError):e.start(t['id'])


def test_graph_does_not_persist_provider_secret(tmp_path,monkeypatch):
    from backend.integrations.ai import Analyzer
    s,t,d,e=setup_task(tmp_path)
    marker='FAKE_SECRET_FOR_TEST_ONLY_ABC123'
    def fail(*args,**kwargs):raise ValueError(marker)
    monkeypatch.setattr(Analyzer,'assess',fail)
    s.task_status(t['id'],'ready')
    e.start(t['id']);e.thread.join(10)
    assert s.get('task',t['id'])['status']=='paused'
    assert marker.encode() not in (tmp_path/'checkpoints.sqlite').read_bytes()
    assert marker.encode() not in s.path.read_bytes()


def test_stop_after_finish_before_cleanup_is_terminal(tmp_path):
    s,t,d,e=setup_task(tmp_path)
    e.active_task=t['id']
    e.finish(t['id'],'paused')
    e.control(t['id'],'stop')
    assert s.get('task',t['id'])['status']=='stopped'


def test_pause_cannot_reverse_pending_stop(tmp_path):
    s,t,d,e=setup_task(tmp_path)
    e.active_task=t['id']
    e.control(t['id'],'stop')
    e.control(t['id'],'pause')
    assert s.get('task',t['id'])['status']=='stopping'
    e.finish(t['id'],'paused')
    assert s.get('task',t['id'])['status']=='stopped'
