// 0.2 R1: `elmory init` (merging into agents' config files), and `elmory hook` / `elmory brief`
// end to end through the built CLI (run `npm run build` first; `npm test` does).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import os from 'node:os';
import { defaultExec } from '../src/exec.js';
import { AGENTS_BLOCK, InitError, type InitOptions, NPX, init } from '../src/init.js';
import { HOOK_PROTOCOL } from '../src/hook.js';
import { cleanupDirs, repo } from './helpers/children.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');

afterEach(cleanupDirs);

function read(wt: string, rel: string): string {
  return fs.readFileSync(path.join(wt, rel), 'utf8');
}

function snapshot(wt: string, files: string[]): Record<string, string | null> {
  return Object.fromEntries(files.map((f) => [f, fs.existsSync(path.join(wt, f)) ? read(wt, f) : null]));
}

const FILES = ['.claude/settings.json', '.claude/settings.local.json', '.mcp.json', '.codex/hooks.json', '.cursor/hooks.json', '.cursor/mcp.json', 'AGENTS.md'];

/** init with the repo's real info/exclude and an `elmory` of this version on PATH. */
function run(wt: string, opts: Partial<InitOptions> & { clients: InitOptions['clients'] }, tracked: string[] = []): ReturnType<typeof init> {
  return init(wt, { command: 'elmory', excludeFile: path.join(wt, '.git', 'info', 'exclude'), tracked: new Set(tracked), ...opts });
}

function exclude(wt: string): string {
  const f = path.join(wt, '.git', 'info', 'exclude');
  return fs.existsSync(f) ? read(wt, '.git/info/exclude') : '';
}

