from fastapi.testclient import TestClient
from backend.api.main import create_app
from tests.test_extension import LOCAL


def test_flash_is_fixed_and_saved_key_never_returned(tmp_path, monkeypatch):
    saved = []
    monkeypatch.setattr('backend.api.main.get_key', lambda: 'fixture-secret')
    monkeypatch.setattr('backend.api.main.keyring.set_password', lambda service, name, value: saved.append(value))
    with TestClient(create_app(tmp_path)) as client:
        client.app.state.store.put('settings', {'id': 'main', 'model': 'old-model'})
        state = client.get('/api/state').json()
        assert state['settings']['model'] == 'deepseek-flash'
        assert state['settings']['has_key']
        assert 'fixture-secret' not in str(state)
        assert client.post('/api/settings', headers=LOCAL, json={'model': 'other-model'}).status_code == 422
        response = client.post('/api/settings', headers=LOCAL, json={'api_key': 'fixture-new-secret'})
        assert response.status_code == 200
        assert saved == ['fixture-new-secret']
        assert response.json() == {'model': 'deepseek-flash', 'has_key': True}
