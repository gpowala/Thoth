# thoth:lib name=thoth_report version=1
"""Thoth HTML-report support for pytest (written by Thoth Tests Manager).

Active only when THOTH_REPORT_DIR is set (the Thoth report runner sets it; plain
`pytest` / `python test.py` runs are unaffected). For every test it writes into
<THOTH_REPORT_DIR>/<test>/ (or THOTH_REPORT_DIR itself with THOTH_REPORT_SINGLE=1):

  trace.zip      Playwright trace; `# thoth:section` blocks and recorded steps
                 appear as named groups ("Given signed in" > "2. Click #add")
  events.jsonl   live progress: start/end of sections and steps, visual checks
  result.json    status, duration, error, steps, visual checks (with the
                 expected/actual/diff images), stdout/stderr

Sections and steps come from the `# thoth:` marker comments in the test file:
executed line numbers are mapped to the marker ranges (sys.settrace), so
generated tests need no extra code.
"""
import json
import os
import re
import sys
import time

import pytest

REPORT_ENV = "THOTH_REPORT_DIR"

_MARKER_RE = re.compile(r"^\s*#\s*thoth:([a-z][a-z-]*)\b(.*)$", re.I)
_ATTR_RE = re.compile(r'([A-Za-z][A-Za-z0-9_-]*)=("(?:[^"\\]|\\.)*"|\S+)')
_BASELINE_RE = re.compile(r'["\']([^"\']+\.png)["\']')
_GOTO_RE = re.compile(r'\.(?:goto|wait_for_url)\(\s*["\']([^"\']+)["\']')
_LOCATOR_RE = re.compile(r'(?:locator|get_by_[a-z_]+)\(\s*["\']([^"\']{1,60})["\']')
_VALUE_RE = re.compile(r'\.(?:fill|type|select_option)\(\s*["\']([^"\']{0,40})')
_PRESS_RE = re.compile(r'keyboard\.(?:press|type)\(\s*["\']([^"\']{1,30})["\']')

_STEP_TYPES = {
    "navigation": "Open page",
    "click": "Click",
    "input": "Type",
    "keypress": "Press",
    "scroll": "Scroll",
    "area-select": "Select area",
}

_CHECK_TITLES = {
    "visual click": "Visual match",
    "visual locate": "Visual match",
    "visual assert": "Visual check",
    "visual state": "Visual state",
}


def enabled():
    return bool(os.environ.get(REPORT_ENV, "").strip())


# ---------------------------------------------------------------------------
# Outline of a test file: sections and steps by line number
# ---------------------------------------------------------------------------

def parse_marker(line):
    """(kind, args, attrs) of a `# thoth:` comment line, or None."""
    m = _MARKER_RE.match(line)
    if not m:
        return None
    rest = m.group(2)
    attrs = {}
    for key, value in _ATTR_RE.findall(rest):
        if value.startswith('"'):
            try:
                value = json.loads(value)
            except ValueError:
                value = value[1:-1]
        attrs[key.lower()] = value
    args = [w for w in _ATTR_RE.sub(" ", rest).split() if w]
    return m.group(1).lower(), args, attrs


def _indent(line):
    return len(line) - len(line.lstrip())


def _short(text, size=70):
    text = " ".join(text.split())
    return text if len(text) <= size else text[: size - 1] + "\u2026"


def step_title(kind, attrs, code):
    """Readable name of a step / script / snippet (used for trace groups and report steps)."""
    if kind == "script":
        return "Script \u00b7 " + (attrs.get("label") or os.path.basename(attrs.get("ref", "script")))
    if kind == "snippet":
        return "Python \u00b7 " + (attrs.get("label") or _short(code or "snippet", 50))
    code = code or ""
    n = attrs.get("n")
    prefix = "%s. " % n if n else ""
    baseline = _BASELINE_RE.search(code)
    if "visual_click(" in code and baseline:
        return prefix + "Visual click \u00b7 " + os.path.basename(baseline.group(1))
    if ("visual_assert(" in code or "wait_for_visual_state(" in code) and baseline:
        return prefix + "Visual check \u00b7 " + os.path.basename(baseline.group(1))
    step_type = attrs.get("type", "step")
    label = _STEP_TYPES.get(step_type, step_type.replace("-", " ").capitalize())
    detail = None
    if step_type == "navigation":
        goto = _GOTO_RE.search(code)
        detail = goto.group(1) if goto else None
    elif step_type == "input":
        value = _VALUE_RE.search(code)
        target = _LOCATOR_RE.search(code)
        detail = ("\"%s\"" % value.group(1) if value else "") + (" into " + target.group(1) if target else "")
    elif step_type == "keypress":
        press = _PRESS_RE.search(code)
        detail = press.group(1) if press else None
    elif step_type in _STEP_TYPES:
        target = _LOCATOR_RE.search(code)
        detail = target.group(1) if target else None
    elif code:
        detail = code  # unknown step type: show its code
    return prefix + label + (" " + _short(detail.strip(), 60) if detail and detail.strip() else "")


