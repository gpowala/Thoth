import { bandSpans, pickConnectorY } from './flow-route';

describe('flow connector routing', () => {
  it('uses the plain midpoint inside one section (row wrap)', () => {
    expect(pickConnectorY(100, 120, [])).toBe(110);
  });

  it('runs between two section bands instead of on their borders or headers', () => {
    // Card A ends at 100; band A bottom border at 116; band B top at 134, header to 178; card B at 178.
    const blocked = [...bandSpans(0, 44, 116), ...bandSpans(134, 178, 400)];
    const y = pickConnectorY(100, 178, blocked);
    expect(y).toBe(125);
    expect(y).toBeGreaterThan(116 + 5);
    expect(y).toBeLessThan(134 - 5);
  });

  it('keeps clear of a band border when coming from an ungrouped step', () => {
    const y = pickConnectorY(100, 170, bandSpans(118, 170, 400));
    expect(y).toBe(106.5);
  });

  it('falls back to the midpoint when everything is blocked', () => {
    expect(pickConnectorY(0, 10, [[-5, 20]])).toBe(5);
  });
});
