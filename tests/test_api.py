from fastapi.testclient import TestClient
from backend.api.main import create_app

HEADERS={'X-Requested-With':'BossAgent'}


def test_local_guard_and_snapshots(tmp_path):
    app=create_app(tmp_path)
    with TestClient(app) as c:
        assert c.post('/api/demo/profile').status_code==403
        assert c.post('/api/demo/profile',headers={**HEADERS,'Origin':'https://evil.example'}).status_code==403
        p=c.post('/api/demo/profile',headers=HEADERS).json()
        r=c.post('/api/tasks',headers=HEADERS,json={'profile_id':p['id']})
        assert r.status_code==200,r.text
        task=r.json()
        c.put('/api/profiles/'+p['id'],headers=HEADERS,json={'name':'changed','text':'changed','education':2,'confirmed':True})
        assert app.state.store.get('task',task['id'])['profile']['text']!= 'changed'
        assert c.post('/api/tasks/'+task['id']+'/stop',headers=HEADERS).status_code==200
        assert c.post('/api/tasks/'+task['id']+'/resume',headers=HEADERS).status_code==400


def test_mock_mode_only_and_event_dedupe(tmp_path):
    with TestClient(create_app(tmp_path)) as c:
        p=c.post('/api/demo/profile',headers=HEADERS).json()
        assert c.post('/api/tasks',headers=HEADERS,json={'profile_id':p['id'],'mode':'REAL'}).status_code==422
        c.post('/api/demo/messages',headers=HEADERS);c.post('/api/demo/messages',headers=HEADERS)
        state=c.get('/api/state').json()
        assert len(state['events'])==6
        assert not state['capabilities']['real_send']
        assert all('api_key' not in k for k in state['settings'])


def test_upload_requires_confirmation(tmp_path):
    import io
    from PIL import Image
    b=io.BytesIO();Image.new('RGB',(10,10),'white').save(b,format='PNG')
    with TestClient(create_app(tmp_path)) as c:
        p=c.post('/api/profiles/upload',headers=HEADERS,files=[('files',('a.png',b.getvalue(),'image/png'))]).json()
        assert p['confirmed'] is False
        assert c.post('/api/tasks',headers=HEADERS,json={'profile_id':p['id']}).status_code==400