describe('init', () => {
  it('personal by default: Claude settings.local.json, and every written file listed in info/exclude', async () => {
    const { wt } = await repo();
    const r = run(wt, { clients: ['claude', 'codex', 'cursor'] });
    // info/exclude exists or not depending on git's template: created or updated
    expect(r.changes.map((c) => `${c.action} ${c.file}`.replace(/^(created|updated) info/, 'wrote info')).sort()).toEqual(
      ['created .claude/settings.local.json', 'created .mcp.json', 'created .codex/hooks.json', 'created .cursor/hooks.json', 'created .cursor/mcp.json', 'wrote info/exclude'].sort(),
    );
    expect(fs.existsSync(path.join(wt, '.claude/settings.json'))).toBe(false);
    expect(fs.existsSync(path.join(wt, 'AGENTS.md'))).toBe(false);
    const claude = JSON.parse(read(wt, '.claude/settings.local.json')) as { hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]> };
    expect(claude.hooks.SessionStart?.[0]?.hooks[0]?.command).toBe('elmory hook session_start --client claude');
    expect(claude.hooks.Stop?.[0]?.hooks[0]?.command).toBe('elmory hook stop --client claude');
    const cursor = JSON.parse(read(wt, '.cursor/hooks.json')) as { version: number; hooks: Record<string, { command: string; loop_limit?: number }[]> };
    expect(cursor.version).toBe(1);
    expect(cursor.hooks.stop).toEqual([{ command: 'elmory hook stop --client cursor', loop_limit: 1 }]);
    expect(JSON.parse(read(wt, '.mcp.json'))).toEqual({ mcpServers: { elmory: { command: 'elmory-mcp', args: [] } } });
    for (const f of ['/.claude/settings.local.json', '/.mcp.json', '/.codex/hooks.json', '/.cursor/hooks.json', '/.cursor/mcp.json']) expect(exclude(wt)).toContain(f);
    const status = await defaultExec('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: wt });
    expect(status.stdout).toBe('');
    expect(r.notes.some((n) => n.includes('codex mcp add elmory'))).toBe(true);
    expect(r.notes.some((n) => n.includes('transcript'))).toBe(true);

    const before = { ...snapshot(wt, FILES), exclude: exclude(wt) };
    const again = run(wt, { clients: ['claude', 'codex', 'cursor'] });
    expect(again.changes.every((c) => c.action === 'unchanged')).toBe(true);
    expect({ ...snapshot(wt, FILES), exclude: exclude(wt) }).toEqual(before);
  });

  it('--shared: Claude settings.json and the AGENTS.md block, nothing in info/exclude', async () => {
    const { wt } = await repo();
    run(wt, { clients: ['claude'], shared: true });
    expect(fs.existsSync(path.join(wt, '.claude/settings.json'))).toBe(true);
    expect(fs.existsSync(path.join(wt, '.claude/settings.local.json'))).toBe(false);
    expect(read(wt, 'AGENTS.md')).toBe(`${AGENTS_BLOCK}\n`);
    expect(exclude(wt)).not.toContain('elmory:begin');
  });

  it('a tracked file is not excluded, and the user is told its entries will be committed', async () => {
    const { wt } = await repo();
    fs.writeFileSync(path.join(wt, '.mcp.json'), '{}\n');
    const r = run(wt, { clients: ['claude'] }, ['.mcp.json']);
    expect(exclude(wt)).not.toContain('/.mcp.json');
    expect(r.notes.some((n) => n.startsWith('.mcp.json is tracked by git'))).toBe(true);
  });

  it('keeps everything that is not ours, command by command; --remove takes out exactly what init added', async () => {
    const { wt } = await repo();
    const theirs = {
      permissions: { allow: ['Bash(ls)'] },
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }], PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'guard' }] }] },
    };
    fs.mkdirSync(path.join(wt, '.claude'));
    fs.writeFileSync(path.join(wt, '.claude/settings.json'), `${JSON.stringify(theirs, null, 2)}\n`);
    fs.writeFileSync(path.join(wt, '.mcp.json'), `${JSON.stringify({ mcpServers: { other: { command: 'x' } } }, null, 2)}\n`);
    fs.writeFileSync(path.join(wt, 'AGENTS.md'), '# Rules\n\nUse tabs.\n');
    run(wt, { clients: ['claude'], shared: true });
    const merged = JSON.parse(read(wt, '.claude/settings.json')) as typeof theirs & { hooks: { Stop: unknown[] } };
    expect(merged.permissions).toEqual(theirs.permissions);
    expect(merged.hooks.PreToolUse).toEqual(theirs.hooks.PreToolUse);
    expect(merged.hooks.Stop).toHaveLength(2);
    expect(merged.hooks.Stop[0]).toEqual(theirs.hooks.Stop[0]);
    expect(read(wt, 'AGENTS.md')).toBe(`# Rules\n\nUse tabs.\n\n${AGENTS_BLOCK}\n`);

    run(wt, { clients: ['claude'], remove: true });
    expect(JSON.parse(read(wt, '.claude/settings.json'))).toEqual(theirs);
    expect(JSON.parse(read(wt, '.mcp.json'))).toEqual({ mcpServers: { other: { command: 'x' } } });
    expect(read(wt, 'AGENTS.md')).toBe('# Rules\n\nUse tabs.\n');
  });

  it('a hook group that also runs the user\'s command keeps it on remove', async () => {
    const { wt } = await repo();
    fs.mkdirSync(path.join(wt, '.claude'));
    const mixed = { hooks: { Stop: [{ hooks: [{ type: 'command', command: './my-lint.sh' }, { type: 'command', command: 'elmory hook stop --client claude' }] }] } };
    fs.writeFileSync(path.join(wt, '.claude/settings.local.json'), JSON.stringify(mixed));
    run(wt, { clients: ['claude'], remove: true });
    expect(JSON.parse(read(wt, '.claude/settings.local.json'))).toEqual({ hooks: { Stop: [{ hooks: [{ type: 'command', command: './my-lint.sh' }] }] } });
  });

  it('an elmory MCP entry the user wrote is never replaced or removed', async () => {
    const { wt } = await repo();
    const own = { mcpServers: { elmory: { command: 'elmory-mcp', args: [], env: { ELMORY_OBSERVER: 'agent:me' } } } };
    fs.writeFileSync(path.join(wt, '.mcp.json'), `${JSON.stringify(own, null, 2)}\n`);
    const r = run(wt, { clients: ['claude'] });
    expect(JSON.parse(read(wt, '.mcp.json'))).toEqual(own);
    expect(r.notes.some((n) => n.includes('kept your own "elmory" MCP entry'))).toBe(true);
    run(wt, { clients: ['claude'], remove: true });
    expect(JSON.parse(read(wt, '.mcp.json'))).toEqual(own);
  });

  it('a hand-written node .../mcp.js entry is the user\'s; the one --command wrote is ours', async () => {
    const { wt } = await repo();
    const fork = { mcpServers: { elmory: { command: 'node', args: ['/home/me/fork/dist/mcp.js'] } } };
    fs.writeFileSync(path.join(wt, '.mcp.json'), JSON.stringify(fork));
    run(wt, { clients: ['claude'] });
    expect(JSON.parse(read(wt, '.mcp.json'))).toEqual(fork);
    run(wt, { clients: ['claude'], remove: true });
    expect(JSON.parse(read(wt, '.mcp.json'))).toEqual(fork);
    fs.rmSync(path.join(wt, '.mcp.json'));
    run(wt, { clients: ['claude'], command: 'node /opt/elmory/dist/cli.js' });
    expect(JSON.parse(read(wt, '.mcp.json'))).toEqual({ mcpServers: { elmory: { command: 'node', args: ['/opt/elmory/dist/mcp.js'] } } });
    run(wt, { clients: ['claude'], command: 'node /opt/elmory/dist/cli.js' });
    expect(JSON.parse(read(wt, '.mcp.json'))).toEqual({ mcpServers: { elmory: { command: 'node', args: ['/opt/elmory/dist/mcp.js'] } } });
    run(wt, { clients: ['claude'], remove: true, command: 'node /opt/elmory/dist/cli.js' });
    expect(fs.existsSync(path.join(wt, '.mcp.json'))).toBe(false);
  });

  it('remove deletes files init created, and its info/exclude block', async () => {
    const { wt } = await repo();
    run(wt, { clients: ['cursor', 'codex', 'claude'] });
    run(wt, { clients: ['cursor', 'codex', 'claude'], remove: true });
    for (const f of FILES) expect(fs.existsSync(path.join(wt, f)), f).toBe(false);
    expect(exclude(wt)).not.toContain('elmory');
  });

  it('never overwrites a file that is not JSON; refuses unknown clients', async () => {
    const { wt } = await repo();
    fs.mkdirSync(path.join(wt, '.cursor'));
    fs.writeFileSync(path.join(wt, '.cursor/hooks.json'), '{ broken');
    expect(() => run(wt, { clients: ['cursor'] })).toThrow(InitError);
    expect(read(wt, '.cursor/hooks.json')).toBe('{ broken');
    expect(() => run(wt, { clients: ['emacs' as never] })).toThrow(/unknown client/);
  });

  it('dry run writes nothing', async () => {
    const { wt } = await repo();
    const r = run(wt, { clients: ['claude'], dryRun: true });
    expect(r.changes.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(wt, '.claude'))).toBe(false);
    expect(exclude(wt)).not.toContain('elmory');
  });

  it('the command: elmory on PATH when it speaks this hook protocol; npx otherwise (never npx\'s cache or node_modules/.bin, never an absolute path)', async () => {
    const { wt } = await repo();
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'elmory-bin-'));
    const npxBin = path.join(bin, '_npx', 'abc', 'node_modules', '.bin');
    const localBin = path.join(bin, 'proj', 'node_modules', '.bin');
    fs.mkdirSync(npxBin, { recursive: true });
    fs.mkdirSync(localBin, { recursive: true });
    for (const d of [bin, npxBin, localBin]) {
      fs.writeFileSync(path.join(d, 'elmory'), '#!/bin/sh\n');
      fs.chmodSync(path.join(d, 'elmory'), 0o755);
    }
    const cmdOf = (): string =>
      (JSON.parse(read(wt, '.claude/settings.local.json')) as { hooks: { Stop: { hooks: { command: string }[] }[] } }).hooks.Stop[0]?.hooks[0]?.command ?? '';
    const base = { clients: ['claude' as const], excludeFile: null };
    init(wt, { ...base, envPath: bin, protocolOf: () => String(HOOK_PROTOCOL) });
    expect(cmdOf()).toBe('elmory hook stop --client claude');
    // 0.1.x has no hook verb: the probe fails
    const old = init(wt, { ...base, envPath: bin, protocolOf: () => null });
    expect(cmdOf()).toBe(`${NPX} hook stop --client claude`);
    expect(old.notes.some((n) => n.includes('no matching hook command'))).toBe(true);
    init(wt, { ...base, envPath: bin, protocolOf: () => String(HOOK_PROTOCOL + 1) });
    expect(cmdOf()).toBe(`${NPX} hook stop --client claude`);
    for (const p of [npxBin, localBin]) {
      init(wt, { ...base, envPath: p, protocolOf: () => String(HOOK_PROTOCOL) });
      expect(cmdOf(), p).toBe(`${NPX} hook stop --client claude`);
    }
    expect(JSON.parse(read(wt, '.mcp.json'))).toEqual({ mcpServers: { elmory: { command: 'npx', args: ['-y', '-p', 'elmory', 'elmory-mcp'] } } });
    fs.rmSync(bin, { recursive: true, force: true });
  });
});

