// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  beginPendingCreatedTaskWorkspace,
  endPendingCreatedTaskWorkspace,
  getLastCreatedTaskWorkspace,
  getLastDeviceTaskWorkspace,
  rememberCreatedTaskWorkspace,
  rememberDeviceTaskWorkspace,
  resetPendingCreatedTaskWorkspacesForTests,
  resolveDeviceSwitchWorkspace,
} from '@/state/lastCreatedTaskWorkspace';
import {
  discardDraft,
  getDraft as getComposerDraft,
  registerDraftFlush,
  saveDraft as saveComposerDraft,
  setComposerDraftOwner,
} from '@/lib/composerDraftStore';
import { createComposerDraftSaveScheduler } from '@/lib/composerDraftSaveScheduler';
import type { AttachedFile } from '@/lib/fileTypes';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import { getDefaultNewTaskWorkingDir, setDefaultNewTaskWorkingDir } from '@/state/defaultNewTaskWorkingDir';
import { getDraft, patchDraft, setNewMakerDraftOwner } from '@/state/newMakerDraft';
import {
  clearHiddenLocalProjectWorkspace,
  resolveVisibleLocalDefaultWorkingDir,
} from '@/state/removedProjectWorkspace';

describe('pending optimistic created task workspace memory', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPendingCreatedTaskWorkspacesForTests();
  });

  afterEach(() => {
    localStorage.clear();
    resetPendingCreatedTaskWorkspacesForTests();
  });

  it('recalls an in-flight optimistic workspace immediately and rolls back to persisted state if creation fails', () => {
    rememberCreatedTaskWorkspace('owner-a', {
      deviceId: null,
      deviceName: null,
      remoteHostId: null,
      workingDir: '/local/old-repo',
    });

    const token = beginPendingCreatedTaskWorkspace('owner-a', {
      deviceId: 'studio-mac',
      deviceName: 'Studio Mac',
      remoteHostId: null,
      workingDir: '/remote/new-repo',
    });

    expect(getLastCreatedTaskWorkspace('owner-a')).toEqual({
      deviceId: 'studio-mac',
      deviceName: 'Studio Mac',
      remoteHostId: null,
      workingDir: '/remote/new-repo',
    });
    expect(getLastDeviceTaskWorkspace('owner-a', 'studio-mac')).toEqual({
      remoteHostId: null,
      workingDir: '/remote/new-repo',
    });
    expect(getLastCreatedTaskWorkspace('owner-b')).toBeNull();

    endPendingCreatedTaskWorkspace(token);
    expect(getLastCreatedTaskWorkspace('owner-a')).toEqual({
      deviceId: null,
      deviceName: null,
      remoteHostId: null,
      workingDir: '/local/old-repo',
    });
    expect(getLastDeviceTaskWorkspace('owner-a', 'studio-mac')).toBeNull();
  });

  it('keeps the latest concurrent pending workspace active when an older one finishes first', () => {
    const first = beginPendingCreatedTaskWorkspace('owner-a', {
      deviceId: null,
      deviceName: null,
      remoteHostId: null,
      workingDir: '/local/first',
    });
    const second = beginPendingCreatedTaskWorkspace('owner-a', {
      deviceId: null,
      deviceName: null,
      remoteHostId: null,
      workingDir: '/local/second',
    });

    expect(getLastCreatedTaskWorkspace('owner-a')?.workingDir).toBe('/local/second');
    endPendingCreatedTaskWorkspace(first);
    expect(getLastCreatedTaskWorkspace('owner-a')?.workingDir).toBe('/local/second');
    endPendingCreatedTaskWorkspace(second);
    expect(getLastCreatedTaskWorkspace('owner-a')).toBeNull();
  });
});

