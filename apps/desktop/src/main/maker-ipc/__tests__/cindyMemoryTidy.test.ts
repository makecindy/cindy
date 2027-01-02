import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { MakerMemoryManager, USER_MEMORY_SCOPE_KEY, type Logger } from '@cindy/maker-core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { UtilityTextResult } from '../../../shared/utilityTextResult.js';
import { CINDY_MEMORY_RECORD_MS, createCindyMemoryTidy, type MemoryTextReply } from '../cindyMemoryTidyCore.js';
import { createLocalMemoryTextRequest } from '../cindyMemoryTidyTextCore.js';

const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
const DAY_MS = 24 * 60 * 60 * 1000;
const ids = [1, 2, 3, 4, 5];

let root: string;
let project: string;
let owner: string;
let clock: number;
let manager: MakerMemoryManager;
let replies: Array<MemoryTextReply | (() => MemoryTextReply)>;
let prompts: string[];

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-memory-tidy-')));
  project = path.join(root, 'project');
  await fs.mkdir(project);
  await fs.mkdir(path.join(root, 'A'));
  owner = 'A'; clock = Date.parse('2027-01-02T00:00:00Z'); replies = []; prompts = [];
  manager = new MakerMemoryManager({
    basePath: path.join(root, 'A'), agents: {}, logger, initialEnabled: true,
    ownerScopeKey: () => owner, sqliteFactory: (file) => new Database(file),
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  manager.dispose();
  await fs.rm(root, { recursive: true, force: true });
});

const service = (getManager: () => MakerMemoryManager | null = () => manager) => createCindyMemoryTidy({
  readOwnerRoot: () => path.join(root, 'A'),
  assertCurrent: () => { if (owner !== 'A') throw new Error('owner changed'); },
  getManager,
  requestText: async (prompt) => {
    prompts.push(prompt);
    const next = replies.shift();
    if (!next) throw new Error('unexpected model request');
    return typeof next === 'function' ? next() : next;
  },
  now: () => clock,
});

const ABOUT_YOU = USER_MEMORY_SCOPE_KEY;
const json = (value: unknown): MemoryTextReply => ({ ok: true, text: `\`\`\`json\n${JSON.stringify(value)}\n\`\`\`` });
const note = async (scope: string, name: string, body = `${name} body`, type: 'feedback' | 'project' = 'feedback') =>
  (await manager.getStore(scope)).write({ type, name, title: name, description: `${name} line`, body });
const bodies = async (scope: string) =>
  Object.fromEntries((await (await manager.getStore(scope)).list()).map((record) => [record.filename, record.body.trim()]));
const refOf = (title: string) => {
  const line = prompts.at(-1)!.split('\n').find((candidate) => candidate.includes(`"title":"${title}"`));
  return (JSON.parse(line!) as { ref: string }).ref;
};
const picks = (kind: string, ...titles: string[]) => () => json({ groups: [{ kind, refs: titles.map(refOf) }] });
const writes = (scopeName: string, body = 'Keep replies short.') => (): MemoryTextReply => {
  const scopes = JSON.parse(prompts.at(-1)!.match(/^Allowed scopes: (.*)$/m)![1]!) as Record<string, string>;
  return json({
    reason: 'Both say the same thing.', refs: [...new Set(prompts.at(-1)!.match(/"ref":"M\d+"/g))].map((ref) => ref.slice(7, -1)),
    result: {
      scope: Object.keys(scopes).find((ref) => scopes[ref] === scopeName) ?? scopeName,
      type: 'feedback', name: 'reply-short', title: 'Reply short', description: 'Short replies', body,
    },
  });
};
async function mergeDuplicate() {
  await note(ABOUT_YOU, 'short-a');
  await note(project, 'short-b');
  replies.push(picks('duplicate', 'short-a', 'short-b'), writes('About you'));
  const api = service();
  const result = await api.run();
  expect(result).toMatchObject({ outcome: 'updated', changed: 1, status: { changes: [{ status: 'done' }] } });
  return { api, id: result.status.changes[0]!.id };
}
const editShortA = async (body: string) => {
  const store = await manager.getStore(ABOUT_YOU);
  const record = await store.read('feedback_short-a.md');
  return store.update(record.filename, record.frontmatter.updatedAt, {
    title: record.frontmatter.title, description: record.frontmatter.description, body,
  });
};

