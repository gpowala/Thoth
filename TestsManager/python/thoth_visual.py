# thoth:lib name=thoth_visual version=4
"""Thoth visual helpers - image-anchored interaction for canvas/iframe content.

Used by tests generated with Thoth Tests Manager; the copy in <repo>/thot/lib/
is written (and upgraded) by the app. Requires: playwright, opencv-python, numpy.

Matching strategy for `locate` / `visual_click` (retried until `timeout`):
  1. grayscale, multi-scale template matching (TM_CCOEFF_NORMED); the expected
     scale is derived from the recording vs. playback devicePixelRatio, and the
     search starts around the recorded click position (`hint`) and expands
     progressively to the whole viewport;
  2. edge-map (Canny) matching - tolerates colour/theme/brightness changes;
  3. ORB feature matching (optional) - tolerates small rotations/distortions.
Coordinates returned to Playwright are CSS pixels (screenshot px / DPR).

On failure, images are written to the results folder (see `set_results_dir`,
default ./thoth-results) and listed in the AssertionError message:
  <name>-expected.png  the baseline / recorded crop
  <name>-actual.png    what was found, resized to the expected size
  <name>-diff.png      Playwright-style diff (differences in red over the faded expected)
  <name>-compare.png   expected | actual | heat diff side by side
  <name>-page.png      the whole page (match area outlined)
  <name>-heatmap.png   where the template matched best (locate failures)
Every check (passed or failed) is also reported to an optional listener
(`set_check_listener`) - used by the HTML report plugin (thoth_report.py).
"""
import os
import re
import time

import cv2
import numpy as np

__all__ = [
    "locate", "visual_click", "wait_for_visual_state", "visual_assert",
    "region_score", "find_template", "set_results_dir", "run_script", "set_check_listener",
]

#: Scale factors tried around the expected scale (template size multipliers).
SCALE_STEPS = (1.0, 0.9, 1.1, 0.8, 1.25, 0.67, 1.5, 0.5, 2.0)
#: Search-window sizes around the hint, as multiples of the template size.
HINT_WINDOWS = (3, 8)
#: Edge matching produces lower scores than grayscale matching.
EDGE_THRESHOLD_DELTA = 0.15
#: ORB: minimum RANSAC inliers / inlier ratio to accept a feature match.
ORB_MIN_INLIERS = 8
ORB_MIN_RATIO = 0.5

_results_dir = None
_check_listener = None


def set_check_listener(listener):
    """`listener(record)` is called after every visual check (None to stop).

    record = {kind, name, baseline, threshold, score, method, passed, error,
              images: {expected, actual, diff, compare, page, heatmap}}"""
    global _check_listener
    _check_listener = listener


def _report_check(kind, baseline_path, threshold, score, passed, method=None, images=None, error=None):
    if _check_listener is None:
        return
    try:
        _check_listener({
            "kind": kind,
            "name": _artifact_base(baseline_path),
            "baseline": os.path.abspath(baseline_path),
            "threshold": float(threshold),
            "score": None if score is None else round(float(score), 4),
            "method": method,
            "passed": bool(passed),
            "error": error,
            "images": images or {},
        })
    except Exception:  # a reporting problem must never fail the test
        pass


# ---------------------------------------------------------------------------
# Results folder
# ---------------------------------------------------------------------------

def set_results_dir(path):
    """Folder for failure images (generated tests use <test dir>/thoth-results/<test>)."""
    global _results_dir
    _results_dir = path


def _results_path(name):
    folder = _results_dir or os.environ.get("THOTH_RESULTS_DIR") or os.path.join(os.getcwd(), "thoth-results")
    os.makedirs(folder, exist_ok=True)
    return os.path.join(folder, name)


def _shown(path):
    """`path` relative to the working directory when inside it (shorter messages)."""
    try:
        rel = os.path.relpath(path)
        return path if rel.startswith("..") else rel.replace(os.sep, "/")
    except ValueError:  # another drive
        return path


def _artifact_base(path):
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", os.path.splitext(os.path.basename(path))[0])


def _write(path, img):
    ok, buf = cv2.imencode(".png", img)
    if ok:
        buf.tofile(path)
    return path


# ---------------------------------------------------------------------------
# Images
# ---------------------------------------------------------------------------

