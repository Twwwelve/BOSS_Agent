import io

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from pydantic import ValidationError

from backend.api.main import create_app
from backend.domain.models import JobPreferences, ProfileUpdate


HEADERS = {'X-Requested-With': 'BossAgent'}
BASE = {'name': 'AI 应用开发简历', 'text': '本科，完成过 Python 项目。', 'education': 2, 'confirmed': True}
PREFERENCES = {
    'desired_roles': [' AI 应用开发 ', '后端开发', 'AI 应用开发', ' '],
    'cities': [' 广州 ', '深圳', '广州'],
    'industries': ['企业服务', ' 人工智能 ', '企业服务'],
    'job_type': '全职', 'salary_min': 12000, 'salary_max': 18000, 'salary_unit': 'monthly',
}


def test_preferences_persist_and_old_client_does_not_clear_them(tmp_path, monkeypatch):
    monkeypatch.setattr('backend.api.main.get_key', lambda: '')
    app = create_app(tmp_path)
    with TestClient(app) as client:
        profile = client.post('/api/demo/profile', headers=HEADERS).json()
        response = client.put(f"/api/profiles/{profile['id']}", headers=HEADERS,
                              json={**BASE, 'skills': ' Python、LangGraph \n', 'preferences': PREFERENCES})
        assert response.status_code == 200, response.text
        saved = response.json()
        assert saved['skills'] == 'Python、LangGraph'
        assert saved['preferences'] == {
            **PREFERENCES, 'desired_roles': ['AI 应用开发', '后端开发'],
            'cities': ['广州', '深圳'], 'industries': ['企业服务', '人工智能'],
        }
        assert client.get('/api/state').json()['profiles'][0] == saved
        legacy = client.put(f"/api/profiles/{profile['id']}", headers=HEADERS, json={**BASE, 'name': '改名'})
        assert legacy.status_code == 200
        assert legacy.json()['skills'] == saved['skills']
        assert legacy.json()['preferences'] == saved['preferences']
        assert app.state.store.get('profile', profile['id'])['preferences'] == saved['preferences']
        cleared = client.put(f"/api/profiles/{profile['id']}", headers=HEADERS,
                             json={**BASE, 'skills': '', 'preferences': {}}).json()
        assert cleared['skills'] == ''
        assert cleared['preferences'] == JobPreferences().model_dump()


def test_legacy_profile_read_defaults_do_not_rewrite_history(tmp_path, monkeypatch):
    monkeypatch.setattr('backend.api.main.get_key', lambda: '')
    app = create_app(tmp_path)
    old = {'id': 'old', **BASE, 'images': [{'id': 'sample.png'}], 'source': 'UPLOAD'}
    app.state.store.put('profile', old)
    with TestClient(app) as client:
        exposed = client.get('/api/state').json()['profiles'][0]
        assert exposed['skills'] == ''
        assert exposed['preferences'] == JobPreferences().model_dump()
        assert 'skills' not in app.state.store.get('profile', old['id'])
        assert 'preferences' not in app.state.store.get('profile', old['id'])
        task = client.post('/api/tasks', headers=HEADERS, json={'profile_id': old['id']}).json()
        assert task['profile']['preferences'] == JobPreferences().model_dump()


def test_task_preserves_skills_and_preference_snapshot(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app) as client:
        profile = client.post('/api/demo/profile', headers=HEADERS).json()
        before = client.put(f"/api/profiles/{profile['id']}", headers=HEADERS,
                            json={**BASE, 'skills': 'Python', 'preferences': PREFERENCES}).json()
        task = client.post('/api/tasks', headers=HEADERS, json={'profile_id': profile['id']}).json()
        response = client.put(f"/api/profiles/{profile['id']}", headers=HEADERS,
                              json={**BASE, 'skills': 'Java', 'preferences': {
                                  'cities': ['北京'], 'job_type': '实习',
                                  'salary_min': 200, 'salary_max': 300, 'salary_unit': 'daily',
                              }})
        assert response.status_code == 200
        snapshot = app.state.store.get('task', task['id'])['profile']
        assert snapshot['skills'] == before['skills']
        assert snapshot['preferences'] == before['preferences']
        assert app.state.store.get('profile', profile['id'])['preferences']['salary_unit'] == 'daily'


def test_upload_has_empty_optional_preferences(tmp_path):
    content = io.BytesIO()
    Image.new('RGB', (10, 10), 'white').save(content, format='PNG')
    with TestClient(create_app(tmp_path)) as client:
        response = client.post('/api/profiles/upload', headers=HEADERS,
                               files=[('files', ('cv.png', content.getvalue(), 'image/png'))])
        assert response.status_code == 200
        assert response.json()['skills'] == ''
        assert response.json()['preferences'] == JobPreferences().model_dump()
        assert response.json()['confirmed'] is False


