"""Tests for thoth_report (pytest plugin behind the Thoth HTML report)."""
import json
import os
import shutil
import subprocess
import sys
import textwrap

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import thoth_report  # noqa: E402

SAMPLE = textwrap.dedent('''\
    # thoth:test id=t1 name="Checkout"
    import os


    def Checkout(page):
        # thoth:section id=s1 keyword=Given title="signed in" plan-step=p1
        # thoth:step n=1 type=navigation
        page.goto("https://shop.example/")
        # thoth:step n=2 type=input
        page.locator("#user").fill("ada")
        # thoth:end-section id=s1
        # thoth:section id=s2 keyword=When title="adds to cart"
        # thoth:note id=s2 | wait for the badge
        # thoth:step n=3 type=click span=2
        visual_click(page, os.path.join(BASE_DIR, "baselines/checkout/add_button.png"), threshold=0.8)
        # thoth:snippet id=x1 begin label="wait a bit"
        page.wait_for_timeout(100)
        # thoth:snippet id=x1 end
        # thoth:end-section id=s2
        # thoth:script ref=scripts/logout.py label="Log out"
        run_script(page, "scripts/logout.py")
        # thoth:step n=5 type=keypress
        page.keyboard.press("Enter")


    def test_checkout(page):
        Checkout(page)
    ''').splitlines()


def line_of(text):
    return next(i + 1 for i, l in enumerate(SAMPLE) if text in l)


def test_outline_has_sections_and_items_with_line_ranges():
    outline = thoth_report.parse_outline(SAMPLE)
    assert [(s["id"], s["title"], s["start"], s["end"]) for s in outline["sections"]] == [
        ("s1", "Given signed in", line_of("id=s1 keyword"), line_of("end-section id=s1")),
        ("s2", "When adds to cart", line_of("id=s2 keyword"), line_of("end-section id=s2")),
    ]
    items = {i["id"]: i for i in outline["items"]}
    assert list(items) == ["step-1", "step-2", "step-3", "x1", "script-%d" % line_of("thoth:script"), "step-5"]
    assert items["step-1"]["section"] == "s1" and items["x1"]["section"] == "s2"
    assert items["step-5"]["section"] is None
    # The last step ends where the function ends (before the blank lines / next def).
    assert items["step-5"]["end"] < line_of("def test_checkout")


def test_step_titles_are_readable():
    titles = [i["title"] for i in thoth_report.parse_outline(SAMPLE)["items"]]
    assert titles == [
        "1. Open page https://shop.example/",
        '2. Type "ada" into #user',
        "3. Visual click \u00b7 add_button.png",
        "Python \u00b7 wait a bit",
        "Script \u00b7 Log out",
        "5. Press Enter",
    ]


def test_locate_line_returns_section_then_step():
    outline = thoth_report.parse_outline(SAMPLE)
    assert thoth_report.locate_line(outline, line_of('page.goto')) == ["s1", "step-1"]
    assert thoth_report.locate_line(outline, line_of("wait_for_timeout")) == ["s2", "x1"]
    assert thoth_report.locate_line(outline, line_of('keyboard.press')) == ["step-5"]
    assert thoth_report.locate_line(outline, line_of("    Checkout(page)")) == []


def test_check_titles():
    passed = {"kind": "visual click", "name": "add_button", "score": 0.9712, "threshold": 0.8, "passed": True}
    failed = {"kind": "visual assert", "name": "total", "score": 0.41, "threshold": 0.95, "passed": False}
    assert thoth_report.check_title(passed) == "\u2713 Visual match \u00b7 add_button.png \u00b7 score 0.971 \u2265 0.80"
    assert thoth_report.check_title(failed) == "\u2717 Visual check \u00b7 total.png \u00b7 score 0.410 < 0.95"


def _chromium_available():
    try:
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            return os.path.exists(p.chromium.executable_path)
    except Exception:
        return False


@pytest.mark.skipif(not _chromium_available(), reason="Playwright Chromium is not installed")
def test_report_run_writes_trace_events_and_result(tmp_path):
    root = os.path.dirname(HERE)
    thot = tmp_path / "thot"
    (thot / "lib").mkdir(parents=True)
    (thot / "tests").mkdir()
    shutil.copy(os.path.join(root, "thoth_conftest.py"), thot / "conftest.py")
    shutil.copy(os.path.join(root, "thoth_pytest.ini"), thot / "pytest.ini")
    for name in ("thoth_visual.py", "thoth_report.py"):
        shutil.copy(os.path.join(root, name), thot / "lib" / name)
    import cv2
    import numpy as np
    baseline = np.full((40, 80, 3), 255, np.uint8)
    cv2.rectangle(baseline, (10, 10), (70, 30), (0, 0, 255), -1)
    cv2.imwrite(str(thot / "tests" / "box.png"), baseline)
    (thot / "tests" / "demo.py").write_text(textwrap.dedent('''\
        # thoth:test id=demo name="Demo"
        import os
        from thoth_visual import visual_assert, set_results_dir

        BASE_DIR = os.path.dirname(os.path.abspath(__file__))
        set_results_dir(os.path.join(BASE_DIR, "thoth-results", "demo"))


        def test_demo(page):
            # thoth:section id=s1 keyword=Given title="a page"
            # thoth:step n=1 type=navigation
            page.set_content("<div id=box style='width:80px;height:40px;background:#00f'></div>")
            # thoth:end-section id=s1
            # thoth:section id=s2 keyword=Then title="the box is red"
            # thoth:step n=2 type=click
            visual_assert(page, {"x": 8, "y": 8, "width": 80, "height": 40}, os.path.join(BASE_DIR, "box.png"), timeout=0.2)
            # thoth:end-section id=s2
        '''), encoding="utf-8")
    out = tmp_path / "report"
    env = dict(os.environ, THOTH_REPORT_DIR=str(out), THOTH_REPORT_SINGLE="1")
    proc = subprocess.run([sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", "tests/demo.py"],
                          cwd=str(thot), env=env, capture_output=True, text=True, timeout=120)
    assert proc.returncode == 1, proc.stdout + proc.stderr

    result = json.loads((out / "result.json").read_text(encoding="utf-8"))
    assert result["status"] == "failed" and result["phase"] == "call"
    assert result["error"]["message"].startswith("AssertionError: region does not match baseline")
    assert [(s["title"], s["status"]) for s in result["steps"]] == [
        ("Given a page", "passed"), ("1. Open page", "passed"),
        ("Then the box is red", "failed"), ("2. Visual check \u00b7 box.png", "failed"),
    ]
    assert result["steps"][3]["error"].startswith("AssertionError: region does not match baseline")
    check = result["checks"][0]
    assert check["passed"] is False and check["step"] == "step-2" and check["name"] == "box"
    assert {"expected", "actual", "diff", "compare", "page"} <= set(check["images"])
    assert os.path.isfile(result["trace"])

    events = [json.loads(l) for l in (out / "events.jsonl").read_text(encoding="utf-8").splitlines()]
    kinds = [(e["type"], e.get("id")) for e in events]
    assert kinds[0] == ("test", None) and kinds[-1] == ("done", None)
    assert kinds.index(("start", "s2")) < kinds.index(("check", None)) < kinds.index(("end", "step-2"))

    # Without THOTH_REPORT_DIR nothing is recorded.
    env.pop("THOTH_REPORT_DIR")
    shutil.rmtree(out)
    subprocess.run([sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", "tests/demo.py"],
                   cwd=str(thot), env=env, capture_output=True, text=True, timeout=120)
    assert not out.exists()
