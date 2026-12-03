// `elmory doctor` (0.2 spec §16.3, §17): is Elmory set up here, and is it being used? It reads
// files and never writes the worktree or any agent config. The one command it runs is
// `elmory hook --protocol`, and only for a bare `elmory` found on PATH outside this worktree:
// a command named in a config file (npx, a path, a repo-supplied script) is reported, never run.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Elmory } from './api.js';
import { brief } from './brief.js';
import { defaultExec, type Exec, gitCommonDir } from './exec.js';
import { HOOK_PROTOCOL, hooksEnabled, storeExists } from './hook.js';
import { defaultProtocolOf, findOnPath } from './init.js';
import { escapeControls } from './escape.js';
import { heldIds, localBase, type Outcome, readOutcomes } from './outcomes.js';
import { CONFIG_MAX, readSmall, readSmallText } from './safe-read.js';
import { resolveLayout } from './store.js';
import { resolveWorktree } from './worktree.js';

export type CheckLevel = 'ok' | 'info' | 'warn' | 'fail';

export interface Check {
  level: CheckLevel;
  name: string;
  detail: string;
  fix?: string;
}

/** The last USAGE_DAYS of the outcome ledger: is Elmory being used here? */
export interface Usage {
  days: number;
  /** Sessions whose session_start hook ran. */
  sessionsBriefed: number;
  recordsServed: number;
  nudges: number;
  savedAfterNudge: number;
  broke: number;
}

export interface DoctorReport {
  worktree: string | null;
  checks: Check[];
  usage: Usage | null;
}

export interface DoctorOptions {
  /** The user's home (tests). */
  home?: string;
  envPath?: string;
  protocolOf?: (bin: string) => string | null;
  now?: Date;
  exec?: Exec;
  cacheDir?: string;
}

export const USAGE_DAYS = 7;
const INIT_FIX = 'elmory init --client claude,codex,cursor (name the agents you use)';
const DAY_MS = 24 * 3600 * 1000;
/** `<base> hook <event> --client <client>`: what init writes, any base. */
const HOOK_CMD = /^(.*?)\s+hook\s+(\w+)\s+--client\s+(claude|codex|cursor)\b/;

interface Found {
  client: string;
  scope: 'project' | 'user';
  file: string;
  event: string;
  base: string;
}

/** Every string in a JSON value. */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (typeof v === 'object' && v !== null) for (const x of Object.values(v)) strings(x, out);
  return out;
}

function readJson(file: string): { value: unknown; error: string | null } | null {
  const r = readSmall(file, CONFIG_MAX);
  if (r === 'missing') return null;
  if (typeof r === 'string') return { value: null, error: r };
  try {
    return { value: JSON.parse(r.text) as unknown, error: null };
  } catch {
    // The parser's message quotes the file's bytes, which may hold terminal escapes.
    return { value: null, error: 'not valid JSON' };
  }
}

export function usageOf(events: readonly Outcome[], now: Date, days = USAGE_DAYS): Usage {
  const since = new Date(now.getTime() - days * DAY_MS).toISOString();
  const recent = events.filter((e) => e.ts >= since);
  const sessions = new Set<string>();
  const served = new Set<string>();
  let nudges = 0;
  let saved = 0;
  let broke = 0;
  for (const e of recent) {
    if (e.type === 'briefed') sessions.add(e.session);
    else if (e.type === 'served') for (const id of e.ids) served.add(id); else if (e.type === 'nudged') nudges++;
    else if (e.type === 'saved_after_nudge') saved++;
    else if (e.type === 'broke') broke++;
  }
  return { days, sessionsBriefed: sessions.size, recordsServed: served.size, nudges, savedAfterNudge: saved, broke };
}

function hookFiles(worktree: string, home: string): { client: string; scope: 'project' | 'user'; file: string }[] {
  return [
    { client: 'claude', scope: 'project', file: path.join(worktree, '.claude', 'settings.local.json') },
    { client: 'claude', scope: 'project', file: path.join(worktree, '.claude', 'settings.json') },
    { client: 'codex', scope: 'project', file: path.join(worktree, '.codex', 'hooks.json') },
    { client: 'cursor', scope: 'project', file: path.join(worktree, '.cursor', 'hooks.json') },
    { client: 'claude', scope: 'user', file: path.join(home, '.claude', 'settings.json') },
    { client: 'codex', scope: 'user', file: path.join(home, '.codex', 'hooks.json') },
    { client: 'cursor', scope: 'user', file: path.join(home, '.cursor', 'hooks.json') },
  ];
}

function hasElmoryServer(v: unknown): boolean {
  const o = typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
  const servers = o.mcpServers;
  return typeof servers === 'object' && servers !== null && Object.hasOwn(servers, 'elmory');
}

