/**
 * Reads a secret typed or pasted at a hidden prompt (raw terminal mode), one chunk at a time.
 *
 * Pasted values often arrive split over lines: `claude setup-token` and other tools print long
 * tokens wrapped, and copying them from a terminal carries the line break along. A line break
 * inside a paste therefore joins the lines (whitespace around the break is dropped) instead of
 * ending the input. A paste is recognized by the terminal's bracketed-paste markers
 * (ESC [200~ ... ESC [201~) or, for terminals without them, by a line break that is followed by
 * more text in the same chunk; a single Enter keypress arrives on its own and ends the input.
 * Other escape sequences (arrow keys, function keys) are ignored instead of ending up in the value.
 *
 * Multi-line secrets (PEM keys and the like) belong on stdin: `abox secret set ref < file`.
 */
export type SecretInputStep = 'more' | 'done' | 'cancel';

export interface SecretInput {
  /** Processes one chunk; 'done' or 'cancel' once the input is complete. */
  feed(chunk: string): SecretInputStep;
  /** The value read so far, with whitespace at both ends removed. */
  value(): string;
}

const PASTE_START = '[200~';
const PASTE_END = '[201~';

/** True when printable text (not just line breaks or escape sequences) follows in the chunk. */
function textFollows(chars: string[], from: number): boolean {
  for (let i = from; i < chars.length; i++) {
    const ch = chars[i]!;
    if (ch === '\u001b') {
      // Skip ESC [ params final, ESC [ [ x, ESC O x, or ESC x; a control character after ESC
      // is not part of the sequence.
      const next = chars[i + 1];
      if (next === undefined || next < ' ') continue;
      i++;
      if (next === '[') {
        i++;
        if (chars[i] === '[') i++;
        else while (i < chars.length && chars[i]! >= ' ' && chars[i]! <= '?') i++;
      } else if (next === 'O') i++;
      continue;
    }
    if (ch >= ' ' && ch !== '\u007f') return true;
  }
  return false;
}

export function secretInput(): SecretInput {
  let value = '';
  let inPaste = false;
  let skipIndent = false;
  // Spaces and tabs at the end of value (counted, so a join does not have to read the string).
  let trailing = 0;
  // Escape sequence being read: undefined = none; otherwise the characters after ESC so far.
  let escape: string | undefined;

  const joinLines = (): void => {
    if (trailing > 0) value = value.slice(0, value.length - trailing);
    trailing = 0;
    skipIndent = true;
  };

  const endEscape = (seq: string): void => {
    escape = undefined;
    if (seq === PASTE_START) inPaste = true;
    else if (seq === PASTE_END) inPaste = false;
  };

  return {
    feed(chunk: string): SecretInputStep {
      const chars = [...chunk];
      for (let i = 0; i < chars.length; i++) {
        const ch = chars[i]!;
        if (escape !== undefined && ch < ' ') {
          // A control key (Enter, Ctrl-C, another ESC) is not part of the sequence: it ends it
          // and counts on its own.
          endEscape('');
        }
        if (escape !== undefined) {
          const seq = escape + ch;
          if (seq === '[' || seq === 'O' || seq === '[[') escape = seq;
          else if (seq.startsWith('[['))
            endEscape(''); // Linux console F1-F5: ESC [ [ x
          else if (seq.startsWith('[')) {
            // CSI: parameter and intermediate bytes, ended by a final byte @ to ~.
            if (ch >= '@' && ch <= '~' && seq.length > 1) endEscape(seq);
            else if (ch >= ' ' && ch <= '?') escape = seq;
            else endEscape(''); // malformed: drop it
          } else endEscape(''); // SS3 (ESC O x) or Alt+key: one more character
          continue;
        }
        if (ch === '\u001b') {
          escape = '';
          continue;
        }
        if (ch === '\r' || ch === '\n') {
          if (inPaste || textFollows(chars, i + 1)) {
            joinLines();
            continue;
          }
          return 'done';
        }
        if (ch === '\u0004') return 'done';
        if (ch === '\u0003') return 'cancel';
        if (ch === '\u007f' || ch === '\b') {
          // One character, both halves of a surrogate pair (emoji) included.
          const last = value.charCodeAt(value.length - 1);
          value = value.slice(0, last >= 0xdc00 && last <= 0xdfff ? -2 : -1);
          if (trailing > 0) trailing--;
          else {
            // Typed backspace (rare): count the spaces now at the end.
            while (trailing < value.length && ' \t'.includes(value[value.length - 1 - trailing]!))
              trailing++;
          }
          continue;
        }
        if (ch < ' ') continue;
        if (skipIndent && (ch === ' ' || ch === '\t')) continue;
        skipIndent = false;
        value += ch;
        trailing = ch === ' ' || ch === '\t' ? trailing + 1 : 0;
      }
      return 'more';
    },
    value: () => value.trim(),
  };
}