it('merges a duplicate, and undo puts the originals back byte for byte and keeps them off limits', async () => {
  await note(ABOUT_YOU, 'short-a');
  await note(project, 'short-b');
  const files = async () => Promise.all([ABOUT_YOU, project].map(async (scope) =>
    (await (await manager.getStore(scope)).list()).map((record) => [record.filename, record.frontmatter, record.body])));
  const before = await files();
  replies.push(picks('duplicate', 'short-a', 'short-b'), writes('About you'));
  const { status } = await service().run();
  expect(await bodies(ABOUT_YOU)).toEqual({ 'feedback_short-a.md': 'Keep replies short.' });
  expect(await bodies(project)).toEqual({});

  const api = service();
  expect(await api.undo(status.changes[0]!.id)).toMatchObject({ outcome: 'done', status: { changes: [{ status: 'undone' }] } });
  expect(await files()).toEqual(before);
  clock += CINDY_MEMORY_RECORD_MS + 1;
  expect(await api.run()).toMatchObject({ outcome: 'none', status: { changes: [] } });
  expect(prompts).toHaveLength(2);

  await editShortA('My own words');
  replies.push(json({ groups: [] }));
  await api.run();
  expect(prompts.at(-1)).toContain('short-a');
});

it('does not undo over a later edit', async () => {
  const { api, id } = await mergeDuplicate();
  await editShortA('Edited after the merge');
  expect((await api.undo(id)).outcome).toBe('changed');
  expect(await bodies(ABOUT_YOU)).toEqual({ 'feedback_short-a.md': 'Edited after the merge' });
});

it('leaves a memory alone when the user edits it while the model is working', async () => {
  await note(ABOUT_YOU, 'short-a');
  await note(project, 'short-b');
  replies.push(picks('duplicate', 'short-a', 'short-b'), writes('About you'));
  const api = createCindyMemoryTidy({
    readOwnerRoot: () => path.join(root, 'A'), assertCurrent() {}, getManager: () => manager, now: () => clock,
    requestText: async (prompt) => {
      prompts.push(prompt);
      if (prompts.length === 2) await editShortA('My own words');
      return (replies.shift() as () => MemoryTextReply)();
    },
  });
  expect(await api.run()).toMatchObject({ outcome: 'none', changed: 0, status: { changes: [] } });
  expect(await bodies(ABOUT_YOU)).toEqual({ 'feedback_short-a.md': 'My own words' });
  expect(await bodies(project)).toEqual({ 'feedback_short-b.md': 'short-b body' });
});

it('moves a misplaced memory word for word, whatever text the model returned', async () => {
  await note(ABOUT_YOU, 'menu-font', 'Exact words.');
  await note(project, 'other');
  replies.push(picks('misplaced', 'menu-font'), writes('project'));
  expect((await service().run()).changed).toBe(1);
  expect(await bodies(ABOUT_YOU)).toEqual({});
  expect(Object.values(await bodies(project)).sort()).toEqual(['Exact words.', 'other body']);
});