function mcpLocations(worktree: string, home: string): string[] {
  const out: string[] = [];
  const at = (file: string, label: string, test: (v: unknown) => boolean): void => {
    const j = readJson(file);
    if (j !== null && j.error === null && test(j.value)) out.push(label);
  };
  at(path.join(worktree, '.mcp.json'), '.mcp.json', hasElmoryServer);
  at(path.join(worktree, '.cursor', 'mcp.json'), '.cursor/mcp.json', hasElmoryServer);
  at(path.join(home, '.cursor', 'mcp.json'), '~/.cursor/mcp.json', hasElmoryServer);
  at(path.join(home, '.claude.json'), '~/.claude.json', (v) => {
    if (hasElmoryServer(v)) return true;
    const projects = (v as { projects?: Record<string, unknown> } | null)?.projects;
    return typeof projects === 'object' && projects !== null && hasElmoryServer(projects[worktree]);
  });
  try {
    if (/^\[mcp_servers\.elmory\]/m.test(readSmallText(path.join(home, '.codex', 'config.toml'), CONFIG_MAX) ?? '')) out.push('~/.codex/config.toml');
  } catch {
    // no codex config
  }
  return out;
}

export async function doctor(cwd: string, opts: DoctorOptions = {}): Promise<DoctorReport> {
  const exec = opts.exec ?? defaultExec;
  const home = opts.home ?? os.homedir();
  const now = opts.now ?? new Date();
  const checks: Check[] = [];
  const add = (level: CheckLevel, name: string, detail: string, fix?: string): void => {
    checks.push({ level, name, detail, ...(fix === undefined ? {} : { fix }) });
  };

  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 24) add('ok', 'node', process.versions.node);
  else add('fail', 'node', `${process.versions.node}; Elmory needs Node 24 or later`, 'install Node 24+');

  let worktree: string;
  try {
    worktree = await resolveWorktree(cwd, exec);
  } catch (e) {
    add('fail', 'worktree', (e as Error).message);
    return { worktree: null, checks, usage: null };
  }
  const commonDir = await gitCommonDir(exec, worktree).catch(() => null);
  const layout = resolveLayout(worktree, commonDir);
  const hasStore = storeExists(worktree);
  if (hasStore) add('ok', 'store', path.join(worktree, '.elmory'));
  else add('warn', 'store', 'no .elmory in this worktree: hooks stay silent here', INIT_FIX);
  if (commonDir === null) add('warn', 'hooks here', 'not a git repo: hooks stay silent here', 'git init, then elmory init');
  else if (hasStore && !hooksEnabled(layout)) add('warn', 'hooks here', 'off: elmory init was not run in this clone, so hooks stay silent here', INIT_FIX);

  if (hasStore) {
    const e = await Elmory.open({ worktree, observer: 'agent:doctor', ...(opts.cacheDir === undefined ? {} : { cacheDir: opts.cacheDir }) });
    try {
      const { counts } = await brief(e, { exec, seed: false, readOnly: true });
      // A save Elmory prompted that reached facts without a person publishing it (a shell can move files).
      const rows = e.view();
      const held = heldIds(layout, rows, { write: false });
      const slipped = rows.filter((r) => r.area === 'facts' && held.has(r.id)).map((r) => r.id);
      if (slipped.length > 0) {
        add(
          'warn',
          'unconfirmed',
          `${slipped.length} in .elmory/facts saved by an agent when Elmory prompted it, never published by a person: ${slipped.slice(0, 5).join(', ')}${slipped.length > 5 ? ', …' : ''}`,
          'check each, then run elmory publish <id> in a terminal to confirm it, or elmory forget <id>',
        );
      }
      const detail = `${counts.records} records: ${counts.active} active, ${counts.suspect} no longer match the code, ${counts.waiting} waiting for review, ${counts.unpublished} not shared`;
      if (counts.suspect > 0) add('warn', 'memories', detail, 'elmory recall <words> --include suspect,stale, then save corrected versions');
      else add('ok', 'memories', detail);
    } finally {
      e.close();
    }
  }

  // Usage first among the hook checks: the numbers that say whether any of this works.
  const usage = usageOf(readOutcomes(layout), now);
  const u = `last ${usage.days} days: ${usage.sessionsBriefed} sessions briefed, ${usage.recordsServed} memories served, ${usage.nudges} nudges, ${usage.savedAfterNudge} saved after a nudge, ${usage.broke} edits broke a memory`;
  if (hasStore && usage.sessionsBriefed === 0 && usage.nudges === 0) add('warn', 'usage', `${u}: no hook has run here`, 'check the hooks below, then start a new agent session');
  else add('info', 'usage', u);

  // Hooks per client and scope, from what each config file names.
  const found: Found[] = [];
  for (const h of hookFiles(worktree, home)) {
    const j = readJson(h.file);
    if (j === null) continue;
    const shown = h.scope === 'user' ? `~/${path.relative(home, h.file)}` : path.relative(worktree, h.file);
    if (j.error !== null) {
      add('warn', `${h.client} hooks`, `${shown} is ${j.error}`);
      continue;
    }
    for (const s of strings(j.value)) {
      const m = HOOK_CMD.exec(s);
      if (m !== null && m[3] === h.client) found.push({ client: h.client, scope: h.scope, file: shown, event: m[2] as string, base: (m[1] as string).trim() });
    }
  }
  if (found.length === 0) add('warn', 'hooks', 'no Elmory hooks in any agent config', INIT_FIX);
  for (const client of ['claude', 'codex', 'cursor']) {
    const mine = found.filter((f) => f.client === client);
    if (mine.length === 0) continue;
    const byFile = new Map<string, string[]>();
    for (const f of mine) byFile.set(f.file, [...(byFile.get(f.file) ?? []), f.event]);
    add('ok', `${client} hooks`, [...byFile].map(([f, evs]) => `${[...new Set(evs)].join(', ')} in ${f}`).join('; '));
    // Project and user hooks both run in every client (Claude skips only an identical command).
    const scopes = new Set(mine.map((f) => f.scope));
    const bases = new Set(mine.map((f) => f.base));
    if (scopes.size > 1 && (client !== 'claude' || bases.size > 1)) {
      add('fail', `${client} hooks`, `Elmory hooks are in both your user config and this project: ${client} runs both`, `remove one: elmory init --client ${client} --remove (project) or elmory init --user --client ${client} --remove`);
    }
    if (client === 'codex') add('info', 'codex trust', 'Codex runs a new or changed hook only after you approve it', 'run /hooks in Codex');
  }

  // The commands the hooks run. Only a bare `elmory` on PATH, outside this worktree, is run.
  for (const base of new Set(found.map((f) => f.base))) {
    if (base === 'elmory') {
      const bin = findOnPath('elmory', opts.envPath ?? process.env.PATH);
      if (bin === null) add('fail', 'command', 'hooks run `elmory`, which is not on PATH', 'npm i -g elmory');
      else if (inside(bin, worktree)) add('info', 'command', `unchecked: ${bin} is inside this worktree`);
      else if ((opts.protocolOf ?? defaultProtocolOf)(bin) === String(HOOK_PROTOCOL)) add('ok', 'command', `${bin} supports hooks`);
      else add('fail', 'command', `${bin} does not support hooks (an older elmory)`, 'npm i -g elmory@latest');
    } else if (/^npx\b/.test(base)) {
      add('info', 'command', `unchecked: ${base} (doctor never downloads)`);
      add('warn', 'per-file memory', 'off: hooks run through npx, too slow to run on every file edit', 'npm i -g elmory, then elmory init again');
    } else {
      add('info', 'command', `unchecked: ${base} (doctor never runs a command named in a config file)`);
    }
  }

  const mcp = mcpLocations(worktree, home);
  if (mcp.length > 0) add('ok', 'mcp', `elmory server in ${mcp.join(', ')}`);
  else add('warn', 'mcp', 'no elmory MCP server configured', `${INIT_FIX} (Claude, Cursor), or for Codex: codex mcp add elmory -- elmory-mcp`);

  try {
    const since = new Date(now.getTime() - USAGE_DAYS * DAY_MS).toISOString();
    const lines = (readSmallText(path.join(localBase(layout), 'hook.log'), CONFIG_MAX) ?? '')
      .split('\n')
      .filter((l) => l !== '' && l.slice(0, 24) >= since);
    if (lines.length > 0) add('warn', 'hook errors', `${lines.length} in the last ${USAGE_DAYS} days; last: ${(lines.at(-1) as string).slice(0, 200)}`);
  } catch {
    // no log: no errors
  }
  return { worktree, checks, usage };
}

/** Real paths on both sides: a symlinked PATH entry must not hide a repo-supplied script. */
function inside(file: string, dir: string): boolean {
  const real = (p: string): string => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const rel = path.relative(real(dir), real(file));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function renderDoctor(r: DoctorReport): string {
  const out: string[] = [];
  if (r.worktree !== null) out.push(`elmory doctor: ${escapeControls(r.worktree, '')}`);
  for (const c of r.checks) {
    // Details quote config files and logs a repo can commit: escape them before the terminal sees them.
    out.push(`${c.level.padEnd(4)}  ${c.name}: ${escapeControls(c.detail, '')}`);
    if (c.fix !== undefined && c.level !== 'ok') out.push(`      fix: ${escapeControls(c.fix, '')}`);
  }
  return out.join('\n');
}
