// The outcome ledger (0.2 spec §7, §14): an append-only JSONL of what happened to records after they
// were written: served by the brief, nudges sent, records saved after a nudge. Local to this clone
// (under the git common dir, beside pending/ and local/), never committed, never served to an agent.
// Records are immutable; everything learned about them lives here.

import fs from 'node:fs';
import path from 'node:path';
import type { Layout } from './store.js';

export type BriefVia = 'hook' | 'mcp' | 'cli';

export type OutcomeEvent =
  | { type: 'served'; ids: string[]; via: BriefVia; session?: string }
  /** A session_start hook ran (whatever it printed): doctor's "sessions briefed". */
  | { type: 'briefed'; session: string; client: string; source: string | null }
  /** A session signal and the files edited in its run-up: the data the R5 repeat-correction metric joins on. */
  | { type: 'signal'; session: string; kind: string; files: string[] }
  | { type: 'nudged'; session: string; signals: number }
  | { type: 'saved_after_nudge'; session: string; id: string }
  /** A file changed and a record quoting it stopped matching (post_tool, or the Stop re-check). */
  | { type: 'broke'; session: string; client: string; id: string; file: string; matchedBefore: boolean }
  /** A record warned about as broken matched again by the end of the turn. */
  | { type: 'restored'; session: string; id: string; file: string };

export type Outcome = OutcomeEvent & { ts: string };

/** Past this size the ledger is moved to outcomes.1.jsonl (replacing the older one) and restarted. */
export const LEDGER_MAX_BYTES = 4 * 1024 * 1024;

/** Lines longer than this are skipped on read: the ledger is ours, so one is damage, not data. */
const MAX_LINE = 64 * 1024;

/** `<commonDir>/elmory`, or `<worktree>/.elmory` without git: the same base as pending/ and local/. */
export function localBase(layout: Pick<Layout, 'local'>): string {
  return path.dirname(layout.local);
}

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

/** A record id as `prompted` and the ledger carry it: a line of the file, never more. */
export const LEDGER_ID = /^[A-Za-z0-9_-]{1,80}$/;

