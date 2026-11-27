"""Dedicated Chromium worker: manual QR login and read-only BOSS page operations.

There is intentionally no contact, send, file-upload or private HTTP API action.
"""
import json
import os
import re
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright, TimeoutError as PlaywrightTimeout

from backend.services.boss import HOME, LOGIN, boss_url, browser_url, classify_page, empty_browser, job_identity, save_jobs
from backend.persistence.storage import Store, now


def diagnostic(stage, exc=None):
    """Record error type / Chromium code only; raw errors can contain auth URLs."""
    code = ''
    if exc is not None:
        match = re.search(r'net::(ERR_[A-Z_]+)', str(exc))
        code = match.group(1) if match else type(exc).__name__
    print(json.dumps({'at': now(), 'stage': stage, 'code': code}), flush=True)
    return code


# Only public, rendered DOM content. No __INITIAL_STATE__, cookies or network responses.
DOM_SNAPSHOT = r"""() => {
  const visible = el => !!el && !!el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
  const text = (root, selectors) => {
    for (const s of selectors.split(',')) {
      const el = [...root.querySelectorAll(s.trim())].find(visible);
      if (el?.innerText?.trim()) return el.innerText.trim();
    }
    return '';
  };
  const body = document.body?.innerText || '';
  const signals = {
    challenge: /请完成安全验证|请进行安全验证|访问异常|滑动验证|点击进行验证/.test(body) || /security-check|zpAntispam/.test(location.pathname),
    login: !![...document.querySelectorAll('a,button')].find(el => visible(el) && /^(登录\/注册|登录|扫码登录)$/.test(el.innerText.trim())) || /扫码登录|短信登录/.test(text(document, '.sign-wrap,.login-dialog,.login-register')) || (location.hostname === 'login.zhipin.com' && /验证码登录\/注册|APP扫码登录|扫码登录/.test(body)),
    account: !![...document.querySelectorAll('.nav-figure img, a[href*="/web/geek/resume"], a[href*="/web/geek/chat"]')].find(visible)
  };
  const jobs = [];
  const seen = new Set();
  for (const link of document.querySelectorAll('a[href*="/job_detail/"]')) {
    if (!visible(link) || seen.has(link.href)) continue;
    const card = link.closest('.job-card-wrapper,.job-card-box,.job-primary,.job-card-body,.job-card,li') || link;
    const title = text(card, '.job-name,.job-title,.title-text') || link.innerText.trim().split('\n')[0];
    if (!title) continue;
    seen.add(link.href);
    jobs.push({url:link.href, title, company:text(card,'.company-name,.company-text h3,.company-info h3'),
      salary:text(card,'.salary,.red'),location:text(card,'.job-area,.job-area-wrapper,.area-district'),jd:''});
    if (jobs.length >= 60) break;
  }
  if (/^\/job_detail\/[A-Za-z0-9_-]+\.html$/.test(location.pathname)) {
    const title = text(document,'.job-banner h1,.job-primary .name h1,h1');
    const jd = text(document,'.job-sec-text,.job-detail .text,.job-detail-section .job-sec-text');
    if (title && jd) jobs.unshift({url:location.href,title,jd,
      company:text(document,'.sider-company .company-info a,.company-info .company-name,.company-name,.sider-company .company-info'),
      salary:text(document,'.job-banner .salary,.job-primary .salary'),location:text(document,'.job-banner .text-city,.job-banner .job-area,.job-location .location-address')});
  }
  return {signals,jobs};
}"""