it('lets a newer decision replace the old one in the same project, and clears a finished project note', async () => {
  await note(project, 'deploy-old');
  await note(project, 'deploy-new');
  await note(project, 'sale', 'Ends 2026-11-11.', 'project');
  replies.push(
    () => json({ groups: [{ kind: 'conflict', refs: [refOf('deploy-old'), refOf('deploy-new')] }, { kind: 'outdated', refs: [refOf('sale')] }] }),
    () => json({ ...JSON.parse((writes('project', 'Deploys on push.')() as { text: string }).text.replace(/```(json)?/g, '')) as object, refs: ['M1', 'M2', 'M3'] }),
    () => json({ reason: 'It is over.', refs: ['M1', 'M2', 'M3'], result: null }),
  );
  expect((await service().run()).changed).toBe(2);
  expect(Object.values(await bodies(project))).toEqual(['Deploys on push.']);
});

it.each([
  ['lifts a rule of two projects into About you', 'duplicate', 'project', 'About you'],
  ['narrows an About you rule to one project', 'duplicate', ABOUT_YOU, 'other'],
  ['settles a disagreement between projects', 'conflict', 'project', 'other'],
  ['rewords a memory while moving it to About you', 'misplaced', 'project', 'About you'],
  ['deletes a preference as outdated', 'outdated', 'project', null],
])('never %s, and does not ask the model about it again', async (_case, kind, first, target) => {
  const other = path.join(root, 'other');
  await fs.mkdir(other);
  const firstScope = first === 'project' ? project : first;
  await note(firstScope, 'one');
  await note(other, 'two');
  const titles = kind === 'misplaced' || kind === 'outdated' ? ['one'] : ['one', 'two'];
  const reply = target === null ? () => json({ reason: 'Old.', refs: ['M1', 'M2'], result: null }) : writes(target);
  replies.push(picks(kind, ...titles), reply, picks(kind, ...titles));
  const api = service();
  expect(await api.run()).toMatchObject({ outcome: 'none', changed: 0, status: { changes: [] } });
  expect(await api.run()).toMatchObject({ outcome: 'none' });
  expect(prompts).toHaveLength(3);
  expect([await bodies(firstScope), await bodies(other)]).toEqual([{ 'feedback_one.md': 'one body' }, { 'feedback_two.md': 'two body' }]);
});

it('puts everything back when a change fails half-way', async () => {
  await note(ABOUT_YOU, 'short-a');
  await note(project, 'short-b');
  vi.spyOn(await manager.getStore(project), 'delete').mockRejectedValueOnce(new Error('disk'));
  replies.push(picks('duplicate', 'short-a', 'short-b'), writes('About you'));
  expect(await service().run()).toMatchObject({ outcome: 'none', changed: 0, status: { changes: [] } });
  expect(await bodies(ABOUT_YOU)).toEqual({ 'feedback_short-a.md': 'short-a body' });
  expect(await bodies(project)).toEqual({ 'feedback_short-b.md': 'short-b body' });
});

it('repairs a change the app was closed in the middle of, without waiting for the next due date', async () => {
  const { api } = await mergeDuplicate();
  const record = path.join(root, 'A', 'user-memory', 'memory-tidy-record.json');
  await fs.writeFile(record, (await fs.readFile(record, 'utf8')).replace('"status": "done"', '"status": "applying"'));
  expect(await api.run({ cadence: 'weekly' })).toMatchObject({ outcome: 'skipped', status: { changes: [] } });
  expect(await bodies(ABOUT_YOU)).toEqual({ 'feedback_short-a.md': 'short-a body' });
  expect(await bodies(project)).toEqual({ 'feedback_short-b.md': 'short-b body' });
});

it('forgets the record with its originals when all memories are cleared, without recreating a folder', async () => {
  const { api } = await mergeDuplicate();
  await manager.resetAll();
  expect((await api.getStatus()).changes).toEqual([]);
  const left = await fs.readdir(path.join(root, 'A'), { recursive: true });
  expect(left.filter((name) => /record|project|short/.test(name))).toEqual([]);
});

it('runs by default, and only when switched on, worth it, due, and something changed', async () => {
  const api = service();
  const scheduled = async () => (await api.run({ cadence: 'weekly' })).outcome;
  for (const id of ids) await note(ABOUT_YOU, `n${id}`);
  expect((await api.getStatus()).enabled).toBe(true);
  await api.setEnabled(false);
  expect(await scheduled()).toBe('skipped');
  expect((await api.run()).outcome).toBe('skipped');
  expect((await api.setEnabled(true)).enabled).toBe(true);
  expect((await api.run({ cadence: 'off' })).outcome).toBe('skipped');
  expect(prompts).toHaveLength(0);

  replies.push(json({ groups: [] }));
  expect(await scheduled()).toBe('none');
  expect(await scheduled()).toBe('skipped');
  clock += 8 * DAY_MS;
  expect(await scheduled()).toBe('none');
  expect(prompts).toHaveLength(1);

  clock += 8 * DAY_MS;
  await note(ABOUT_YOU, 'n6');
  replies.push({ ok: false, reason: 'timeout' });
  expect(await scheduled()).toBe('failed');
  expect(await api.getStatus()).toMatchObject({ failure: 'timeout', lastRunAt: clock - 8 * DAY_MS });
  expect(await scheduled()).toBe('skipped');
  expect(prompts).toHaveLength(2);
});

it('waits quietly for the next round when memory is not ready yet', async () => {
  const api = service(() => null);
  expect((await api.run({ cadence: 'weekly' })).outcome).toBe('skipped');
  expect((await api.getStatus()).lastRunAt).toBeNull();
  await expect(api.run()).rejects.toThrow('Memory not ready');
});

it('drops unusable model output', async () => {
  await note(ABOUT_YOU, 'one');
  await note(ABOUT_YOU, 'two');
  const api = service();
  replies.push(json({ groups: [{ kind: 'duplicate', refs: ['M1', 'M9'] }, { kind: 'delete-all', refs: ['M1'] }] }));
  expect((await api.run()).outcome).toBe('none');
  replies.push(json({ groups: [{ kind: 'duplicate', refs: ['M1', 'M2'] }] }), writes('/somewhere/else'));
  expect((await api.run()).outcome).toBe('failed');
  replies.push({ ok: true, text: 'Sorry, I cannot help.' });
  expect((await api.run()).outcome).toBe('failed');
  expect(await bodies(ABOUT_YOU)).toEqual({ 'feedback_one.md': 'one body', 'feedback_two.md': 'two body' });
});

it('stops without saving when the account changes during a run, and never runs while memory is off', async () => {
  await note(ABOUT_YOU, 'one');
  const api = service();
  replies.push(() => { owner = 'B'; return json({ groups: [] }); });
  await expect(api.run()).rejects.toThrow('owner changed');
  owner = 'A';
  expect((await api.getStatus()).lastRunAt).toBeNull();
  await manager.disable();
  expect((await api.run()).outcome).toBe('skipped');
  expect(prompts).toHaveLength(1);
});

it('goes past models that cannot answer plain text, and refuses a provider shared by someone else', async () => {
  const asked: string[] = [];
  const answers: Record<string, UtilityTextResult> = {
    works: { ok: true, text: 'done', providerId: 'works', model: 'big', transport: 'litellm-chat-completions' },
  };
  const ask = (providers: string[]) => createLocalMemoryTextRequest({
    getMaker: () => ({}) as never,
    resolveRoutes: async () => providers.map((providerId) => ({ agentKind: 'claude-code' as const, providerId, model: 'big' })),
    requestUtilityText: async (_maker, _prompt, opts) => {
      asked.push(opts.providerId ?? 'auxiliary');
      expect(await opts.beforeDispatch!({ providerId: 'x', agentKind: 'codex', model: 'm', agentDeviceId: 'other' })).toBe(false);
      expect(await opts.beforeDispatch!({ providerId: 'x', agentKind: 'codex', model: 'm' })).toBe(true);
      return answers[opts.providerId ?? ''] ?? { ok: false, reason: 'no_candidate', attempts: [] };
    },
  })('hello', { timeoutMs: 1000 });
  expect(await ask(['subscription', 'works'])).toEqual({ ok: true, text: 'done' });
  expect(await ask(['subscription'])).toEqual({ ok: false, reason: 'no-model' });
  expect(asked).toEqual(['subscription', 'works', 'subscription', 'auxiliary']);
});