describe('removed local project workspace', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPendingCreatedTaskWorkspacesForTests();
    setNewMakerDraftOwner('owner-a');
    setComposerDraftOwner('owner-a');
  });

  afterEach(() => {
    discardDraft(NEW_MAKER_DRAFT_KEY);
    setComposerDraftOwner(null);
    setNewMakerDraftOwner(null);
    localStorage.clear();
    resetPendingCreatedTaskWorkspacesForTests();
  });

  it('clears the matching Windows project from the draft and both memories', () => {
    const removed = 'D:/Work/Cindy';
    const workspace = { deviceId: null, deviceName: null, remoteHostId: null, workingDir: removed };
    rememberCreatedTaskWorkspace('owner-a', workspace);
    rememberDeviceTaskWorkspace('owner-a', 'computer-b', { remoteHostId: null, workingDir: removed });
    rememberCreatedTaskWorkspace('owner-b', workspace);
    patchDraft({ workingDir: removed, explicitNoProject: false });
    const pending = beginPendingCreatedTaskWorkspace('owner-a', workspace);

    clearHiddenLocalProjectWorkspace('owner-a', ['local:d:/WORK/CINDY/'], 'win32');

    expect(getDraft()).toMatchObject({ workingDir: null, explicitNoProject: true });
    expect(getLastCreatedTaskWorkspace('owner-a')).toMatchObject({ workingDir: null });
    endPendingCreatedTaskWorkspace(pending);
    expect(getLastCreatedTaskWorkspace('owner-a')).toMatchObject({ workingDir: null });
    expect(getLastDeviceTaskWorkspace('owner-a', null)).toEqual({ remoteHostId: null, workingDir: null });
    expect(getLastDeviceTaskWorkspace('owner-a', 'computer-b')?.workingDir).toBe(removed);
    expect(getLastDeviceTaskWorkspace('owner-b', null)?.workingDir).toBe(removed);
  });

  it('preserves a newer project on the same computer when clearing the older last-created project', () => {
    rememberCreatedTaskWorkspace('owner-a', {
      deviceId: null, deviceName: null, remoteHostId: null, workingDir: '/work/removed',
    });
    rememberDeviceTaskWorkspace('owner-a', null, { remoteHostId: null, workingDir: '/work/kept' });
    patchDraft({ workingDir: '/work/kept', explicitNoProject: false });

    clearHiddenLocalProjectWorkspace('owner-a', ['local:/work/removed'], 'darwin');

    expect(getLastCreatedTaskWorkspace('owner-a')?.workingDir).toBeNull();
    expect(getLastDeviceTaskWorkspace('owner-a', null)?.workingDir).toBe('/work/kept');
    expect(getDraft()).toMatchObject({ workingDir: '/work/kept', explicitNoProject: false });
  });

  it('opens Dialogue when switching back to a local computer with a removed default project', () => {
    const removed = 'D:/Work/Cindy';
    setDefaultNewTaskWorkingDir('owner-a', removed);
    patchDraft({ deviceLinkDeviceId: 'computer-b', workingDir: '/remote/project' });
    clearHiddenLocalProjectWorkspace('owner-a', ['local:d:/work/CINDY'], 'win32');

    const visibleDefault = resolveVisibleLocalDefaultWorkingDir('owner-a', ['local:d:/work/CINDY'], 'win32');
    expect(resolveDeviceSwitchWorkspace('owner-a', null, visibleDefault)).toEqual({
      workingDir: null, remoteHostId: null, explicitNoProject: true,
    });
    expect(getDraft()).toMatchObject({ deviceLinkDeviceId: 'computer-b', workingDir: '/remote/project' });
    expect(getDefaultNewTaskWorkingDir('owner-a')).toBe(removed);
    const restoredDefault = resolveVisibleLocalDefaultWorkingDir('owner-a', ['local:D:/work/other'], 'win32');
    expect(resolveDeviceSwitchWorkspace('owner-a', null, restoredDefault)).toEqual({
      workingDir: removed, remoteHostId: null, explicitNoProject: false,
    });
  });

  it('flushes pending text before dropping project-relative chips and keeps attachments', () => {
    const path = '/projects/removed';
    const attachment: AttachedFile = {
      id: 'note', name: 'note.txt', path: '/tmp/note.txt', size: 5,
      ext: '.txt', category: 'text', mimeType: 'text/plain',
    };
    const ordinaryText = { type: 'text', text: 'Keep this text' };
    const companion = { type: 'mentionChip', attrs: { kind: 'bot', id: 'buddy' } };
    const chips = ['file', 'dir', 'agent'].map(kind => ({
      type: 'mentionChip', attrs: { kind, id: 'src/example' },
    }));
    patchDraft({ workingDir: path, explicitNoProject: false });
    saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
      text: { type: 'doc', content: [{ type: 'paragraph', content: [...chips, companion] }] },
      attachments: [attachment],
    });

    const scheduler = createComposerDraftSaveScheduler();
    const unregisterFlush = registerDraftFlush(NEW_MAKER_DRAFT_KEY, scheduler.flush);
    scheduler.schedule(() => saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
      text: { type: 'doc', content: [{ type: 'paragraph', content: [ordinaryText, ...chips, companion] }] },
      attachments: [attachment],
    }, { silent: true }));

    try {
      clearHiddenLocalProjectWorkspace('owner-a', [`local:${path}`], 'darwin');

      expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)).toMatchObject({
        text: { type: 'doc', content: [{ type: 'paragraph', content: [ordinaryText, companion] }] },
        attachments: [attachment],
      });
    } finally {
      unregisterFlush();
      scheduler.cancel();
    }
  });

  it('preserves an SSH project with the same path as the hidden local project', () => {
    const workspace = { deviceId: null, deviceName: null, remoteHostId: 'ssh-host', workingDir: '/work/project' };
    rememberCreatedTaskWorkspace('owner-a', workspace);
    patchDraft({ ...workspace, explicitNoProject: false });

    clearHiddenLocalProjectWorkspace('owner-a', ['local:/work/project'], 'darwin');

    expect(getLastCreatedTaskWorkspace('owner-a')).toEqual(workspace);
    expect(getLastDeviceTaskWorkspace('owner-a', null)).toEqual({ remoteHostId: 'ssh-host', workingDir: '/work/project' });
    expect(getDraft()).toMatchObject({ remoteHostId: 'ssh-host', workingDir: '/work/project' });
  });
});
