"""Keep native OCR out of business tests; opt in explicitly for its smoke tests."""
import pytest


def pytest_addoption(parser):
    parser.addoption('--native-ocr', action='store_true', help='Run actual installed OCR engine checks')


def pytest_configure(config):
    config.addinivalue_line('markers', 'native_ocr: opt-in integration test using the installed OCR engine')


def pytest_collection_modifyitems(config, items):
    if not config.getoption('--native-ocr'):
        for item in items:
            if item.get_closest_marker('native_ocr'):
                item.add_marker(pytest.mark.skip(reason='Use --native-ocr to run the actual OCR engine'))


@pytest.fixture(autouse=True)
def isolate_native_ocr(request, monkeypatch):
    if not request.node.get_closest_marker('native_ocr'):
        # OCR behavior tests override this with their own controlled recognizer.
        monkeypatch.setattr('backend.integrations.ocr.read_image', lambda path: '')
        monkeypatch.setattr('backend.services.resume_facts.model_extract', lambda store, text: None)
