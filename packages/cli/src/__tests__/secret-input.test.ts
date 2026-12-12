import { describe, expect, it } from 'vitest';
import { secretInput } from '../secret-input.js';

const TOKEN = 'sk-ant-oat01-' + 'A'.repeat(76) + 'B'.repeat(19);

/** Feeds the chunks in order; returns the last step and the value. */
function feed(...chunks: string[]): { step: string; value: string } {
  const input = secretInput();
  let step = 'more';
  for (const c of chunks) {
    step = input.feed(c);
    if (step !== 'more') break;
  }
  return { step, value: input.value() };
}

describe('secretInput', () => {
  it('reads typed characters until Enter', () => {
    expect(feed('a', 'b', 'c', '\r')).toEqual({ step: 'done', value: 'abc' });
    expect(feed('abc\n')).toEqual({ step: 'done', value: 'abc' });
    expect(feed('abc\r\n')).toEqual({ step: 'done', value: 'abc' });
  });

  it('joins a token pasted over two lines (no bracketed paste)', () => {
    const [first, second] = [TOKEN.slice(0, 89), TOKEN.slice(89)];
    expect(feed(`${first}\n${second}`, '\r')).toEqual({ step: 'done', value: TOKEN });
    expect(feed(`${first}\r\n${second}\r`)).toEqual({ step: 'done', value: TOKEN });
  });

  it('drops the indentation and trailing spaces a wrapped copy carries', () => {
    const [first, second] = [TOKEN.slice(0, 50), TOKEN.slice(50)];
    expect(feed(`  ${first}   \n    ${second}  `, '\r')).toEqual({ step: 'done', value: TOKEN });
  });

  it('joins lines inside a bracketed paste, even when the break ends a chunk', () => {
    const [first, second] = [TOKEN.slice(0, 89), TOKEN.slice(89)];
    expect(feed(`\u001b[200~${first}\n`, `${second}\u001b[201~`, '\r')).toEqual({
      step: 'done',
      value: TOKEN,
    });
    // A paste that ends with a line break does not submit; Enter does.
    expect(feed(`\u001b[200~${TOKEN}\n\u001b[201~`)).toEqual({ step: 'more', value: TOKEN });
  });

  it('handles paste markers split across chunks', () => {
    const [first, second] = [TOKEN.slice(0, 40), TOKEN.slice(40)];
    expect(feed('\u001b', '[20', `0~${first}\n`, `${second}\u001b[2`, '01~', '\r')).toEqual({
      step: 'done',
      value: TOKEN,
    });
  });

  it('ignores arrow and function keys instead of storing their bytes', () => {
    expect(feed('ab\u001b[Dc\u001bOP\u001b[3~d\r')).toEqual({ step: 'done', value: 'abcd' });
  });

  it('backspace removes the last character; Ctrl-C cancels, Ctrl-D ends', () => {
    expect(feed('abx\u007fc\r')).toEqual({ step: 'done', value: 'abc' });
    expect(feed('abc\b\r')).toEqual({ step: 'done', value: 'ab' });
    expect(feed('abc', '\u0003')).toEqual({ step: 'cancel', value: 'abc' });
    expect(feed('abc\u0004')).toEqual({ step: 'done', value: 'abc' });
  });

  it('trims whitespace at both ends; an empty line stays empty', () => {
    expect(feed('  value \r')).toEqual({ step: 'done', value: 'value' });
    expect(feed('\r')).toEqual({ step: 'done', value: '' });
  });
});
