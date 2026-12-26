import { afterEach, describe, expect, it } from 'vitest';

import {
  DRAFT_RIGHT_SIDEBAR_TOGGLE_DRAG_STYLE,
  composerDraftKeyForRightSidebarSession,
  makeProjectDraftRightSidebarSessionId,
  resolveNewMakerDraftRightSidebar,
  setDraftRightSidebarComposerKey,
} from '@/features/cc-agent/newMakerDraftRightSidebar';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';

const projectBucketId = makeProjectDraftRightSidebarSessionId('/srv/app');
const keyWithoutNewTaskPage = composerDraftKeyForRightSidebarSession(projectBucketId);

afterEach(() => setDraftRightSidebarComposerKey(null));

describe('New Maker draft right sidebar', () => {
  it('enables the right sidebar for local project-backed drafts', () => {
    const state = resolveNewMakerDraftRightSidebar({
      workingDir: '  C:\\Work\\XDMaker  ',
      remoteHostId: null,
      deviceLinkDeviceId: null,
    });

    expect(state).toEqual({
      available: true,
      sessionId: makeProjectDraftRightSidebarSessionId('C:\\Work\\XDMaker'),
      workdir: 'C:\\Work\\XDMaker',
      remoteHostId: null,
      deviceLinkDeviceId: null,
    });
  });

  it('uses a per-project memory bucket instead of reusing one draft session id', () => {
    expect(makeProjectDraftRightSidebarSessionId('/repo/a')).not.toBe(
      makeProjectDraftRightSidebarSessionId('/repo/b'),
    );
  });

  it('does not expose the full sidebar for dialogue or remote drafts', () => {
    expect(
      resolveNewMakerDraftRightSidebar({
        workingDir: null,
        remoteHostId: null,
        deviceLinkDeviceId: null,
      }),
    ).toMatchObject({ available: false, sessionId: null, workdir: null });

    expect(
      resolveNewMakerDraftRightSidebar({
        workingDir: '   ',
        remoteHostId: null,
        deviceLinkDeviceId: null,
      }),
    ).toMatchObject({ available: false, sessionId: null, workdir: null });

    expect(
      resolveNewMakerDraftRightSidebar({
        workingDir: '/srv/app',
        remoteHostId: 'ssh-host',
        deviceLinkDeviceId: null,
      }),
    ).toMatchObject({ available: false, sessionId: null, workdir: null });

    expect(
      resolveNewMakerDraftRightSidebar({
        workingDir: '/remote/app',
        remoteHostId: null,
        deviceLinkDeviceId: 'device-id',
      }),
    ).toMatchObject({ available: false, sessionId: null, workdir: null });
  });

  it('keeps the Windows toggle outside the Electron drag region', () => {
    expect(DRAFT_RIGHT_SIDEBAR_TOGGLE_DRAG_STYLE).toMatchObject({
      WebkitAppRegion: 'no-drag',
    });
  });

  it('maps the project-draft bucket to NEW_MAKER_DRAFT_KEY and passes real sessions through', () => {
    setDraftRightSidebarComposerKey(NEW_MAKER_DRAFT_KEY);
    expect(
      composerDraftKeyForRightSidebarSession(
        makeProjectDraftRightSidebarSessionId('/srv/app'),
      ),
    ).toBe(NEW_MAKER_DRAFT_KEY);
    expect(composerDraftKeyForRightSidebarSession('session-uuid-1')).toBe('session-uuid-1');
  });

  it('follows the composer draft on the new-task page without changing the bucket id', () => {
    const recoveredKey = 'remote-create-draft-f34d8b9e-74d4-46fc-8ee0-cade6cc07135';
    setDraftRightSidebarComposerKey(recoveredKey);
    expect(composerDraftKeyForRightSidebarSession(projectBucketId)).toBe(recoveredKey);
    expect(composerDraftKeyForRightSidebarSession('session-uuid-1')).toBe('session-uuid-1');
    expect(makeProjectDraftRightSidebarSessionId('/srv/app')).toBe(projectBucketId);
    setDraftRightSidebarComposerKey(NEW_MAKER_DRAFT_KEY);
    expect(composerDraftKeyForRightSidebarSession(projectBucketId)).toBe(NEW_MAKER_DRAFT_KEY);
  });

  it('keeps the bucket id in a window without the new-task page', () => {
    expect(keyWithoutNewTaskPage).toBe(projectBucketId);
  });
});
