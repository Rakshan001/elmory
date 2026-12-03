// Reading a file that a repo or a hook payload names. Such a path can be a FIFO, a device such as
// /dev/zero, or a symlink to one: a plain read blocks or never ends, and a timer cannot interrupt
// a blocked read. Opening without blocking and requiring a regular file closes that.
import fs from 'node:fs';

const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

export type Refusal = 'missing' | 'not a regular file' | 'too large';

/** An open descriptor on a regular file and its size, or why not. The caller closes the descriptor. */
export function openRegular(file: string): { fd: number; size: number } | Refusal {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | O_NONBLOCK);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ENOTDIR' ? 'missing' : 'not a regular file';
  }
  try {
    const st = fs.fstatSync(fd);
    if (st.isFile()) return { fd, size: st.size };
  } catch {
    // fall through: treat as unreadable
  }
  fs.closeSync(fd);
  return 'not a regular file';
}

/** A whole regular file of at most `max` bytes as text, or why not. */
export function readSmall(file: string, max: number): { text: string } | Refusal {
  const o = openRegular(file);
  if (typeof o === 'string') return o;
  try {
    if (o.size > max) return 'too large';
    const buf = Buffer.alloc(o.size);
    let got = 0;
    while (got < buf.length) {
      const n = fs.readSync(o.fd, buf, got, buf.length - got, got);
      if (n === 0) break;
      got += n;
    }
    return { text: buf.subarray(0, got).toString('utf8') };
  } catch {
    return 'not a regular file';
  } finally {
    fs.closeSync(o.fd);
  }
}

/** The text of a small regular file, or null for anything else. */
export function readSmallText(file: string, max: number): string | null {
  const r = readSmall(file, max);
  return typeof r === 'string' ? null : r.text;
}

/** Config files Elmory reads: agent settings, MCP lists, its own config. */
export const CONFIG_MAX = 1024 * 1024;