function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * `dir` (the private base or a folder in it) as a real directory, created when missing. Throws when
 * it, or the base above it, is a symlink or not a directory: without git the base is
 * `<worktree>/.elmory`, which a downloaded folder supplies, and a planted link would carry the
 * write anywhere (a `prompted -> ~/.zshrc` link appended text to the user's shell profile).
 */
export function privateDir(layout: Pick<Layout, 'local'>, dir: string = localBase(layout)): string {
  const base = localBase(layout);
  const rel = path.relative(base, dir);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`outside the private area: ${dir}`);
  fs.mkdirSync(base, { recursive: true });
  let d = base;
  for (const seg of ['', ...rel.split(path.sep).filter((x) => x !== '')]) {
    d = seg === '' ? d : path.join(d, seg);
    try {
      fs.mkdirSync(d);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    if (!fs.lstatSync(d).isDirectory()) throw new Error(`not a real directory: ${d}`);
  }
  return dir;
}

/** Append to `name` in the private base. Neither the base nor the file is followed through a symlink. */
export function appendPrivate(layout: Pick<Layout, 'local'>, name: string, text: string): void {
  const file = path.join(privateDir(layout), name);
  if (O_NOFOLLOW === 0 && isLink(file)) throw new Error(`symlink: ${file}`);
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | O_NOFOLLOW, 0o600);
  try {
    fs.writeSync(fd, text);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Replace `file` (in `dir` under the private base) through a temp file and a rename. A link planted
 * at the predictable temp name is removed, not written through (`wx` refuses anything there).
 */
export function replacePrivate(layout: Pick<Layout, 'local'>, file: string, text: string): void {
  privateDir(layout, path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}`;
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function outcomesPath(layout: Pick<Layout, 'local'>): string {
  return path.join(localBase(layout), 'outcomes.jsonl');
}

/**
 * Append one event. One `appendFileSync` of one line under the O_APPEND flag: concurrent writers
 * never interleave inside a line on a local disk. Never throws: the ledger is best effort.
 */
export function appendOutcome(layout: Pick<Layout, 'local'>, event: OutcomeEvent, now: string = new Date().toISOString(), maxBytes = LEDGER_MAX_BYTES): void {
  try {
    rotate(outcomesPath(layout), maxBytes);
    appendPrivate(layout, 'outcomes.jsonl', `${JSON.stringify({ ts: now, ...event })}\n`);
  } catch {
    // a full disk or a read-only common dir loses the event, never the caller's work
  }
}

/** One writer rotates (an O_EXCL lock file); the others append to whichever file is current. */
function rotate(file: string, maxBytes: number): void {
  try {
    if (fs.statSync(file).size <= maxBytes) return;
  } catch {
    return; // no ledger yet
  }
  const lock = `${file}.rotating`;
  try {
    // a lock left by a crashed writer
    if (Date.now() - fs.statSync(lock).mtimeMs > 60_000) fs.rmSync(lock, { force: true });
  } catch {
    // no lock
  }
  let fd: number;
  try {
    fd = fs.openSync(lock, 'wx');
  } catch {
    return; // another writer is rotating
  }
  try {
    // checked again under the lock: the writer before us may have just rotated
    if (fs.statSync(file).size > maxBytes) fs.renameSync(file, file.replace(/\.jsonl$/, '.1.jsonl'));
  } catch {
    // best effort
  } finally {
    fs.closeSync(fd);
    fs.rmSync(lock, { force: true });
  }
}

/** Past this a private file is damage or a plant (a link to /dev/zero), not data: read as empty. */
const MAX_READ = 2 * LEDGER_MAX_BYTES;

function readText(file: string): string {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > MAX_READ) return '';
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** Every well-formed event in the rotated and the current ledger, oldest first. A missing ledger is empty. */
export function readOutcomes(layout: Pick<Layout, 'local'>): Outcome[] {
  const file = outcomesPath(layout);
  const text = readText(file.replace(/\.jsonl$/, '.1.jsonl')) + readText(file);
  const out: Outcome[] = [];
  for (const line of text.split('\n')) {
    if (line === '' || line.length > MAX_LINE) continue;
    try {
      const v = JSON.parse(line) as unknown;
      if (isOutcome(v)) out.push(v);
    } catch {
      // a torn last line from a crash: skip it
    }
  }
  return out;
}

function isOutcome(v: unknown): v is Outcome {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  if (typeof o.ts !== 'string') return false;
  if (o.type === 'served') return Array.isArray(o.ids) && o.ids.every((i) => typeof i === 'string');
  if (o.type === 'briefed') return typeof o.session === 'string';
  if (o.type === 'signal') return typeof o.session === 'string' && typeof o.kind === 'string' && Array.isArray(o.files);
  if (o.type === 'nudged') return typeof o.session === 'string' && typeof o.signals === 'number';
  if (o.type === 'saved_after_nudge') return typeof o.session === 'string' && typeof o.id === 'string' && LEDGER_ID.test(o.id);
  if (o.type === 'broke' || o.type === 'restored') return typeof o.session === 'string' && typeof o.id === 'string' && LEDGER_ID.test(o.id) && typeof o.file === 'string';
  return false;
}

/** The latest `served` time per id: gc counts a brief serve as use, like a recall stamp. */
export function lastServed(events: readonly Outcome[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of events) {
    if (e.type !== 'served') continue;
    for (const id of e.ids) {
      const prev = out.get(id);
      if (prev === undefined || prev < e.ts) out.set(id, e.ts);
    }
  }
  return out;
}

/** Ids an agent saved after a nudge: shown under "unconfirmed" in the brief until a human reviews them. */
export function savedAfterNudge(events: readonly Outcome[]): Set<string> {
  const out = new Set<string>();
  for (const e of events) if (e.type === 'saved_after_nudge') out.add(e.id);
  return out;
}

/** A save within this long after a nudge or a broke warning counts as prompted by Elmory. */
export const PROMPTED_MS = 2 * 3600 * 1000;

type HeldRow = { id: string; recorded: string; area?: string };

function idLines(layout: Pick<Layout, 'local'>, name: string): string[] {
  return readText(path.join(localBase(layout), name)).split('\n').filter((l) => LEDGER_ID.test(l));
}

/**
 * promptedIds over this clone's ledger, kept in `prompted` too: rotation drops old ledger lines,
 * and a save Elmory prompted stays held for a person however long it waits, in whatever area it
 * ends up (a shell can move a file into facts). A person clears one by publishing it from a
 * terminal, which lists it in `confirmed`.
 */
export function heldIds(layout: Pick<Layout, 'local'>, rows: readonly HeldRow[], opts: { write?: boolean } = {}): Set<string> {
  const kept = idLines(layout, 'prompted');
  const out = promptedIds(readOutcomes(layout), rows);
  const known = new Set(kept);
  // Only id-shaped values reach the file: one is one line, so the file stays a list of ids.
  const add = [...out].filter((id) => LEDGER_ID.test(id) && !known.has(id));
  if (add.length > 0 && opts.write !== false) {
    try {
      appendPrivate(layout, 'prompted', `${add.join('\n')}\n`);
    } catch {
      // best effort: the ledger still has them for now
    }
  }
  for (const id of kept) out.add(id);
  for (const id of idLines(layout, 'confirmed')) out.delete(id);
  return out;
}

/** A person published these from a terminal: they are no longer held. */
export function confirmIds(layout: Pick<Layout, 'local'>, ids: readonly string[]): void {
  const ok = ids.filter((id) => LEDGER_ID.test(id));
  if (ok.length > 0) appendPrivate(layout, 'confirmed', `${ok.join('\n')}\n`);
}

/**
 * Records an agent saved because Elmory prompted it (0.2 spec §17 item 8): logged at a Stop as
 * saved after a nudge, or recorded within PROMPTED_MS after a nudge or a broke warning (a save in
 * the prompted turn itself is logged only at the next Stop). Unconfirmed until a person publishes.
 */
export function promptedIds(events: readonly Outcome[], rows: readonly HeldRow[]): Set<string> {
  const out = savedAfterNudge(events);
  const prompts = events.filter((e) => e.type === 'nudged' || e.type === 'broke').map((e) => Date.parse(e.ts));
  if (prompts.length === 0) return out;
  for (const r of rows) {
    // By time only for saves still on this machine: a teammate's fact recorded near a nudge here is not ours.
    if (r.area === 'facts') continue;
    const t = Date.parse(r.recorded);
    if (!Number.isNaN(t) && prompts.some((p) => t >= p && t - p <= PROMPTED_MS)) out.add(r.id);
  }
  return out;
}