def parse_outline(lines):
    """Sections and items (steps / scripts / snippets) of a test file, 1-based inclusive line ranges.

    Returns {"sections": [...], "items": [...]}; an item's `section` is the id of the
    section it lies in (or None)."""
    sections, items = [], []
    open_sections = []
    current = None
    in_snippet = None

    def close_item(end):
        nonlocal current
        if current is not None:
            current["end"] = max(current["start"], end)
            code = [(n, l.strip()) for n, l in enumerate(lines[current["start"]:current["end"]], current["start"] + 1)
                    if l.strip() and not parse_marker(l)]
            current["code"] = code[0][1] if code else ""
            if code:
                current["line"] = code[0][0]  # report/trace link to the step's first code line
            current["title"] = step_title(current["kind"], current["attrs"], current["code"])
            items.append(current)
            current = None

    for index, line in enumerate(lines):
        number = index + 1
        marker = parse_marker(line)
        if current is not None and in_snippet is None and not marker and line.strip() \
                and not line.lstrip().startswith("#") and _indent(line) < current["indent"]:
            close_item(number - 1)  # dedent: the function ended
        if not marker:
            continue
        kind, args, attrs = marker
        if in_snippet is not None:
            if kind == "snippet" and "end" in args:
                in_snippet = None
                close_item(number)
            continue
        if kind in ("step", "script", "snippet", "section", "end-section"):
            close_item(number - 1)
        if kind == "section":
            sections.append({
                "id": attrs.get("id") or "section-%d" % number,
                "keyword": attrs.get("keyword", "When"),
                "title": attrs.get("title", ""),
                "start": number, "end": len(lines), "line": number,
                "parent": open_sections[-1]["id"] if open_sections else None,
            })
            open_sections.append(sections[-1])
        elif kind == "end-section":
            for i in range(len(open_sections) - 1, -1, -1):
                if open_sections[i]["id"] == attrs.get("id") or not attrs.get("id"):
                    open_sections[i]["end"] = number
                    del open_sections[i:]
                    break
        elif kind in ("step", "script") or (kind == "snippet" and "begin" in args):
            if kind == "script" and not attrs.get("ref"):
                continue  # a script file header, not a reference
            ident = attrs.get("id") or ("step-%s" % attrs["n"] if kind == "step" and attrs.get("n") else "%s-%d" % (kind, number))
            current = {
                "id": ident, "kind": "step" if kind == "step" else kind, "attrs": attrs,
                "start": number, "end": number, "line": number, "indent": _indent(line),
                "section": open_sections[-1]["id"] if open_sections else None,
            }
            if kind == "snippet":
                in_snippet = ident
    close_item(len(lines))
    for s in sections:
        s["title"] = ("%s %s" % (s["keyword"], s["title"])).strip()
    seen = set()
    for item in items:  # unique ids (two scripts referencing the same file, ...)
        base, k = item["id"], 2
        while item["id"] in seen:
            item["id"] = "%s-%d" % (base, k)
            k += 1
        seen.add(item["id"])
        item.pop("attrs", None)
        item.pop("indent", None)
    return {"sections": sections, "items": items}


def locate_line(outline, line):
    """Ids of the section chain and the item that contain `line` (outermost first)."""
    chain = [s for s in outline["sections"] if s["start"] < line < s["end"]]
    chain.sort(key=lambda s: s["start"])
    item = next((i for i in outline["items"] if i["start"] < line <= i["end"]), None)
    ids = [s["id"] for s in chain]
    if item is not None:
        if item["section"] is not None and item["section"] not in ids:
            item = None
        else:
            ids.append(item["id"])
    return ids


# ---------------------------------------------------------------------------
# Per-test recorder
# ---------------------------------------------------------------------------

def _slug(text):
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", text).strip("_")[:120] or "test"


