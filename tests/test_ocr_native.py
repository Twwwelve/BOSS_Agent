"""Opt-in checks for the actual Windows OCR worker, not a mocked recognizer."""
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest
from PIL import Image, ImageDraw, ImageFont

pytestmark = [pytest.mark.native_ocr, pytest.mark.skipif(sys.platform != 'win32', reason='Windows runtime regression')]
ROOT = Path(os.environ.get('BOSS_OCR_TEST_ROOT', str(Path(__file__).resolve().parents[1])))


def test_native_worker_recognizes_text_without_changing_parent_runtime(tmp_path):
    import ctypes
    mode_before = ctypes.windll.kernel32.GetErrorMode()
    image = Image.new('RGB', (800, 150), 'white')
    ImageDraw.Draw(image).text((25, 35), 'PYTHON OCR 2026', fill='black',
        font=ImageFont.truetype('arial.ttf', 50))
    path = tmp_path / 'ocr.png'
    image.save(path)
    # Also suppress dialogs before running OLD code: the regression must fail silently.
    bootstrap = ('import ctypes,runpy,sys; ctypes.windll.kernel32.SetErrorMode(3); '
                 'worker=sys.argv.pop(1); runpy.run_path(worker,run_name="__main__")')
    result = subprocess.run([sys.executable, '-I', '-B', '-c', bootstrap,
        str(ROOT / 'backend' / 'integrations' / 'ocr.py'), str(path)], capture_output=True, timeout=45,
        creationflags=subprocess.CREATE_NO_WINDOW, encoding='utf-8')
    assert result.returncode == 0, f'OCR worker exited {result.returncode}: {result.stderr}'
    assert 'PYTHON OCR 2026' == ' '.join(json.loads(result.stdout)['text'].split())
    assert json.loads(result.stdout)['blocks']
    assert ctypes.windll.kernel32.GetErrorMode() == mode_before


def test_worker_enables_no_crash_dialogs_and_loads_system_runtime_only_in_child():
    code = r'''
import ctypes, importlib.util, sys
k = ctypes.windll.kernel32
before = k.GetErrorMode()
spec = importlib.util.spec_from_file_location('ocr', sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
assert k.GetErrorMode() == before, 'Import changed server error mode'
m._prepare_windows_worker()
assert k.GetErrorMode() & 3 == 3
k.GetModuleHandleW.restype = ctypes.c_void_p
k.GetModuleFileNameW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_uint]
name = ctypes.create_unicode_buffer(32768)
assert k.GetModuleFileNameW(k.GetModuleHandleW('msvcp140.dll'), name, len(name))
system = ctypes.create_unicode_buffer(32768)
assert k.GetSystemDirectoryW(system, len(system))
assert name.value.casefold() == (system.value + r'\MSVCP140.dll').casefold(), name.value
print('process-local runtime and error mode OK')
'''
    result = subprocess.run([sys.executable, '-I', '-B', '-c', code,
        str(ROOT / 'backend' / 'integrations' / 'ocr.py')], capture_output=True, text=True, timeout=15,
        creationflags=subprocess.CREATE_NO_WINDOW)
    assert result.returncode == 0, result.stderr


def test_native_chinese_resume_retains_text_and_boxes(tmp_path):
    from backend.integrations.ocr import read_image
    font_path = Path('C:/Windows/Fonts/msyh.ttc')
    if not font_path.exists():
        pytest.skip('Chinese fixture font is unavailable')
    image = Image.new('RGB', (1200, 700), 'white')
    draw = ImageDraw.Draw(image)
    font = ImageFont.truetype(str(font_path), 32)
    for index, line in enumerate(['教育背景', '本科毕业', '专业技能', 'Python LangGraph', '项目经历', '岗位助手', '负责工具调用与工作流编排']):
        draw.text((35, 25 + index * 85), line, fill='black', font=font)
    path = tmp_path / 'chinese.png'
    image.save(path)
    result = read_image(path)
    for word in ['本科', 'Python', 'LangGraph', '项目', '工作流']:
        assert word in result
    assert result.blocks and all(item['box'] for item in result.blocks)
