from io import BytesIO
from threading import Event, Thread
from time import monotonic, sleep

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

from backend.api.main import create_app
from backend.integrations.ocr import _layout
from backend.persistence.storage import Store


LOCAL = {'X-Requested-With': 'BossAgent'}


def test_old_ocr_cannot_overwrite_replaced_resume(tmp_path, monkeypatch):
    from backend.integrations.ocr import ResumeOCR
    entered, release = Event(), Event()

    def old_text(_):
        entered.set()
        assert release.wait(3)
        return 'old resume text'

    monkeypatch.setattr('backend.integrations.ocr.read_image', old_text)
    store = Store(tmp_path)
    (tmp_path / 'assets').mkdir()
    reader = ResumeOCR(store)
    monkeypatch.setattr(reader, '_schedule', lambda _: None)
    reader.create({'id': 'cv', 'source': 'UPLOAD', 'confirmed': False, 'images': [{'id': 'old.png'}]},
                  [{'image_id': 'old.png', 'text': ''}])
    worker = Thread(target=reader._extract, args=('cv',))
    worker.start()
    try:
        assert entered.wait(2)
        reader.create({'id': 'cv', 'images': [{'id': 'new.png'}]}, [{'image_id': 'new.png', 'text': 'new native text'}], replacing=True)
    finally:
        release.set()
        worker.join(3)
    assert not worker.is_alive()
    current = store.get('profile', 'cv')
    reader._extract('cv')
    current = store.get('profile', 'cv')
    assert current['text'] == current['ocr_text'] == 'new native text'
    assert current['images'] == [{'id': 'new.png'}] and current['ocr_status'] == 'ready'
    assert store.get('profile_ocr', 'cv')['pages'] == [{'image_id': 'new.png', 'text': 'new native text'}]


def test_ocr_layout_groups_fragments_and_keeps_resume_headings():
    def box(x, y):
        return ((x, y), (x + 100, y), (x + 100, y + 15), (x, y + 15))

    boxes = [box(250, 36), box(10, 5), box(10, 34), box(10, 65), box(10, 84)]
    texts = ['2023–2026', '教育经历', '测试大学', '项目经历：', '数据处理']
    assert _layout(boxes, texts) == '教育经历\n测试大学  2023–2026\n\n项目经历：\n数据处理'


def image_bytes():
    data = BytesIO()
    Image.new('RGB', (80, 60), 'white').save(data, format='PNG')
    return data.getvalue()


def pdf_bytes(include_scan):
    pdf = PdfWriter()
    page = pdf.add_blank_page(100, 100)
    font = DictionaryObject({NameObject('/Type'): NameObject('/Font'), NameObject('/Subtype'): NameObject('/Type1'),
                             NameObject('/BaseFont'): NameObject('/Helvetica')})
    page[NameObject('/Resources')] = DictionaryObject({NameObject('/Font'): DictionaryObject({NameObject('/F1'): font})})
    content = DecodedStreamObject()
    content.set_data(b'BT /F1 10 Tf 10 75 Td (Native PDF text) Tj ET')
    page[NameObject('/Contents')] = content
    if include_scan:
        pdf.add_blank_page(100, 100)
    data = BytesIO()
    pdf.write(data)
    return data.getvalue()


def upload(client, name, data, mime):
    response = client.post('/api/profiles/upload', files=[('files', (name, data, mime))], headers=LOCAL)
    assert response.status_code == 200, response.text
    return response.json()


def profile_state(client, ident):
    return next(item for item in client.get('/api/state').json()['profiles'] if item['id'] == ident)


def wait_for_ocr(client, ident, state):
    deadline = monotonic() + 4
    while monotonic() < deadline:
        profile = profile_state(client, ident)
        if profile.get('ocr_status') == state:
            return profile
        sleep(.01)
    pytest.fail(f'OCR 未进入 {state}')


