import base64
import hashlib
from io import BytesIO

from PIL import Image
from fastapi.testclient import TestClient

from backend.api.main import create_app
from tests.test_extension import LOCAL, capture, pair


def font_sample():
    output = BytesIO()
    Image.new('RGB', (800, 110), 'white').save(output, 'PNG')
    png = output.getvalue()
    return {'id': hashlib.sha256(png).hexdigest(), 'chars': ''.join(chr(0xe031 + i) for i in range(10)),
            'png': 'data:image/png;base64,' + base64.b64encode(png).decode()}


def test_unknown_font_is_not_guessed_and_calibration_updates_only_matching_font(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        headers, _ = pair(client)
        sample = font_sample()
        payload = capture()
        payload['salary_fonts'] = [sample]
        payload['jobs'][0].update(salary='\ue034\ue031-\ue036\ue031K·\ue032\ue035薪', salary_font=sample['id'])
        result = client.post('/api/extension/capture', headers=headers, json=payload)
        assert result.status_code == 200, result.text
        job = client.get('/api/boss/state').json()['jobs'][0]
        assert job['salary'] == '' and job['salary_status'] == 'pending'
        assert job['salary_raw'] == payload['jobs'][0]['salary']
        assert result.json()['incomplete'] == 1
        fonts = client.get('/api/salary/fonts').json()
        assert fonts[0]['id'] == sample['id']
        assert client.get(fonts[0]['url']).headers['content-type'] == 'image/png'
        assert client.post('/api/salary/fonts/' + sample['id'], headers=headers, json={'digits': '0123456789'}).status_code == 403
        for digits in ('123', '1111111111', 'abcdefghij'):
            assert client.post('/api/salary/fonts/' + sample['id'], headers=LOCAL, json={'digits': digits}).status_code in (400, 422)
        assert client.post('/api/salary/fonts/' + sample['id'], headers=LOCAL, json={'digits': '0123456789'}).status_code == 200
        job = client.get('/api/boss/state').json()['jobs'][0]
        assert job['salary'] == '30-50K·14薪' and job['salary_status'] == 'verified'
        # Replays retain the same body identity even after a font is calibrated.
        assert client.post('/api/extension/capture', headers=headers, json=payload).json()['duplicate']
        # A subsequent unknown/new font must clear the old numeric salary.
        payload['capture_id'] = 'b' * 32
        payload['salary_fonts'] = []
        payload['jobs'][0]['salary_font'] = ''
        assert client.post('/api/extension/capture', headers=headers, json=payload).status_code == 200
        job = client.get('/api/boss/state').json()['jobs'][0]
        assert not job['salary'] and job['salary_status'] == 'pending'


def test_sample_hash_validation_and_legacy_encoded_salary(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        headers, _ = pair(client)
        payload = capture()
        sample = font_sample()
        sample['id'] = '0' * 64
        payload['salary_fonts'] = [sample]
        assert client.post('/api/extension/capture', headers=headers, json=payload).status_code == 400
        assert not client.get('/api/boss/state').json()['jobs']
        payload.pop('salary_fonts')
        payload['jobs'][0]['salary'] = '\ue031-\ue032K'
        assert client.post('/api/extension/capture', headers=headers, json=payload).status_code == 200
        assert client.get('/api/boss/state').json()['jobs'][0]['salary'] == ''
