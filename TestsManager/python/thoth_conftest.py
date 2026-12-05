# thoth:lib name=conftest version=1
"""pytest configuration for Thoth-recorded tests (written by Thoth Tests Manager).

Provides the `page` fixture used by generated tests and makes thot/lib importable.

Environment:
  THOTH_HEADED=1        show the browser window
  THOTH_SLOWMO=<ms>     slow down every Playwright action
  THOTH_VIEWPORT=WxH    viewport size in CSS px (default 1280x800)
  THOTH_DPR=<n>         device scale factor (default 1)
  THOTH_BROWSER=<name>  chromium (default), firefox or webkit
"""
import os
import sys

import pytest

THOT_DIR = os.path.dirname(os.path.abspath(__file__))
LIB_DIR = os.path.join(THOT_DIR, "lib")
if LIB_DIR not in sys.path:
    sys.path.insert(0, LIB_DIR)


def _viewport():
    raw = os.environ.get("THOTH_VIEWPORT", "1280x800").lower().replace(" ", "")
    try:
        width, height = (int(v) for v in raw.split("x", 1))
        return {"width": width, "height": height}
    except ValueError:
        return {"width": 1280, "height": 800}


@pytest.fixture(scope="session")
def browser():
    from playwright.sync_api import sync_playwright

    with sync_playwright() as playwright:
        launcher = getattr(playwright, os.environ.get("THOTH_BROWSER", "chromium"))
        instance = launcher.launch(
            headless=os.environ.get("THOTH_HEADED") != "1",
            slow_mo=float(os.environ.get("THOTH_SLOWMO", "0") or 0),
        )
        yield instance
        instance.close()


@pytest.fixture
def page(browser):
    context = browser.new_context(
        viewport=_viewport(),
        device_scale_factor=float(os.environ.get("THOTH_DPR", "1") or 1),
    )
    page = context.new_page()
    yield page
    context.close()
