import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DbClient } from '../../localDb/client/DbClient';
import type { Skill } from '../scanner';

const indexer = vi.hoisted(() => ({ completedAt: vi.fn() }));
const logger = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../usageIndexer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../usageIndexer')>()),
  localSkillUsageCompletedAt: indexer.completedAt,
}));
vi.mock('../../logger', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../logger')>();
  return { ...original, createLogger: (scope: string) => ({ ...original.createLogger(scope), warn: logger.warn }) };
});

import { skillNameKey, skillNamesInToolCall, skillNamesInUserText } from '../idleSkillEvidence';
import { findIdleSkills, type IdleSkillRecord } from '../idleSkillsCore';

const DAY_MS = 86_400_000;
const nowMs = Date.now() + 100 * DAY_MS;
const daysAgo = (days: number) => nowMs - days * DAY_MS;

let root: string;
let piRoot: string;
let db: Database.Database;
let client: DbClient;

function createClient(): DbClient {
  return {
    query: async <T>(sql: string, params: unknown[] = []) => db.prepare(sql).all(...params) as T[],
    queryOne: async <T>(sql: string, params: unknown[] = []) => db.prepare(sql).get(...params) as T | undefined,
  } as DbClient;
}

function addMessage(role: string, content: string, days: number): void {
  db.prepare('INSERT INTO messages (role, content, created_at) VALUES (?, ?, ?)').run(role, content, daysAgo(days));
}

function addSource(file: string, days: number, sdkSessionId = file): void {
  db.prepare("INSERT INTO skill_usage_sources VALUES (?, 'codex', ?, ?, 1, 'ok')").run(file, sdkSessionId, daysAgo(days));
}

async function makeRecord(name: string, change: Partial<Skill> = {}, target: unknown = {}): Promise<IdleSkillRecord> {
  const absolutePath = path.join(root, 'skills', name);
  await mkdir(absolutePath, { recursive: true });
  const mdPath = path.join(absolutePath, 'SKILL.md');
  await writeFile(mdPath, `---\nname: ${name}\n---\n`);
  return {
    target,
    skill: {
      id: name, name, kind: 'skill', scope: 'global', absolutePath, discoveredPath: absolutePath, mdPath,
      canUninstall: true, registryEntry: null, ...change,
    } as Skill,
  };
}

