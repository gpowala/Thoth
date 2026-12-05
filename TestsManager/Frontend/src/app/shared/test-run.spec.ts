import { classifyLine } from './job-output/job-output.component';
import { toArtifact } from './test-run/test-run.component';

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
});
