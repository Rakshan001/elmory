// Session signals from an agent transcript (0.2 spec §2.2, §14 correction 3): deterministic, no LLM.
// Reads the JSONL transcript a client names in its Stop payload and finds, in order: user
// corrections, test runs that failed then passed, commands that failed then passed, files edited,
// and Elmory saves. Only counts and positions leave this module: no transcript text is ever echoed
// back to an agent, so a transcript cannot inject instructions through the nudge.
//
// Formats: Claude Code (`{type:'user'|'assistant', message:{content}}` with tool_use / tool_result
// blocks) is the one verified here. Codex-style `function_call` / `function_call_output` items and
// flat `{tool_name, tool_input}` objects are read by the same walker on a best-effort basis.

import fs from 'node:fs';
import { openRegular } from './safe-read.js';

/** Transcripts can be large; the tail holds the session's recent turns. */
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_STRING = 4000;

export type SignalKind = 'correction' | 'red_green' | 'fail_fix' | 'edits';

export interface Signal {
  kind: SignalKind;
  /** Absolute byte offset of the event's line in the transcript: stable as the file grows. */
  at: number;
  /** red_green: the test runner. */
  detail?: string;
  /** Files edited in the run-up: since the previous prompt (correction), between red and green (red_green, fail_fix). */
  files: string[];
}

export interface Save {
  at: number;
  /** Record ids found in the save's result, when the client logged it. */
  ids: string[];
}

export interface SessionSignals {
  signals: Signal[];
  saves: Save[];
  /** Distinct files edited. */
  files: string[];
  /** Bytes up to the end of the last complete line when read: the position a nudge is recorded at. */
  length: number;
}

/** Every EDITS_PER_SIGNAL distinct files edited counts as one signal. */
export const EDITS_PER_SIGNAL = 5;

