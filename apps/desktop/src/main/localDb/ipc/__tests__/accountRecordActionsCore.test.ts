import Database from 'better-sqlite3';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createAccountRecordActions, editAccountMessage, type AccountOperationScope, type AccountRecordPorts } from '../accountRecordActionsCore.js';

function unused(): never { throw new Error('unexpected port'); }
function ports(overrides: Partial<AccountRecordPorts>): AccountRecordPorts {
  return {
    assertTopicWriter: unused, ensureTopic: unused, listTopics: unused, projectAccess: unused,
    updateProfile: unused, approveAdditions: unused, generateDraft: unused, generateAvatar: unused,
    queryVisibleHistory: unused, capHistoryContext: unused, editMessage: unused, afterMessageEdit: unused,
    withSessionLock: unused, patch: unused, projectMembers: unused, busy: unused, beforeRestore: unused,
    restoreArchived: unused, afterRestore: unused, ...overrides,
  };
}
function scope(origin: AccountOperationScope['origin'] = 'document') {
  let authorized = true, admitted = true;
  const read = () => { if (!authorized) throw new Error('retired document'); };
  return {
    document: {}, origin, read,
    write() { read(); if (!admitted) throw new Error('retired lease'); },
    retireDocument() { authorized = false; }, retireLease() { admitted = false; },
  };
}