class BrowserWorker:
    def __init__(self, store, context, session_id):
        self.store, self.context, self.session_id = store, context, session_id
        self.page = context.pages[0] if context.pages else context.new_page()
        context.on('page', self.select_page)

    def select_page(self, page):
        self.page = page

    def current(self):
        pages = [p for p in self.context.pages if not p.is_closed()]
        if not pages:
            raise RuntimeError('browser_closed')
        if self.page.is_closed():
            self.page = pages[-1]
        for page in pages:
            try:
                if page.evaluate('() => document.hasFocus()'):
                    self.page = page
                    break
            except Exception:
                continue
        return self.page

    def publish(self, status, url='', message='', finished=None):
        with self.store.tx() as db:
            try:
                state = self.store.get('boss_browser', 'main', db)
            except KeyError:
                state = empty_browser()
            if state.get('session_id') != self.session_id:
                return
            if finished:
                current = self.store.get('boss_command', finished['id'], db)
                if current['status'] != 'running' or state.get('command_id') != finished['id']:
                    return
                self.store.put('boss_command', {**finished, 'status': 'failed' if message else 'done', 'finished_at': now()}, db)
                state.update(busy=False, operation='')
            elif state.get('operation') == 'open':
                state.update(busy=False, operation='')
            state.update(status=status, url=url, message=message, updated_at=now())
            self.store.put('boss_browser', state, db)

    def observe(self):
        page = self.current()
        # Origin-only diagnostics identify tab selection / navigation failures
        # without recording login query strings or page contents.
        origins = []
        for candidate in self.context.pages:
            host = urlsplit(candidate.url).hostname
            origin = host if host in ('www.zhipin.com', 'login.zhipin.com') else ('blank' if candidate.url == 'about:blank' else 'other')
            origins.append({'origin': origin, 'selected': candidate == page})
        signature = json.dumps(origins, sort_keys=True)
        if getattr(self, '_last_origins', None) != signature:
            print(json.dumps({'at': now(), 'stage': 'page_selection', 'pages': origins}), flush=True)
            self._last_origins = signature
        try:
            url = browser_url(page.url)
        except ValueError:
            if page.url == 'about:blank':
                return 'error', '', 'BOSS 页面尚未加载，请点击打开 BOSS / 登录重试', []
            return 'error', '', '请切回 BOSS 官方页面', []
        snapshot = page.evaluate(DOM_SNAPSHOT)
        if urlsplit(url).hostname == 'login.zhipin.com':
            snapshot['jobs'] = []
            if not snapshot['signals'].get('login') and not snapshot['signals'].get('challenge'):
                return 'ready', url, '登录页面尚未显示，请稍后检查登录', []
        status, message = classify_page(snapshot['signals'])
        return status, url, message, snapshot['jobs']

    def claim(self):
        with self.store.tx() as db:
            row = db.execute("SELECT body FROM objects WHERE kind='boss_command' AND json_extract(body,'$.status')='queued' AND json_extract(body,'$.session_id')=? ORDER BY rowid LIMIT 1", (self.session_id,)).fetchone()
            if not row:
                return None
            command = json.loads(row[0])
            command['status'] = 'running'
            self.store.put('boss_command', command, db)
            return command

    def login(self):
        page = self.current()
        # Restore this application's own window; a remembered off-screen or
        # minimized placement must not hide the manual login UI.
        session = self.context.new_cdp_session(page)
        try:
            window = session.send('Browser.getWindowForTarget')
            session.send('Browser.setWindowBounds', {'windowId': window['windowId'], 'bounds': {'windowState': 'normal'}})
            session.send('Browser.setWindowBounds', {'windowId': window['windowId'],
                'bounds': {'left': 40, 'top': 40, 'width': 1280, 'height': 800}})
        finally:
            session.detach()
        page.bring_to_front()
        status, _, _, _ = self.observe()
        if status == 'challenge' or status == 'authenticated':
            return
        if urlsplit(page.url).hostname != 'login.zhipin.com':
            page.goto(LOGIN, wait_until='domcontentloaded', timeout=25000)
        # Navigation only: never check agreements or click registration submission.
        for label in ('APP扫码登录', '扫码登录'):
            tab = page.get_by_text(label, exact=True)
            if tab.count() == 1 and tab.is_visible():
                diagnostic('qr_switch_clicked')
                tab.click(timeout=5000)
                break
        if page.url == 'about:blank':
            raise ValueError('登录导航后仍为空白页')

    def execute(self, command):
        op = command['operation']
        status, url = 'error', ''
        try:
            status, url, message, rows = self.observe()
            if status == 'challenge' and op != 'refresh':
                self.publish(status, url, message, command)
                return
            page = self.current()
            if op == 'login':
                self.login()
            elif op == 'search':
                if status not in ('ready', 'authenticated'):
                    raise ValueError('请先扫码登录')
                search = page.get_by_placeholder('搜索职位、公司', exact=True)
                if search.count() != 1 or not search.is_visible():
                    page.goto(HOME, wait_until='domcontentloaded', timeout=25000)
                    search = page.get_by_placeholder('搜索职位、公司', exact=True)
                search.fill(command['payload']['keyword'], timeout=5000)
                search.press('Enter', timeout=5000)
                page.wait_for_load_state('domcontentloaded', timeout=15000)
            elif op == 'open_job':
                job = self.store.get('boss_job', command['payload']['job_id'])
                _, target = job_identity(job['url'])
                page.goto(target, wait_until='domcontentloaded', timeout=25000)
                page.locator('.job-sec-text').first.wait_for(state='visible', timeout=8000)
            elif op not in ('read', 'refresh'):
                raise ValueError('不支持的浏览器操作')
            status, url, message, rows = self.observe()
            if op in ('read', 'open_job') and status in ('ready', 'authenticated'):
                jobs = save_jobs(self.store, rows)
                if not jobs:
                    raise ValueError('未读取到岗位，请打开岗位列表或详情页后重试')
                if op == 'open_job':
                    target = self.store.get('boss_job', command['payload']['job_id'])['url']
                    if not any(row.get('jd', '').strip() and boss_url(row['url']) == target for row in rows):
                        raise ValueError('该页面未提供完整 JD，请在浏览器中检查详情')
            self.publish(status, url, message, command)
        except PlaywrightTimeout:
            self.publish('error', url, '网页响应超时，请在浏览器中检查页面后重新读取', command)
        except ValueError as exc:
            self.publish(status, url, str(exc), command)
        except Exception:
            self.publish('error', url, '页面结构发生变化或浏览器已关闭，请检查后重试', command)