def _decode(png):
    img = cv2.imdecode(np.frombuffer(png, dtype=np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError("could not decode screenshot")
    return img


def _load(path):
    # np.fromfile + imdecode also works for non-ASCII Windows paths (cv2.imread does not).
    if not os.path.isfile(path):
        raise FileNotFoundError("baseline image not found: " + path)
    img = cv2.imdecode(np.fromfile(path, dtype=np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError("could not read baseline image: " + path)
    return img


def _gray(img):
    return img if img.ndim == 2 else cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)


def _edges(gray):
    blurred = cv2.GaussianBlur(gray, (3, 3), 0)
    edges = cv2.Canny(blurred, 50, 150)
    return cv2.dilate(edges, np.ones((2, 2), np.uint8))


def _screenshot(page, clip=None):
    return _decode(page.screenshot(clip=clip) if clip else page.screenshot())


def _dpr(page):
    try:
        return float(page.evaluate("window.devicePixelRatio") or 1.0)
    except Exception:
        return 1.0


# ---------------------------------------------------------------------------
# Matching
# ---------------------------------------------------------------------------

class Match:
    """Best match of a template in a screenshot (all values in screenshot pixels)."""

    def __init__(self, x, y, score, scale, method, box, heat=None):
        self.x, self.y = x, y
        self.score, self.scale, self.method = score, scale, method
        self.box = box  # (left, top, width, height)
        self.heat = heat

    def __repr__(self):
        return "Match(%s, x=%.1f, y=%.1f, score=%.3f, scale=%.2f)" % (self.method, self.x, self.y, self.score, self.scale)


def _scales(expected):
    seen, result = set(), []
    for step in SCALE_STEPS:
        s = round(expected * step, 3)
        if 0.2 <= s <= 5 and s not in seen:
            seen.add(s)
            result.append(s)
    return result


def _resize(img, scale):
    if abs(scale - 1.0) < 1e-3:
        return img
    interp = cv2.INTER_AREA if scale < 1 else cv2.INTER_CUBIC
    return cv2.resize(img, None, fx=scale, fy=scale, interpolation=interp)


def _clip_region(region, shape):
    h, w = shape[:2]
    if region is None:
        return 0, 0, w, h
    x, y, rw, rh = [int(round(v)) for v in region]
    x0, y0 = max(0, x), max(0, y)
    x1, y1 = min(w, x + rw), min(h, y + rh)
    return x0, y0, max(0, x1 - x0), max(0, y1 - y0)


def _match_scaled(screen, template, scales, region, method, prepare=None):
    """Multi-scale TM_CCOEFF_NORMED; `prepare` maps a resized gray template to the matched space."""
    rx, ry, rw, rh = _clip_region(region, screen.shape)
    roi = screen[ry:ry + rh, rx:rx + rw]
    best = None
    for scale in scales:
        t = _resize(template, scale)
        if prepare is not None:
            t = prepare(t)
        th, tw = t.shape[:2]
        if th < 4 or tw < 4 or th > roi.shape[0] or tw > roi.shape[1]:
            continue
        if float(t.std()) < 1e-3:
            continue  # flat template: correlation is undefined
        res = cv2.matchTemplate(roi, t, cv2.TM_CCOEFF_NORMED)
        _, score, _, loc = cv2.minMaxLoc(res)
        if not np.isfinite(score):
            continue
        if best is None or score > best.score:
            best = Match(rx + loc[0] + tw / 2.0, ry + loc[1] + th / 2.0, float(score), scale, method,
                         (rx + loc[0], ry + loc[1], tw, th), (res, (rx, ry)))
    return best


def _match_features(screen_gray, templ_gray, expected):
    templ = _resize(templ_gray, expected) if abs(expected - 1) > 0.05 else templ_gray
    orb = cv2.ORB_create(nfeatures=1500)
    kp1, d1 = orb.detectAndCompute(templ, None)
    kp2, d2 = orb.detectAndCompute(screen_gray, None)
    if d1 is None or d2 is None or len(kp1) < ORB_MIN_INLIERS or len(kp2) < ORB_MIN_INLIERS:
        return None
    pairs = cv2.BFMatcher(cv2.NORM_HAMMING).knnMatch(d1, d2, k=2)
    good = [p[0] for p in pairs if len(p) == 2 and p[0].distance < 0.75 * p[1].distance]
    if len(good) < ORB_MIN_INLIERS:
        return None
    src = np.float32([kp1[m.queryIdx].pt for m in good]).reshape(-1, 1, 2)
    dst = np.float32([kp2[m.trainIdx].pt for m in good]).reshape(-1, 1, 2)
    matrix, inliers = cv2.estimateAffinePartial2D(src, dst, method=cv2.RANSAC, ransacReprojThreshold=5.0)
    if matrix is None or inliers is None:
        return None
    count = int(inliers.sum())
    ratio = count / float(len(good))
    if count < ORB_MIN_INLIERS or ratio < ORB_MIN_RATIO:
        return None
    th, tw = templ.shape[:2]
    cx, cy = matrix.dot(np.array([tw / 2.0, th / 2.0, 1.0]))
    scale = float(np.hypot(matrix[0, 0], matrix[0, 1])) * (expected if templ is not templ_gray else 1.0)
    w, h = templ_gray.shape[1] * scale, templ_gray.shape[0] * scale
    return Match(float(cx), float(cy), ratio, scale, "features", (cx - w / 2, cy - h / 2, w, h))


def _hint_center(hint, playback_dpr):
    """Recorded click position (screenshot px at the recording DPR) -> current screenshot px."""
    if not hint or hint.get("x") is None or hint.get("y") is None:
        return None
    rec_dpr = float(hint.get("dpr") or 1.0)
    return float(hint["x"]) / rec_dpr * playback_dpr, float(hint["y"]) / rec_dpr * playback_dpr


def find_template(screen, template, threshold=0.8, expected_scale=1.0, center=None,
                  use_edges=True, use_features=True):
    """Finds `template` in `screen` (BGR or gray arrays, same pixel space).

    Returns (match, best): `match` is the accepted Match or None; `best` is the
    best candidate seen (for diagnostics)."""
    screen_gray, templ_gray = _gray(screen), _gray(template)
    scales = _scales(expected_scale)
    best = None

    def consider(m):
        nonlocal best
        if m is not None and (best is None or m.score > best.score):
            best = m

    regions = []
    if center is not None:
        th, tw = templ_gray.shape[:2]
        size = max(th, tw) * expected_scale
        for k in HINT_WINDOWS:
            half = size * k / 2.0
            regions.append((center[0] - half, center[1] - half, 2 * half, 2 * half))
    regions.append(None)

    for region in regions:
        m = _match_scaled(screen_gray, templ_gray, scales, region, "gray")
        consider(m)
        if m is not None and m.score >= threshold:
            return m, best

    if use_edges:
        m = _match_scaled(_edges(screen_gray), templ_gray, scales, None, "edges", prepare=_edges)
        if m is not None and m.score >= threshold - EDGE_THRESHOLD_DELTA:
            return m, best or m
        if best is None and m is not None:
            best = m

    if use_features:
        m = _match_features(screen_gray, templ_gray, expected_scale)
        if m is not None:
            return m, best or m

    return None, best


def _heatmap(best, shape):
    if best is None or best.heat is None:
        return None
    res, (ox, oy) = best.heat
    norm = cv2.normalize(res, None, 0, 255, cv2.NORM_MINMAX).astype(np.uint8)
    colored = cv2.applyColorMap(norm, cv2.COLORMAP_JET)
    canvas = np.zeros((shape[0], shape[1], 3), np.uint8)
    tw, th = best.box[2], best.box[3]
    x0, y0 = int(ox + tw // 2), int(oy + th // 2)
    h = min(colored.shape[0], shape[0] - y0)
    w = min(colored.shape[1], shape[1] - x0)
    if h > 0 and w > 0:
        canvas[y0:y0 + h, x0:x0 + w] = colored[:h, :w]
    return canvas


def _save_locate_failure(template_path, screen, template, best):
    """Failure images of `locate`; returns {kind: path}."""
    base = _artifact_base(template_path)
    annotated = screen.copy()
    crop = None
    if best is not None:
        x, y, w, h = [int(round(v)) for v in best.box]
        cv2.rectangle(annotated, (x, y), (x + w, y + h), (0, 0, 255), 2)
        cv2.putText(annotated, "best %s %.2f" % (best.method, best.score), (x, max(12, y - 6)),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 0, 255), 1, cv2.LINE_AA)
        crop = screen[max(0, y):y + h, max(0, x):x + w]
        if not crop.size:
            crop = None
    th, tw = template.shape[:2]
    # The best candidate at the template's size (or the top-left area when there is none).
    actual = cv2.resize(crop, (tw, th), interpolation=cv2.INTER_AREA) if crop is not None else _fit(screen, tw, th)
    images = {
        "expected": _write(_results_path(base + "-expected.png"), template),
        "actual": _write(_results_path(base + "-actual.png"), actual),
        "diff": _write(_results_path(base + "-diff.png"), _pw_diff(actual, template)),
        "compare": _write(_results_path(base + "-compare.png"), _diff_image(actual, template)),
        "page": _write(_results_path(base + "-page.png"), annotated),
    }
    heat = _heatmap(best, screen.shape)
    if heat is not None:
        images["heatmap"] = _write(_results_path(base + "-heatmap.png"), cv2.addWeighted(screen, 0.35, heat, 0.65, 0))
    return images


def _fit(img, width, height):
    """`img` cropped/padded to width x height (top-left anchored)."""
    out = np.zeros((height, width, 3), np.uint8)
    src = img if img.ndim == 3 else cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    h, w = min(height, src.shape[0]), min(width, src.shape[1])
    out[:h, :w] = src[:h, :w]
    return out


def _pw_diff(actual, expected, tolerance=24):
    """Playwright-style diff image: the expected image faded, differing pixels in red."""
    if actual.shape[:2] != expected.shape[:2]:
        actual = cv2.resize(actual, (expected.shape[1], expected.shape[0]), interpolation=cv2.INTER_AREA)
    a = actual if actual.ndim == 3 else cv2.cvtColor(actual, cv2.COLOR_GRAY2BGR)
    e = expected if expected.ndim == 3 else cv2.cvtColor(expected, cv2.COLOR_GRAY2BGR)
    faded = cv2.cvtColor(cv2.cvtColor(e, cv2.COLOR_BGR2GRAY), cv2.COLOR_GRAY2BGR)
    out = (255 - (255 - faded.astype(np.float32)) * 0.15).astype(np.uint8)
    out[cv2.absdiff(a, e).max(axis=2) > tolerance] = (0, 0, 255)
    return out


def _diff_image(actual, expected):
    diff = cv2.absdiff(_gray(actual), _gray(expected))
    amplified = cv2.normalize(diff, None, 0, 255, cv2.NORM_MINMAX) if diff.max() > 0 else diff
    colored = cv2.applyColorMap(amplified, cv2.COLORMAP_INFERNO)
    return np.hstack([expected, actual, colored])


# ---------------------------------------------------------------------------
# Public API (used by generated tests)
# ---------------------------------------------------------------------------

def locate(page, template_path, threshold=0.8, timeout=10.0, hint=None, use_edges=True, use_features=True,
           _kind="visual locate"):
    """Finds a recorded crop on the live page; returns its center in CSS pixels.

    Retries until found or `timeout` seconds pass, so it doubles as a wait.
    `hint` = {"x", "y", "dpr"}: where it was clicked while recording (screenshot
    pixels at the recording DPR) - searched first, then the whole viewport."""
    template = _load(template_path)
    deadline = time.time() + max(0.0, timeout)
    best = screen = None
    while True:
        dpr = _dpr(page)
        rec_dpr = float((hint or {}).get("dpr") or dpr)
        expected = dpr / rec_dpr if rec_dpr > 0 else 1.0
        screen = _screenshot(page)
        match, candidate = find_template(screen, template, threshold, expected, _hint_center(hint, dpr),
                                         use_edges=use_edges, use_features=use_features)
        if match is not None:
            _report_check(_kind, template_path, threshold, match.score, True, match.method)
            return match.x / dpr, match.y / dpr
        if candidate is not None and (best is None or candidate.score > best.score):
            best = candidate
        if time.time() >= deadline:
            break
        page.wait_for_timeout(250)
    images = _save_locate_failure(template_path, screen, template, best)
    message = "visual target not found (best %s score %.3f < %.3f): %s" % (
        best.method if best else "-", best.score if best else 0.0, threshold, _shown(template_path))
    _report_check(_kind, template_path, threshold, best.score if best else None, False,
                  best.method if best else None, images, message)
    raise AssertionError("%s\nfailure images:\n  %s" % (message, "\n  ".join(images.values())))


def visual_click(page, template_path, threshold=0.8, timeout=10.0, hint=None, **options):
    options.setdefault("_kind", "visual click")
    x, y = locate(page, template_path, threshold, timeout, hint=hint, **options)
    page.mouse.click(x, y)
    return x, y


def region_score(actual, baseline):
    """Similarity 0..1 of a captured region against its baseline (resized to match)."""
    if actual.shape[:2] != baseline.shape[:2]:
        actual = cv2.resize(actual, (baseline.shape[1], baseline.shape[0]), interpolation=cv2.INTER_AREA)
    a, b = _gray(actual).astype(np.float32), _gray(baseline).astype(np.float32)
    pixel = 1.0 - float(np.mean(np.abs(a - b))) / 255.0
    if a.std() < 1.0 or b.std() < 1.0:
        return pixel
    corr = float(cv2.matchTemplate(a, b, cv2.TM_CCOEFF_NORMED)[0][0])
    # Correlation ignores uniform brightness shifts; blend in pixel similarity so
    # large colour changes still lower the score.
    return max(0.0, min(corr, 1.0)) * 0.8 + pixel * 0.2


def _region_loop(page, clip, baseline_path, threshold, timeout, label, kind):
    baseline = _load(baseline_path)
    deadline = time.time() + max(0.0, timeout)
    score, actual = 0.0, None
    while True:
        actual = _screenshot(page, clip=clip)
        score = region_score(actual, baseline)
        if score >= threshold:
            _report_check(kind, baseline_path, threshold, score, True, "region")
            return score
        if time.time() >= deadline:
            break
        page.wait_for_timeout(300)
    base = _artifact_base(baseline_path)
    resized = cv2.resize(actual, (baseline.shape[1], baseline.shape[0]), interpolation=cv2.INTER_AREA)
    full = _screenshot(page)
    dpr = _dpr(page)
    x, y = int(clip["x"] * dpr), int(clip["y"] * dpr)
    cv2.rectangle(full, (x, y), (x + int(clip["width"] * dpr), y + int(clip["height"] * dpr)), (0, 0, 255), 2)
    images = {
        "expected": _write(_results_path(base + "-expected.png"), baseline),
        "actual": _write(_results_path(base + "-actual.png"), resized),
        "diff": _write(_results_path(base + "-diff.png"), _pw_diff(resized, baseline)),
        "compare": _write(_results_path(base + "-compare.png"), _diff_image(resized, baseline)),
        "page": _write(_results_path(base + "-page.png"), full),
    }
    message = "%s (score %.3f < %.3f): %s" % (label, score, threshold, _shown(baseline_path))
    _report_check(kind, baseline_path, threshold, score, False, "region", images, message)
    raise AssertionError("%s\nfailure images:\n  %s" % (message, "\n  ".join(images.values())))


def wait_for_visual_state(page, clip, baseline_path, threshold=0.95, timeout=15.0):
    """Polls a region (CSS px clip) until it matches the baseline."""
    return _region_loop(page, clip, baseline_path, threshold, timeout, "visual state not reached", "visual state")


def visual_assert(page, clip, baseline_path, threshold=0.95, timeout=5.0):
    """Asserts a region matches the baseline (retrying briefly for late renders)."""
    return _region_loop(page, clip, baseline_path, threshold, timeout, "region does not match baseline", "visual assert")


def run_script(page, script_path, **params):
    """Run a repository script (thot/scripts/...) inside the current test.

    The script runs with `page` and `params` in scope; if it defines
    `run(page, **params)`, that function is called as well."""
    with open(script_path, encoding="utf-8") as handle:
        code = compile(handle.read(), script_path, "exec")
    namespace = {"__file__": script_path, "__name__": "thoth_script", "page": page, "params": params}
    exec(code, namespace)
    if callable(namespace.get("run")):
        namespace["run"](page, **params)