describe('account record actions', () => {
  it('holds bot grants through an async approval and the project file lock, and isolates portrait tokens', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'account-bot-project-'));
    const file = path.join(dir, 'linked.json');
    try {
      await writeFile(file, '[]');
      const bind = createAccountRecordActions();
      const doc = scope(), next = scope();
      const granted = Promise.withResolvers<void>(), inPortrait = Promise.withResolvers<void>();
      const locking = Promise.withResolvers<void>(), approving = Promise.withResolvers<void>();
      const releasePortrait = Promise.withResolvers<void>();
      const portrait = vi.fn(async (_token, check: () => void) => {
        check(); inPortrait.resolve(); await releasePortrait.promise; check();
        return { avatarImageBase64: 'fixture' };
      });
      const writes: string[] = [];
      const lateDraft = Promise.withResolvers<void>();
      const runtime = ports({
        async generateDraft(raw, check) { check(); if (raw.prompt === 'later') await lateDraft.promise; return { token: 'draft' }; },
        generateAvatar: portrait,
        async projectAccess() {
          return { async set(_id, _linked, check) {
            locking.resolve(); await granted.promise; check(); await writeFile(file, '["project"]'); return [];
          } };
        },
        async approveAdditions() { approving.resolve(); await granted.promise; },
        async updateProfile(input, approve, guard) {
          await approve(input); guard(); writes.push('bot'); return input;
        },
      });
      const actions = bind(doc, runtime);
      await actions.generateDraft({ prompt: 'fixture' });
      await expect(bind(next, runtime).generateAvatar('draft')).rejects.toThrow('Unknown bot draft');
      const pictures = [actions.generateAvatar('draft'), actions.generateAvatar('draft')];
      await inPortrait.promise;
      const secondDraft = actions.generateDraft({ prompt: 'later' });
      const project = actions.setProject('bot', 'project', true);
      const update = actions.updateProfile({ id: 'bot' });
      await Promise.all([locking.promise, approving.promise]);
      doc.retireDocument();
      releasePortrait.resolve(); granted.resolve(); lateDraft.resolve();
      const results = await Promise.allSettled([...pictures, project, update, secondDraft]);
      expect(results.every(result => result.status === 'rejected')).toBe(true);
      expect(portrait).toHaveBeenCalledTimes(1);
      expect(writes).toEqual([]);
      expect(await readFile(file, 'utf8')).toBe('[]');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('requires the original topic permission writer even for a list with pending settlements', async () => {
    const doc = scope('device');
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    const actions = createAccountRecordActions()(doc, ports({
      async assertTopicWriter(bot, remote) { expect([bot, remote]).toEqual(['bot', true]); await gate.promise; },
      async ensureTopic() { calls++; }, async listTopics() { calls++; },
    }));
    const root = { botId: 'bot', rootSessionId: 'session', rootClientId: 'message' };
    const waiting = [actions.ensureTopic(root), actions.listTopics(root)];
    doc.retireLease(); gate.resolve();
    expect((await Promise.allSettled(waiting)).map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(calls).toBe(0);
  });

  it('restricts history to locally visible rows and suppresses results after the device grant changes', async () => {
    const device = scope('device');
    const rows = Promise.withResolvers<Record<string, unknown>>();
    const runtime = ports({
      async queryVisibleHistory(tool, args) {
        expect(tool).toBe('search_chat_history'); expect(args.remoteVisibleOnly).toBe(true);
        return rows.promise;
      },
      capHistoryContext(items, limit) {
        expect(limit).toBe(2000); expect(items[0].agentMeta).toBeNull();
        return items;
      },
    });
    const bind = createAccountRecordActions();
    const ops = bind(device, runtime);
    const request = { tool: 'search_chat_history', args: { remoteVisibleOnly: false } };
    await expect(ops.queryHistory({ ...request, args: { device: 'other' } })).rejects.toThrow('Invalid history');
    expect(() => bind(scope(), runtime).queryHistory(request)).toThrow('Authorized device');
    const pending = ops.queryHistory(request);
    device.retireDocument();
    rows.resolve({ hits: [{ context: [{ content: 'private', agentMeta: { private: true } }] }] });
    await expect(pending).rejects.toThrow('retired document');
    await expect(bind(scope('device'), runtime).queryHistory(request)).resolves.toEqual({
      hits: [{ context: [{ content: 'private', agentMeta: null }] }],
    });
  });

  it('rolls back both message changes on failure, and never delivers an uncommitted edit', async () => {
    const db = new Database(':memory:');
    try {
      db.exec(`CREATE TABLE messages(id,session_id,client_id,role,content,agent_meta,rewind_at,tool_use_id,agent_kind,created_at);
        CREATE TABLE sessions(id,list_preview,list_preview_role);
        INSERT INTO messages(session_id,client_id,role,content,agent_meta,rewind_at) VALUES ('s','m','user','old','{"autoReviewUserText":1,"keep":2}',null);
        CREATE TRIGGER reject_content BEFORE UPDATE OF content ON messages BEGIN SELECT RAISE(ABORT,'fixture failure'); END`);
      const doc = scope(), notify = vi.fn(async row => row);
      const actions = createAccountRecordActions()(doc, ports({
        async editMessage(id, client, content, guard) { return editAccountMessage(db, id, client, String(content), guard); },
        afterMessageEdit: notify,
      }));
      await expect(actions.editMessage('s', 'm', 'new')).rejects.toThrow('fixture failure');
      expect(db.prepare('SELECT content,agent_meta FROM messages').get()).toEqual({
        content: 'old', agent_meta: '{"autoReviewUserText":1,"keep":2}',
      });
      expect(notify).not.toHaveBeenCalled();
      db.exec('DROP TRIGGER reject_content');
      await actions.editMessage('s', 'm', 'new');
      expect(db.prepare('SELECT content,agent_meta FROM messages').get()).toEqual({ content: 'new', agent_meta: '{"keep":2}' });
      expect(notify).toHaveBeenCalledTimes(1);
    } finally { db.close(); }
  });

  it('rechecks project membership, busy state and restore admission under the session lock', async () => {
    const doc = scope(), gate = Promise.withResolvers<void>();
    const members = [{ id: 's', blocked: null, hasWorktree: false, remoteHostId: null, workingDir: '/a', projectDir: '/a', workspaceKind: 'project' }];
    let busy = false, current = members, unusedSession = true;
    const writes: string[] = [];
    const runtime = ports({
      async withSessionLock(_id, run) { await gate.promise; return run(); },
      async projectMembers() { return current; }, busy: () => busy,
      async patch(_id, patch, options) {
        if (options.unusedOnly && !unusedSession) throw new Error('in use');
        if (options.projectGuard) busy = true;
        options.beforeWrite(); writes.push(String(patch.status)); return patch;
      },
      async beforeRestore(_id, guard) { guard(); writes.push('intent'); },
      async restoreArchived(_id, _expected, guard) { guard(); return null; },
      afterRestore: unused,
    });
    const ops = createAccountRecordActions()(doc, runtime);
    const input = { operation: 'apply', action: 'archive', directory: '/a', sessionId: 's' } as const;
    const expected = { workingDir: '/a', remoteHostId: null, workspaceKind: 'project' } as const;
    const archive = ops.projectArchive(input), discard = ops.discardUnused('s');
    current = []; unusedSession = false; gate.resolve();
    await expect(archive).resolves.toBe('changed');
    await expect(discard).rejects.toThrow('in use');
    current = members;
    await expect(ops.projectArchive(input)).rejects.toThrow('Task started');
    const old = ops.restoreIfArchived('s', expected);
    doc.retireLease(); await expect(old).rejects.toThrow('retired lease');
    expect(writes).toEqual([]);
    const valid = createAccountRecordActions()(scope(), runtime);
    await expect(valid.restoreIfArchived('s', expected)).resolves.toBeNull();
    await valid.patchMeta('s', { title: 'new' });
    expect(writes).toHaveLength(2);
  });
});