interface Run {
  code: number | null;
  out: string;
  err: string;
}

function cli(cwd: string, cacheHome: string, args: string[], stdin = ''): Promise<Run> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--no-warnings', CLI, ...args], { cwd, env: { ...process.env, XDG_CACHE_HOME: cacheHome } });
    let out = '';
    let err = '';
    p.stdout.on('data', (d: Buffer) => (out += d.toString()));
    p.stderr.on('data', (d: Buffer) => (err += d.toString()));
    p.on('error', reject);
    p.on('close', (code) => resolve({ code, out: out.trim(), err: err.trim() }));
    p.stdin.end(stdin);
  });
}

describe('the CLI end to end', () => {
  it('brief inside a git repo with no store answers without creating one', async () => {
    const { wt, cacheDir } = await repo();
    const r = await cli(wt, cacheDir, ['brief']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('no Elmory store here');
    expect(fs.existsSync(path.join(wt, '.elmory'))).toBe(false);
  });

  it('init then hook: a session start gets the seed brief; garbage stdin exits 0 silently', async () => {
    const { wt, cacheDir } = await repo();
    const i = await cli(wt, cacheDir, ['init', '--client', 'claude', '--command', 'elmory']);
    expect(i.code).toBe(0);
    expect(i.out).toContain('created .claude/settings.local.json');
    expect(fs.existsSync(path.join(wt, '.elmory'))).toBe(true);
    const h = await cli(wt, cacheDir, ['hook', 'session_start', '--client', 'claude'], JSON.stringify({ session_id: 's', cwd: wt }));
    expect(h.code).toBe(0);
    expect(h.err).toBe('');
    expect((JSON.parse(h.out) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext).toContain('no memories saved');
    const bad = await cli(wt, cacheDir, ['hook', 'stop', '--client', 'claude'], 'garbage');
    expect(bad).toEqual({ code: 0, out: '', err: '' });
    const none = await cli(wt, cacheDir, ['hook'], '');
    expect(none).toEqual({ code: 0, out: '', err: '' });
    expect(await cli(wt, cacheDir, ['hook', '--protocol'])).toEqual({ code: 0, out: String(HOOK_PROTOCOL), err: '' });
  });

  it('init without --client and nothing detected is a usage error', async () => {
    const { wt, cacheDir } = await repo();
    const p = await new Promise<Run>((resolve, reject) => {
      const c = spawn(process.execPath, ['--no-warnings', CLI, 'init'], { cwd: wt, env: { ...process.env, XDG_CACHE_HOME: cacheDir, PATH: '' } });
      let out = '';
      let err = '';
      c.stdout.on('data', (d: Buffer) => (out += d.toString()));
      c.stderr.on('data', (d: Buffer) => (err += d.toString()));
      c.on('error', reject);
      c.on('close', (code) => resolve({ code, out: out.trim(), err: err.trim() }));
    });
    expect(p.code).toBe(1);
    expect(p.err).toContain('--client');
  });
});
