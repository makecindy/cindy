import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openAcpSession } from '@cindy/maker-core';
import * as diffParser from '../../git-review/diffParser.js';
import * as codexTurnDiffRebaseCore from '../codexTurnDiffRebaseCore.js';
import { runGit } from '../../git-review/gitRunner';
import { getDbClient } from '../../localDb/client/current.js';

const mocks = vi.hoisted(() => ({
  userDataRoot: '',
  query: vi.fn(),
  send: vi.fn(),
  rendererSend: vi.fn(),
  ownerCurrent: true,
  ownerScopeKey: 'owner-a',
}));

vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({ query: mocks.query }),
}));
vi.mock('../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => ({
    ownerScopeKey: mocks.ownerScopeKey,
    ownerStamp: undefined,
  }),
  isDataOwnerBroadcastScopeCurrent: (scope: { ownerScopeKey?: string }) =>
    mocks.ownerCurrent && scope.ownerScopeKey === mocks.ownerScopeKey,
  tapWindowBroadcast: mocks.send,
}));

import { configureUserDataDir } from '../../userDataPath';
import {
  setTurnChangeSetWindowBroadcast,
  TurnChangeSetActionError,
  applyTurnChangeSetAction,
  beginTurnChangeSet,
  captureKnownFileBefore,
  clearPendingTurnChangeSets,
  finalizeTurnChangeSet,
  getTurnChangeSets,
  listAccountTurnChangeSets,
  listTurnChangeSets,
  normalizeTurnChangeSetWorkspaceKey,
  noteOpaqueTurnChange,
  noteTurnDiffEvent,
  recordKnownFilePreimage,
  TURN_CHANGE_SET_DETAIL_ID_LIMIT,
  waitForTurnChangeSetPersistence,
} from '../store';