def test_image_upload_returns_before_local_ocr_and_seeds_editable_text(tmp_path, monkeypatch):
    entered, release = Event(), Event()

    def read_image(path):
        assert path.read_bytes() == image_bytes()
        entered.set()
        assert release.wait(3)
        return '个人简介\nPython 开发经验'

    monkeypatch.setattr('backend.integrations.ocr.read_image', read_image)
    with TestClient(create_app(tmp_path)) as client:
        try:
            profile = upload(client, 'resume.png', image_bytes(), 'image/png')
            assert profile['ocr_status'] == 'pending' and profile['text'] == ''
            assert entered.wait(3)
            assert profile_state(client, profile['id'])['ocr_status'] == 'running'
        finally:
            release.set()
        updated = wait_for_ocr(client, profile['id'], 'ready')
        assert updated['text'] == updated['ocr_text'] == '个人简介\nPython 开发经验'
        assert updated['confirmed'] is True and updated['education'] == 0


@pytest.mark.parametrize('include_scan', [False, True])
def test_pdf_uses_native_text_and_only_ocrs_pages_with_no_text(tmp_path, monkeypatch, include_scan):
    calls = []

    def read_image(path):
        calls.append(path.name)
        return 'Scanned page text'

    monkeypatch.setattr('backend.integrations.ocr.read_image', read_image)
    with TestClient(create_app(tmp_path)) as client:
        profile = upload(client, 'resume.pdf', pdf_bytes(include_scan), 'application/pdf')
        updated = wait_for_ocr(client, profile['id'], 'ready')
        assert updated['text'] == ('Native PDF text\n\nScanned page text' if include_scan else 'Native PDF text')
        assert calls == ([profile['images'][1]['id']] if include_scan else [])
        assert updated['confirmed']


@pytest.mark.parametrize('confirm', [False, True])
def test_ocr_result_never_overwrites_manual_saved_text(tmp_path, monkeypatch, confirm):
    entered, release = Event(), Event()

    def read_image(_path):
        entered.set()
        assert release.wait(3)
        return '识别候选文本'

    monkeypatch.setattr('backend.integrations.ocr.read_image', read_image)
    with TestClient(create_app(tmp_path)) as client:
        try:
            profile = upload(client, 'resume.png', image_bytes(), 'image/png')
            assert entered.wait(3)
            response = client.put(f"/api/profiles/{profile['id']}", headers=LOCAL,
                                  json={'text': '我的手工修改', 'name': '简历', 'confirmed': confirm, 'education': 0})
            assert response.status_code == 200
        finally:
            release.set()
        updated = wait_for_ocr(client, profile['id'], 'ready')
        assert updated['text'] == '我的手工修改' and updated['ocr_text'] == '识别候选文本'
        assert updated['confirmed'] is confirm


def test_ocr_failure_preserves_image_and_can_retry(tmp_path, monkeypatch):
    def fail(_path):
        raise ImportError('private dependency stack trace')

    monkeypatch.setattr('backend.integrations.ocr.read_image', fail)
    with TestClient(create_app(tmp_path)) as client:
        profile = upload(client, 'resume.png', image_bytes(), 'image/png')
        failed = wait_for_ocr(client, profile['id'], 'failed')
        assert '识别' in failed['ocr_error'] and 'private dependency' not in failed['ocr_error']
        assert client.get(profile['images'][0]['url']).content == image_bytes()
        monkeypatch.setattr('backend.integrations.ocr.read_image', lambda path: '重试成功')
        response = client.post(f"/api/profiles/{profile['id']}/ocr/retry", headers=LOCAL)
        assert response.status_code == 200
        updated = wait_for_ocr(client, profile['id'], 'ready')
        assert updated['text'] == '重试成功' and updated['confirmed']


def test_restart_marks_interrupted_ocr_failed_without_confirming(tmp_path, monkeypatch):
    store = Store(tmp_path)
    store.put('profile', {'id': 'interrupted', 'source': 'UPLOAD', 'ocr_status': 'running', 'confirmed': False,
                          'text': 'already saved', 'images': []})
    monkeypatch.setattr('backend.integrations.ocr.read_image', lambda path: pytest.fail('OCR should not run on restart'))
    with TestClient(create_app(tmp_path)) as client:
        failed = wait_for_ocr(client, 'interrupted', 'failed')
        assert failed['text'] == 'already saved' and not failed['confirmed']
