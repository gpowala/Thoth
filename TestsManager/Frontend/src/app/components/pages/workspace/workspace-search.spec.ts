import { highlightParts } from './workspace.component';

describe('workspace tree search highlighting', () => {
  it('splits a label around every case-insensitive match', () => {
    expect(highlightParts('Pay with Canvas pay', 'PAY')).toEqual([
      { t: 'Pay', m: true },
      { t: ' with Canvas ', m: false },
      { t: 'pay', m: true }
    ]);
  });

  it('returns the whole label when the query is blank or absent', () => {
    expect(highlightParts('Login', '  ')).toEqual([{ t: 'Login', m: false }]);
    expect(highlightParts('Login', 'xyz')).toEqual([{ t: 'Login', m: false }]);
  });
});
