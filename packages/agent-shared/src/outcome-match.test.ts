import { describe, expect, it } from 'vitest';

import { matchEntry, matchSide } from './outcome-match.ts';

describe('matching a Polymarket outcome name', () => {
  it("reads a market's own labels before plain yes/no", () => {
    expect(matchSide({ yes: 'No', no: 'Yes' }, 'yes')).toBe('no');
    expect(matchSide({ yes: 'Lakers', no: 'Celtics' }, ' celtics ')).toBe('no');
    expect(matchSide({ yes: 'Lakers', no: 'Celtics' }, 'no')).toBe('no');
    expect(matchSide({ yes: 'Yes', no: 'No' }, 'maybe')).toBeNull();
  });

  it('never picks an entry from a bare yes/no', () => {
    const titles = ['North Carolina', 'Texas'];
    for (const name of ['No', 'yes', ' ']) {
      expect(matchEntry(titles, name)).toEqual({
        index: null,
        reason: 'ambiguous',
        choices: titles
      });
    }
    expect(matchEntry(['Yes', 'No'], 'No')).toEqual({ index: 1, side: 'yes' });
  });

  it('offers a partial name as a choice instead of picking it', () => {
    const titles = ['North Carolina', 'Texas'];
    for (const name of ['carolina', 'Carolina no']) {
      expect(matchEntry(titles, name)).toEqual({
        index: null,
        reason: 'ambiguous',
        choices: ['North Carolina']
      });
    }
    expect(matchEntry(titles, 'texas no')).toEqual({ index: 1, side: 'no' });
    expect(matchEntry(titles, 'Ohio')).toEqual({
      index: null,
      reason: 'not_found',
      choices: titles
    });
  });
});