def main():
    store = Store(Path(sys.argv[1]).resolve())
    session_id = sys.argv[2]
    os.environ['PLAYWRIGHT_BROWSERS_PATH'] = str(store.root / 'browsers')
    try:
        with sync_playwright() as pw:
            if not Path(pw.chromium.executable_path).is_file():
                store.put('boss_browser', {**empty_browser(), 'status': 'error', 'session_id': session_id,
                    'message': '缺少专用浏览器，请先运行 setup.ps1 安装', 'worker_exited': True})
                return
            context = pw.chromium.launch_persistent_context(
                str(store.root / 'chromium-profile'), headless=False, chromium_sandbox=True,
                no_viewport=True, args=['--window-position=40,40', '--window-size=1280,800'])
            worker = BrowserWorker(store, context, session_id)
            diagnostic('browser_started')
            try:
                worker.login()
                status, url, message, _ = worker.observe()
                diagnostic('login_ready' if status in ('login_required', 'authenticated') else 'login_not_ready')
                worker.publish(status, url, message)
            except Exception as exc:
                code = diagnostic('startup_navigation_failed', exc)
                worker.publish('error', '', f'BOSS 页面打开失败（{code}），请点击打开 BOSS / 登录重试')
            last_observed = time.monotonic()
            while context.pages:
                if store.get('boss_browser', 'main').get('session_id') != session_id:
                    break
                command = worker.claim()
                if command:
                    worker.execute(command)
                elif time.monotonic() - last_observed > 5:
                    try:
                        status, url, message, _ = worker.observe()
                        old = store.get('boss_browser', 'main')
                        if old['status'] == 'error':
                            status, message = old['status'], old['message']
                        elif old.get('message') and not message and old['status'] == status:
                            message = old['message']
                        worker.publish(status, url, message)
                    except Exception:
                        # Navigation can destroy the JS execution context. Retry the
                        # next heartbeat; do not close the user's login window.
                        pass
                    last_observed = time.monotonic()
                try:
                    worker.current().wait_for_timeout(250)
                except Exception:
                    if not context.pages:
                        break
            context.close()
    except Exception as exc:
        code = diagnostic('browser_failed', exc)
        if store.get('boss_browser', 'main').get('session_id') == session_id:
            store.put('boss_browser', {**empty_browser(), 'status': 'error', 'session_id': session_id,
                'message': f'专用浏览器未能启动或已断开（{code}）；关闭旧专用窗口后重试', 'worker_exited': True})
        return
    if store.get('boss_browser', 'main').get('session_id') == session_id:
        store.put('boss_browser', {**empty_browser(), 'session_id': session_id})


if __name__ == '__main__':
    main()
