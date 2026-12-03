// Text from records, configs or logs, made safe to print to a terminal (see the note in cli.ts).

/** Any C0 or C1 control character, DEL included. */
export const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** Invisible and bidi characters (U+00AD, U+061C, U+200B–200F, U+2060–2064, U+FEFF, U+202A–202E, U+2066–2069) and U+2028/2029. */
export const INVISIBLE = /[\u00ad\u061c\u200b-\u200f\u2060-\u2064\ufeff\u202a-\u202e\u2066-\u2069\u2028\u2029]/;
const ESCAPED = new RegExp(`${CONTROL.source}|${INVISIBLE.source}`, 'g');

/** `s` with every control and invisible character not in `keep` shown as a visible \x.. or \u.... escape. */
export function escapeControls(s: string, keep: string): string {
  return s.replace(ESCAPED, (c) => {
    if (keep.includes(c)) return c;
    const code = c.charCodeAt(0);
    return code <= 0xff ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u${code.toString(16).padStart(4, '0')}`;
  });
}
