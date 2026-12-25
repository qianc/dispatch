import { describe, expect, it } from 'vitest';
import { cleanQuote } from '../web/src/quote.ts';

describe('the quote of a selection (DISP-314)', () => {
  it('is trimmed, with at most one empty line in a row', () => {
    expect(cleanQuote('  a\n\n\n\nb ')).toBe('a\n\nb');
    expect(cleanQuote('a\n\nb\nc')).toBe('a\n\nb\nc');
  });
  it('is cut at 2000 characters, the most the server takes', () => {
    expect(cleanQuote('x'.repeat(2500))).toHaveLength(2000);
  });
  it('is empty for spaces only', () => {
    expect(cleanQuote(' \n\n\n ')).toBe('');
  });
});