const find = (records: IdleSkillRecord[], change: Partial<Parameters<typeof findIdleSkills>[0]> = {}) => findIdleSkills({
  client, records, refreshing: false, check: () => {}, nowMs, sessionRoots: [piRoot], ...change,
});
const idleNames = async (records: IdleSkillRecord[]) => (await find(records)).skills.map(({ id }) => id);

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'idle-skills-'));
  piRoot = path.join(root, 'pi');
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE sessions (sdk_session_id TEXT, created_at INTEGER, user_send_at INTEGER);
    CREATE TABLE messages (role TEXT, content TEXT, created_at INTEGER);
    CREATE TABLE skill_usage_sources (raw_file_path TEXT, agent_kind TEXT, sdk_session_id TEXT,
      mtime_ms INTEGER, size_bytes INTEGER, status TEXT);
    CREATE TABLE skill_usage_exposures (skill_name TEXT, skill_path TEXT, seen_at INTEGER);
  `);
  const addSession = db.prepare('INSERT INTO sessions VALUES (?, ?, ?)');
  for (const days of [80, 20, 18, 15, 12, 9, 6, 3]) addSession.run(`task-${days}`, daysAgo(days), daysAgo(days));
  client = createClient();
  indexer.completedAt.mockReset().mockReturnValue(nowMs);
  logger.warn.mockReset();
});

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

describe('findIdleSkills', () => {
  it('reports only Skills without use in the window and keeps the last known use', async () => {
    const records = await Promise.all(['weekly-report', 'photo-notes', 'recipe-helper'].map((name) => makeRecord(name)));
    db.prepare('INSERT INTO skill_usage_exposures VALUES (?, NULL, ?)').run('weekly-report', daysAgo(2));
    addMessage('user', '/photo-notes sort these', 45);

    expect(await find(records)).toEqual({ status: 'ready', windowDays: 30, skills: [
      { id: 'photo-notes', absolutePath: records[1]!.skill.absolutePath, lastUsedAt: daysAgo(45) },
      { id: 'recipe-helper', absolutePath: records[2]!.skill.absolutePath, lastUsedAt: null },
    ] });
  });

  it.each([
    ['a Cindy task that read the file with a shell command', () => addMessage('tool_use',
      JSON.stringify({ name: 'exec_command', input: { cmd: 'cat ~/.agents/skills/recipe-helper/SKILL.md' } }), 5)],
    ['the Skill tool', () => addMessage('tool_use', JSON.stringify({ name: 'Skill', input: { skill: 'tools:recipe-helper' } }), 5)],
    ['an explicit mention', () => addMessage('user', 'use $recipe-helper for dinner', 5)],
    ['a plugin-qualified usage record', () => db.prepare('INSERT INTO skill_usage_exposures VALUES (?, NULL, ?)')
      .run('tools:recipe-helper', daysAgo(5))],
  ])('does not flag a Skill used through %s', async (_label, use) => {
    use();
    expect(await idleNames([await makeRecord('recipe-helper')])).toEqual([]);
  });

  it('reads use outside Cindy from Codex and Pi transcripts', async () => {
    const records = await Promise.all(['weekly-report', 'photo-notes', 'recipe-helper'].map((name) => makeRecord(name)));
    const timestamp = new Date(daysAgo(4)).toISOString();
    const codex = path.join(root, 'rollout.jsonl');
    await writeFile(codex, JSON.stringify({ timestamp, type: 'response_item', payload: {
      type: 'custom_tool_call', name: 'exec', input: 'cat /home/sample/.codex/skills/weekly-report/SKILL.md',
    } }) + '\n');
    addSource(codex, 4);
    await mkdir(piRoot, { recursive: true });
    await writeFile(path.join(piRoot, 'session.jsonl'), JSON.stringify({ timestamp, type: 'message', message: {
      role: 'assistant', content: [{ type: 'toolCall', name: 'read', arguments: { path: '/home/sample/.pi/agent/skills/photo-notes/SKILL.md' } }],
    } }) + '\n');
    const touched = new Date(daysAgo(4));
    await utimes(path.join(piRoot, 'session.jsonl'), touched, touched);

    expect(await idleNames(records)).toEqual(['recipe-helper']);
  });

  it('does not flag skills used in Codex and Pi transcript lines containing U+2028/U+2029, CRLF, malformed lines, or long unterminated lines', { timeout: 20_000 }, async () => {
    const records = await Promise.all(['weekly-report', 'photo-notes', 'recipe-helper'].map((name) => makeRecord(name)));
    const timestamp = new Date(daysAgo(4)).toISOString();
    const codex = path.join(root, 'rollout-sep.jsonl');
    const codexEntry = JSON.stringify({ timestamp, type: 'response_item', payload: {
      type: 'custom_tool_call', name: 'exec', input: 'cat /home/sample/.codex/skills/weekly-report/SKILL.md # note\u2028end',
    } });
    await writeFile(codex, `${codexEntry}\r\n{malformed-json\n`, 'utf-8');
    addSource(codex, 4);

    await mkdir(piRoot, { recursive: true });
    const piFile = path.join(piRoot, 'session-sep.jsonl');
    const piEntry = JSON.stringify({ timestamp, type: 'message', message: {
      role: 'assistant', content: [{
        type: 'toolCall', name: 'read',
        arguments: { path: '/home/sample/.pi/agent/skills/photo-notes/SKILL.md', note: 'p'.repeat(70_000) + '\u2029tail' },
      }],
    } });
    await writeFile(piFile, `{bad\n${piEntry}`, 'utf-8');
    const touched = new Date(daysAgo(4));
    await utimes(piFile, touched, touched);

    expect(await idleNames(records)).toEqual(['recipe-helper']);
  });

  it.each([
    ['project Skill', { scope: 'project' }],
    ['built-in Skill', { builtIn: true }],
    ['plugin Skill', { managedByPlugin: true }],
    ['Skill that is already off', { cindyEnabled: false }],
    ['system Skill', { canUninstall: false }],
    ['command', { kind: 'command' }],
    ['recently installed Skill', { registryEntry: { installedAt: daysAgo(3) / 1000, updatedAt: daysAgo(3) / 1000 } }],
    ['recently updated Skill', { registryEntry: { installedAt: daysAgo(90) / 1000, updatedAt: daysAgo(3) / 1000 } }],
    ['Skill whose files cannot be checked', { mdPath: '/nonexistent/sample/SKILL.md' }],
  ] as Array<[string, Partial<Skill>]>)('never flags a %s', async (_label, change) => {
    expect(await idleNames([await makeRecord('recipe-helper', change)])).toEqual([]);
  });

  it('never flags a Skill that Cindy cannot turn off or that comes from a plugin snapshot', async () => {
    const fixed = await makeRecord('recipe-helper', {}, null);
    const snapshot = { ...await makeRecord('photo-notes'), pluginSnapshot: {} };
    expect(await idleNames([fixed, snapshot])).toEqual([]);
  });

  it('treats files created inside the window as newly installed', async () => {
    const record = await makeRecord('recipe-helper');
    indexer.completedAt.mockReturnValue(Date.now());
    db.prepare('UPDATE sessions SET created_at = created_at - ?, user_send_at = user_send_at - ?').run(100 * DAY_MS, 100 * DAY_MS);
    expect(await find([record], { nowMs: Date.now() })).toEqual({ status: 'ready', windowDays: 30, skills: [] });
  });

  it('matches use recorded under a linked name', async () => {
    const record = await makeRecord('recipe-helper');
    const link = path.join(root, 'cooking');
    await symlink(record.skill.absolutePath, link, 'junction');
    record.skill.discoveryPaths = [link];
    addMessage('user', '/cooking soup', 3);
    expect(await idleNames([record])).toEqual([]);
  });

  it.each([
    ['statistics are still being collected', 'pending', () => ({ refreshing: true })],
    ['statistics never completed', 'unavailable', () => { indexer.completedAt.mockReturnValue(null); return {}; }],
    ['statistics are out of date', 'unavailable', () => { indexer.completedAt.mockReturnValue(nowMs - 11 * 60_000); return {}; }],
    ['Cindy has been used for less than the window', 'unavailable', () => {
      db.prepare('DELETE FROM sessions WHERE created_at < ?').run(daysAgo(30)); return {};
    }],
    ['this computer was hardly used in the window', 'unavailable', () => {
      db.prepare('DELETE FROM sessions WHERE created_at BETWEEN ? AND ?').run(daysAgo(21), daysAgo(7)); return {};
    }],
  ] as const)('stays silent when %s', async (_label, status, prepare) => {
    expect(await find([await makeRecord('recipe-helper')], prepare())).toEqual({ status, windowDays: 30, skills: [] });
  });

  it('stays silent when evidence cannot be read and logs one diagnostic without the path', async () => {
    const record = await makeRecord('recipe-helper');
    addSource(path.join(root, 'missing-rollout.jsonl'), 4);
    expect((await find([record])).status).toBe('unavailable');
    expect((await find([record])).status).toBe('unavailable');
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith('idle Skill evidence is unavailable', { code: 'ENOENT' });
  });

  it('rejects when the account changes while evidence is being read', async () => {
    const record = await makeRecord('recipe-helper');
    await expect(find([record], { check: () => { throw new Error('owner changed'); } })).rejects.toThrow('owner changed');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('picks up new messages after the first scan', async () => {
    const record = await makeRecord('recipe-helper');
    expect(await idleNames([record])).toEqual(['recipe-helper']);
    addMessage('user', '/recipe-helper lunch', 0.01);
    expect(await idleNames([record])).toEqual([]);
  });
});

describe('Skill names in transcripts', () => {
  it('finds names in tool calls', () => {
    expect(skillNamesInToolCall('{"cmd":"sed -n 1,80p \'C:\\\\Users\\\\sample\\\\.codex\\\\skills\\\\photo-notes\\\\SKILL.md\'"}'))
      .toContain('photo-notes');
    expect(skillNamesInToolCall('{"command":"node /home/sample/.agents/skills/recipe-helper/scripts/run.js"}')).toContain('recipe-helper');
    expect(skillNamesInToolCall('photo-notes/SKILL.md')).toContain('photo-notes');
    expect(skillNamesInToolCall('alpha/SKILL.md/beta/SKILL.md')).toEqual(['alpha', 'beta']);
    expect(skillNamesInToolCall('alpha/SKILL.md beta/SKILL.md').map(skillNameKey)).toEqual(['alpha', 'beta']);
    expect(skillNamesInToolCall('read a/SKILL.md\tb/SKILL.md\u2028c/SKILL.md').map(skillNameKey)).toEqual(['read a', 'b', 'c']);
    expect(skillNamesInToolCall(`{"path":"/home/sample/.pi/agent/skills/photo-notes/SKILL.md","note":"${'p'.repeat(150_000)}"}`))
      .toContain('photo-notes');
    expect(skillNamesInToolCall('{"command":"ls /home/sample"}')).toEqual([]);
  });

  it('finds explicit mentions but not path fragments', () => {
    expect(skillNamesInUserText('please run /skill:recipe-helper')).toContain('recipe-helper');
    expect(skillNamesInUserText('$photo-notes, then stop')).toContain('photo-notes');
    expect(skillNamesInUserText('open docs/recipe-helper')).not.toContain('recipe-helper');
  });
});