class TestRecorder:
    def __init__(self, item, root):
        self.nodeid = item.nodeid
        self.name = item.name
        self.file = os.path.abspath(str(getattr(item, "path", None) or item.fspath))
        self._file_key = os.path.normcase(self.file)
        self.dir = root if os.environ.get("THOTH_REPORT_SINGLE") == "1" else os.path.join(root, _slug(item.nodeid))
        os.makedirs(self.dir, exist_ok=True)
        for name in ("events.jsonl", "result.json", "trace.zip"):
            try:
                os.remove(os.path.join(self.dir, name))
            except OSError:
                pass
        try:
            with open(self.file, encoding="utf-8") as handle:
                self.outline = parse_outline(handle.read().splitlines())
        except OSError:
            self.outline = {"sections": [], "items": []}
        self.nodes = {n["id"]: n for n in self.outline["sections"] + self.outline["items"]}
        self.events = open(os.path.join(self.dir, "events.jsonl"), "a", encoding="utf-8")
        self.started = time.time()
        self.steps = []          # finished/started steps, in order
        self.checks = []
        self.stack = []          # open node ids
        self.records = {}        # node id -> step record
        self.reports = {}
        self.last_line = None
        self.context = None
        self.tracing = False
        self.trace_path = None

    # -- events -----------------------------------------------------------
    def emit(self, event):
        event["t"] = round(time.time(), 3)
        try:
            self.events.write(json.dumps(event) + "\n")
            self.events.flush()
        except (OSError, ValueError):
            pass

    def _open(self, node_id):
        node = self.nodes[node_id]
        kind = "section" if node in self.outline["sections"] else node["kind"]
        record = {"id": node_id, "kind": kind, "title": node["title"], "line": node["line"],
                  "parent": self.stack[-1] if self.stack else None, "start": time.time(),
                  "end": None, "status": "running", "error": None}
        self.records[node_id] = record
        self.steps.append(record)
        self.stack.append(node_id)
        self.emit({"type": "start", "id": node_id, "kind": kind, "title": node["title"],
                   "file": self.file, "line": node["line"], "parent": record["parent"]})
        if self.tracing:
            try:
                self.context.tracing.group(node["title"], location={"file": self.file, "line": node["line"]})
            except Exception:
                pass

    def _close(self, status="passed", error=None):
        node_id = self.stack.pop()
        record = self.records[node_id]
        record.update(end=time.time(), status=status, error=error)
        self.emit({"type": "end", "id": node_id, "status": status, "error": error})
        if self.tracing:
            try:
                self.context.tracing.group_end()
            except Exception:
                pass

    def move_to(self, ids):
        common = 0
        while common < len(self.stack) and common < len(ids) and self.stack[common] == ids[common]:
            common += 1
        while len(self.stack) > common:
            self._close()
        for node_id in ids[common:]:
            self._open(node_id)

    def close_all(self, error=None):
        first = True
        while self.stack:
            self._close("failed" if error else "passed", error if first else None)
            first = False

    # -- line tracing --------------------------------------------------------
    def global_trace(self, frame, event, arg):
        if event == "call" and os.path.normcase(frame.f_code.co_filename) == self._file_key:
            return self.local_trace
        return None

    def local_trace(self, frame, event, arg):
        if event == "line":
            self.last_line = frame.f_lineno
            try:
                self.move_to(locate_line(self.outline, frame.f_lineno))
            except Exception:
                pass
        return self.local_trace

    # -- visual checks ------------------------------------------------------
    def on_check(self, record):
        record = dict(record)
        record["step"] = self.stack[-1] if self.stack else None
        if self.last_line:
            record["file"], record["line"] = self.file, self.last_line
        record["title"] = check_title(record)
        self.checks.append(record)
        self.emit(dict(record, type="check"))

    # -- tracing ------------------------------------------------------------
    def start_tracing(self, context):
        self.context = context
        try:
            context.tracing.start(title=self.nodeid, screenshots=True, snapshots=True, sources=False)
            self.tracing = True
        except Exception as error:  # report without a trace rather than fail the test
            self.emit({"type": "warning", "message": "tracing unavailable: %s" % error})

    def stop_tracing(self):
        if not self.tracing:
            return
        self.close_all()
        self.tracing = False
        path = os.path.join(self.dir, "trace.zip")
        try:
            self.context.tracing.stop(path=path)
            self.trace_path = path
        except Exception as error:
            self.emit({"type": "warning", "message": "could not save the trace: %s" % error})

    # -- result -------------------------------------------------------------
    def result(self):
        phases = [self.reports.get(w) for w in ("setup", "call", "teardown")]
        phases = [r for r in phases if r is not None]
        status, error, phase, skip = "passed", None, None, None
        for rep in phases:
            if rep.skipped:
                status, phase = "skipped", rep.when
                longrepr = rep.longrepr
                skip = longrepr[2] if isinstance(longrepr, tuple) and len(longrepr) == 3 else str(longrepr)
                break
            if rep.failed:
                status = "failed" if rep.when == "call" else "error"
                phase = rep.when
                error = {"message": _error_message(rep), "traceback": rep.longreprtext}
                break
        out = "".join(r.capstdout for r in phases)
        err = "".join(r.capstderr for r in phases)
        return {
            "nodeid": self.nodeid,
            "name": self.name,
            "file": self.file,
            "status": status,
            "phase": phase,
            "skipReason": skip,
            "error": error,
            "start": self.started,
            "duration": round(sum(r.duration for r in phases), 3),
            "steps": [_public(s) for s in self.steps],
            "checks": self.checks,
            "trace": self.trace_path,
            "stdout": out,
            "stderr": err,
        }

    def finish(self):
        self.close_all()
        result = self.result()
        tmp = os.path.join(self.dir, "result.json.tmp")
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(result, handle, indent=2)
        os.replace(tmp, os.path.join(self.dir, "result.json"))
        self.emit({"type": "done", "status": result["status"]})
        self.events.close()
        return result


