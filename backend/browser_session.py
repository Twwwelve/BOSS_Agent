"""Opt-in visible browser for manual sign-in only. No scraping or sending here."""
import sys
import time
from pathlib import Path
from playwright.sync_api import sync_playwright


def main():
    root=Path(sys.argv[1]).resolve()
    with sync_playwright() as pw:
        browser=pw.chromium.launch_persistent_context(str(root/'browser-profile'),channel='msedge',headless=False)
        page=browser.pages[0] if browser.pages else browser.new_page()
        page.goto('https://www.zhipin.com/',wait_until='domcontentloaded')
        print('仅人工登录模式：没有启用真实自动投递',flush=True)
        while browser.pages:
            try: browser.pages[0].wait_for_timeout(1000)
            except Exception: break
        browser.close()


if __name__=='__main__':
    main()
