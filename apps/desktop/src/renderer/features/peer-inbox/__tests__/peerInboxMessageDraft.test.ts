// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  clearDraft,
  getDraft,
  hasComposerVoiceDictation,
  markComposerVoiceDictation,
  plainTextToTiptapDoc,
  saveDraft,
} from '@/lib/composerDraftStore';
import { composerDocumentToPlainText } from '@/lib/composerListDocument';
import type { AttachedFile } from '@/lib/fileTypes';
import { NEW_MAKER_DRAFT_KEY, remoteNewMakerDraftKey } from '@/features/cc-agent/newMakerDraftKeys';
import {
  rememberCreatedTaskWorkspace,
  resetPendingCreatedTaskWorkspacesForTests,
} from '@/state/lastCreatedTaskWorkspace';
import { prefillPeerInboxMessageDraft } from '../PeerInboxPeople';

const OWNER_ID = 'peer-inbox-draft-owner';
const REMOTE_DEVICE_ID = 'dev-remote-studio';

function sampleAttachment(overrides: Partial<AttachedFile> = {}): AttachedFile {
  return {
    id: 'att-1',
    name: 'notes.png',
    path: '/tmp/notes.png',
    ext: '.png',
    size: 128,
    category: 'image',
    mimeType: 'image/png',
    base64: 'AAAA',
    ...overrides,
  };
}

describe('prefillPeerInboxMessageDraft', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPendingCreatedTaskWorkspacesForTests();
    setDataOwnerGeneration(OWNER_ID, 1);
    clearDraft(NEW_MAKER_DRAFT_KEY);
    clearDraft(remoteNewMakerDraftKey(REMOTE_DEVICE_ID));
  });

  afterEach(() => {
    localStorage.clear();
    resetPendingCreatedTaskWorkspacesForTests();
    clearDraft(NEW_MAKER_DRAFT_KEY);
    clearDraft(remoteNewMakerDraftKey(REMOTE_DEVICE_ID));
    setDataOwnerGeneration(null, 0);
  });

  it('writes a fresh draft and clears stale voice dictation when no unsent draft exists', () => {
    markComposerVoiceDictation(NEW_MAKER_DRAFT_KEY);
    saveDraft(NEW_MAKER_DRAFT_KEY, {
      text: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '   ' }] }] },
      attachments: [],
    });

    const routeState = prefillPeerInboxMessageDraft('Send Lin a Cindy message: ');
    const draft = getDraft(NEW_MAKER_DRAFT_KEY);

    expect(composerDocumentToPlainText(draft?.text)).toBe('Send Lin a Cindy message: ');
    expect(draft?.attachments).toEqual([]);
    expect(draft?.focusAtEnd).toBe(true);
    expect(hasComposerVoiceDictation(NEW_MAKER_DRAFT_KEY)).toBe(false);
    expect(routeState.workspaceTargetRequest?.preserveWorkspaceIfSameDevice).toBeUndefined();
  });

  it('appends to an existing text and attachment draft without discarding content, metadata, voice dictation, or workspace', () => {
    const attachment = sampleAttachment();
    saveDraft(NEW_MAKER_DRAFT_KEY, {
      text: plainTextToTiptapDoc('Existing unsent note'),
      attachments: [attachment],
      pendingGhostId: 'ghost-1',
      permissionModeOverride: 'plan',
    });
    markComposerVoiceDictation(NEW_MAKER_DRAFT_KEY);

    const routeState = prefillPeerInboxMessageDraft('Send Lin a Cindy message: ');
    const draft = getDraft(NEW_MAKER_DRAFT_KEY);

    expect(composerDocumentToPlainText(draft?.text)).toBe('Existing unsent note\nSend Lin a Cindy message: ');
    expect(draft?.attachments).toEqual([attachment]);
    expect(draft?.pendingGhostId).toBe('ghost-1');
    expect(draft?.permissionModeOverride).toBe('plan');
    expect(draft?.focusAtEnd).toBe(true);
    expect(hasComposerVoiceDictation(NEW_MAKER_DRAFT_KEY)).toBe(true);
    expect(routeState.workspaceTargetRequest?.preserveWorkspaceIfSameDevice).toBe(true);
  });

  it('preserves attachment-only drafts without prepending a blank paragraph', () => {
    const attachment = sampleAttachment({
      id: 'att-2',
      name: 'spec.pdf',
      path: '/tmp/spec.pdf',
      ext: '.pdf',
      size: 256,
      category: 'pdf',
      mimeType: 'application/pdf',
      base64: 'BBBB',
    });
    saveDraft(NEW_MAKER_DRAFT_KEY, {
      text: { type: 'doc', content: [{ type: 'paragraph' }] },
      attachments: [attachment],
    });
    markComposerVoiceDictation(NEW_MAKER_DRAFT_KEY);

    const routeState = prefillPeerInboxMessageDraft('Send Lin a Cindy message: ');
    const draft = getDraft(NEW_MAKER_DRAFT_KEY);

    expect(composerDocumentToPlainText(draft?.text)).toBe('Send Lin a Cindy message: ');
    expect(draft?.attachments).toEqual([attachment]);
    expect(hasComposerVoiceDictation(NEW_MAKER_DRAFT_KEY)).toBe(false);
    expect(routeState.workspaceTargetRequest?.preserveWorkspaceIfSameDevice).toBe(true);
  });

  it('avoids duplicating the prompt on repeated clicks while allowing a different contact to append', () => {
    prefillPeerInboxMessageDraft('Send Lin a Cindy message: ');
    prefillPeerInboxMessageDraft('Send Lin a Cindy message: ');
    expect(composerDocumentToPlainText(getDraft(NEW_MAKER_DRAFT_KEY)?.text)).toBe('Send Lin a Cindy message: ');

    prefillPeerInboxMessageDraft('Send Kai a Cindy message: ');
    expect(composerDocumentToPlainText(getDraft(NEW_MAKER_DRAFT_KEY)?.text)).toBe(
      'Send Lin a Cindy message: \nSend Kai a Cindy message: ',
    );
  });

  it('preserves existing remote-device drafts under the remote draft key', () => {
    rememberCreatedTaskWorkspace(OWNER_ID, {
      deviceId: REMOTE_DEVICE_ID,
      deviceName: 'Studio',
      workingDir: '/repo/cindy',
      remoteHostId: null,
    });
    const remoteKey = remoteNewMakerDraftKey(REMOTE_DEVICE_ID);
    const attachment = sampleAttachment({
      id: 'att-remote',
      name: 'diagram.png',
      path: '/tmp/diagram.png',
      size: 64,
      base64: 'CCCC',
    });
    saveDraft(remoteKey, {
      text: plainTextToTiptapDoc('Remote draft'),
      attachments: [attachment],
    });

    const routeState = prefillPeerInboxMessageDraft('Send Lin a Cindy message: ');
    const remoteDraft = getDraft(remoteKey);

    expect(composerDocumentToPlainText(remoteDraft?.text)).toBe('Remote draft\nSend Lin a Cindy message: ');
    expect(remoteDraft?.attachments).toEqual([attachment]);
    expect(getDraft(NEW_MAKER_DRAFT_KEY)).toBeUndefined();
    expect(routeState.workspaceTargetRequest?.deviceId).toBe(REMOTE_DEVICE_ID);
    expect(routeState.workspaceTargetRequest?.preserveWorkspaceIfSameDevice).toBe(true);
  });
});
