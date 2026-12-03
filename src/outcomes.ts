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
  /** A session signal and the files edited in its run-up: the data the R5 repeat-correction metric joins on. */
  | { type: 'signal'; session: string; kind: string; files: string[] }
  | { type: 'nudged'; session: string; signals: number }
  | { type: 'saved_after_nudge'; session: string; id: string };

export type Outcome = OutcomeEvent & { ts: string };

/** Lines longer than this are skipped on read: the ledger is ours, so one is damage, not data. */
const MAX_LINE = 64 * 1024;

/** `<commonDir>/elmory`, or `<worktree>/.elmory` without git: the same base as pending/ and local/. */
export function localBase(layout: Pick<Layout, 'local'>): string {
  return path.dirname(layout.local);
}

export function outcomesPath(layout: Pick<Layout, 'local'>): string {
  return path.join(localBase(layout), 'outcomes.jsonl');
}

/**
 * Append one event. One `appendFileSync` of one line under the O_APPEND flag: concurrent writers
 * never interleave inside a line on a local disk. Never throws: the ledger is best effort.
 */
export function appendOutcome(layout: Pick<Layout, 'local'>, event: OutcomeEvent, now: string = new Date().toISOString()): void {
  try {
    const file = outcomesPath(layout);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ ts: now, ...event })}\n`);
  } catch {
    // a full disk or a read-only common dir loses the event, never the caller's work
  }
}

/** Every well-formed event, oldest first. A missing ledger is empty. */
export function readOutcomes(layout: Pick<Layout, 'local'>): Outcome[] {
  let text: string;
  try {
    text = fs.readFileSync(outcomesPath(layout), 'utf8');
  } catch {
    return [];
  }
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
  if (o.type === 'signal') return typeof o.session === 'string' && typeof o.kind === 'string' && Array.isArray(o.files);
  if (o.type === 'nudged') return typeof o.session === 'string' && typeof o.signals === 'number';
  if (o.type === 'saved_after_nudge') return typeof o.session === 'string' && typeof o.id === 'string';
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