@pytest.mark.parametrize('kind', ['JPEG', 'PNG', 'PDF'])
def test_uploads_are_real_png_files_with_page_order(tmp_path, monkeypatch, kind):
    monkeypatch.setattr('backend.integrations.ocr.read_image', lambda _: 'resume text')
    content = io.BytesIO()
    if kind == 'PDF':
        from pypdf import PdfWriter
        writer = PdfWriter()
        writer.add_blank_page(100, 80)
        writer.add_blank_page(110, 90)
        writer.write(content)
        suffix, mime = 'pdf', 'application/pdf'
    else:
        Image.new('RGB', (20, 15), 'white').save(content, format=kind)
        suffix, mime = ('jpg', 'image/jpeg') if kind == 'JPEG' else ('png', 'image/png')
    with TestClient(create_app(tmp_path)) as client:
        response = client.post('/api/profiles/upload', headers=HEADERS,
                               files=[('files', (f'cv.{suffix}', content.getvalue(), mime))])
        assert response.status_code == 200, response.text
        images = response.json()['images']
        assert len(images) == (2 if kind == 'PDF' else 1)
        for image in images:
            assert image['id'].endswith('.png') and image['name'].endswith('.png')
            raw = client.get(image['url']).content
            assert raw.startswith(b'\x89PNG\r\n\x1a\n')
            with Image.open(io.BytesIO(raw)) as decoded:
                assert decoded.format == 'PNG'


def test_replace_files_preserves_identity_preferences_greeting_and_old_assets(tmp_path, monkeypatch):
    monkeypatch.setattr('backend.integrations.ocr.read_image', lambda _: 'new resume text')
    with TestClient(create_app(tmp_path)) as client:
        payload = io.BytesIO()
        Image.new('RGB', (10, 10), 'white').save(payload, format='PNG')
        profile = client.post('/api/profiles/upload', headers=HEADERS,
                              files=[('files', ('old.png', payload.getvalue(), 'image/png'))]).json()
        saved = client.put(f"/api/profiles/{profile['id']}", headers=HEADERS,
                           json={**BASE, 'skills': 'Python', 'preferences': PREFERENCES, 'greeting': '您好，这是我的简历。'}).json()
        invalid = client.post(f"/api/profiles/{profile['id']}/files", headers=HEADERS,
                              files=[('files', ('bad.jpg', b'not an image', 'image/jpeg'))])
        assert invalid.status_code == 400
        assert client.get(profile['images'][0]['url']).status_code == 200
        before = client.get('/api/state').json()['profiles'][0]
        assert before['images'] == saved['images']
        replaced = client.post(f"/api/profiles/{profile['id']}/files", headers=HEADERS,
                               files=[('files', ('new.png', payload.getvalue(), 'image/png'))])
        assert replaced.status_code == 200, replaced.text
        current = replaced.json()
        assert current['id'] == saved['id'] and current['name'] == saved['name']
        assert current['preferences'] == saved['preferences'] and current['greeting'] == saved['greeting']
        assert current['confirmed'] is False and current['images'] != saved['images']
        assert client.get(saved['images'][0]['url']).status_code == 200
        # Replacing the resume must not silently alter a historical task snapshot.
        assert current['skills'] == 'Python'


def test_profile_greeting_can_change_without_changing_resume_confirmation(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        profile = client.post('/api/demo/profile', headers=HEADERS).json()
        result = client.post(f"/api/profiles/{profile['id']}/greeting", headers=HEADERS, json={'text': '新的预设'})
        assert result.status_code == 200, result.text
        assert result.json()['greeting'] == '新的预设'
        legacy = client.put(f"/api/profiles/{profile['id']}", headers=HEADERS, json=BASE).json()
        assert legacy['greeting'] == '新的预设'
        assert legacy['confirmed'] is True


def test_saving_an_old_jpeg_resume_normalizes_future_materials_and_preserves_task_snapshot(tmp_path):
    app = create_app(tmp_path)
    assets = tmp_path / 'assets'
    Image.new('RGB', (30, 40), 'white').save(assets / 'old.jpg', format='JPEG')
    original = {'id': 'old-cv', **BASE, 'source': 'UPLOAD', 'images': [{'id': 'old.jpg', 'name': 'old.jpg', 'url': '/api/assets/old.jpg'}]}
    app.state.store.put('profile', original)
    with TestClient(app) as client:
        task = client.post('/api/tasks', headers=HEADERS, json={'profile_id': 'old-cv'}).json()
        saved = client.put('/api/profiles/old-cv', headers=HEADERS, json=BASE)
        assert saved.status_code == 200, saved.text
        image = saved.json()['images'][0]
        assert image['id'].endswith('.png') and image['id'] != 'old.jpg'
        assert client.get(image['url']).content.startswith(b'\x89PNG')
        assert client.get('/api/assets/old.jpg').status_code == 200
        assert app.state.store.get('task', task['id'])['profile']['images'] == original['images']


@pytest.mark.parametrize('preferences', [
    {'salary_min': -1}, {'salary_max': 1_000_001}, {'salary_min': True}, {'salary_min': 1.5},
    {'salary_min': 15000, 'salary_max': 10000}, {'salary_unit': 'yearly'}, {'job_type': '兼职'},
    {'cities': '广州'}, {'cities': [None]}, {'cities': ['广' * 41]},
    {'desired_roles': ['岗' * 81]}, {'industries': ['行' * 81]},
    {'industries': [str(index) for index in range(11)]}, {'unknown': 'ignored?'},
])
def test_invalid_preferences_are_rejected(preferences):
    with pytest.raises(ValidationError):
        JobPreferences.model_validate(preferences)


def test_invalid_profile_update_is_atomic(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app) as client:
        profile = client.post('/api/demo/profile', headers=HEADERS).json()
        response = client.put(f"/api/profiles/{profile['id']}", headers=HEADERS,
                              json={**BASE, 'skills': 'x' * 4001, 'preferences': {'salary_min': -1}})
        assert response.status_code == 422
        assert app.state.store.get('profile', profile['id']) == profile
    with pytest.raises(ValidationError):
        ProfileUpdate.model_validate({**BASE, 'skills': None})
