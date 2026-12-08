import { classifyLine } from './job-output/job-output.component';
import { checksLabel, toArtifact } from './test-run/test-run.component';
import { PythonHttpService } from '../services/python-http-service';
import { RunReportTest } from '../models/python';

describe('test run output', () => {
  it('classifies pytest and installer lines', () => {
    expect(classifyLine('$ python -m pytest tests/a.py')).toBe('cmd');
    expect(classifyLine('tests/a.py::test_a PASSED  [100%]')).toBe('pass');
    expect(classifyLine('tests/a.py::test_a FAILED  [100%]')).toBe('fail');
    expect(classifyLine('E       AssertionError: region does not match baseline')).toBe('fail');
    expect(classifyLine('============ 1 passed in 1.2s ============')).toBe('pass');
    expect(classifyLine('============ 1 failed in 6.7s ============')).toBe('fail');
    expect(classifyLine('[thoth] Installing the Playwright Chromium browser ...')).toBe('info');
    expect(classifyLine('collecting ... collected 1 item')).toBe('plain');
  });

  it('recognizes thoth_visual failure image kinds', () => {
    const path = 'tests/checkout/thoth-results/pay/step_002_region-diff.png';
    expect(toArtifact(path, 'u')).toEqual({ path, name: 'step_002_region-diff.png', kind: 'diff', url: 'u' });
    expect(toArtifact('tests/x/thoth-results/y/step_001_click-heatmap.png', 'u').kind).toBe('heatmap');
    expect(toArtifact('tests/x/thoth-results/y/other.png', 'u').kind).toBe('other');
  });

  it('summarizes the visual checks of a report test', () => {
    const test = (checks: RunReportTest['checks']): RunReportTest =>
      ({ nodeid: 'a.py::t', title: 'A', file: 'a.py', status: 'failed', duration: 1, error: null, trace: null, checks });
    const check = (passed: boolean) => ({ name: 'n', kind: 'visual assert', passed, score: 0.5, threshold: 0.9 });
    expect(checksLabel(test([]))).toBe('');
    expect(checksLabel(test([check(true)]))).toBe('1 visual check');
    expect(checksLabel(test([check(true), check(false)]))).toBe('2 visual checks · 1 failed');
  });

  it('builds report and trace-viewer URLs on the backend', () => {
    const service = new PythonHttpService({ backendApiBaseUrl: 'http://localhost:3000' } as any, null as any, null as any);
    expect(service.reportUrl(3, '2026-12-08_10-00-00')).toBe('http://localhost:3000/reports/3/2026-12-08_10-00-00/index.html');
    expect(service.traceUrl(3, '2026-12-08_10-00-00', 'traces/1-tests_a.py_test_a.zip')).toBe(
      'http://localhost:3000/reports/3/2026-12-08_10-00-00/trace/index.html?trace=' +
      encodeURIComponent('http://localhost:3000/reports/3/2026-12-08_10-00-00/traces/1-tests_a.py_test_a.zip'));
  });
});