describe('turn change-set sidecar store', () => {
  let root = '';
  let workdir = '';

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-turn-change-set-'));
    workdir = path.join(root, 'workspace');
    await fs.mkdir(workdir);
    mocks.userDataRoot = path.join(root, 'user-data');
    configureUserDataDir(mocks.userDataRoot);
    setTurnChangeSetWindowBroadcast((payload) => mocks.rendererSend(payload));
    mocks.query.mockReset();
    mocks.send.mockReset();
    mocks.rendererSend.mockReset();
    mocks.ownerCurrent = true;
    mocks.ownerScopeKey = 'owner-a';
    mocks.query.mockImplementation(async (sql: string, params?: readonly unknown[]) => {
      if (sql.includes('working_dir AS workingDir')) {
        return [{ workingDir: workdir, remoteHostId: null }];
      }
      if (sql.includes('SELECT id FROM sessions')) {
        return [{ id: String(params?.[0] ?? 'session-1') }];
      }
      if (sql.includes('client_id IN')) return [{ clientId: 'user-1' }, { clientId: 'user-2' }];
      return [];
    });
    clearPendingTurnChangeSets('session-1');
    clearPendingTurnChangeSets('session-2');
  });

  afterEach(async () => {
    setTurnChangeSetWindowBroadcast(null);
    clearPendingTurnChangeSets('session-1');
    clearPendingTurnChangeSets('session-2');
    await fs.rm(root, { recursive: true, force: true });
  });

  it('persists the native Codex patch under the dispatch anchor without a database write', async () => {
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-1',
        cwd: workdir,
        diff: [
          'diff --git a/a.ts b/a.ts',
          'index 1111111..2222222 100644',
          '--- a/a.ts',
          '+++ b/a.ts',
          '@@ -1 +1 @@',
          '-old',
          '+new',
          '',
        ].join('\n'),
      },
    });
    await finalizeTurnChangeSet('session-1', 'turn-1', 'complete');

    const summaries = await listTurnChangeSets('session-1');
    expect(summaries).toHaveLength(1);
    const [summary] = summaries;
    expect(mocks.send).toHaveBeenCalledWith(
      'maker:turn-change-set:updated',
      expect.objectContaining({ sessionId: 'session-1', summary }),
      undefined,
    );
    expect(summary).toMatchObject({
      anchorClientId: 'user-1',
      provider: 'codex',
      providerTurnId: 'turn-1',
      state: 'complete',
      additions: 1,
      deletions: 1,
    });
  });

  it('drains queued sidecar persistence before shutdown returns', async () => {
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-shutdown-drain',
        cwd: workdir,
        diff: [
          'diff --git a/a.ts b/a.ts',
          '--- a/a.ts',
          '+++ b/a.ts',
          '@@ -1 +1 @@',
          '-old',
          '+new',
          '',
        ].join('\n'),
      },
    });

    void finalizeTurnChangeSet('session-1', 'turn-shutdown-drain', 'complete');
    await waitForTurnChangeSetPersistence();

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary).toMatchObject({ anchorClientId: 'user-1', state: 'complete' });
    const [detail] = await getTurnChangeSets('session-1', [summary!.id]);
    expect(detail?.diffs[0]?.rawPatch).toContain('diff --git a/a.ts b/a.ts');
  });

  it('marks a safely composed Codex subset partial when another file conflict was omitted', async () => {
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-partial-compose',
        cwd: workdir,
        isComplete: false,
        diff: [
          'diff --git a/safe.ts b/safe.ts',
          '--- a/safe.ts',
          '+++ b/safe.ts',
          '@@ -1 +1 @@',
          '-old',
          '+new',
          '',
        ].join('\n'),
      },
    });
    await finalizeTurnChangeSet('session-1', 'turn-partial-compose', 'complete');

    const summaries = await listTurnChangeSets('session-1');
    expect(summaries).toHaveLength(1);
    const [summary] = summaries;
    expect(summary).toMatchObject({
      state: 'partial',
      incompleteReasons: ['provider-diff-conflict'],
      isReversible: true,
      fileCount: 1,
    });
  });

  it('treats a Codex diff dropped at the app-server line limit as too large, not as the previous snapshot', async () => {
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-oversized',
        cwd: workdir,
        diff: ['diff --git a/early.ts b/early.ts', '--- a/early.ts', '+++ b/early.ts', '@@ -1 +1 @@', '-old', '+new', ''].join('\n'),
      },
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: { turnId: 'turn-oversized', cwd: workdir, diff: '', omitted: 'oversized' },
    });
    await finalizeTurnChangeSet('session-1', 'turn-oversized', 'complete');

    const summaries = await listTurnChangeSets('session-1');
    expect(summaries).toHaveLength(1);
    const [summary] = summaries;
    expect(summary).toMatchObject({
      state: 'partial',
      incompleteReasons: ['diff-too-large'],
      fileCount: 0,
    });
  });

  it('keeps overlapping same-workspace captures parallel and degrades both to review-only', async () => {
    const target = path.join(workdir, 'shared.txt');
    const workspaceAlias = path.join(root, 'workspace-alias');
    await fs.writeFile(target, 'old\n', 'utf8');
    await fs.symlink(workdir, workspaceAlias, process.platform === 'win32' ? 'junction' : 'dir');
    expect(normalizeTurnChangeSetWorkspaceKey(workspaceAlias))
      .toBe(normalizeTurnChangeSetWorkspaceKey(workdir));

    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'claude-code',
      cwd: workdir,
    });
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'claude-code',
      cwd: workdir,
      targetPath: 'shared.txt',
    });

    await beginTurnChangeSet({
      sessionId: 'session-2',
      anchorClientId: 'user-2',
      provider: 'pi',
      cwd: workspaceAlias,
    });
    await captureKnownFileBefore({
      sessionId: 'session-2',
      provider: 'pi',
      cwd: workspaceAlias,
      targetPath: 'shared.txt',
    });

    await fs.writeFile(target, 'first\n', 'utf8');
    await finalizeTurnChangeSet('session-1', null, 'complete');
    await fs.writeFile(target, 'second\n', 'utf8');
    await finalizeTurnChangeSet('session-2', null, 'complete');

    const [first] = await listTurnChangeSets('session-1');
    const [second] = await listTurnChangeSets('session-2');
    expect(first).toMatchObject({
      state: 'partial',
      incompleteReasons: expect.arrayContaining(['concurrent-workspace']),
      isReversible: false,
    });
    expect(second).toMatchObject({
      state: 'partial',
      incompleteReasons: expect.arrayContaining(['concurrent-workspace']),
      isReversible: false,
    });
    const [firstDetail] = await getTurnChangeSets('session-1', [first!.id]);
    expect(firstDetail?.diffs[0]?.rawPatch).toContain('-old');
    await expect(applyTurnChangeSetAction('session-1', first!.id, 'undo'))
      .rejects.toMatchObject({ kind: 'unsupported' } satisfies Partial<TurnChangeSetActionError>);
  });

  it('does not degrade sequential turns or different workspaces', async () => {
    const target = path.join(workdir, 'seq.txt');
    await fs.writeFile(target, 'a\n', 'utf8');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'claude-code',
      cwd: workdir,
    });
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'claude-code',
      cwd: workdir,
      targetPath: 'seq.txt',
    });
    await fs.writeFile(target, 'b\n', 'utf8');

    const otherDir = path.join(root, 'other-workspace');
    await fs.mkdir(otherDir);
    const otherTarget = path.join(otherDir, 'other.txt');
    await fs.writeFile(otherTarget, 'x\n', 'utf8');
    await beginTurnChangeSet({
      sessionId: 'session-2',
      anchorClientId: 'user-2',
      provider: 'pi',
      cwd: otherDir,
    });
    await captureKnownFileBefore({
      sessionId: 'session-2',
      provider: 'pi',
      cwd: otherDir,
      targetPath: 'other.txt',
    });
    await fs.writeFile(otherTarget, 'y\n', 'utf8');

    await finalizeTurnChangeSet('session-1', null, 'complete');
    await finalizeTurnChangeSet('session-2', null, 'complete');

    expect((await listTurnChangeSets('session-1'))[0]).toMatchObject({
      state: 'complete',
      incompleteReasons: [],
      isReversible: true,
    });
    expect((await listTurnChangeSets('session-2'))[0]).toMatchObject({
      state: 'complete',
      incompleteReasons: [],
      isReversible: true,
    });

    await beginTurnChangeSet({
      sessionId: 'session-2',
      anchorClientId: 'user-2',
      provider: 'pi',
      cwd: workdir,
    });
    await captureKnownFileBefore({
      sessionId: 'session-2',
      provider: 'pi',
      cwd: workdir,
      targetPath: 'seq.txt',
    });
    await fs.writeFile(target, 'c\n', 'utf8');
    await finalizeTurnChangeSet('session-2', null, 'complete');
    const sequential = (await listTurnChangeSets('session-2')).find(
      (entry) => entry.cwd === workdir,
    );
    expect(sequential).toMatchObject({
      state: 'complete',
      incompleteReasons: [],
      isReversible: true,
    });
  });

  it('waits for the prior after-image seal instead of marking a non-overlapping dispatch', async () => {
    const target = path.join(workdir, 'seal.txt');
    await fs.writeFile(target, 'before\n', 'utf8');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'claude-code',
      cwd: workdir,
    });
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'claude-code',
      cwd: workdir,
      targetPath: 'seal.txt',
    });
    await fs.writeFile(target, 'after\n', 'utf8');

    const sealing = finalizeTurnChangeSet('session-1', null, 'complete');
    await beginTurnChangeSet({
      sessionId: 'session-2',
      anchorClientId: 'user-2',
      provider: 'pi',
      cwd: workdir,
    });
    await sealing;
    await finalizeTurnChangeSet('session-2', null, 'complete');

    expect((await listTurnChangeSets('session-1'))[0]).toMatchObject({
      state: 'complete',
      incompleteReasons: [],
      isReversible: true,
    });
    expect(await listTurnChangeSets('session-2')).toHaveLength(0);
  });

  it('drops an overlapping turn that never touched files instead of persisting an empty card', async () => {
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'claude-code',
      cwd: workdir,
    });
    const target = path.join(workdir, 'busy-work.txt');
    await fs.writeFile(target, 'v1\n', 'utf8');
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'claude-code',
      cwd: workdir,
      targetPath: 'busy-work.txt',
    });
    await beginTurnChangeSet({
      sessionId: 'session-2',
      anchorClientId: 'user-2',
      provider: 'pi',
      cwd: workdir,
    });
    await finalizeTurnChangeSet('session-2', null, 'complete');
    await fs.writeFile(target, 'v2\n', 'utf8');
    await finalizeTurnChangeSet('session-1', null, 'complete');

    expect(await listTurnChangeSets('session-2')).toHaveLength(0);
    expect((await listTurnChangeSets('session-1'))[0]).toMatchObject({
      state: 'partial',
      incompleteReasons: expect.arrayContaining(['concurrent-workspace']),
      isReversible: false,
      fileCount: 1,
    });
  });

  it('undoes and reapplies an exact text patch without changing chat history', async () => {
    const target = path.join(workdir, 'a.ts');
    await fs.writeFile(target, 'new\n', 'utf8');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-action',
        cwd: workdir,
        diff: [
          'diff --git a/a.ts b/a.ts',
          '--- a/a.ts',
          '+++ b/a.ts',
          '@@ -1 +1 @@',
          '-old',
          '+new',
          '',
        ].join('\n'),
      },
    });
    await finalizeTurnChangeSet('session-1', 'turn-action', 'complete');
    const [recorded] = await listTurnChangeSets('session-1');

    const undo = await applyTurnChangeSetAction('session-1', recorded!.id, 'undo');
    expect(await fs.readFile(target, 'utf8')).toBe('old\n');
    expect(undo).toMatchObject({ action: 'undo', changed: true });
    expect(undo.summary.workspaceState).toBe('undone');
    expect((await listTurnChangeSets('session-1'))[0]?.workspaceState).toBe('undone');

    const reapply = await applyTurnChangeSetAction('session-1', recorded!.id, 'reapply');
    expect(await fs.readFile(target, 'utf8')).toBe('new\n');
    expect(reapply.summary.workspaceState).toBe('applied');
  });

  it('removes only the operation records of details evicted by this save', async () => {
    const target = path.join(workdir, 'a.ts');
    await fs.writeFile(target, 'new\n', 'utf8');
    const diff = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1 +1 @@', '-old', '+new', ''].join('\n');
    await beginTurnChangeSet({ sessionId: 'session-1', anchorClientId: 'user-1', provider: 'codex', cwd: workdir });
    noteTurnDiffEvent('session-1', { type: 'turn_diff', source: 'codex', data: { turnId: 'turn-evicted', cwd: workdir, diff } });
    await finalizeTurnChangeSet('session-1', 'turn-evicted', 'complete');
    const [evicted] = await listTurnChangeSets('session-1');
    await applyTurnChangeSetAction('session-1', evicted!.id, 'undo');
    const dir = path.join(mocks.userDataRoot, 'turn-change-sets', 'session-1');
    const indexPath = path.join(dir, 'index.json');
    const index = JSON.parse(await fs.readFile(indexPath, 'utf8')) as { detailBytes: Record<string, number> };
    index.detailBytes[evicted!.id] = 33 * 1024 * 1024;
    await fs.writeFile(indexPath, JSON.stringify(index), 'utf8');
    await fs.writeFile(path.join(dir, 'unlisted.json.intent'), '{}', 'utf8');

    await fs.writeFile(target, 'new\n', 'utf8');
    await beginTurnChangeSet({ sessionId: 'session-1', anchorClientId: 'user-2', provider: 'codex', cwd: workdir });
    noteTurnDiffEvent('session-1', { type: 'turn_diff', source: 'codex', data: { turnId: 'turn-next', cwd: workdir, diff } });
    await finalizeTurnChangeSet('session-1', 'turn-next', 'complete');

    const names = await fs.readdir(dir);
    expect(names).not.toContain(`${evicted!.id}.json`);
    expect(names).not.toContain(`${evicted!.id}.json.intent`);
    expect(names).toContain('unlisted.json.intent');
  });

  async function saveWhileSessionDirectoryIsReplaced(
    successorFiles: (evictedId: string, dir: string) => Promise<Record<string, string>>,
  ) {
    const target = path.join(workdir, 'a.ts');
    await fs.writeFile(target, 'new\n', 'utf8');
    const diff = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1 +1 @@', '-old', '+new', ''].join('\n');
    await beginTurnChangeSet({ sessionId: 'session-1', anchorClientId: 'user-1', provider: 'codex', cwd: workdir });
    noteTurnDiffEvent('session-1', { type: 'turn_diff', source: 'codex', data: { turnId: 'turn-evicted', cwd: workdir, diff } });
    await finalizeTurnChangeSet('session-1', 'turn-evicted', 'complete');
    const [evicted] = await listTurnChangeSets('session-1');
    const dir = path.join(mocks.userDataRoot, 'turn-change-sets', 'session-1');
    const indexPath = path.join(dir, 'index.json');
    const files = await successorFiles(evicted!.id, dir);
    const index = JSON.parse(await fs.readFile(indexPath, 'utf8')) as { detailBytes: Record<string, number> };
    index.detailBytes[evicted!.id] = 33 * 1024 * 1024;
    await fs.writeFile(indexPath, JSON.stringify(index), 'utf8');
    const readFile = fs.readFile.bind(fs);
    const swap = vi.spyOn(fs, 'readFile').mockImplementation((async (where: unknown, ...rest: unknown[]) => {
      const result = await (readFile as (...values: unknown[]) => Promise<unknown>)(where, ...rest);
      const details = (await fs.readdir(dir)).filter(name => name.endsWith('.json') && name !== 'index.json');
      if (where === indexPath && details.length > 1) {
        swap.mockRestore();
        await fs.rename(dir, dir + '-retired');
        await fs.mkdir(dir);
        for (const [name, contents] of Object.entries(files)) await fs.writeFile(path.join(dir, name), contents, 'utf8');
      }
      return result;
    }) as typeof fs.readFile);

    await beginTurnChangeSet({ sessionId: 'session-1', anchorClientId: 'user-2', provider: 'codex', cwd: workdir });
    noteTurnDiffEvent('session-1', { type: 'turn_diff', source: 'codex', data: { turnId: 'turn-next', cwd: workdir, diff } });
    await finalizeTurnChangeSet('session-1', 'turn-next', 'complete').catch(() => undefined);
    await waitForTurnChangeSetPersistence().catch(() => undefined);
    swap.mockRestore();
    return { dir, files, diff };
  }

  it('keeps a successor directory record when the session directory is replaced during a save', async () => {
    const { dir, files } = await saveWhileSessionDirectoryIsReplaced(async id => ({ [`${id}.json.intent`]: '{}' }));
    for (const [name, contents] of Object.entries(files)) expect(await fs.readFile(path.join(dir, name), 'utf8')).toBe(contents);
  });

  it('keeps successor directory details when the session directory is replaced during a save', async () => {
    const { dir, files } = await saveWhileSessionDirectoryIsReplaced(async id => ({ [`${id}.json`]: '{}', 'successor-detail.json': '{}' }));
    for (const [name, contents] of Object.entries(files)) expect(await fs.readFile(path.join(dir, name), 'utf8')).toBe(contents);
  });

  it('keeps a successor directory index and its details through the replaced save and the next save', async () => {
    const { dir, files, diff } = await saveWhileSessionDirectoryIsReplaced(async (id, sessionDirectory) => ({
      'index.json': (await fs.readFile(path.join(sessionDirectory, 'index.json'), 'utf8')).replaceAll(id, 'successor-detail'),
      'successor-detail.json': (await fs.readFile(path.join(sessionDirectory, `${id}.json`), 'utf8')).replaceAll(id, 'successor-detail'),
    }));
    expect(await fs.readFile(path.join(dir, 'index.json'), 'utf8')).toBe(files['index.json']);

    await fs.writeFile(path.join(workdir, 'a.ts'), 'new\n', 'utf8');
    await beginTurnChangeSet({ sessionId: 'session-1', anchorClientId: 'user-1', provider: 'codex', cwd: workdir });
    noteTurnDiffEvent('session-1', { type: 'turn_diff', source: 'codex', data: { turnId: 'turn-after', cwd: workdir, diff } });
    await finalizeTurnChangeSet('session-1', 'turn-after', 'complete');

    expect(await fs.readFile(path.join(dir, 'successor-detail.json'), 'utf8')).toBe(files['successor-detail.json']);
    expect((await listTurnChangeSets('session-1')).map(entry => entry.id)).toContain('successor-detail');
  });

  it('keeps a zero-context deletion reviewable without offering unsafe actions', async () => {
    const target = path.join(workdir, 'a.ts');
    await fs.writeFile(target, 'head\ntail\n', 'utf8');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-zero-context-delete',
        cwd: workdir,
        diff: [
          'diff --git a/a.ts b/a.ts',
          '--- a/a.ts',
          '+++ b/a.ts',
          '@@ -2 +1,0 @@',
          '-old',
          '',
        ].join('\n'),
      },
    });
    await finalizeTurnChangeSet('session-1', 'turn-zero-context-delete', 'complete');
    const [recorded] = await listTurnChangeSets('session-1');

    expect(recorded).toMatchObject({ isReversible: false, fileCount: 1 });
    await expect(applyTurnChangeSetAction('session-1', recorded!.id, 'undo'))
      .rejects.toMatchObject({ kind: 'unsupported' });
    expect(await fs.readFile(target, 'utf8')).toBe('head\ntail\n');
  });

  it('checks write admission after preflight and preserves files when access was revoked', async () => {
    const target = path.join(workdir, 'access.txt');
    await fs.writeFile(target, 'before\n');
    await beginTurnChangeSet({ sessionId: 'session-1', anchorClientId: 'user-1', provider: 'pi', cwd: workdir });
    await captureKnownFileBefore({ sessionId: 'session-1', provider: 'pi', cwd: workdir, targetPath: 'access.txt' });
    await fs.writeFile(target, 'after\n');
    await finalizeTurnChangeSet('session-1', null, 'complete');
    const [recorded] = await listTurnChangeSets('session-1');
    const assertAccess = vi.fn(async () => { throw new Error('access revoked'); });
    await expect(applyTurnChangeSetAction('session-1', recorded!.id, 'undo', undefined, assertAccess))
      .rejects.toThrow('access revoked');
    expect(assertAccess).toHaveBeenCalledOnce();
    expect(await fs.readFile(target, 'utf8')).toBe('after\n');
    expect((await listTurnChangeSets('session-1'))[0]?.workspaceState).toBe('applied');
    await applyTurnChangeSetAction('session-1', recorded!.id, 'undo');
    expect(await fs.readFile(target, 'utf8')).toBe('before\n');
    await applyTurnChangeSetAction('session-1', recorded!.id, 'reapply');
    expect(await fs.readFile(target, 'utf8')).toBe('after\n');
  });

  it('reports a missing Git executable without changing the workspace', async () => {
    const target = path.join(workdir, 'missing-git.ts');
    await fs.writeFile(target, 'new\n', 'utf8');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-missing-git',
        cwd: workdir,
        diff: [
          'diff --git a/missing-git.ts b/missing-git.ts',
          '--- a/missing-git.ts',
          '+++ b/missing-git.ts',
          '@@ -1 +1 @@',
          '-old',
          '+new',
          '',
        ].join('\n'),
      },
    });
    await finalizeTurnChangeSet('session-1', 'turn-missing-git', 'complete');
    const [recorded] = await listTurnChangeSets('session-1');
    const originalPath = process.env.PATH;

    try {
      process.env.PATH = root;
      await expect(applyTurnChangeSetAction('session-1', recorded!.id, 'undo'))
        .rejects.toMatchObject({ kind: 'git-missing' } satisfies Partial<TurnChangeSetActionError>);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }

    expect(await fs.readFile(target, 'utf8')).toBe('new\n');
    expect((await listTurnChangeSets('session-1'))[0]?.workspaceState).toBe('applied');
  });

  it('keeps every file unchanged when one hunk conflicts', async () => {
    const first = path.join(workdir, 'a.ts');
    const second = path.join(workdir, 'b.ts');
    await fs.writeFile(first, 'new-a\n', 'utf8');
    await fs.writeFile(second, 'new-b\n', 'utf8');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-conflict',
        cwd: workdir,
        diff: [
          'diff --git a/a.ts b/a.ts',
          '--- a/a.ts',
          '+++ b/a.ts',
          '@@ -1 +1 @@',
          '-old-a',
          '+new-a',
          'diff --git a/b.ts b/b.ts',
          '--- a/b.ts',
          '+++ b/b.ts',
          '@@ -1 +1 @@',
          '-old-b',
          '+new-b',
          '',
        ].join('\n'),
      },
    });
    await finalizeTurnChangeSet('session-1', 'turn-conflict', 'complete');
    const [recorded] = await listTurnChangeSets('session-1');
    await fs.writeFile(second, 'user-edit\n', 'utf8');

    await expect(applyTurnChangeSetAction('session-1', recorded!.id, 'undo'))
      .rejects.toMatchObject({ kind: 'conflict' } satisfies Partial<TurnChangeSetActionError>);
    expect(await fs.readFile(first, 'utf8')).toBe('new-a\n');
    expect(await fs.readFile(second, 'utf8')).toBe('user-edit\n');
    expect((await listTurnChangeSets('session-1'))[0]?.workspaceState).toBe('applied');
  });

  it('undoes and reapplies a newly created file for Claude without a Git repository', async () => {
    const target = path.join(workdir, 'created.txt');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'claude-code',
      cwd: workdir,
    });
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'claude-code',
      cwd: workdir,
      targetPath: 'created.txt',
    });
    await fs.writeFile(target, 'created\n', 'utf8');
    await finalizeTurnChangeSet('session-1', null, 'complete');
    const [recorded] = await listTurnChangeSets('session-1');

    await applyTurnChangeSetAction('session-1', recorded!.id, 'undo');
    await expect(fs.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });

    await applyTurnChangeSetAction('session-1', recorded!.id, 'reapply');
    expect(await fs.readFile(target, 'utf8')).toBe('created\n');
  });

  it('undoes and reapplies a deleted file for Pi without a Git repository', async () => {
    const target = path.join(workdir, 'deleted.txt');
    await fs.writeFile(target, 'before deletion\n', 'utf8');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'pi',
      cwd: workdir,
    });
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'pi',
      cwd: workdir,
      targetPath: 'deleted.txt',
    });
    await fs.rm(target);
    await finalizeTurnChangeSet('session-1', null, 'complete');
    const [recorded] = await listTurnChangeSets('session-1');

    await applyTurnChangeSetAction('session-1', recorded!.id, 'undo');
    expect(await fs.readFile(target, 'utf8')).toBe('before deletion\n');

    await applyTurnChangeSetAction('session-1', recorded!.id, 'reapply');
    await expect(fs.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('allows reapply after resolving a conflict at the start of the file', async () => {
    const target = path.join(workdir, 'text.txt');
    const before = 'old\ncontext\n';
    const after = 'new\ncontext\n';
    await fs.writeFile(target, before);
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'claude-code',
      cwd: workdir,
    });
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'claude-code',
      cwd: workdir,
      targetPath: 'text.txt',
    });
    await fs.writeFile(target, after);
    await finalizeTurnChangeSet('session-1', null, 'complete');
    const [recorded] = await listTurnChangeSets('session-1');

    await applyTurnChangeSetAction('session-1', recorded!.id, 'undo');
    expect(await fs.readFile(target, 'utf8')).toEqual(before);
    const conflicting = 'prefix\n' + before;
    await fs.writeFile(target, conflicting);
    await expect(applyTurnChangeSetAction('session-1', recorded!.id, 'reapply')).rejects.toMatchObject({ kind: 'conflict' });
    expect(await fs.readFile(target, 'utf8')).toBe(conflicting);

    await fs.writeFile(target, before);
    await applyTurnChangeSetAction('session-1', recorded!.id, 'reapply');
    expect(await fs.readFile(target, 'utf8')).toBe(after);
  });

  it('preserves a UTF-8 BOM byte-for-byte through Claude undo and reapply', async () => {
    const target = path.join(workdir, 'bom.txt');
    const before = Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('old\n')]);
    const after = Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('new\n')]);
    await fs.writeFile(target, before);
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'claude-code',
      cwd: workdir,
    });
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'claude-code',
      cwd: workdir,
      targetPath: 'bom.txt',
    });
    await fs.writeFile(target, after);
    await finalizeTurnChangeSet('session-1', null, 'complete');
    const [recorded] = await listTurnChangeSets('session-1');

    await applyTurnChangeSetAction('session-1', recorded!.id, 'undo');
    expect(await fs.readFile(target)).toEqual(before);
    await applyTurnChangeSetAction('session-1', recorded!.id, 'reapply');
    expect(await fs.readFile(target)).toEqual(after);
  });

  it('keeps legacy sidecar patches review-only', async () => {
    const target = path.join(workdir, 'legacy.txt');
    await fs.writeFile(target, 'new\n', 'utf8');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-legacy',
        cwd: workdir,
        diff: [
          'diff --git a/legacy.txt b/legacy.txt',
          '--- a/legacy.txt',
          '+++ b/legacy.txt',
          '@@ -1 +1 @@',
          '-old',
          '+new',
          '',
        ].join('\n'),
      },
    });
    await finalizeTurnChangeSet('session-1', 'turn-legacy', 'complete');
    const sidecarDir = path.join(mocks.userDataRoot, 'turn-change-sets', 'session-1');
    const indexPath = path.join(sidecarDir, 'index.json');
    const index = JSON.parse(await fs.readFile(indexPath, 'utf8')) as {
      version: number;
      entries: Array<{ id: string }>;
    };
    index.version = 1;
    await fs.writeFile(indexPath, `${JSON.stringify(index)}\n`, 'utf8');
    const detailPath = path.join(sidecarDir, `${index.entries[0]!.id}.json`);
    const detail = JSON.parse(await fs.readFile(detailPath, 'utf8')) as {
      reversibleFormat?: string;
    };
    delete detail.reversibleFormat;
    await fs.writeFile(detailPath, `${JSON.stringify(detail)}\n`, 'utf8');

    expect((await listTurnChangeSets('session-1'))[0]?.isReversible).toBe(false);
    await expect(applyTurnChangeSetAction('session-1', index.entries[0]!.id, 'undo'))
      .rejects.toMatchObject({ kind: 'unsupported' } satisfies Partial<TurnChangeSetActionError>);
    expect(await fs.readFile(target, 'utf8')).toBe('new\n');
  });

  it('rejects undo while another task is changing the same workspace', async () => {
    const target = path.join(workdir, 'busy.txt');
    await fs.writeFile(target, 'new\n', 'utf8');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-busy',
        cwd: workdir,
        diff: [
          'diff --git a/busy.txt b/busy.txt',
          '--- a/busy.txt',
          '+++ b/busy.txt',
          '@@ -1 +1 @@',
          '-old',
          '+new',
          '',
        ].join('\n'),
      },
    });
    await finalizeTurnChangeSet('session-1', 'turn-busy', 'complete');
    const [recorded] = await listTurnChangeSets('session-1');
    await beginTurnChangeSet({
      sessionId: 'session-2',
      anchorClientId: 'user-2',
      provider: 'pi',
      cwd: workdir,
    });

    await expect(applyTurnChangeSetAction('session-1', recorded!.id, 'undo'))
      .rejects.toMatchObject({ kind: 'busy' } satisfies Partial<TurnChangeSetActionError>);
    expect(await fs.readFile(target, 'utf8')).toBe('new\n');
    clearPendingTurnChangeSets('session-2');
  });

  it('fails closed before mutation when the data-owner scope is stale', async () => {
    const target = path.join(workdir, 'owner.txt');
    await fs.writeFile(target, 'new\n', 'utf8');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-owner',
        cwd: workdir,
        diff: [
          'diff --git a/owner.txt b/owner.txt',
          '--- a/owner.txt',
          '+++ b/owner.txt',
          '@@ -1 +1 @@',
          '-old',
          '+new',
          '',
        ].join('\n'),
      },
    });
    await finalizeTurnChangeSet('session-1', 'turn-owner', 'complete');
    const [recorded] = await listTurnChangeSets('session-1');
    mocks.ownerCurrent = false;
    mocks.send.mockClear();

    await expect(applyTurnChangeSetAction('session-1', recorded!.id, 'undo'))
      .rejects.toMatchObject({ kind: 'busy' } satisfies Partial<TurnChangeSetActionError>);
    expect(await fs.readFile(target, 'utf8')).toBe('new\n');
    mocks.ownerCurrent = true;
    expect((await listTurnChangeSets('session-1'))[0]?.workspaceState).toBe('applied');
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('does not broadcast a completed turn into a newer data-owner scope', async () => {
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-old-owner',
        cwd: workdir,
        diff: [
          'diff --git a/owner.txt b/owner.txt',
          '--- a/owner.txt',
          '+++ b/owner.txt',
          '@@ -1 +1 @@',
          '-old',
          '+new',
          '',
        ].join('\n'),
      },
    });

    const finalized = finalizeTurnChangeSet('session-1', 'turn-old-owner', 'complete');
    mocks.ownerScopeKey = 'owner-b';
    await finalized;

    expect(await listTurnChangeSets('session-1')).toHaveLength(1);
    expect(mocks.rendererSend).not.toHaveBeenCalled();
  });

  it('keeps the parent of a sole file replaced by separate Codex delete and add patches', async () => {
    const git = (...args: string[]) => runGit(args, { cwd: workdir });
    const plain = path.join(workdir, 'plain.txt');
    const folder = path.join(workdir, 'only file');
    const oldTarget = path.join(folder, 'old.txt');
    const newTarget = path.join(folder, 'new.txt');
    await git('init', '-q');
    await fs.mkdir(folder);
    await fs.writeFile(plain, 'before\n');
    await fs.writeFile(oldTarget, 'same\n');
    await git('add', '.');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
    });
    await fs.writeFile(plain, 'after\n');
    await fs.rename(oldTarget, newTarget);
    await git('add', '-A');
    const { stdout: diff } = await git('diff', '--cached', '--no-renames');
    expect(diff).toContain('deleted file mode');
    expect(diff).toContain('new file mode');
    expect(diff).not.toContain('rename from');
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: { turnId: 'turn-replace', cwd: workdir, diff },
    });
    await finalizeTurnChangeSet('session-1', 'turn-replace', 'complete');
    const [recorded] = await listTurnChangeSets('session-1');
    for (const [action, workspaceState, content, filename] of [
      ['undo', 'undone', 'before\n', 'old.txt'],
      ['reapply', 'applied', 'after\n', 'new.txt'],
    ] as const) {
      const result = await applyTurnChangeSetAction('session-1', recorded!.id, action);
      expect(result).toMatchObject({ changed: true, summary: { workspaceState } });
      expect(await fs.readFile(plain, 'utf8')).toBe(content);
      expect(await fs.readdir(folder)).toEqual([filename]);
      expect(await fs.readFile(path.join(folder, filename), 'utf8')).toBe('same\n');
      expect(await listTurnChangeSets('session-1')).toMatchObject([{ id: recorded!.id, workspaceState }]);
    }
  });

  it('reverses and reapplies a pure Codex rename through Git apply', async () => {
    await runGit(['init', '-q'], { cwd: workdir });
    const oldTarget = path.join(workdir, 'old.txt');
    const newTarget = path.join(workdir, 'new.txt');
    await fs.writeFile(oldTarget, 'same\n', 'utf8');
    await runGit(['add', 'old.txt'], { cwd: workdir });
    await fs.rename(oldTarget, newTarget);
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-rename',
        cwd: workdir,
        diff: [
          'diff --git a/old.txt b/new.txt',
          'similarity index 100%',
          'rename from old.txt',
          'rename to new.txt',
          '',
        ].join('\n'),
      },
    });
    await finalizeTurnChangeSet('session-1', 'turn-rename', 'complete');
    const [recorded] = await listTurnChangeSets('session-1');
    expect(recorded?.isReversible).toBe(true);

    await applyTurnChangeSetAction('session-1', recorded!.id, 'undo');
    expect(await fs.readFile(oldTarget, 'utf8')).toBe('same\n');
    await expect(fs.stat(newTarget)).rejects.toMatchObject({ code: 'ENOENT' });

    await applyTurnChangeSetAction('session-1', recorded!.id, 'reapply');
    expect(await fs.readFile(newTarget, 'utf8')).toBe('same\n');
    await expect(fs.stat(oldTarget)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['clean', 'smudge'])('undoes and reapplies while a %s filter background process keeps running', async (filter) => {
    await runGit(['init', '-q'], { cwd: workdir });
    const target = path.join(workdir, 'a.ts');
    await fs.writeFile(target, 'new\n', 'utf8');
    const script = path.join(workdir, '.git', 'background-filter');
    await fs.writeFile(script, `#!/bin/sh
touch .git/filter-runs/started-$$
(i=0; while [ ! -f .git/filter-release ] && [ $i -lt 40 ]; do sleep 0.1; i=$((i+1)); done
touch .git/filter-runs/finished-$$) >/dev/null &
cat
`, { mode: 0o755 });
    await fs.writeFile(path.join(workdir, '.git', 'info', 'attributes'), 'a.ts filter=background\n');
    await beginTurnChangeSet({ sessionId: 'session-1', anchorClientId: 'user-1', provider: 'codex', cwd: workdir });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-filter',
        cwd: workdir,
        diff: ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1 +1 @@', '-old', '+new', ''].join('\n'),
      },
    });
    await finalizeTurnChangeSet('session-1', 'turn-filter', 'complete');
    const [recorded] = await listTurnChangeSets('session-1');
    const release = path.join(workdir, '.git', 'filter-release');
    const runs = path.join(workdir, '.git', 'filter-runs');
    const countRuns = async (state: 'started' | 'finished') =>
      (await fs.readdir(runs)).filter((name) => name.startsWith(state)).length;
    await runGit(['config', `filter.background.${filter}`, 'sh .git/background-filter'], { cwd: workdir });

    for (const [action, content, state] of [['undo', 'old\n', 'undone'], ['reapply', 'new\n', 'applied']] as const) {
      await fs.mkdir(runs);
      const result = await applyTurnChangeSetAction('session-1', recorded!.id, action);

      const started = await countRuns('started');
      expect(started).toBeGreaterThan(0);
      expect(await countRuns('finished')).toBe(0);
      await fs.writeFile(release, '');
      await vi.waitFor(async () => expect(await countRuns('finished')).toBe(started), { timeout: 5_000 });
      expect(result).toMatchObject({ action, changed: true, summary: { workspaceState: state } });
      expect(await fs.readFile(target, 'utf8')).toBe(content);
      await fs.rm(release);
      await fs.rm(runs, { recursive: true });
    }
  });

  it('does not advertise a binary-only native patch as reversible', async () => {
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-binary',
        cwd: workdir,
        diff: [
          'diff --git a/image.png b/image.png',
          'index 1111111..2222222 100644',
          'Binary files a/image.png and b/image.png differ',
          '',
        ].join('\n'),
      },
    });
    await finalizeTurnChangeSet('session-1', 'turn-binary', 'complete');

    const [recorded] = await listTurnChangeSets('session-1');
    expect(recorded).toMatchObject({ isReversible: false });
  });

  it('captures only the first preimage for a known-path Claude write', async () => {
    const target = path.join(workdir, 'a.ts');
    await fs.writeFile(target, 'old\n', 'utf8');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'claude-code',
      cwd: workdir,
    });
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'claude-code',
      cwd: workdir,
      targetPath: 'a.ts',
    });
    await fs.writeFile(target, 'middle\n', 'utf8');
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'claude-code',
      cwd: workdir,
      targetPath: 'a.ts',
    });
    await fs.writeFile(target, 'new\n', 'utf8');
    await finalizeTurnChangeSet('session-1', null, 'complete');

    const summaries = await listTurnChangeSets('session-1');
    expect(summaries).toHaveLength(1);
    const [summary] = summaries;
    expect(summary).toMatchObject({ provider: 'claude-code', state: 'complete' });
    expect(summary?.files[0]).toMatchObject({ path: 'a.ts', additions: 1, deletions: 1 });
  });

  it.runIf(process.platform === 'win32')(
    'deduplicates case-insensitive Windows paths before building an exact patch',
    async () => {
      const target = path.join(workdir, 'Foo.ts');
      await fs.writeFile(target, 'old\n', 'utf8');
      await beginTurnChangeSet({
        sessionId: 'session-1',
        anchorClientId: 'user-1',
        provider: 'claude-code',
        cwd: workdir,
      });
      await captureKnownFileBefore({
        sessionId: 'session-1',
        provider: 'claude-code',
        cwd: workdir,
        targetPath: 'Foo.ts',
      });
      await fs.writeFile(target, 'middle\n', 'utf8');
      await captureKnownFileBefore({
        sessionId: 'session-1',
        provider: 'claude-code',
        cwd: workdir,
        targetPath: 'foo.ts',
      });
      await fs.writeFile(target, 'new\n', 'utf8');
      await finalizeTurnChangeSet('session-1', null, 'complete');

      const [recorded] = await listTurnChangeSets('session-1');
      expect(recorded).toMatchObject({ fileCount: 1, isReversible: true });

      await applyTurnChangeSetAction('session-1', recorded!.id, 'undo');
      expect(await fs.readFile(target, 'utf8')).toBe('old\n');
      await applyTurnChangeSetAction('session-1', recorded!.id, 'reapply');
      expect(await fs.readFile(target, 'utf8')).toBe('new\n');
    },
  );

  it('filters sensitive files from a native Codex patch', async () => {
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-1',
        cwd: workdir,
        diff: [
          'diff --git a/a.ts b/a.ts',
          '--- a/a.ts',
          '+++ b/a.ts',
          '@@ -1 +1 @@',
          '-old',
          '+new',
          'diff --git a/.env b/.env',
          '--- a/.env',
          '+++ b/.env',
          '@@ -1 +1 @@',
          '-TOKEN=old',
          '+TOKEN=new',
          '',
        ].join('\n'),
      },
    });
    await finalizeTurnChangeSet('session-1', 'turn-1', 'complete');

    const summaries = await listTurnChangeSets('session-1');
    expect(summaries).toHaveLength(1);
    const [summary] = summaries;
    expect(summary).toMatchObject({ state: 'partial', incompleteReasons: ['sensitive-file'] });
    expect(summary?.files.map((file) => file.path)).toEqual(['a.ts']);
    const detailRaw = await fs.readFile(
      path.join(mocks.userDataRoot, 'turn-change-sets', 'session-1', `${summary?.id}.json`),
      'utf8',
    );
    expect(detailRaw).not.toContain('TOKEN=');
  });

  it('labels the captured subset partial after an opaque Pi tool result', async () => {
    const target = path.join(workdir, 'a.ts');
    await fs.writeFile(target, 'old\n', 'utf8');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'pi',
      cwd: workdir,
    });
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'pi',
      cwd: workdir,
      targetPath: target,
    });
    await fs.writeFile(target, 'new\n', 'utf8');
    noteOpaqueTurnChange({ sessionId: 'session-1', provider: 'pi', cwd: workdir });
    await finalizeTurnChangeSet('session-1', null, 'complete');

    const summaries = await listTurnChangeSets('session-1');
    expect(summaries).toHaveLength(1);
    const [summary] = summaries;
    expect(summary).toMatchObject({
      state: 'partial',
      incompleteReasons: ['opaque-tool'],
      isReversible: true,
    });

    await applyTurnChangeSetAction('session-1', summary!.id, 'undo');
    expect(await fs.readFile(target, 'utf8')).toBe('old\n');
    await applyTurnChangeSetAction('session-1', summary!.id, 'reapply');
    expect(await fs.readFile(target, 'utf8')).toBe('new\n');
  });

  it('reads a v2 partial index with the exact captured-subset capability', async () => {
    const target = path.join(workdir, 'legacy-partial.ts');
    await fs.writeFile(target, 'old\n', 'utf8');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'claude-code',
      cwd: workdir,
    });
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'claude-code',
      cwd: workdir,
      targetPath: target,
    });
    await fs.writeFile(target, 'new\n', 'utf8');
    noteOpaqueTurnChange({ sessionId: 'session-1', provider: 'claude-code', cwd: workdir });
    await finalizeTurnChangeSet('session-1', null, 'complete');

    await vi.waitFor(async () => expect(await listTurnChangeSets('session-1')).toHaveLength(1));
    const indexPath = path.join(
      mocks.userDataRoot,
      'turn-change-sets',
      'session-1',
      'index.json',
    );
    const index = JSON.parse(await fs.readFile(indexPath, 'utf8')) as {
      version: number;
      entries: Array<{ isReversible: boolean }>;
    };
    index.version = 2;
    index.entries[0]!.isReversible = false;
    await fs.writeFile(indexPath, `${JSON.stringify(index)}\n`, 'utf8');

    const [legacySummary] = await listTurnChangeSets('session-1');
    expect(legacySummary?.isReversible).toBe(true);
    expect(JSON.parse(await fs.readFile(indexPath, 'utf8'))).toMatchObject({ version: 2 });

    const nextTarget = path.join(workdir, 'next.ts');
    await fs.writeFile(nextTarget, 'before\n', 'utf8');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'claude-code',
      cwd: workdir,
    });
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'claude-code',
      cwd: workdir,
      targetPath: nextTarget,
    });
    await fs.writeFile(nextTarget, 'after\n', 'utf8');
    await finalizeTurnChangeSet('session-1', null, 'complete');
    expect(await listTurnChangeSets('session-1')).toHaveLength(2);

    const upgradedIndex = JSON.parse(await fs.readFile(indexPath, 'utf8')) as {
      version: number;
      entries: Array<{ id: string; isReversible: boolean }>;
    };
    expect(upgradedIndex.version).toBe(3);
    expect(upgradedIndex.entries.find((entry) => entry.id === legacySummary!.id))
      .toMatchObject({ isReversible: true });
  });

  it('persists a zero-file partial entry for an opaque tool with unknown targets', async () => {
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'pi',
      cwd: workdir,
    });
    noteOpaqueTurnChange({ sessionId: 'session-1', provider: 'pi', cwd: workdir });
    await finalizeTurnChangeSet('session-1', null, 'complete');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary).toMatchObject({
      state: 'partial',
      incompleteReasons: ['opaque-tool'],
      fileCount: 0,
      files: [],
      isReversible: false,
    });
  });

  it('drops the change set when a turn fails without any capture activity', async () => {
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'claude-code',
      cwd: workdir,
    });
    await finalizeTurnChangeSet('session-1', null, 'partial');

    expect(await listTurnChangeSets('session-1')).toHaveLength(0);
  });

  it('drops the change set when a failed turn only touched files without changing them', async () => {
    const target = path.join(workdir, 'a.ts');
    await fs.writeFile(target, 'same\n', 'utf8');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'claude-code',
      cwd: workdir,
    });
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'claude-code',
      cwd: workdir,
      targetPath: 'a.ts',
    });
    await finalizeTurnChangeSet('session-1', null, 'partial');

    expect(await listTurnChangeSets('session-1')).toHaveLength(0);
  });

  it('persists a partial entry with turn-failed when a failed turn changed files', async () => {
    const target = path.join(workdir, 'a.ts');
    await fs.writeFile(target, 'old\n', 'utf8');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'claude-code',
      cwd: workdir,
    });
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'claude-code',
      cwd: workdir,
      targetPath: 'a.ts',
    });
    await fs.writeFile(target, 'new\n', 'utf8');
    await finalizeTurnChangeSet('session-1', null, 'partial');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary).toMatchObject({
      state: 'partial',
      incompleteReasons: ['turn-failed'],
      fileCount: 1,
      additions: 1,
      deletions: 1,
    });
  });

  it('hides legacy zero-file turn-failed-only entries persisted by earlier builds', async () => {
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'pi',
      cwd: workdir,
    });
    noteOpaqueTurnChange({ sessionId: 'session-1', provider: 'pi', cwd: workdir });
    await finalizeTurnChangeSet('session-1', null, 'complete');
    expect(await listTurnChangeSets('session-1')).toHaveLength(1);

    const sidecarDir = path.join(mocks.userDataRoot, 'turn-change-sets', 'session-1');
    const indexPath = path.join(sidecarDir, 'index.json');
    const index = JSON.parse(await fs.readFile(indexPath, 'utf8')) as {
      version: number;
      entries: Array<{ id: string; incompleteReasons: string[] }>;
    };
    index.entries[0]!.incompleteReasons = ['turn-failed'];
    await fs.writeFile(indexPath, `${JSON.stringify(index)}\n`, 'utf8');

    expect(await listTurnChangeSets('session-1')).toHaveLength(0);
  });

  it('keeps the zero-file partial entry when a failed turn also ran an opaque tool', async () => {
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'pi',
      cwd: workdir,
    });
    noteOpaqueTurnChange({ sessionId: 'session-1', provider: 'pi', cwd: workdir });
    await finalizeTurnChangeSet('session-1', null, 'partial');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary).toMatchObject({
      state: 'partial',
      incompleteReasons: expect.arrayContaining(['opaque-tool', 'turn-failed']),
      fileCount: 0,
      files: [],
    });
  });

  it('skips known writes literally outside the workspace without marking the capture incomplete', async () => {
    const inWorkspace = path.join(workdir, 'kept.txt');
    const outside = path.join(root, 'agent-temp.md');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'claude-code',
      cwd: workdir,
    });
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'claude-code',
      cwd: workdir,
      targetPath: outside,
    });
    await fs.writeFile(outside, 'temp\n', 'utf8');
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'claude-code',
      cwd: workdir,
      targetPath: 'kept.txt',
    });
    await fs.writeFile(inWorkspace, 'kept\n', 'utf8');
    await finalizeTurnChangeSet('session-1', null, 'complete');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary).toMatchObject({
      state: 'complete',
      incompleteReasons: [],
      fileCount: 1,
    });
    expect(summary?.files[0]?.path).toBe('kept.txt');
  });

  it('drops a turn whose only known write was outside the workspace', async () => {
    const outside = path.join(root, 'agent-temp.md');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'claude-code',
      cwd: workdir,
    });
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'claude-code',
      cwd: workdir,
      targetPath: outside,
    });
    await fs.writeFile(outside, 'temp\n', 'utf8');
    await finalizeTurnChangeSet('session-1', null, 'complete');

    expect(await listTurnChangeSets('session-1')).toHaveLength(0);
  });

  it('still marks the capture incomplete when an in-workspace path escapes via symlink', async () => {
    const escapeTarget = path.join(root, 'escape-target');
    await fs.mkdir(escapeTarget);
    await fs.writeFile(path.join(escapeTarget, 'secret.txt'), 'secret\n', 'utf8');
    await fs.symlink(
      escapeTarget,
      path.join(workdir, 'link'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'claude-code',
      cwd: workdir,
    });
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'claude-code',
      cwd: workdir,
      targetPath: 'link/secret.txt',
    });
    const inWorkspace = path.join(workdir, 'kept.txt');
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'claude-code',
      cwd: workdir,
      targetPath: 'kept.txt',
    });
    await fs.writeFile(inWorkspace, 'kept\n', 'utf8');
    await finalizeTurnChangeSet('session-1', null, 'complete');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary).toMatchObject({
      state: 'partial',
      incompleteReasons: expect.arrayContaining(['outside-workspace']),
      fileCount: 1,
    });
  });

  it.each([
    ['absolute path', 'diff --git /outside.txt /outside.txt'],
    ['parent traversal', 'diff --git a/../escape.txt b/../escape.txt'],
  ])('fails closed for Codex diffs with an unsafe %s', async (_label, header) => {
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-unsafe-path',
        cwd: workdir,
        diff: [
          header,
          '--- a/../escape.txt',
          '+++ b/../escape.txt',
          '@@ -1 +1 @@',
          '-secret',
          '+leaked',
          '',
        ].join('\n'),
      },
    });
    await finalizeTurnChangeSet('session-1', 'turn-unsafe-path', 'complete');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary).toMatchObject({
      state: 'partial',
      fileCount: 0,
      incompleteReasons: ['outside-workspace'],
    });
    const [detail] = await getTurnChangeSets('session-1', [summary!.id]);
    expect(detail?.diffs).toHaveLength(0);
    expect(JSON.stringify(detail)).not.toContain('secret');
  });

  it('fails closed for a malformed Codex diff block while retaining valid blocks', async () => {
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-malformed-diff',
        cwd: workdir,
        diff: [
          'diff --git',
          '---',
          '+++',
          '',
          'diff --git a/ok.txt b/ok.txt',
          '--- a/ok.txt',
          '+++ b/ok.txt',
          '@@ -1 +1 @@',
          '-old',
          '+new',
          '',
        ].join('\n'),
      },
    });
    await finalizeTurnChangeSet('session-1', 'turn-malformed-diff', 'complete');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary).toMatchObject({
      state: 'partial',
      fileCount: 1,
      incompleteReasons: ['outside-workspace'],
    });
    expect(summary?.files[0]?.path).toBe('ok.txt');
  });

  it('fails closed when a rename diff oldPath escapes the workspace', async () => {
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-rename-unsafe',
        cwd: workdir,
        diff: [
          'diff --git a/../secret.txt b/renamed.txt',
          'similarity index 100%',
          'rename from ../secret.txt',
          'rename to renamed.txt',
          '',
        ].join('\n'),
      },
    });
    await finalizeTurnChangeSet('session-1', 'turn-rename-unsafe', 'complete');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary?.fileCount).toBe(0);
    expect(summary?.incompleteReasons).toContain('outside-workspace');
  });

  it('skips local workspace capture locks while remote review is unsupported', async () => {
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
      remote: true,
    });
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'claude-code',
      cwd: workdir,
      targetPath: 'a.ts',
      remote: true,
    });
    noteOpaqueTurnChange({
      sessionId: 'session-1',
      provider: 'pi',
      cwd: workdir,
      remote: true,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-remote',
        cwd: workdir,
        diff: [
          'diff --git a/a.ts b/a.ts',
          '--- a/a.ts',
          '+++ b/a.ts',
          '@@ -1 +1 @@',
          '-old',
          '+new',
          '',
        ].join('\n'),
      },
    }, true);

    let localBeginResolved = false;
    const localBegin = beginTurnChangeSet({
      sessionId: 'session-2',
      anchorClientId: 'user-2',
      provider: 'pi',
      cwd: workdir,
    }).then(() => {
      localBeginResolved = true;
    });
    await vi.waitFor(() => expect(localBeginResolved).toBe(true));
    await localBegin;
    await finalizeTurnChangeSet('session-2', null, 'complete');
    await finalizeTurnChangeSet('session-1', 'turn-remote', 'complete');

    expect(await listTurnChangeSets('session-1')).toEqual([]);
  });

  it('bounds the card index while preserving the complete patch for exact review', async () => {
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
    });
    const diff = Array.from({ length: 55 }, (_, index) => [
      `diff --git a/file-${index}.ts b/file-${index}.ts`,
      `--- a/file-${index}.ts`,
      `+++ b/file-${index}.ts`,
      '@@ -1 +1 @@',
      '-old',
      '+new',
      '',
    ].join('\n')).join('');
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: { turnId: 'turn-many-files', cwd: workdir, diff },
    });
    await finalizeTurnChangeSet('session-1', 'turn-many-files', 'complete');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary).toMatchObject({ state: 'complete', fileCount: 55 });
    expect(summary?.files).toHaveLength(50);
    const [detail] = await getTurnChangeSets('session-1', [summary!.id]);
    expect(detail?.diffs).toHaveLength(55);
  });

  it('matches detail summaries independently of persisted property order', async () => {
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: workdir,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-reordered-summary',
        cwd: workdir,
        diff: [
          'diff --git a/a.ts b/a.ts',
          '--- a/a.ts',
          '+++ b/a.ts',
          '@@ -1 +1 @@',
          '-old',
          '+new',
          '',
        ].join('\n'),
      },
    });
    await finalizeTurnChangeSet('session-1', 'turn-reordered-summary', 'complete');

    const [summary] = await listTurnChangeSets('session-1');
    const indexPath = path.join(
      mocks.userDataRoot,
      'turn-change-sets',
      'session-1',
      'index.json',
    );
    const index = JSON.parse(await fs.readFile(indexPath, 'utf8')) as {
      entries: Array<Record<string, unknown>>;
    };
    const entry = index.entries[0]!;
    const files = (entry.files as Array<Record<string, unknown>>).map((file) =>
      Object.fromEntries(Object.entries(file).reverse()));
    index.entries[0] = Object.fromEntries(
      Object.entries({ ...entry, files }).reverse(),
    );
    await fs.writeFile(indexPath, `${JSON.stringify(index)}\n`, 'utf8');

    const [detail] = await getTurnChangeSets('session-1', [summary!.id]);
    expect(detail).toMatchObject({
      id: summary!.id,
      providerTurnId: 'turn-reordered-summary',
    });
    expect(detail?.diffs).toHaveLength(1);
  });

  it('lists matching account history with one index and anchor read without parsing v3 diffs', async () => {
    const sessionId = 'session-1';
    const directory = path.join(mocks.userDataRoot, 'turn-change-sets', sessionId);
    const indexPath = path.join(directory, 'index.json');
    await fs.mkdir(directory, { recursive: true });
    const ids = Array.from({ length: TURN_CHANGE_SET_DETAIL_ID_LIMIT + 1 }, (_, index) => 'owned-' + index);
    const entries = [...ids, 'foreign', 'unstamped', 'mismatch', 'unanchored'].map((id) => ({
      id,
      sessionId,
      anchorClientId: id === 'unanchored' ? 'rewound' : 'user-1',
      provider: 'codex',
      providerTurnId: id,
      cwd: workdir,
      state: 'complete',
      incompleteReasons: [],
      createdAt: 1,
      completedAt: 2,
      files: [{ id: 'file', path: 'file.ts', oldPath: null, status: 'modified', additions: 1, deletions: 1 }],
      workspaceState: 'applied',
      isReversible: true,
      fileCount: 1,
      additions: 1,
      deletions: 1,
    }));
    const detailBytes = Object.fromEntries(await Promise.all(entries.map(async (entry) => {
      const raw = JSON.stringify({
        ...entry,
        version: 1,
        dataOwnerId: entry.id === 'unstamped' ? undefined : entry.id === 'foreign' ? 'owner-b' : 'owner-a',
        providerTurnId: entry.id === 'mismatch' ? 'other-turn' : entry.providerTurnId,
        reversibleFormat: 'exact-text-v1',
        unifiedDiff: 'diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+new\n',
      });
      await fs.writeFile(path.join(directory, entry.id + '.json'), raw);
      return [entry.id, Buffer.byteLength(raw)];
    })));
    await fs.writeFile(indexPath, JSON.stringify({ version: 3, entries, detailBytes }));

    const readFile = vi.spyOn(fs, 'readFile');
    const parseDiff = vi.spyOn(diffParser, 'parseGitDiffs');
    try {
      const summaries = await listAccountTurnChangeSets(sessionId, 'owner-a', getDbClient, vi.fn());
      expect(summaries).toEqual(entries.slice(0, ids.length));
      expect(readFile.mock.calls.filter(([file]) => file === indexPath)).toHaveLength(1);
      expect(mocks.query).toHaveBeenCalledTimes(2);
      expect(parseDiff).not.toHaveBeenCalled();
    } finally {
      readFile.mockRestore();
      parseDiff.mockRestore();
    }
  });

  it('removes orphan detail files after the next successful index publish', async () => {
    const sidecarDir = path.join(
      mocks.userDataRoot,
      'turn-change-sets',
      'session-1',
    );
    await fs.mkdir(sidecarDir, { recursive: true });
    const orphanPath = path.join(sidecarDir, 'orphan.json');
    await fs.writeFile(orphanPath, '{}\n', 'utf8');

    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'pi',
      cwd: workdir,
    });
    noteOpaqueTurnChange({ sessionId: 'session-1', provider: 'pi', cwd: workdir });
    await finalizeTurnChangeSet('session-1', null, 'complete');

    await expect(fs.stat(orphanPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await listTurnChangeSets('session-1')).toHaveLength(1);
  });

  it('never persists sensitive file contents in a captured subset', async () => {
    const safeTarget = path.join(workdir, 'a.ts');
    const secretTarget = path.join(workdir, '.env');
    await fs.writeFile(safeTarget, 'old\n', 'utf8');
    await fs.writeFile(secretTarget, 'TOKEN=old\n', 'utf8');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'claude-code',
      cwd: workdir,
    });
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'claude-code',
      cwd: workdir,
      targetPath: 'a.ts',
    });
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'claude-code',
      cwd: workdir,
      targetPath: '.env',
    });
    await fs.writeFile(safeTarget, 'new\n', 'utf8');
    await fs.writeFile(secretTarget, 'TOKEN=new\n', 'utf8');
    await finalizeTurnChangeSet('session-1', null, 'complete');

    const summaries = await listTurnChangeSets('session-1');
    expect(summaries).toHaveLength(1);
    const [summary] = summaries;
    expect(summary).toMatchObject({ state: 'partial', incompleteReasons: ['sensitive-file'] });
    expect(summary?.files.map((file) => file.path)).toEqual(['a.ts']);
    const detailRaw = await fs.readFile(
      path.join(mocks.userDataRoot, 'turn-change-sets', 'session-1', `${summary?.id}.json`),
      'utf8',
    );
    expect(detailRaw).not.toContain('TOKEN=');
  });

  it('captures ACP beforeKnownFileWrite edits and round-trips undo/reapply', async () => {
    const target = path.join(workdir, 'acp.ts');
    const before = Array.from({ length: 200 }, (_, index) => `line ${index + 1}\n`).join('');
    const after = before.replace('line 100\n', 'changed\n');
    await fs.writeFile(target, before, 'utf8');
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'acp',
      cwd: workdir,
    });
    await captureKnownFileBefore({
      sessionId: 'session-1',
      provider: 'acp',
      cwd: workdir,
      targetPath: 'acp.ts',
    });
    await fs.writeFile(target, after, 'utf8');
    await finalizeTurnChangeSet('session-1', 'acp-turn-1', 'complete');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary).toMatchObject({
      provider: 'acp',
      state: 'complete',
      files: [expect.objectContaining({ path: 'acp.ts', status: 'modified', additions: 1, deletions: 1 })],
    });

    await applyTurnChangeSetAction('session-1', summary!.id, 'undo');
    expect(await fs.readFile(target, 'utf8')).toBe(before);

    await applyTurnChangeSetAction('session-1', summary!.id, 'reapply');
    expect(await fs.readFile(target, 'utf8')).toBe(after);
  });

  it('keeps unverified ACP edits out of a mixed turn while undoing the explicit creation', async () => {
    const original = Array.from({ length: 200 }, (_, i) => `line ${i + 1}\n`).join('');
    const fullPostimage = original.replace('line 100\n', 'new\n');
    const batch = { sessionId: 'session-1', provider: 'acp' as const, cwd: workdir };
    await beginTurnChangeSet({ ...batch, anchorClientId: 'user-1' });

    const prompt = Promise.withResolvers<number>();
    let receive!: (line: string) => void;
    const deliver = (message: object) => receive(JSON.stringify({ jsonrpc: '2.0', ...message }));
    const session = await openAcpSession({
      cwd: workdir,
      captureSessionId: batch.sessionId,
      permissionMode: 'bypassPermissions',
      clientInfo: { name: 'capture-test', version: '1' },
      turnChangeCapture: {
        beforeKnownFileWrite: captureKnownFileBefore,
        recordKnownFilePreimage,
        noteOpaqueWrite: noteOpaqueTurnChange,
      },
      transport: {
        onLine(listener) { receive = listener; return () => {}; },
        onClose: () => () => {},
        close: async () => {},
        write(line) {
          const { id, method } = JSON.parse(line);
          if (method === 'initialize') deliver({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
          if (method === 'session/new') deliver({ id, result: { sessionId: 'test' } });
          if (method === 'session/prompt') prompt.resolve(id);
        },
      },
    });
    const update = (sessionUpdate: string, status: string, content: object[]) => deliver({
      method: 'session/update',
      params: { sessionId: 'test', update: { sessionUpdate, status, content, kind: 'edit', toolCallId: 'batch' } },
    });
    try {
      await session.send({ type: 'user', content: 'edit files' });
      const promptId = await prompt.promise;
      const full = path.join(workdir, 'full');
      const moved = path.join(workdir, 'moved');
      const created = path.join(workdir, 'created');
      await fs.writeFile(full, original);
      await fs.writeFile(moved, 'old\nkeep\n');
      await fs.writeFile(full, fullPostimage);
      await fs.writeFile(moved, 'new\nkeep\n');
      await fs.writeFile(created, 'created\n');
      update('tool_call', 'in_progress', [
        { type: 'diff', path: 'created', oldText: null, newText: 'created\n' },
      ]);
      const external = 'third\nnew\n';
      await fs.writeFile(moved, external);
      update('tool_call_update', 'completed', [
        { type: 'diff', path: 'full', oldText: 'line 100\n', newText: fullPostimage },
        { type: 'diff', path: 'moved', oldText: 'old', newText: 'new' },
      ]);
      deliver({ id: promptId, result: { stopReason: 'end_turn' } });
      await finalizeTurnChangeSet(batch.sessionId, 'batch-turn', 'complete');
      const [summary] = await listTurnChangeSets(batch.sessionId);
      expect(summary).toMatchObject({
        state: 'partial', incompleteReasons: ['opaque-tool'], files: [{ path: 'created', status: 'added' }],
      });
      await applyTurnChangeSetAction(batch.sessionId, summary!.id, 'undo');
      expect(await fs.readFile(full, 'utf8')).toBe(fullPostimage);
      expect(await fs.readFile(moved, 'utf8')).toBe(external);
      await expect(fs.stat(created)).rejects.toMatchObject({ code: 'ENOENT' });
      await applyTurnChangeSetAction(batch.sessionId, summary!.id, 'reapply');
      expect(await fs.readFile(full, 'utf8')).toBe(fullPostimage);
      expect(await fs.readFile(moved, 'utf8')).toBe(external);
      expect(await fs.readFile(created, 'utf8')).toBe('created\n');
    } finally {
      await session.close();
    }
  });

  it('records exact structured diff preimages via recordKnownFilePreimage without overwriting earlier tool calls', async () => {
    const edited = path.join(workdir, 'raced.ts');
    const created = path.join(workdir, 'created.ts');
    await fs.writeFile(edited, 'v2\n', 'utf8');
    await fs.writeFile(created, 'brand-new\n', 'utf8');

    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'acp',
      cwd: workdir,
    });
    await recordKnownFilePreimage({
      sessionId: 'session-1',
      provider: 'acp',
      cwd: workdir,
      targetPath: 'raced.ts',
      beforeExists: true,
      beforeText: 'v1\n',
    });
    await recordKnownFilePreimage({
      sessionId: 'session-1',
      provider: 'acp',
      cwd: workdir,
      targetPath: 'raced.ts',
      beforeExists: true,
      beforeText: 'v2\n',
    });
    await recordKnownFilePreimage({
      sessionId: 'session-1',
      provider: 'acp',
      cwd: workdir,
      targetPath: 'created.ts',
      beforeExists: false,
      beforeText: '',
    });
    await fs.writeFile(edited, 'v3\n', 'utf8');
    await finalizeTurnChangeSet('session-1', 'acp-turn-2', 'complete');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary).toMatchObject({ provider: 'acp', state: 'complete' });
    expect(summary!.files.map((f) => `${f.path}:${f.status}`).sort()).toEqual([
      'created.ts:added',
      'raced.ts:modified',
    ]);

    await applyTurnChangeSetAction('session-1', summary!.id, 'undo');
    expect(await fs.readFile(edited, 'utf8')).toBe('v1\n');
    await expect(fs.stat(created)).rejects.toMatchObject({ code: 'ENOENT' });

    await applyTurnChangeSetAction('session-1', summary!.id, 'reapply');
    expect(await fs.readFile(edited, 'utf8')).toBe('v3\n');
    expect(await fs.readFile(created, 'utf8')).toBe('brand-new\n');
  });

  it('enforces security guards and opaque-tool tracking on ACP recordKnownFilePreimage', async () => {
    const safeFile = path.join(workdir, 'safe.ts');
    const envFile = path.join(workdir, '.env');
    const outsideFile = path.join(root, 'outside.txt');
    const escapeLink = path.join(workdir, 'escape-link.txt');
    await fs.writeFile(safeFile, 'new\n', 'utf8');
    await fs.writeFile(envFile, 'SECRET=new\n', 'utf8');
    await fs.writeFile(outsideFile, 'outside-new\n', 'utf8');
    await fs.symlink(outsideFile, escapeLink);

    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'acp',
      cwd: workdir,
    });
    await recordKnownFilePreimage({
      sessionId: 'session-1',
      provider: 'acp',
      cwd: workdir,
      targetPath: 'safe.ts',
      beforeExists: true,
      beforeText: 'old\n',
    });
    await recordKnownFilePreimage({
      sessionId: 'session-1',
      provider: 'acp',
      cwd: workdir,
      targetPath: '.env',
      beforeExists: true,
      beforeText: 'SECRET=old\n',
    });
    await recordKnownFilePreimage({
      sessionId: 'session-1',
      provider: 'acp',
      cwd: workdir,
      targetPath: '../outside.txt',
      beforeExists: true,
      beforeText: 'literal-outside\n',
    });
    await recordKnownFilePreimage({
      sessionId: 'session-1',
      provider: 'acp',
      cwd: workdir,
      targetPath: 'escape-link.txt',
      beforeExists: true,
      beforeText: 'escape\n',
    });
    noteOpaqueTurnChange({ sessionId: 'session-1', provider: 'acp', cwd: workdir });
    await finalizeTurnChangeSet('session-1', 'acp-turn-3', 'complete');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary).toMatchObject({ provider: 'acp', state: 'partial' });
    expect(summary!.incompleteReasons).toEqual(
      expect.arrayContaining(['sensitive-file', 'outside-workspace', 'opaque-tool']),
    );
    expect(summary!.files.map((f) => f.path)).toEqual(['safe.ts']);
    const detailRaw = await fs.readFile(
      path.join(mocks.userDataRoot, 'turn-change-sets', 'session-1', `${summary!.id}.json`),
      'utf8',
    );
    expect(detailRaw).not.toContain('SECRET=');
    expect(detailRaw).not.toContain('outside-new');
  });

  it('rebases Codex turn diffs from a main Git repository root to a subdirectory workspace and round-trips undo/reapply', async () => {
    const repo = path.join(root, 'monorepo');
    const subdir = path.join(repo, 'packages', 'app');
    const git = (...args: string[]) => runGit(args, { cwd: repo });
    await fs.mkdir(path.join(subdir, 'src'), { recursive: true });
    await fs.mkdir(path.join(subdir, 'dir b'), { recursive: true });
    await git('init', '-q');
    await fs.writeFile(path.join(subdir, 'src', 'a.txt'), 'one\n', 'utf8');
    await fs.writeFile(path.join(subdir, 'dir b', 'with space.txt'), 'before\n', 'utf8');
    await fs.writeFile(path.join(subdir, 'remove.txt'), 'bye\n', 'utf8');
    await fs.writeFile(path.join(subdir, '中文.txt'), '旧内容\n', 'utf8');
    await fs.mkdir(path.join(subdir, 'packages', 'app', 'src'), { recursive: true });
    await fs.writeFile(path.join(subdir, 'packages', 'app', 'src', 'nested.txt'), 'nested-before\n', 'utf8');
    await git('add', '-A');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');

    workdir = subdir;
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: subdir,
    });
    await fs.writeFile(path.join(subdir, 'src', 'a.txt'), 'ONE\n', 'utf8');
    await fs.writeFile(path.join(subdir, 'dir b', 'with space.txt'), 'after\n', 'utf8');
    await fs.writeFile(path.join(subdir, 'added.txt'), 'created\n', 'utf8');
    await fs.rm(path.join(subdir, 'remove.txt'));
    await fs.writeFile(path.join(subdir, '中文.txt'), '新内容\n', 'utf8');
    await fs.writeFile(path.join(subdir, 'packages', 'app', 'src', 'nested.txt'), 'nested-after\n', 'utf8');
    await git('add', '-A');
    const { stdout: diff } = await git('diff', '--cached', '--no-renames');
    expect(diff).toContain('diff --git a/packages/app/src/a.txt b/packages/app/src/a.txt');

    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: { turnId: 'turn-subdir-main', cwd: subdir, diff },
    });
    await finalizeTurnChangeSet('session-1', 'turn-subdir-main', 'complete');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary).toMatchObject({
      state: 'complete',
      isReversible: true,
      incompleteReasons: [],
    });
    expect(summary!.files.map((file) => file.path).sort()).toEqual([
      'added.txt',
      'dir b/with space.txt',
      'packages/app/src/nested.txt',
      'remove.txt',
      'src/a.txt',
      '中文.txt',
    ]);
    await expect(fs.stat(path.resolve(summary!.cwd, 'src/a.txt'))).resolves.toBeDefined();

    await applyTurnChangeSetAction('session-1', summary!.id, 'undo');
    expect(await fs.readFile(path.join(subdir, 'src', 'a.txt'), 'utf8')).toBe('one\n');
    expect(await fs.readFile(path.join(subdir, 'dir b', 'with space.txt'), 'utf8')).toBe('before\n');
    expect(await fs.readFile(path.join(subdir, 'remove.txt'), 'utf8')).toBe('bye\n');
    expect(await fs.readFile(path.join(subdir, '中文.txt'), 'utf8')).toBe('旧内容\n');
    expect(await fs.readFile(path.join(subdir, 'packages', 'app', 'src', 'nested.txt'), 'utf8')).toBe('nested-before\n');
    await expect(fs.stat(path.join(subdir, 'added.txt'))).rejects.toMatchObject({ code: 'ENOENT' });

    await applyTurnChangeSetAction('session-1', summary!.id, 'reapply');
    expect(await fs.readFile(path.join(subdir, 'src', 'a.txt'), 'utf8')).toBe('ONE\n');
    expect(await fs.readFile(path.join(subdir, 'dir b', 'with space.txt'), 'utf8')).toBe('after\n');
    expect(await fs.readFile(path.join(subdir, 'added.txt'), 'utf8')).toBe('created\n');
    expect(await fs.readFile(path.join(subdir, '中文.txt'), 'utf8')).toBe('新内容\n');
    expect(await fs.readFile(path.join(subdir, 'packages', 'app', 'src', 'nested.txt'), 'utf8')).toBe('nested-after\n');
    await expect(fs.stat(path.join(subdir, 'remove.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rebases Codex turn diffs in a Git worktree subdirectory where .git is a file', async () => {
    const mainRepo = path.join(root, 'wt-main');
    const worktreeRoot = path.join(root, 'wt-linked');
    const gitMain = (...args: string[]) => runGit(args, { cwd: mainRepo });
    await fs.mkdir(path.join(mainRepo, 'packages', 'app', 'src'), { recursive: true });
    await gitMain('init', '-q');
    await fs.writeFile(path.join(mainRepo, 'packages', 'app', 'src', 'a.txt'), 'one\n', 'utf8');
    await gitMain('add', '-A');
    await gitMain('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
    await gitMain('worktree', 'add', '-q', '-b', 'wt-branch', worktreeRoot);

    expect((await fs.stat(path.join(worktreeRoot, '.git'))).isFile()).toBe(true);
    const subdir = path.join(worktreeRoot, 'packages', 'app');
    workdir = subdir;
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: subdir,
    });
    await fs.writeFile(path.join(subdir, 'src', 'a.txt'), 'ONE\n', 'utf8');
    const { stdout: diff } = await runGit(['diff'], { cwd: worktreeRoot });
    expect(diff).toContain('diff --git a/packages/app/src/a.txt b/packages/app/src/a.txt');

    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: { turnId: 'turn-subdir-worktree', cwd: subdir, diff },
    });
    await finalizeTurnChangeSet('session-1', 'turn-subdir-worktree', 'complete');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary).toMatchObject({
      state: 'complete',
      isReversible: true,
      files: [expect.objectContaining({ path: 'src/a.txt', status: 'modified' })],
    });

    await applyTurnChangeSetAction('session-1', summary!.id, 'undo');
    expect(await fs.readFile(path.join(subdir, 'src', 'a.txt'), 'utf8')).toBe('one\n');

    await applyTurnChangeSetAction('session-1', summary!.id, 'reapply');
    expect(await fs.readFile(path.join(subdir, 'src', 'a.txt'), 'utf8')).toBe('ONE\n');
  });

  it('marks sibling and outside-subdirectory Codex edits as outside-workspace and filters sensitive files after rebasing', async () => {
    const repo = path.join(root, 'monorepo-outside');
    const subdir = path.join(repo, 'packages', 'app');
    const otherDir = path.join(repo, 'packages', 'other');
    const siblingPrefixDir = path.join(repo, 'packages', 'app-extra');
    const git = (...args: string[]) => runGit(args, { cwd: repo });
    await fs.mkdir(path.join(subdir, 'src'), { recursive: true });
    await fs.mkdir(otherDir, { recursive: true });
    await fs.mkdir(siblingPrefixDir, { recursive: true });
    await git('init', '-q');
    await fs.writeFile(path.join(subdir, 'src', 'a.txt'), 'one\n', 'utf8');
    await fs.writeFile(path.join(subdir, '.env'), 'TOKEN=old\n', 'utf8');
    await fs.writeFile(path.join(otherDir, 'b.txt'), 'other-old\n', 'utf8');
    await fs.writeFile(path.join(siblingPrefixDir, 'c.txt'), 'extra-old\n', 'utf8');
    await git('add', '-A');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');

    workdir = subdir;
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: subdir,
    });
    await fs.writeFile(path.join(subdir, 'src', 'a.txt'), 'ONE\n', 'utf8');
    await fs.writeFile(path.join(subdir, '.env'), 'TOKEN=secret-new\n', 'utf8');
    await fs.writeFile(path.join(otherDir, 'b.txt'), 'other-new\n', 'utf8');
    await fs.writeFile(path.join(siblingPrefixDir, 'c.txt'), 'extra-new\n', 'utf8');
    const { stdout: diff } = await git('diff');

    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: { turnId: 'turn-subdir-mixed', cwd: subdir, diff },
    });
    await finalizeTurnChangeSet('session-1', 'turn-subdir-mixed', 'complete');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary).toMatchObject({
      state: 'partial',
      isReversible: true,
      fileCount: 1,
    });
    expect(summary!.incompleteReasons).toEqual(expect.arrayContaining(['outside-workspace', 'sensitive-file']));
    expect(summary!.files.map((file) => file.path)).toEqual(['src/a.txt']);
    const detailRaw = await fs.readFile(
      path.join(mocks.userDataRoot, 'turn-change-sets', 'session-1', `${summary!.id}.json`),
      'utf8',
    );
    expect(detailRaw).not.toContain('TOKEN=');
    expect(detailRaw).not.toContain('other-new');
    expect(detailRaw).not.toContain('extra-new');

    await applyTurnChangeSetAction('session-1', summary!.id, 'undo');
    expect(await fs.readFile(path.join(subdir, 'src', 'a.txt'), 'utf8')).toBe('one\n');
    expect(await fs.readFile(path.join(otherDir, 'b.txt'), 'utf8')).toBe('other-new\n');
    expect(await fs.readFile(path.join(siblingPrefixDir, 'c.txt'), 'utf8')).toBe('extra-new\n');
    expect(await fs.readFile(path.join(subdir, '.env'), 'utf8')).toBe('TOKEN=secret-new\n');
  });

  it('handles Codex renames inside a subdirectory and excludes renames crossing the subdirectory boundary', async () => {
    const repo = path.join(root, 'monorepo-rename');
    const subdir = path.join(repo, 'packages', 'app');
    const otherDir = path.join(repo, 'packages', 'other');
    const git = (...args: string[]) => runGit(args, { cwd: repo });
    await fs.mkdir(path.join(subdir, 'dir b'), { recursive: true });
    await fs.mkdir(otherDir, { recursive: true });
    await git('init', '-q');
    await fs.writeFile(path.join(subdir, 'dir b', 'old.txt'), 'same-inside\n', 'utf8');
    await fs.writeFile(path.join(subdir, 'leave.txt'), 'leaving-subdir\n', 'utf8');
    await fs.writeFile(path.join(otherDir, 'enter.txt'), 'entering-subdir\n', 'utf8');
    await git('add', '-A');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');

    workdir = subdir;
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: subdir,
    });
    await fs.rename(path.join(subdir, 'dir b', 'old.txt'), path.join(subdir, 'dir b', 'new.txt'));
    await fs.rename(path.join(subdir, 'leave.txt'), path.join(otherDir, 'left.txt'));
    await fs.rename(path.join(otherDir, 'enter.txt'), path.join(subdir, 'entered.txt'));
    await git('add', '-A');
    const { stdout: diff } = await git('diff', '--cached', '-M');

    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: { turnId: 'turn-subdir-rename', cwd: subdir, diff },
    });
    await finalizeTurnChangeSet('session-1', 'turn-subdir-rename', 'complete');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary).toMatchObject({
      state: 'partial',
      isReversible: true,
      incompleteReasons: ['outside-workspace'],
      files: [expect.objectContaining({ oldPath: 'dir b/old.txt', path: 'dir b/new.txt', status: 'renamed' })],
    });

    await applyTurnChangeSetAction('session-1', summary!.id, 'undo');
    expect(await fs.readFile(path.join(subdir, 'dir b', 'old.txt'), 'utf8')).toBe('same-inside\n');
    await expect(fs.stat(path.join(subdir, 'dir b', 'new.txt'))).rejects.toMatchObject({ code: 'ENOENT' });

    await applyTurnChangeSetAction('session-1', summary!.id, 'reapply');
    expect(await fs.readFile(path.join(subdir, 'dir b', 'new.txt'), 'utf8')).toBe('same-inside\n');
    await expect(fs.stat(path.join(subdir, 'dir b', 'old.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps Codex turn diffs unchanged when the task workspace is the Git repository root', async () => {
    const repo = path.join(root, 'repo-root-control');
    const git = (...args: string[]) => runGit(args, { cwd: repo });
    await fs.mkdir(path.join(repo, 'src'), { recursive: true });
    await git('init', '-q');
    await fs.writeFile(path.join(repo, 'src', 'a.txt'), 'one\n', 'utf8');
    await git('add', '-A');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');

    workdir = repo;
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: repo,
    });
    await fs.writeFile(path.join(repo, 'src', 'a.txt'), 'ONE\n', 'utf8');
    const { stdout: diff } = await git('diff');

    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: { turnId: 'turn-repo-root', cwd: repo, diff },
    });
    await finalizeTurnChangeSet('session-1', 'turn-repo-root', 'complete');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary).toMatchObject({
      state: 'complete',
      isReversible: true,
      files: [expect.objectContaining({ path: 'src/a.txt', status: 'modified' })],
    });

    await applyTurnChangeSetAction('session-1', summary!.id, 'undo');
    expect(await fs.readFile(path.join(repo, 'src', 'a.txt'), 'utf8')).toBe('one\n');
  });

  it('rebases binary diffs, clears stale outside-workspace reasons on newer snapshots, and preserves hunk lines verbatim', async () => {
    const repo = path.join(root, 'monorepo-binary-hunk');
    const subdir = path.join(repo, 'packages', 'app');
    const git = (...args: string[]) => runGit(args, { cwd: repo });
    await fs.mkdir(subdir, { recursive: true });
    await git('init', '-q');
    await fs.writeFile(path.join(subdir, 'sample.patch'), '--- a/packages/app/keep.txt\n+++ b/packages/app/keep.txt\n', 'utf8');
    await git('add', '-A');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');

    workdir = subdir;
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: subdir,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-outside-only',
        cwd: subdir,
        diff: [
          'diff --git a/packages/other/out.bin b/packages/other/out.bin',
          'index 1111111..2222222 100644',
          'Binary files a/packages/other/out.bin and b/packages/other/out.bin differ',
          '',
        ].join('\n'),
      },
    });
    await finalizeTurnChangeSet('session-1', 'turn-outside-only', 'complete');
    const [outsideOnly] = await listTurnChangeSets('session-1');
    expect(outsideOnly).toMatchObject({
      state: 'partial',
      fileCount: 0,
      isReversible: false,
      incompleteReasons: ['outside-workspace'],
    });

    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-2',
      provider: 'codex',
      cwd: subdir,
    });
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-recovered',
        cwd: subdir,
        diff: [
          'diff --git a/packages/other/tmp.txt b/packages/other/tmp.txt',
          '--- a/packages/other/tmp.txt',
          '+++ b/packages/other/tmp.txt',
          '@@ -1 +1 @@',
          '-a',
          '+b',
          '',
        ].join('\n'),
      },
    });
    await fs.writeFile(path.join(subdir, 'sample.patch'), '--- a/packages/app/keep.txt\n+++ b/packages/app/changed.txt\n', 'utf8');
    const { stdout: patchDiff } = await git('diff');
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: {
        turnId: 'turn-recovered',
        cwd: subdir,
        diff: `${patchDiff}diff --git a/packages/app/img.bin b/packages/app/img.bin\nindex 1111111..2222222 100644\nBinary files a/packages/app/img.bin and b/packages/app/img.bin differ\n`,
      },
    });
    await finalizeTurnChangeSet('session-1', 'turn-recovered', 'complete');

    const summaries = await listTurnChangeSets('session-1');
    const recovered = summaries.find((entry) => entry.providerTurnId === 'turn-recovered');
    expect(recovered).toMatchObject({
      state: 'complete',
      isReversible: false,
      incompleteReasons: [],
    });
    expect(recovered!.files.map((file) => file.path)).toEqual(['sample.patch', 'img.bin']);
    const [detail] = await getTurnChangeSets('session-1', [recovered!.id]);
    expect(detail?.diffs[0]?.rawPatch).toContain('+++ b/packages/app/changed.txt');
    expect(detail?.diffs[1]?.rawPatch).toContain('Binary files a/img.bin and b/img.bin differ');
  });

  it('rebases and undoes Codex turn diffs when the task cwd is a symlink to a Git subdirectory', async () => {
    const repo = path.join(root, 'monorepo-symlink');
    const subdir = path.join(repo, 'packages', 'app');
    const alias = path.join(root, 'app-symlink');
    const git = (...args: string[]) => runGit(args, { cwd: repo });
    await fs.mkdir(path.join(subdir, 'src'), { recursive: true });
    await git('init', '-q');
    await fs.writeFile(path.join(subdir, 'src', 'a.txt'), 'one\n', 'utf8');
    await git('add', '-A');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
    await fs.symlink(subdir, alias, process.platform === 'win32' ? 'junction' : 'dir');

    workdir = alias;
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: alias,
    });
    await fs.writeFile(path.join(subdir, 'src', 'a.txt'), 'ONE\n', 'utf8');
    const { stdout: diff } = await git('diff');

    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: { turnId: 'turn-subdir-symlink', cwd: alias, diff },
    });
    await finalizeTurnChangeSet('session-1', 'turn-subdir-symlink', 'complete');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary).toMatchObject({
      state: 'complete',
      isReversible: true,
      files: [expect.objectContaining({ path: 'src/a.txt', status: 'modified' })],
    });

    await applyTurnChangeSetAction('session-1', summary!.id, 'undo');
    expect(await fs.readFile(path.join(subdir, 'src', 'a.txt'), 'utf8')).toBe('one\n');
  });

  it('refuses to undo an unmarked legacy Codex subdirectory record even when a nested duplicate file matches', async () => {
    const repo = path.join(root, 'legacy-codex-subdir');
    const subdir = path.join(repo, 'app');
    const nestedDuplicate = path.join(subdir, 'app', 'a.txt');
    const realTarget = path.join(subdir, 'a.txt');
    await fs.mkdir(path.dirname(nestedDuplicate), { recursive: true });
    await runGit(['init', '-q'], { cwd: repo });
    await fs.writeFile(realTarget, 'new\n', 'utf8');
    await fs.writeFile(nestedDuplicate, 'new\n', 'utf8');

    workdir = subdir;
    const legacyId = 'legacy-codex-subdir-id';
    const sidecarDir = path.join(mocks.userDataRoot, 'turn-change-sets', 'session-1');
    await fs.mkdir(sidecarDir, { recursive: true });
    const legacyFile = {
      id: `turn:${legacyId}:app/a.txt`,
      path: 'app/a.txt',
      oldPath: null,
      status: 'modified' as const,
      additions: 1,
      deletions: 1,
    };
    const legacyDetail = {
      version: 1,
      reversibleFormat: 'exact-text-v1',
      id: legacyId,
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      providerTurnId: 'turn-legacy-subdir',
      cwd: subdir,
      state: 'complete',
      incompleteReasons: [],
      createdAt: 1,
      completedAt: 2,
      unifiedDiff: [
        'diff --git a/app/a.txt b/app/a.txt',
        '--- a/app/a.txt',
        '+++ b/app/a.txt',
        '@@ -1 +1 @@',
        '-old',
        '+new',
        '',
      ].join('\n'),
      files: [legacyFile],
    };
    const detailRaw = `${JSON.stringify(legacyDetail)}\n`;
    await fs.writeFile(path.join(sidecarDir, `${legacyId}.json`), detailRaw, 'utf8');
    await fs.writeFile(
      path.join(sidecarDir, 'index.json'),
      `${JSON.stringify({
        version: 3,
        entries: [{
          id: legacyId,
          sessionId: 'session-1',
          anchorClientId: 'user-1',
          provider: 'codex',
          providerTurnId: 'turn-legacy-subdir',
          cwd: subdir,
          state: 'complete',
          workspaceState: 'applied',
          isReversible: true,
          incompleteReasons: [],
          createdAt: 1,
          completedAt: 2,
          files: [legacyFile],
          fileCount: 1,
          additions: 1,
          deletions: 1,
        }],
        detailBytes: { [legacyId]: Buffer.byteLength(detailRaw, 'utf8') },
      })}\n`,
      'utf8',
    );

    const [listed] = await listTurnChangeSets('session-1');
    expect(listed).toMatchObject({ id: legacyId, isReversible: false });
    const [detail] = await getTurnChangeSets('session-1', [legacyId]);
    expect(detail).toMatchObject({ id: legacyId, isReversible: false });
    await expect(applyTurnChangeSetAction('session-1', legacyId, 'undo'))
      .rejects.toMatchObject({ kind: 'unsupported' } satisfies Partial<TurnChangeSetActionError>);
    expect(await fs.readFile(nestedDuplicate, 'utf8')).toBe('new\n');
    expect(await fs.readFile(realTarget, 'utf8')).toBe('new\n');
  });

  it('keeps unmarked legacy Claude subdirectory records reversible with cwd-relative paths', async () => {
    const repo = path.join(root, 'legacy-claude-subdir');
    const subdir = path.join(repo, 'app');
    const target = path.join(subdir, 'a.txt');
    await fs.mkdir(subdir, { recursive: true });
    await runGit(['init', '-q'], { cwd: repo });
    await fs.writeFile(target, 'new\n', 'utf8');

    workdir = subdir;
    const legacyId = 'legacy-claude-subdir-id';
    const sidecarDir = path.join(mocks.userDataRoot, 'turn-change-sets', 'session-1');
    await fs.mkdir(sidecarDir, { recursive: true });
    const legacyFile = {
      id: `turn:${legacyId}:a.txt`,
      path: 'a.txt',
      oldPath: null,
      status: 'modified' as const,
      additions: 1,
      deletions: 1,
    };
    const legacyDetail = {
      version: 1,
      reversibleFormat: 'exact-text-v1',
      id: legacyId,
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'claude-code',
      providerTurnId: null,
      cwd: subdir,
      state: 'complete',
      incompleteReasons: [],
      createdAt: 1,
      completedAt: 2,
      unifiedDiff: [
        'diff --git a/a.txt b/a.txt',
        '--- a/a.txt',
        '+++ b/a.txt',
        '@@ -1 +1 @@',
        '-old',
        '+new',
        '',
      ].join('\n'),
      files: [legacyFile],
    };
    const detailRaw = `${JSON.stringify(legacyDetail)}\n`;
    await fs.writeFile(path.join(sidecarDir, `${legacyId}.json`), detailRaw, 'utf8');
    await fs.writeFile(
      path.join(sidecarDir, 'index.json'),
      `${JSON.stringify({
        version: 3,
        entries: [{
          id: legacyId,
          sessionId: 'session-1',
          anchorClientId: 'user-1',
          provider: 'claude-code',
          providerTurnId: null,
          cwd: subdir,
          state: 'complete',
          workspaceState: 'applied',
          isReversible: true,
          incompleteReasons: [],
          createdAt: 1,
          completedAt: 2,
          files: [legacyFile],
          fileCount: 1,
          additions: 1,
          deletions: 1,
        }],
        detailBytes: { [legacyId]: Buffer.byteLength(detailRaw, 'utf8') },
      })}\n`,
      'utf8',
    );

    const [listed] = await listTurnChangeSets('session-1');
    expect(listed).toMatchObject({ id: legacyId, isReversible: true });
    await applyTurnChangeSetAction('session-1', legacyId, 'undo');
    expect(await fs.readFile(target, 'utf8')).toBe('old\n');
  });

  it('preserves sensitive directory filtering when the task cwd itself is inside a sensitive Git subdirectory', async () => {
    const repo = path.join(root, 'repo-sensitive-cwd');
    const secretsDir = path.join(repo, 'secrets');
    const tokenFile = path.join(secretsDir, 'token.txt');
    const git = (...args: string[]) => runGit(args, { cwd: repo });
    await fs.mkdir(secretsDir, { recursive: true });
    await git('init', '-q');
    await fs.writeFile(tokenFile, 'TOKEN=old\n', 'utf8');
    await git('add', '-A');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');

    workdir = secretsDir;
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: secretsDir,
    });
    await fs.writeFile(tokenFile, 'TOKEN=leaked-plaintext\n', 'utf8');
    const { stdout: diff } = await git('diff');
    expect(diff).toContain('diff --git a/secrets/token.txt b/secrets/token.txt');

    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: { turnId: 'turn-sensitive-cwd', cwd: secretsDir, diff },
    });
    await finalizeTurnChangeSet('session-1', 'turn-sensitive-cwd', 'complete');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary).toMatchObject({
      state: 'partial',
      fileCount: 0,
      isReversible: false,
      incompleteReasons: ['sensitive-file'],
    });
    const [detail] = await getTurnChangeSets('session-1', [summary!.id]);
    expect(detail?.diffs).toHaveLength(0);
    const detailRaw = await fs.readFile(
      path.join(mocks.userDataRoot, 'turn-change-sets', 'session-1', `${summary!.id}.json`),
      'utf8',
    );
    expect(detailRaw).not.toContain('leaked-plaintext');
    expect(detailRaw).not.toContain('TOKEN=');
  });

  it('rejects a Codex turn diff snapshot when git root probing fails so later undo cannot touch an unrelated nested file', async () => {
    const repo = path.join(root, 'repo-probe-failed');
    const subdir = path.join(repo, 'app');
    const realTarget = path.join(subdir, 'a.txt');
    const nestedDuplicate = path.join(subdir, 'app', 'a.txt');
    const git = (...args: string[]) => runGit(args, { cwd: repo });
    await fs.mkdir(path.dirname(nestedDuplicate), { recursive: true });
    await git('init', '-q');
    await fs.writeFile(realTarget, 'old\n', 'utf8');
    await fs.writeFile(nestedDuplicate, 'new\n', 'utf8');
    await git('add', '-A');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');

    workdir = subdir;
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: subdir,
    });
    await fs.writeFile(realTarget, 'new\n', 'utf8');
    const { stdout: diff } = await git('diff');
    expect(diff).toContain('diff --git a/app/a.txt b/app/a.txt');

    const probeSpy = vi.spyOn(codexTurnDiffRebaseCore, 'probeCwdRelativeToGitRoot')
      .mockReturnValueOnce({ relative: null, failed: true });
    try {
      noteTurnDiffEvent('session-1', {
        type: 'turn_diff',
        source: 'codex',
        data: { turnId: 'turn-probe-failed', cwd: subdir, diff },
      });
    } finally {
      probeSpy.mockRestore();
    }
    await finalizeTurnChangeSet('session-1', 'turn-probe-failed', 'complete');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary).toMatchObject({
      state: 'partial',
      fileCount: 0,
      isReversible: false,
      incompleteReasons: ['read-failed'],
    });
    await expect(applyTurnChangeSetAction('session-1', summary!.id, 'undo'))
      .rejects.toMatchObject({ kind: 'unsupported' } satisfies Partial<TurnChangeSetActionError>);
    expect(await fs.readFile(nestedDuplicate, 'utf8')).toBe('new\n');
    expect(await fs.readFile(realTarget, 'utf8')).toBe('new\n');

    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-2',
      provider: 'codex',
      cwd: subdir,
    });
    const transientSpy = vi.spyOn(codexTurnDiffRebaseCore, 'probeCwdRelativeToGitRoot')
      .mockReturnValueOnce({ relative: 'app', failed: true });
    try {
      noteTurnDiffEvent('session-1', {
        type: 'turn_diff',
        source: 'codex',
        data: { turnId: 'turn-probe-recovered', cwd: subdir, diff },
      });
    } finally {
      transientSpy.mockRestore();
    }
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: { turnId: 'turn-probe-recovered', cwd: subdir, diff },
    });
    await finalizeTurnChangeSet('session-1', 'turn-probe-recovered', 'complete');

    const summaries = await listTurnChangeSets('session-1');
    const recovered = summaries.find((entry) => entry.providerTurnId === 'turn-probe-recovered');
    expect(recovered).toMatchObject({
      state: 'complete',
      isReversible: true,
      incompleteReasons: [],
      files: [expect.objectContaining({ path: 'a.txt', status: 'modified' })],
    });
    await applyTurnChangeSetAction('session-1', recovered!.id, 'undo');
    expect(await fs.readFile(realTarget, 'utf8')).toBe('old\n');
    expect(await fs.readFile(nestedDuplicate, 'utf8')).toBe('new\n');
  });

  it('lists newly persisted Git subdirectory Codex records without reading detail files or parsing v3 diffs', async () => {
    const repo = path.join(root, 'repo-subdir-cold-list');
    const subdir = path.join(repo, 'packages', 'app');
    const target = path.join(subdir, 'src', 'a.txt');
    const git = (...args: string[]) => runGit(args, { cwd: repo });
    await fs.mkdir(path.dirname(target), { recursive: true });
    await git('init', '-q');
    await fs.writeFile(target, 'one\n', 'utf8');
    await git('add', '-A');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');

    workdir = subdir;
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: subdir,
    });
    await fs.writeFile(target, 'ONE\n', 'utf8');
    const { stdout: diff } = await git('diff');
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: { turnId: 'turn-cold-list', cwd: subdir, diff },
    });
    await finalizeTurnChangeSet('session-1', 'turn-cold-list', 'complete');

    const sidecarDir = path.join(mocks.userDataRoot, 'turn-change-sets', 'session-1');
    const indexPath = path.join(sidecarDir, 'index.json');
    const readFileSpy = vi.spyOn(fs, 'readFile');
    const parseDiffSpy = vi.spyOn(diffParser, 'parseGitDiffs');
    try {
      const summaries = await listTurnChangeSets('session-1');
      expect(summaries).toHaveLength(1);
      expect(summaries[0]).toMatchObject({
        provider: 'codex',
        isReversible: true,
        files: [expect.objectContaining({ path: 'src/a.txt' })],
      });
      expect(readFileSpy.mock.calls.map(([file]) => file)).toEqual([indexPath]);
      expect(parseDiffSpy).not.toHaveBeenCalled();
    } finally {
      readFileSpy.mockRestore();
      parseDiffSpy.mockRestore();
    }
  });

  it('refuses undo when the workspace parent path contains the GIT_CEILING_DIRECTORIES delimiter', async () => {
    const repo = path.join(root, `repo${path.delimiter}x`);
    const subdir = path.join(repo, 'app');
    const unrelatedTarget = path.join(subdir, 'a.txt');
    const nestedTarget = path.join(subdir, 'app', 'a.txt');
    const git = (...args: string[]) => runGit(args, { cwd: repo });
    await fs.mkdir(path.dirname(nestedTarget), { recursive: true });
    await git('init', '-q');
    await fs.writeFile(unrelatedTarget, 'new\n', 'utf8');
    await fs.writeFile(nestedTarget, 'old\n', 'utf8');
    await git('add', '-A');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');

    workdir = subdir;
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: subdir,
    });
    await fs.writeFile(nestedTarget, 'new\n', 'utf8');
    const { stdout: diff } = await git('diff');
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: { turnId: 'turn-delimiter-parent', cwd: subdir, diff },
    });
    await finalizeTurnChangeSet('session-1', 'turn-delimiter-parent', 'complete');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary).toMatchObject({
      provider: 'codex',
      state: 'complete',
      files: [expect.objectContaining({ path: 'app/a.txt' })],
    });
    await expect(applyTurnChangeSetAction('session-1', summary!.id, 'undo')).rejects.toMatchObject({
      name: 'TurnChangeSetActionError',
      kind: 'unsupported',
      message: 'Cannot safely isolate Git repository discovery for this workspace path.',
    });
    expect(await fs.readFile(unrelatedTarget, 'utf8')).toBe('new\n');
    expect(await fs.readFile(nestedTarget, 'utf8')).toBe('new\n');
    expect(summary?.isReversible).toBe(false);

    const indexPath = path.join(mocks.userDataRoot, 'turn-change-sets', 'session-1', 'index.json');
    const rawIndex = JSON.parse(await fs.readFile(indexPath, 'utf8')) as {
      entries: Array<Record<string, unknown>>;
    };
    rawIndex.entries[0] = { ...rawIndex.entries[0], isReversible: true };
    await fs.writeFile(indexPath, `${JSON.stringify(rawIndex)}\n`, 'utf8');

    const [reloaded] = await listTurnChangeSets('session-1');
    expect(reloaded?.isReversible).toBe(false);
    await expect(applyTurnChangeSetAction('session-1', summary!.id, 'undo')).rejects.toMatchObject({
      name: 'TurnChangeSetActionError',
      kind: 'unsupported',
      message: 'Cannot safely isolate Git repository discovery for this workspace path.',
    });
    expect(await fs.readFile(unrelatedTarget, 'utf8')).toBe('new\n');
    expect(await fs.readFile(nestedTarget, 'utf8')).toBe('new\n');
  });

  it('refuses git apply before spawning git when ceiling resolution fails during undo', async () => {
    const repo = path.join(root, 'repo-ceiling-fail-at-apply');
    const subdir = path.join(repo, 'app');
    const unrelatedTarget = path.join(subdir, 'a.txt');
    const nestedTarget = path.join(subdir, 'app', 'a.txt');
    const git = (...args: string[]) => runGit(args, { cwd: repo });
    await fs.mkdir(path.dirname(nestedTarget), { recursive: true });
    await git('init', '-q');
    await fs.writeFile(unrelatedTarget, 'new\n', 'utf8');
    await fs.writeFile(nestedTarget, 'old\n', 'utf8');
    await git('add', '-A');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');

    workdir = subdir;
    await beginTurnChangeSet({
      sessionId: 'session-1',
      anchorClientId: 'user-1',
      provider: 'codex',
      cwd: subdir,
    });
    await fs.writeFile(nestedTarget, 'new\n', 'utf8');
    const { stdout: diff } = await git('diff');
    noteTurnDiffEvent('session-1', {
      type: 'turn_diff',
      source: 'codex',
      data: { turnId: 'turn-ceiling-apply-fail', cwd: subdir, diff },
    });
    await finalizeTurnChangeSet('session-1', 'turn-ceiling-apply-fail', 'complete');

    const [summary] = await listTurnChangeSets('session-1');
    expect(summary?.isReversible).toBe(true);

    const realResolve = codexTurnDiffRebaseCore.resolveGitApplyCeilingDirectories;
    let calls = 0;
    const ceilingSpy = vi.spyOn(codexTurnDiffRebaseCore, 'resolveGitApplyCeilingDirectories')
      .mockImplementation((targetCwd, fsOps) => {
        calls += 1;
        if (calls >= 3) {
          return { ok: false, reason: 'realpath-failed' };
        }
        return realResolve(targetCwd, fsOps);
      });
    try {
      await expect(applyTurnChangeSetAction('session-1', summary!.id, 'undo')).rejects.toMatchObject({
        name: 'TurnChangeSetActionError',
        kind: 'unsupported',
        message: 'Cannot safely isolate Git repository discovery for this workspace path.',
      });
    } finally {
      ceilingSpy.mockRestore();
    }

    expect(calls).toBe(3);
    expect(await fs.readFile(unrelatedTarget, 'utf8')).toBe('new\n');
    expect(await fs.readFile(nestedTarget, 'utf8')).toBe('new\n');
  });

  it.each(['EIO', 'EBUSY'] as const)(
    'preserves history and rolls back new detail when index read fails with %s during save',
    async (errorCode) => {
      mocks.query.mockImplementation(async (sql: string, params?: readonly unknown[]) => {
        if (sql.includes('working_dir AS workingDir')) {
          return [{ workingDir: workdir, remoteHostId: null }];
        }
        if (sql.includes('SELECT id FROM sessions')) {
          return [{ id: String(params?.[0] ?? 'session-1') }];
        }
        if (sql.includes('client_id IN')) {
          return [{ clientId: 'user-1' }, { clientId: 'user-2' }, { clientId: 'user-3' }];
        }
        return [];
      });

      const target = path.join(workdir, 'a.ts');
      await fs.writeFile(target, 'new\n', 'utf8');
      const diff1 = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1 +1 @@', '-old', '+new', ''].join('\n');
      const diff2 = ['diff --git a/b.ts b/b.ts', '--- a/b.ts', '+++ b/b.ts', '@@ -1 +1 @@', '-b1', '+b2', ''].join('\n');
      const diff3 = ['diff --git a/c.ts b/c.ts', '--- a/c.ts', '+++ b/c.ts', '@@ -1 +1 @@', '-c1', '+c2', ''].join('\n');

      await beginTurnChangeSet({ sessionId: 'session-1', anchorClientId: 'user-1', provider: 'codex', cwd: workdir });
      noteTurnDiffEvent('session-1', { type: 'turn_diff', source: 'codex', data: { turnId: 'turn-1', cwd: workdir, diff: diff1 } });
      await finalizeTurnChangeSet('session-1', 'turn-1', 'complete');

      await beginTurnChangeSet({ sessionId: 'session-1', anchorClientId: 'user-2', provider: 'codex', cwd: workdir });
      noteTurnDiffEvent('session-1', { type: 'turn_diff', source: 'codex', data: { turnId: 'turn-2', cwd: workdir, diff: diff2 } });
      await finalizeTurnChangeSet('session-1', 'turn-2', 'complete');

      const [t1, t2] = await listTurnChangeSets('session-1');
      await applyTurnChangeSetAction('session-1', t1!.id, 'undo');

      const dir = path.join(mocks.userDataRoot, 'turn-change-sets', 'session-1');
      const indexPath = path.join(dir, 'index.json');
      const actionStatePath = path.join(dir, 'action-state.json');
      const t1Path = path.join(dir, `${t1!.id}.json`);
      const t2Path = path.join(dir, `${t2!.id}.json`);

      const indexBefore = await fs.readFile(indexPath, 'utf8');
      const actionBefore = await fs.readFile(actionStatePath, 'utf8');
      const t1Before = await fs.readFile(t1Path, 'utf8');
      const t2Before = await fs.readFile(t2Path, 'utf8');
      const filesBefore = (await fs.readdir(dir)).sort();

      mocks.send.mockClear();
      const realReadFile = fs.readFile.bind(fs);
      let injected = false;
      const readSpy = vi.spyOn(fs, 'readFile').mockImplementation(((where: unknown, ...rest: unknown[]) => {
        if (where === indexPath && !injected) {
          injected = true;
          return Promise.reject(Object.assign(new Error(`injected ${errorCode}`), { code: errorCode }));
        }
        return (realReadFile as (...args: unknown[]) => Promise<unknown>)(where, ...rest);
      }) as typeof fs.readFile);

      try {
        await beginTurnChangeSet({ sessionId: 'session-1', anchorClientId: 'user-3', provider: 'codex', cwd: workdir });
        noteTurnDiffEvent('session-1', { type: 'turn_diff', source: 'codex', data: { turnId: 'turn-3', cwd: workdir, diff: diff3 } });
        await finalizeTurnChangeSet('session-1', 'turn-3', 'complete');
      } finally {
        readSpy.mockRestore();
      }

      expect(injected).toBe(true);
      expect(mocks.send).not.toHaveBeenCalled();
      expect(await fs.readFile(indexPath, 'utf8')).toBe(indexBefore);
      expect(await fs.readFile(actionStatePath, 'utf8')).toBe(actionBefore);
      expect(await fs.readFile(t1Path, 'utf8')).toBe(t1Before);
      expect(await fs.readFile(t2Path, 'utf8')).toBe(t2Before);
      expect((await fs.readdir(dir)).sort()).toEqual(filesBefore);

      await beginTurnChangeSet({ sessionId: 'session-1', anchorClientId: 'user-3', provider: 'codex', cwd: workdir });
      noteTurnDiffEvent('session-1', { type: 'turn_diff', source: 'codex', data: { turnId: 'turn-3-retry', cwd: workdir, diff: diff3 } });
      await finalizeTurnChangeSet('session-1', 'turn-3-retry', 'complete');

      const after = await listTurnChangeSets('session-1');
      expect(after.map((entry) => entry.providerTurnId)).toEqual(['turn-1', 'turn-2', 'turn-3-retry']);
      expect(after[0]?.workspaceState).toBe('undone');
      expect(mocks.send).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    '{',
    '{"version":99,"entries":[]}',
    '{"version":3,"entries":"bad"}',
    '{"version":3,"entries":[{"id":"bad"}]}',
  ])('refuses to overwrite corrupt index (%s) on save while keeping ENOENT bootstrap working', async (corruptIndex) => {
    const target = path.join(workdir, 'a.ts');
    await fs.writeFile(target, 'new\n', 'utf8');
    const diff1 = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1 +1 @@', '-old', '+new', ''].join('\n');
    const diff2 = ['diff --git a/b.ts b/b.ts', '--- a/b.ts', '+++ b/b.ts', '@@ -1 +1 @@', '-b1', '+b2', ''].join('\n');

    await beginTurnChangeSet({ sessionId: 'session-1', anchorClientId: 'user-1', provider: 'codex', cwd: workdir });
    noteTurnDiffEvent('session-1', { type: 'turn_diff', source: 'codex', data: { turnId: 'turn-1', cwd: workdir, diff: diff1 } });
    await finalizeTurnChangeSet('session-1', 'turn-1', 'complete');

    const [t1] = await listTurnChangeSets('session-1');
    await applyTurnChangeSetAction('session-1', t1!.id, 'undo');

    const dir = path.join(mocks.userDataRoot, 'turn-change-sets', 'session-1');
    const indexPath = path.join(dir, 'index.json');
    const actionStatePath = path.join(dir, 'action-state.json');
    const t1Path = path.join(dir, `${t1!.id}.json`);
    const t1Before = await fs.readFile(t1Path, 'utf8');
    const actionBefore = await fs.readFile(actionStatePath, 'utf8');
    await fs.writeFile(indexPath, corruptIndex, 'utf8');
    const filesBefore = (await fs.readdir(dir)).sort();

    expect(await listTurnChangeSets('session-1')).toEqual([]);
    expect(await fs.readFile(indexPath, 'utf8')).toBe(corruptIndex);
    expect(await fs.readFile(t1Path, 'utf8')).toBe(t1Before);
    expect(await fs.readFile(actionStatePath, 'utf8')).toBe(actionBefore);

    mocks.send.mockClear();
    await beginTurnChangeSet({ sessionId: 'session-1', anchorClientId: 'user-2', provider: 'codex', cwd: workdir });
    noteTurnDiffEvent('session-1', { type: 'turn_diff', source: 'codex', data: { turnId: 'turn-2', cwd: workdir, diff: diff2 } });
    await finalizeTurnChangeSet('session-1', 'turn-2', 'complete');

    expect(mocks.send).not.toHaveBeenCalled();
    expect(await fs.readFile(indexPath, 'utf8')).toBe(corruptIndex);
    expect(await fs.readFile(t1Path, 'utf8')).toBe(t1Before);
    expect(await fs.readFile(actionStatePath, 'utf8')).toBe(actionBefore);
    expect((await fs.readdir(dir)).sort()).toEqual(filesBefore);

    expect(await listTurnChangeSets('session-2')).toEqual([]);
    await beginTurnChangeSet({ sessionId: 'session-2', anchorClientId: 'user-1', provider: 'codex', cwd: workdir });
    noteTurnDiffEvent('session-2', { type: 'turn_diff', source: 'codex', data: { turnId: 'turn-fresh', cwd: workdir, diff: diff1 } });
    await finalizeTurnChangeSet('session-2', 'turn-fresh', 'complete');

    const freshIndex = JSON.parse(
      await fs.readFile(path.join(mocks.userDataRoot, 'turn-change-sets', 'session-2', 'index.json'), 'utf8'),
    ) as { version: number; entries: Array<{ providerTurnId: string | null }> };
    expect(freshIndex.version).toBe(3);
    expect(freshIndex.entries.map((entry) => entry.providerTurnId)).toEqual(['turn-fresh']);
  });

  it('keeps successor directory files untouched when directory replacement coincides with index read failure', async () => {
    const target = path.join(workdir, 'a.ts');
    await fs.writeFile(target, 'new\n', 'utf8');
    const diff = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1 +1 @@', '-old', '+new', ''].join('\n');
    await beginTurnChangeSet({ sessionId: 'session-1', anchorClientId: 'user-1', provider: 'codex', cwd: workdir });
    noteTurnDiffEvent('session-1', { type: 'turn_diff', source: 'codex', data: { turnId: 'turn-old', cwd: workdir, diff } });
    await finalizeTurnChangeSet('session-1', 'turn-old', 'complete');

    const [oldEntry] = await listTurnChangeSets('session-1');
    const dir = path.join(mocks.userDataRoot, 'turn-change-sets', 'session-1');
    const indexPath = path.join(dir, 'index.json');
    const successorIndex = (await fs.readFile(indexPath, 'utf8')).replaceAll(oldEntry!.id, 'successor-detail');
    const successorDetail = (await fs.readFile(path.join(dir, `${oldEntry!.id}.json`), 'utf8'))
      .replaceAll(oldEntry!.id, 'successor-detail');
    const successorIntent = '{"completed":false}';

    const realReadFile = fs.readFile.bind(fs);
    const swapSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (where: unknown, ...rest: unknown[]) => {
      if (where === indexPath) {
        swapSpy.mockRestore();
        await fs.rename(dir, `${dir}-retired-eio`);
        await fs.mkdir(dir);
        await fs.writeFile(path.join(dir, 'index.json'), successorIndex, 'utf8');
        await fs.writeFile(path.join(dir, 'successor-detail.json'), successorDetail, 'utf8');
        await fs.writeFile(path.join(dir, 'successor-detail.json.intent'), successorIntent, 'utf8');
        throw Object.assign(new Error('injected EIO after swap'), { code: 'EIO' });
      }
      return (realReadFile as (...args: unknown[]) => Promise<unknown>)(where, ...rest);
    }) as typeof fs.readFile);

    try {
      await beginTurnChangeSet({ sessionId: 'session-1', anchorClientId: 'user-2', provider: 'codex', cwd: workdir });
      noteTurnDiffEvent('session-1', { type: 'turn_diff', source: 'codex', data: { turnId: 'turn-racing', cwd: workdir, diff } });
      await finalizeTurnChangeSet('session-1', 'turn-racing', 'complete');
      await waitForTurnChangeSetPersistence();
    } finally {
      swapSpy.mockRestore();
    }

    expect(await fs.readFile(path.join(dir, 'index.json'), 'utf8')).toBe(successorIndex);
    expect(await fs.readFile(path.join(dir, 'successor-detail.json'), 'utf8')).toBe(successorDetail);
    expect(await fs.readFile(path.join(dir, 'successor-detail.json.intent'), 'utf8')).toBe(successorIntent);
    expect((await listTurnChangeSets('session-1')).map((entry) => entry.id)).toEqual(['successor-detail']);
  });
});
