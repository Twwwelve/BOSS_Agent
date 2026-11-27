"""Compatibility and process boundaries affected by the source relocation."""
import os
from pathlib import Path
import runpy
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[1]


def test_asgi_entries_import_from_outside_project_with_same_app(tmp_path):
    env = {**os.environ, 'PYTHONPATH': str(ROOT),
           'BOSS_AGENT_DATA': str(tmp_path / 'data'),
           'PYTHON_KEYRING_BACKEND': 'keyring.backends.null.Keyring'}
    code = '''
from pathlib import Path
from backend.api.main import app, create_app, ROOT
from backend.main import app as old_app, create_app as old_factory
assert app is old_app and create_app is old_factory
assert (ROOT / 'frontend' / 'src' / 'main.tsx').is_file()
assert app.state.store.root == Path(__import__('os').environ['BOSS_AGENT_DATA'])
assert app.state.store.path.name == 'business.sqlite'
assert {'/api/state', '/api/boss/state', '/api/boss/approve'} <= app.openapi()['paths'].keys()
print('ASGI compatibility and root resolution OK')
'''
    result = subprocess.run([sys.executable, '-c', code], cwd=tmp_path, env=env,
                            capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stdout + result.stderr


def test_legacy_browser_cli_dispatches_to_current_worker(monkeypatch):
    from backend.integrations import browser_session
    calls = []
    monkeypatch.setattr(browser_session, 'main', lambda: calls.append('called'))
    runpy.run_module('backend.browser_session', run_name='__main__')
    assert calls == ['called']
