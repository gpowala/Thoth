"""Unit tests for thoth_visual matching on synthetic images (no browser needed).

Run:  %LOCALAPPDATA%\\Thoth\\venv\\Scripts\\python -m pytest TestsManager\\python\\tests
"""
import os
import sys

import cv2
import numpy as np
import pytest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import thoth_visual as tv  # noqa: E402

W, H = 800, 500


def make_ui(seed=7, offset=(0, 0)):
    """A synthetic 'canvas UI': textured background with a few distinctive widgets."""
    rng = np.random.default_rng(seed)
    img = np.full((H, W, 3), 238, np.uint8)
    img += rng.integers(0, 12, size=img.shape, dtype=np.uint8)
    ox, oy = offset
    cv2.rectangle(img, (60 + ox, 60 + oy), (260 + ox, 140 + oy), (40, 90, 200), -1)
    cv2.putText(img, "Pay now", (85 + ox, 112 + oy), cv2.FONT_HERSHEY_SIMPLEX, 1.0, (255, 255, 255), 2, cv2.LINE_AA)
    cv2.circle(img, (520 + ox, 260 + oy), 45, (30, 160, 60), -1)
    cv2.putText(img, "OK", (497 + ox, 272 + oy), cv2.FONT_HERSHEY_SIMPLEX, 0.9, (255, 255, 255), 2, cv2.LINE_AA)
    cv2.rectangle(img, (300 + ox, 360 + oy), (700 + ox, 420 + oy), (90, 90, 90), 2)
    cv2.putText(img, "Total: 42.00 EUR", (320 + ox, 400 + oy), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (20, 20, 20), 2, cv2.LINE_AA)
    return img


def crop(img, x, y, w, h):
    return img[y:y + h, x:x + w].copy()


class FakeMouse:
    def __init__(self):
        self.clicks = []

    def click(self, x, y):
        self.clicks.append((x, y))


class FakePage:
    """Minimal stand-in for a Playwright page backed by a CSS-pixel image rendered at `dpr`."""

    def __init__(self, css_image, dpr=1.0):
        self.dpr = dpr
        self.image = cv2.resize(css_image, None, fx=dpr, fy=dpr, interpolation=cv2.INTER_CUBIC) if dpr != 1 else css_image
        self.mouse = FakeMouse()

    def evaluate(self, expression):
        assert "devicePixelRatio" in expression
        return self.dpr

    def screenshot(self, clip=None):
        img = self.image
        if clip:
            d = self.dpr
            img = img[int(clip["y"] * d):int((clip["y"] + clip["height"]) * d), int(clip["x"] * d):int((clip["x"] + clip["width"]) * d)]
        return cv2.imencode(".png", img)[1].tobytes()

    def wait_for_timeout(self, ms):
        pass


@pytest.fixture
def results(tmp_path):
    tv.set_results_dir(str(tmp_path / "results"))
    yield tmp_path / "results"
    tv.set_results_dir(None)


def save(tmp_path, name, img):
    path = str(tmp_path / name)
    cv2.imwrite(path, img)
    return path


BUTTON = (60, 60, 200, 80)  # "Pay now" in CSS px; center (160, 100)


def test_exact_match_returns_center_in_css_pixels(tmp_path, results):
    ui = make_ui()
    template = save(tmp_path, "pay.png", crop(ui, *BUTTON))
    x, y = tv.locate(FakePage(ui), template, timeout=0)
    assert abs(x - 160) <= 1 and abs(y - 100) <= 1


def test_playback_at_dpr_2_with_recording_at_dpr_1(tmp_path, results):
    ui = make_ui()
    template = save(tmp_path, "pay.png", crop(ui, *BUTTON))  # recorded at DPR 1
    page = FakePage(ui, dpr=2.0)
    x, y = tv.visual_click(page, template, timeout=0, hint={"x": 160, "y": 100, "dpr": 1})
    assert abs(x - 160) <= 2 and abs(y - 100) <= 2
    assert page.mouse.clicks == [(x, y)]


def test_recorded_at_dpr_1_5_without_hint_uses_multi_scale(tmp_path, results):
    ui = make_ui()
    recorded = cv2.resize(ui, None, fx=1.5, fy=1.5, interpolation=cv2.INTER_CUBIC)
    template = save(tmp_path, "pay.png", crop(recorded, 90, 90, 300, 120))  # same button at 1.5x
    x, y = tv.locate(FakePage(ui), template, timeout=0)
    assert abs(x - 160) <= 3 and abs(y - 100) <= 3


def test_shifted_content_is_found_beyond_the_hint_window(tmp_path, results):
    template = save(tmp_path, "ok.png", crop(make_ui(), 470, 210, 100, 100))
    moved = make_ui(offset=(-180, 120))  # OK button moved to (340, 380)
    x, y = tv.locate(FakePage(moved), template, timeout=0, hint={"x": 520, "y": 260, "dpr": 1})
    assert abs(x - 340) <= 2 and abs(y - 380) <= 2


def test_inverted_theme_falls_back_to_edge_matching(tmp_path, results):
    ui = make_ui()
    template = save(tmp_path, "pay.png", crop(ui, *BUTTON))
    dark = 255 - ui
    match, _ = tv.find_template(dark, cv2.imread(template), threshold=0.8, use_features=False)
    assert match is not None and match.method == "edges"
    assert abs(match.x - 160) <= 2 and abs(match.y - 100) <= 2


def test_missing_target_fails_with_failure_images(tmp_path, results):
    ui = make_ui()
    other = np.full((60, 120, 3), 255, np.uint8)
    cv2.putText(other, "Cancel", (5, 40), cv2.FONT_HERSHEY_SIMPLEX, 0.9, (0, 0, 200), 2)
    template = save(tmp_path, "cancel.png", other)
    with pytest.raises(AssertionError) as error:
        tv.locate(FakePage(ui), template, timeout=0, use_features=False)
    assert "visual target not found" in str(error.value)
    names = sorted(os.listdir(results))
    assert "cancel-actual.png" in names and "cancel-expected.png" in names and "cancel-heatmap.png" in names


def test_visual_assert_passes_on_same_region_and_fails_with_diff(tmp_path, results):
    ui = make_ui()
    clip = {"x": 300, "y": 360, "width": 400, "height": 60}
    baseline = save(tmp_path, "total.png", crop(ui, 300, 360, 400, 60))
    assert tv.visual_assert(FakePage(ui, dpr=2.0), clip, baseline, timeout=0) >= 0.95

    changed = make_ui()
    cv2.rectangle(changed, (301, 361), (699, 419), (238, 238, 238), -1)
    cv2.putText(changed, "Total: 99.99 EUR", (320, 400), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (20, 20, 20), 2, cv2.LINE_AA)
    with pytest.raises(AssertionError):
        tv.visual_assert(FakePage(changed), clip, baseline, threshold=0.97, timeout=0)
    assert {"total-actual.png", "total-expected.png", "total-diff.png", "total-page.png"} <= set(os.listdir(results))