def check_title(record):
    label = _CHECK_TITLES.get(record.get("kind"), "Visual check")
    score, threshold = record.get("score"), record.get("threshold")
    if score is None:
        cmp = "no match"
    else:
        cmp = "score %.3f %s %.2f" % (score, "\u2265" if record.get("passed") else "<", threshold)
    return "%s %s \u00b7 %s.png \u00b7 %s" % ("\u2713" if record.get("passed") else "\u2717", label, record.get("name"), cmp)


def _public(step):
    out = dict(step)
    if out["start"]:
        out["start"] = round(out["start"], 3)
    if out["end"]:
        out["end"] = round(out["end"], 3)
    return out


def _error_message(rep):
    crash = getattr(getattr(rep, "longrepr", None), "reprcrash", None)
    message = crash.message if crash is not None else rep.longreprtext.strip().splitlines()[-1:]
    if isinstance(message, list):
        message = message[0] if message else "test failed"
    return message.split("\nfailure images:")[0].strip()


def _step_error(excinfo):
    if not excinfo:
        return None
    value = excinfo[1]
    text = "%s: %s" % (type(value).__name__, value) if str(value) else type(value).__name__
    return text.split("\nfailure images:")[0].strip()


# ---------------------------------------------------------------------------
# pytest hooks / helpers (conftest.py imports these)
# ---------------------------------------------------------------------------

_recorders = {}


def recorder_for(request):
    return _recorders.get(request.node.nodeid)


def start_context(request, context):
    """Called by the `page` fixture right after the browser context is created."""
    rec = recorder_for(request)
    if rec is not None:
        rec.start_tracing(context)


def stop_context(request):
    """Called by the `page` fixture before the browser context is closed."""
    rec = recorder_for(request)
    if rec is not None:
        rec.stop_tracing()


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_protocol(item, nextitem):
    if not enabled():
        yield
        return
    rec = TestRecorder(item, os.environ[REPORT_ENV])
    _recorders[item.nodeid] = rec
    rec.emit({"type": "test", "nodeid": item.nodeid, "name": item.name, "file": rec.file,
              "sections": len(rec.outline["sections"]), "items": len(rec.outline["items"])})
    try:
        yield
    finally:
        _recorders.pop(item.nodeid, None)
        try:
            rec.finish()
        except Exception as error:
            sys.stderr.write("[thoth] could not write the report result: %s\n" % error)


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_call(item):
    rec = _recorders.get(item.nodeid)
    if rec is None:
        yield
        return
    visual = sys.modules.get("thoth_visual")
    if visual is None:
        try:
            import thoth_visual as visual  # noqa: F811 (thot/lib is on sys.path via conftest)
        except ImportError:
            visual = None
    if visual is not None and hasattr(visual, "set_check_listener"):
        visual.set_check_listener(rec.on_check)
    previous = sys.gettrace()
    sys.settrace(rec.global_trace)
    try:
        outcome = yield
    finally:
        sys.settrace(previous)
        if visual is not None and hasattr(visual, "set_check_listener"):
            visual.set_check_listener(None)
    rec.close_all(_step_error(outcome.excinfo))


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    outcome = yield
    rec = _recorders.get(item.nodeid)
    if rec is not None:
        rep = outcome.get_result()
        rec.reports[rep.when] = rep
