import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { createHookBindingStore } from '../bindings.js';
import { inboxLocationAllowed, isBoundInboxSession, registerInboxHookBinding, registerPersistedInboxBinding } from '../inboxBinding.js';
import { createPersistedInboxBinding } from '../persistedInboxBinding.js';
import { isHookGitProject } from '../projectAccess.js';

describe('persisted official inbox bindings', () => {
  it.each(['slack-hook.json', 'official-hook-settings.json'])('checks the current account before activation and after shutdown in %s', async settingsFile => {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'inbox-bindings-'));
    const project = path.join(root, 'repo');
    const fingerprint = 'current-user';
    const log = { warn: vi.fn() };
    const bindings = createHookBindingStore({ filePath: path.join(root, 'hook-bindings.json'), log });
    const save = (options: { enabled: boolean; companionBotId?: string }, workspaces = { repo: project }) => {
      fs.writeFileSync(path.join(root, settingsFile), JSON.stringify({
        version: 2, workspaces,
        accounts: { [fingerprint]: { feishu: options, slack: { enabled: true } } },
      }));
    };
    const owner = { root, fingerprint, settingsFile };
    let current: typeof owner | null = owner;
    const release = registerPersistedInboxBinding(createPersistedInboxBinding(
      () => current, () => [path.join(root, 'dialogue')], log,
    ));
    const row = { id: 'task', status: 'active', source: 'feishu', workingDir: project };
    const connection = 'slack:' + fingerprint + ':feishu';
    try {
      save({ enabled: true });
      bindings.set(connection, 'topic', row.id);
      bindings.set('slack:' + fingerprint + ':slack', 'thread', 'slack-id');
      bindings.set('slack:somebody-else:feishu', 'foreign', 'another-task');
      expect(isBoundInboxSession(row)).toBe(true);
      expect(isBoundInboxSession({ ...row, id: 'slack-id', source: 'desktop', imChannel: 'slack' })).toBe(true);
      expect(isBoundInboxSession({ ...row, id: 'another-task' })).toBe(false);
      expect(isBoundInboxSession({ ...row, workingDir: path.join(root, 'outside') })).toBe(false);
      const stop = registerInboxHookBinding(() => false);
      try { expect(isBoundInboxSession(row)).toBe(true); } finally { stop(); }
      expect(isBoundInboxSession(row)).toBe(true);
      current = null;
      expect(isBoundInboxSession(row)).toBe(false);
      current = { ...owner, fingerprint: 'other-account' };
      expect(isBoundInboxSession(row)).toBe(false);
      current = owner;
      expect(isBoundInboxSession(row)).toBe(true);
      save({ enabled: false });
      await Promise.resolve();
      expect(isBoundInboxSession(row)).toBe(false);
      save({ enabled: true, companionBotId: 'bot' });
      await Promise.resolve();
      expect(isBoundInboxSession(row)).toBe(false);
      save({ enabled: true }, { repo: path.join(root, 'other') });
      await Promise.resolve();
      expect(isBoundInboxSession(row)).toBe(false);
      save({ enabled: true });
      await Promise.resolve();
      expect(isBoundInboxSession(row)).toBe(true);
      bindings.remove(connection, 'topic');
      expect(isBoundInboxSession(row)).toBe(false);
      expect(log.warn).not.toHaveBeenCalled();
    } finally {
      release();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('project discovery', () => {
  it.each(['EPERM', 'EACCES', 'EIO'])('uses isolation on %s while probing an ancestor', async code => {
    const lstat = vi.spyOn(fsPromises, 'lstat')
      .mockRejectedValueOnce(Object.assign(new Error(), { code: 'ENOENT' }))
      .mockRejectedValueOnce(Object.assign(new Error(), { code }));
    try {
      await expect(isHookGitProject(path.resolve('workspace', 'repo'))).resolves.toBe(true);
      expect(lstat).toHaveBeenCalledTimes(2);
    } finally { lstat.mockRestore(); }
  });
});

describe('exact inbox workspace roots', () => {
  it('allows only the configured project root and never a dialogue directory', () => {
    const root = path.resolve('/workspace');
    const nested = path.join(root, 'nested-repo');
    const dialogue = path.resolve('/dialogue');
    expect(inboxLocationAllowed({ workingDir: root, requireExactWorkspaceRoot: true }, [root], [dialogue])).toBe(true);
    expect(inboxLocationAllowed({ workingDir: nested, requireExactWorkspaceRoot: true }, [root], [dialogue])).toBe(false);
    expect(inboxLocationAllowed({ workingDir: nested }, [root], [dialogue])).toBe(true);
    expect(inboxLocationAllowed({ workingDir: nested }, [root], [dialogue], [nested])).toBe(false);
    expect(inboxLocationAllowed({ workingDir: dialogue, requireExactWorkspaceRoot: true }, [dialogue], [dialogue])).toBe(false);
    expect(inboxLocationAllowed({ workingDir: nested }, [root], [dialogue])).toBe(true);
  });
});