const EDIT_TOOLS = /^(edit|write|multiedit|notebookedit|str_replace_editor|str_replace_based_edit_tool|create_file|write_file|edit_file|replace_in_file|apply_patch|applypatch)$/i;
const SHELL_TOOLS = /^(bash|shell|exec_command|local_shell|run_terminal_cmd|run_shell_command|terminal|execute_command)$/i;
/** `mcp__elmory__elmory_remember`, `elmory_note`, … */
const SAVE_TOOL = /(^|__)elmory_(remember|note)$/;
const SAVE_COMMAND = /(^|[\s;&|(])(npx\s+)?elmory\s+(remember|note)\b/;
const RECORD_ID = /\bf_[a-z2-7]{26}\b/g;

const RUNNERS: [RegExp, string][] = [
  [/\bvitest\b/, 'vitest'],
  [/\bjest\b/, 'jest'],
  [/\bpytest\b/, 'pytest'],
  [/\bgo\s+test\b/, 'go test'],
  [/\bcargo\s+(test|nextest)\b/, 'cargo test'],
  [/\b(mvn|mvnw|gradle|gradlew)\b[^\n]*\btest\b/, 'jvm test'],
  [/\bdotnet\s+test\b/, 'dotnet test'],
  [/\brspec\b/, 'rspec'],
  [/\bmocha\b/, 'mocha'],
  [/\bphpunit\b/, 'phpunit'],
  [/\b(npm|pnpm|yarn|bun)\s+(run\s+)?test\b/, 'npm test'],
  [/\bnode\s+--test\b/, 'node --test'],
];

/**
 * A correction opens the prompt ("no, …", "don't do that", "that's wrong", "revert that"), or says
 * the agent broke something. "actually", "instead" and "stop" are ordinary words in requests, so
 * they don't count (council 2026-11-30); nor do "no problem", "don't forget", "revert the button
 * color" (a request, not a correction). A false positive costs one nudge the agent can decline
 * (at most three a session); a miss loses the lesson, so "no that's wrong" and "undo the rename" count.
 */
const CORRECTION_START =
  /^\s*(no(?![\s,.!-]+(problem|worries|rush|need|thanks|thank you|hurry|idea|that'?s fine|that'?s ok(ay)?|all good|it'?s fine|it'?s ok(ay)?)\b)([,.!-]|\s+\w)|nope\b(?![\s,.!]+(all good|that'?s fine)\b)|(don'?t|do not)\b(?!\s+(forget|worry|bother|hesitate|mind)\b)|that'?s (wrong|not (right|it|what))|this is wrong|wrong\b|not like that|(revert|undo|roll back)\s+(that|this|it|your|what you|to|the)\b(?!\s+\w+\s+(color|colour|text|copy|label|wording)\b)|why did you\b)/i;
const CORRECTION_ANY = /\b(you|that|this) (broke|break)\b/i;

export function runnerOf(command: string): string | null {
  for (const [re, name] of RUNNERS) if (re.test(command)) return name;
  return null;
}

export function isCorrection(prompt: string): boolean {
  return CORRECTION_START.test(prompt) || CORRECTION_ANY.test(prompt);
}

interface Call {
  at: number;
  name: string;
  input: Record<string, unknown>;
  id: string | null;
  failed: boolean | null;
  resultText: string;
}

function asObject(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function parseArgs(v: unknown): Record<string, unknown> {
  const o = asObject(v);
  if (o !== null) return o;
  if (typeof v === 'string') {
    try {
      return asObject(JSON.parse(v)) ?? { input: v };
    } catch {
      return { input: v };
    }
  }
  return {};
}

function textOf(v: unknown): string {
  if (typeof v === 'string') return v.slice(0, MAX_STRING);
  if (Array.isArray(v)) {
    return v
      .map((x) => {
        const o = asObject(x);
        if (o === null) return typeof x === 'string' ? x : '';
        if (typeof o.text === 'string') return o.text;
        return '';
      })
      .join('\n')
      .slice(0, MAX_STRING);
  }
  const o = asObject(v);
  if (o !== null && typeof o.text === 'string') return o.text.slice(0, MAX_STRING);
  return '';
}

function commandOf(input: Record<string, unknown>): string {
  for (const k of ['command', 'cmd', 'commandLine', 'command_line', 'input']) {
    const v = input[k];
    if (typeof v === 'string') return v;
    if (Array.isArray(v)) return v.filter((x) => typeof x === 'string').join(' ');
  }
  return '';
}

function editedPaths(name: string, input: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const k of ['file_path', 'path', 'notebook_path', 'filePath', 'target_file']) {
    const v = input[k];
    if (typeof v === 'string' && v !== '') out.push(v);
  }
  if (out.length === 0 && /patch/i.test(name)) {
    const body = typeof input.input === 'string' ? input.input : typeof input.patch === 'string' ? input.patch : '';
    for (const m of body.matchAll(/^\*\*\* (?:Update|Add) File: (.+)$/gm)) out.push((m[1] as string).trim());
  }
  return out;
}

/** Codex-style shell output carries the exit code in text. */
function failedFromOutput(text: string): boolean | null {
  const m = /(?:exit code|exited with code|Exit code:?)\s*(-?\d+)/i.exec(text);
  if (m === null) return null;
  return Number(m[1]) !== 0;
}

export interface Line {
  /** Absolute byte offset of the line in the file. */
  at: number;
  value: unknown;
}

/** Read the tail of a transcript (at most MAX_BYTES) as parsed lines with absolute offsets. Missing or unreadable: none. */
function readLines(file: string): { lines: Line[]; size: number } {
  let buf: Buffer;
  let start: number;
  let size: number;
  try {
    // A FIFO or device as transcript_path must not block the hook: regular files only.
    const o = openRegular(file);
    if (typeof o === 'string') return { lines: [], size: 0 };
    const fd = o.fd;
    try {
      size = o.size;
      start = Math.max(0, size - MAX_BYTES);
      buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { lines: [], size: 0 };
  }
  const lines: Line[] = [];
  let pos = 0;
  // A tail read that starts mid-file starts mid-line: skip to the first full line.
  if (start > 0) {
    const nl = buf.indexOf(10);
    pos = nl === -1 ? buf.length : nl + 1;
  }
  while (pos < buf.length) {
    const end = buf.indexOf(10, pos);
    if (end === -1) break; // the writer is mid-append: this line belongs to the next read
    const text = buf.toString('utf8', pos, end);
    if (text.trim() !== '') {
      try {
        lines.push({ at: start + pos, value: JSON.parse(text) });
      } catch {
        // a torn line (the writer is mid-append)
      }
    }
    pos = end + 1;
  }
  // Up to the last complete line: a half-written last line is read again, whole, at the next Stop.
  const lastNl = buf.lastIndexOf(10);
  return { lines, size: buf.length > 0 && buf[buf.length - 1] !== 10 ? (lastNl === -1 ? start : start + lastNl + 1) : size };
}

/** Extract signals from transcript lines. Plain values get their index as the position (tests). */
export function signalsFromLines(input: readonly (unknown | Line)[], size?: number): SessionSignals {
  const lines: Line[] = input.map((v, i) =>
    typeof v === 'object' && v !== null && 'at' in v && 'value' in v && Object.keys(v).length === 2 ? (v as Line) : { at: i + 1, value: v },
  );
  const calls: Call[] = [];
  const byId = new Map<string, Call>();
  const prompts: { at: number; text: string }[] = [];
  let at = 0;
  let sawAssistant = false;

  const addCall = (name: string, input: Record<string, unknown>, id: string | null): void => {
    const c: Call = { at, name, input, id, failed: null, resultText: '' };
    calls.push(c);
    if (id !== null) byId.set(id, c);
  };
  const addResult = (id: string | null, failed: boolean | null, text: string): void => {
    const c = id === null ? undefined : byId.get(id);
    if (c === undefined) return;
    c.resultText = text;
    c.failed = failed ?? failedFromOutput(text) ?? false;
  };

  for (const line of lines) {
    at = line.at;
    const o = asObject(line.value);
    if (o === null) continue;
    // Codex rollout items wrap the payload.
    const item = asObject(o.payload) ?? o;
    const msg = asObject(item.message);
    const role = (msg?.role ?? item.role ?? item.type) as unknown;
    const content = msg?.content ?? item.content;

    if (item.type === 'function_call' || item.type === 'custom_tool_call' || item.type === 'local_shell_call') {
      const name = typeof item.name === 'string' ? item.name : item.type === 'local_shell_call' ? 'local_shell' : '';
      const input = parseArgs(item.arguments ?? item.input ?? item.action);
      addCall(name, input, typeof item.call_id === 'string' ? item.call_id : null);
      sawAssistant = true;
      continue;
    }
    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      // Codex logs the output as a JSON string: { output, metadata: { exit_code } }.
      const out = typeof item.output === 'string' ? parseArgs(item.output) : asObject(item.output);
      const text = textOf(out?.output ?? out?.input ?? item.output);
      const code = asObject(out?.metadata)?.exit_code;
      addResult(typeof item.call_id === 'string' ? item.call_id : null, typeof code === 'number' ? code !== 0 : null, text);
      continue;
    }
    if (typeof item.tool_name === 'string') {
      addCall(item.tool_name, parseArgs(item.tool_input), typeof item.tool_use_id === 'string' ? item.tool_use_id : null);
      continue;
    }

    if (role === 'assistant') {
      sawAssistant = true;
      if (Array.isArray(content)) {
        for (const b of content) {
          const blk = asObject(b);
          if (blk?.type === 'tool_use' && typeof blk.name === 'string') {
            addCall(blk.name, parseArgs(blk.input), typeof blk.id === 'string' ? blk.id : null);
          }
        }
      }
      continue;
    }
    if (role === 'user') {
      if (typeof content === 'string') {
        if (sawAssistant) prompts.push({ at, text: content.slice(0, MAX_STRING) });
        continue;
      }
      if (!Array.isArray(content)) continue;
      let promptText = '';
      for (const b of content) {
        const blk = asObject(b);
        if (blk === null) continue;
        if (blk.type === 'tool_result') {
          addResult(typeof blk.tool_use_id === 'string' ? blk.tool_use_id : null, blk.is_error === true ? true : null, textOf(blk.content));
        } else if (blk.type === 'text' || blk.type === 'input_text') {
          promptText += `${typeof blk.text === 'string' ? blk.text : ''}\n`;
        }
      }
      // Claude marks hook and command output as user text too; a real prompt has no tool_result.
      if (promptText.trim() !== '' && sawAssistant && !o.isMeta) prompts.push({ at, text: promptText.slice(0, MAX_STRING) });
    }
  }

  // One timeline of prompts and calls, in transcript order, so each signal can name the files
  // edited in its run-up.
  type Ev = { at: number; prompt: string } | { at: number; call: Call };
  const timeline: Ev[] = [...prompts.map((p) => ({ at: p.at, prompt: p.text })), ...calls.map((c) => ({ at: c.at, call: c }))];
  timeline.sort((a, b) => a.at - b.at);

  const signals: Signal[] = [];
  const files = new Set<string>();
  const saves: Save[] = [];
  let sincePrompt = new Set<string>();
  const failedRunner = new Map<string, Set<string>>();
  const failedCommand = new Map<string, Set<string>>();
  const touch = (p: string): void => {
    sincePrompt.add(p);
    for (const s of failedRunner.values()) s.add(p);
    for (const s of failedCommand.values()) s.add(p);
  };
  for (const ev of timeline) {
    if ('prompt' in ev) {
      // System-injected text (hook output, command wrappers) starts with a tag, never a correction.
      if (!/^\s*</.test(ev.prompt) && isCorrection(ev.prompt)) signals.push({ kind: 'correction', at: ev.at, files: [...sincePrompt] });
      sincePrompt = new Set();
      continue;
    }
    const c = ev.call;
    if (EDIT_TOOLS.test(c.name)) {
      for (const p of editedPaths(c.name, c.input)) {
        touch(p);
        if (files.has(p)) continue;
        files.add(p);
        if (files.size % EDITS_PER_SIGNAL === 0) signals.push({ kind: 'edits', at: c.at, files: [...files].slice(-EDITS_PER_SIGNAL) });
      }
      continue;
    }
    if (SAVE_TOOL.test(c.name)) {
      if (c.failed !== true) saves.push({ at: c.at, ids: [...new Set(c.resultText.match(RECORD_ID) ?? [])] });
      continue;
    }
    if (!SHELL_TOOLS.test(c.name)) continue;
    const cmd = commandOf(c.input).trim();
    if (cmd === '') continue;
    if (SAVE_COMMAND.test(cmd)) {
      if (c.failed !== true) saves.push({ at: c.at, ids: [...new Set(c.resultText.match(RECORD_ID) ?? [])] });
      continue;
    }
    if (c.failed === null) continue;
    const runner = runnerOf(cmd);
    if (runner !== null) {
      if (c.failed) {
        if (!failedRunner.has(runner)) failedRunner.set(runner, new Set());
      } else {
        const between = failedRunner.get(runner);
        if (between !== undefined) {
          failedRunner.delete(runner);
          signals.push({ kind: 'red_green', at: c.at, detail: runner, files: [...between] });
        }
      }
      continue;
    }
    const key = cmd.replace(/\s+/g, ' ');
    if (c.failed) {
      if (!failedCommand.has(key)) failedCommand.set(key, new Set());
    } else {
      const between = failedCommand.get(key);
      if (between !== undefined) {
        failedCommand.delete(key);
        signals.push({ kind: 'fail_fix', at: c.at, files: [...between] });
      }
    }
  }
  return { signals, saves, files: [...files], length: size ?? at };
}

export function readSignals(transcriptPath: string): SessionSignals {
  const { lines, size } = readLines(transcriptPath);
  return signalsFromLines(lines, size);
}

/** "1 user correction; tests failed then passed (vitest); 6 files edited": counts only, never transcript text. */
export function describeSignals(signals: readonly Signal[], files: number): string {
  const n = (k: SignalKind): number => signals.filter((s) => s.kind === k).length;
  const parts: string[] = [];
  const corrections = n('correction');
  if (corrections > 0) parts.push(`${corrections} user correction${corrections === 1 ? '' : 's'}`);
  const runners = [...new Set(signals.filter((s) => s.kind === 'red_green').map((s) => s.detail ?? 'tests'))];
  if (runners.length > 0) parts.push(`tests failed then passed (${runners.join(', ')})`);
  const fixes = n('fail_fix');
  if (fixes > 0) parts.push(`${fixes} failing command${fixes === 1 ? '' : 's'} fixed`);
  if (files > 0) parts.push(`${files} file${files === 1 ? '' : 's'} edited`);
  return parts.join('; ');
}
