// @vitest-environment jsdom
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ComposerDraftChangedEvent, ComposerDraftMutation } from '@cindy/device-link';
import { createComposerDraftStore } from '../../main/maker-host/composerDraftsCore';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { DEFAULT_PEER_INBOX_PREFERENCES, type PeerInboxSnapshot } from '../../shared/peerInbox';
import { newMakerDraftKeyForDevice } from '@/features/cc-agent/newMakerDraftKeys';
import { requestComposerSubmit, peekComposerSubmitRequest } from '@/lib/composerActionsBus';
import { resetComposerDraftSyncForTest, flushComposerDraftPersistence, waitForComposerDraftHydration, trackPendingDraftAttachment, clearDraft, clearComposerVoiceDictation, getDraft, hasComposerVoiceDictation, markComposerVoiceDictation, plainTextToTiptapDoc, saveDraft, setComposerDraftOwner } from '@/lib/composerDraftStore';
import { settleArmedDetachedVoiceDraft, armDetachedVoiceDraftPersist, clearArmedDetachedVoiceDraft, hasArmedDetachedVoiceDraft } from '@/components/new-chat/composerSendOwnership';
import { IssueTrackerFeatureLayout } from '@/features/issue-tracker/IssueTrackerFeatureLayout';
import { PeerInboxPeople } from '@/features/peer-inbox/PeerInboxPeople';
import { SkillhubMarketDetailView } from '@/features/skillhub/SkillhubMarketDetailView';
import type { MarketSkill } from '@/features/skillhub/hooks/useMarketList';

const h = vi.hoisted(() => ({
  t: (k: string, v?: { name?: string }) => k === 'peerInbox.people.sendDraft' ? 'Send to ' + v?.name : k,
  readError: vi.fn(), navigate: vi.fn(), confirm: vi.fn(), close: vi.fn(), device: null as string | null,
  api: { getPublishedFiles: async () => ({ success: true, files: [] }) },
}));
vi.mock('@/components/ui/toast', () => ({ toast: { error: h.readError } }));
vi.mock('react-router-dom', async (load) => ({ ...await load<typeof import('react-router-dom')>(), useNavigate: () => h.navigate }));
vi.mock('react-i18next', async (load) => ({
  ...await load<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: h.t, i18n: { language: 'en' } }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: getDataOwnerGeneration().dataOwnerId }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: h.confirm }), useOptionalConfirmDialog: () => ({ confirm: h.confirm }),
}));
vi.mock('@/features/cc-agent/GithubConnectButton', () => ({ GithubConnectButton: () => null }));
vi.mock('@/features/cc-agent/useRegisterCCAgentSidebar', () => ({ useRegisterCCAgentSidebar: () => {} }));
vi.mock('@/components/layout/ContentHeader', () => ({ useIsContentHeaderHidden: () => false }));
vi.mock('@/features/issue-tracker/hooks/useMyIssues', () => ({ useMyIssues: () => ({ data: null }) }));
vi.mock('@/features/issue-tracker/MyIssueList', () => ({ MyIssueList: () => null }));
vi.mock('@/features/peer-inbox/usePeerInbox', () => ({ runPeerInboxAction: async () => ({ ok: true, data: [] }) }));
vi.mock('@/features/skillhub/SkillhubTargetContext', () => ({
  useSkillhubBrowseApi: () => h.api, useSkillhubTarget: () => h.device ? { deviceId: h.device, name: h.device } : null,
}));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: () => null }));
vi.mock('@/features/skillhub/components/MarketCard', () => ({ ManageMenu: () => null }));
vi.mock('@/features/skillhub/components/MarketLocalSkills', () => ({ MarketLocalSkills: () => null }));
vi.mock('@/state/lastCreatedTaskWorkspace', () => ({ getLastCreatedTaskWorkspace: () => ({ deviceId: h.device }) }));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({ remoteProjectsStore: { getDeviceList: () => [] } }));

const local = newMakerDraftKeyForDevice(null);
const snapshot: PeerInboxSnapshot = {
  available: true, handlesHere: true, preferences: DEFAULT_PEER_INBOX_PREFERENCES,
  settings: { enabled: true, deviceId: 'local', thisDevice: 'local', revision: 1, seenAt: null, unseen: 0 },
  messages: [], people: {}, contacts: [{ id: 'alice', name: 'Alice', relation: 'accepted', receiving: true, createdAt: '2026-01-01' }],
  sessions: {}, processing: [], capped: [],
};
const skill = {
  name: 'review-example', displayName: 'Review example', description: '', authorName: 'Publisher',
  authorId: 'publisher', authorAvatarUrl: null, avatarInitial: 'P', isMine: false, canManage: false,
  latestVersion: '1.0.0', moderationStatus: 'approved', visibility: 'PUBLIC',
  visibleDeptIds: [], categories: [], tags: [], githubUrl: null, publishedAt: '2026-09-08T00:00:00.000Z',
  relativeTime: '', downloads: 0, installedLocally: false, installedVersion: null,
  installedAbsolutePath: null, hasAnyInstall: false, latestPublishedFromDeviceId: null, cardState: 'not-installed',
} as MarketSkill;
const entries = [
  ['issueTracker.mine.startIssueChat', () => <IssueTrackerFeatureLayout />, '/issue '],
  ['peerInbox.people.send', () => <PeerInboxPeople snapshot={snapshot} onBack={vi.fn()} />, 'Send to Alice'],
  ['learn.hub.learnButton', () => <SkillhubMarketDetailView skill={skill} open primaryAction="clone" onClose={h.close} />, '/learn hub:market:review-example '],
] as const;

beforeEach(() => {
  h.device = null;
  h.readError.mockReset();
  h.navigate.mockReset();
  h.close.mockReset();
  h.confirm.mockReset().mockResolvedValue(false);
  setDataOwnerGeneration('owner-a');
  setComposerDraftOwner('owner-a');
});
afterEach(() => {
  cleanup();
  clearArmedDetachedVoiceDraft();
  clearComposerVoiceDictation(local);
  clearDraft(local);
  clearDraft(newMakerDraftKeyForDevice('remote'));
  setComposerDraftOwner(null);
});

function prefillDraftFixture(failInitialList = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prefill-draft-'));
  const owner = path.basename(root);
  const file = path.join(root, owner, 'composer-drafts.json');
  fs.mkdirSync(path.dirname(file));
  const api = window.electronAPI;
  const deps = { resolveOwnerScope: () => owner, resolveProfileRoot: () => root, resolveFilePath: () => file };
  const store = createComposerDraftStore(deps);
  const sessionKey = '__new__';
  const writes: Promise<unknown>[] = [];
  const list = vi.fn(() => getDataOwnerGeneration().dataOwnerId === owner
    ? store.list()
    : Promise.resolve({ drafts: [], revision: 0 }));
  if (failInitialList) list.mockRejectedValue(new Error('list unavailable'));
  const get = vi.fn((key: string) => store.get(key));
  const mutate = vi.fn((mutation: ComposerDraftMutation) => {
    const write = store.mutate(mutation, { caller: 'local' });
    writes.push(write);
    return write;
  });
  let notify: ((event: ComposerDraftChangedEvent) => void) | undefined;
  const composerDraft = { list, get, mutate, onChanged(callback: typeof notify) {
    notify = callback;
    return () => { notify = undefined; };
  } };

  return {
    store, list, get, mutate,
    async writeText(text: string, richDoc = plainTextToTiptapDoc(text), deliver = false) {
      const result = await store.mutate({ op: 'setText', sessionKey, text, richDoc }, { caller: 'local' });
      if (deliver && result.draft) {
        notify?.({ op: 'setText', sessionKey, draft: result.draft, revision: result.revision, updatedAt: result.draft.updatedAt });
      }
      return result;
    },
    addPhoto: (id: string) => store.mutate({
      op: 'addAttachment', sessionKey, attachment: {
        id, name: 'prior.png', mimeType: 'image/png', category: 'image',
        mediaUrl: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png', size: 4096, ext: '.png',
      },
    }, { caller: 'local' }),
    async start() {
      setComposerDraftOwner(null);
      resetComposerDraftSyncForTest();
      Object.assign(window, { electronAPI: { composerDraft } });
      setDataOwnerGeneration(owner);
      setComposerDraftOwner(owner);
      await waitForComposerDraftHydration();
    },
    async seed() {
      await store.mutate({ op: 'setText', sessionKey, text: 'stored text' }, { caller: 'local' });
      const result = await store.mutate({
        op: 'addAttachment', sessionKey, attachment: {
          id: 'photo', name: 'prior.png', mimeType: 'image/png', category: 'image',
          mediaUrl: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png', size: 4096, ext: '.png',
        },
      }, { caller: 'remote', sourceDeviceId: 'other' });
      expect(result.draft?.attachments).toHaveLength(1);
    },
    async disk() {
      return (await createComposerDraftStore(deps).get(sessionKey)).draft;
    },
    async flush() {
      await act(async () => {
        flushComposerDraftPersistence();
        await Promise.resolve();
        await Promise.all(writes);
      });
    },
    dispose() {
      setComposerDraftOwner(null);
      resetComposerDraftSyncForTest();
      Object.assign(window, { electronAPI: api });
      setDataOwnerGeneration('owner-a');
      setComposerDraftOwner('owner-a');
      fs.rmSync(root, { force: true, recursive: true });
    },
  };
}

for (const [label, view, prompt] of entries) {
  async function click() {
    render(view());
    const button = await screen.findByRole('button', { name: label });
    await act(async () => { fireEvent.click(button); });
  }
  it.each(['failed initial list', 'missed notification'] as const)(
    label + ' reads unseen attachments directly before asking to replace (%s)', async scenario => {
      const initialListFailed = scenario === 'failed initial list';
      const fixture = prefillDraftFixture(initialListFailed);
      try {
        if (initialListFailed) await fixture.seed();
        await fixture.start();
        if (!initialListFailed) await fixture.seed();
        const original = await fixture.disk();
        const other = await fixture.store.mutate({
          op: 'setText', sessionKey: 'other-task', text: 'unrelated',
        }, { caller: 'local' });
        expect(getDraft(local)).toBeUndefined();
        expect(getDraft('other-task')).toBeUndefined();
        const decision = Promise.withResolvers<boolean>();
        h.confirm.mockReturnValueOnce(decision.promise);

        await click();
        await vi.waitFor(() => expect(h.confirm).toHaveBeenCalledOnce());
        expect(h.readError).not.toHaveBeenCalled();
        expect(h.navigate).not.toHaveBeenCalled();
        expect(fixture.get).toHaveBeenCalledExactlyOnceWith('__new__');
        expect(fixture.list).toHaveBeenCalledOnce();
        expect(fixture.mutate).not.toHaveBeenCalled();
        expect(await fixture.disk()).toEqual(original);
        expect(getDraft(local)?.attachments.map((file) => file.id)).toEqual(['photo']);
        expect(getDraft('other-task')).toBeUndefined();

        await act(async () => { decision.resolve(true); });
        await vi.waitFor(() => expect(h.navigate).toHaveBeenCalledOnce());
        await fixture.flush();
        expect(fixture.mutate.mock.calls.map(([op]) => op.op)).toEqual(['removeAttachment', 'setText']);
        expect(await fixture.disk()).toMatchObject({ text: prompt, attachments: [] });
        expect((await fixture.store.get('other-task')).draft).toEqual(other.draft);
      } finally {
        fixture.dispose();
      }
    },
  );

  it(label + ' fills an empty draft without asking', async () => {
    await click();
    expect(h.navigate).toHaveBeenCalledTimes(1);
    expect(getDraft(local)?.text).toEqual(plainTextToTiptapDoc(prompt));
    expect(h.confirm).not.toHaveBeenCalled();
  });
  it.each(['text', 'attachment', 'dictation', 'pending voice'])(
    label + ' preserves unsent %s when replacement is declined', async (kind) => {
      if (kind === 'pending voice') armDetachedVoiceDraftPersist(local, '');
      else if (kind === 'attachment') saveDraft(local, { text: null, attachments: [{ name: 'private.txt', id: 'file', path: '/private.txt', size: 5, category: 'text', ext: 'txt', mimeType: 'text/plain' }] });
      else {
        saveDraft(local, { text: plainTextToTiptapDoc('private text'), attachments: [] });
        if (kind === 'dictation') markComposerVoiceDictation(local);
      }
      const previous = getDraft(local);
      await click();
      expect(getDraft(local)).toEqual(previous);
      expect(hasComposerVoiceDictation(local)).toBe(kind === 'dictation');
      expect(hasArmedDetachedVoiceDraft(local)).toBe(kind === 'pending voice');
      expect(h.confirm).toHaveBeenCalledTimes(1);
      expect(h.navigate).not.toHaveBeenCalled();
      expect(h.close).not.toHaveBeenCalled();
    },
  );

  it(label + ' replaces only the confirmed target and drops stale submit requests', async () => {
    h.device = 'remote';
    const remote = newMakerDraftKeyForDevice(h.device);
    const draft = { text: plainTextToTiptapDoc('private'), attachments: [] };
    saveDraft(local, draft);
    saveDraft(remote, draft);
    armDetachedVoiceDraftPersist(remote, '');
    const file = trackPendingDraftAttachment(remote);
    requestComposerSubmit({ storageKey: remote, attachmentUrl: 'private' });
    h.confirm.mockResolvedValueOnce(true);
    await click();
    expect(h.confirm).toHaveBeenCalledTimes(1);
    expect(getDraft(local)).toEqual(draft);
    expect(getDraft(remote)).toEqual({ text: plainTextToTiptapDoc(prompt), attachments: [] });
    expect(file.destination()).toBeUndefined();
    expect(hasArmedDetachedVoiceDraft(remote)).toBe(false);
    expect(peekComposerSubmitRequest(remote)).toBeNull();
    expect(h.navigate).toHaveBeenCalledTimes(1);
  });
}

it.each(['account', 'device', 'newer text'])('ignores stale confirmation after a change of %s', async (change) => {
  const draft = { text: plainTextToTiptapDoc('original'), attachments: [] };
  saveDraft(local, draft);
  h.confirm.mockImplementationOnce(async () => {
    if (change === 'account') {
      setDataOwnerGeneration('owner-b');
      setComposerDraftOwner('owner-b');
    }
    if (change === 'device') h.device = 'remote';
    if (change === 'newer text') saveDraft(local, { text: plainTextToTiptapDoc('updated'), attachments: [] });
    return true;
  });
  render(<PeerInboxPeople snapshot={snapshot} onBack={vi.fn()} />);
  const button = await screen.findByRole('button', { name: 'peerInbox.people.send' });
  await act(async () => { fireEvent.click(button); });
  expect(h.confirm).toHaveBeenCalledOnce();
  expect(h.navigate).not.toHaveBeenCalled();
  expect(getDraft(newMakerDraftKeyForDevice('remote'))).toBeUndefined();
  if (change === 'account') {
    expect(getDraft(local)).toBeUndefined();
    setDataOwnerGeneration('owner-a');
    setComposerDraftOwner('owner-a');
  }
  expect(getDraft(local)?.text).toEqual(plainTextToTiptapDoc(change === 'newer text' ? 'updated' : 'original'));
});

async function contactButton() {
  render(<PeerInboxPeople snapshot={snapshot} onBack={vi.fn()} />);
  const button = await screen.findByRole('button', { name: 'peerInbox.people.send' });
  return () => act(async () => { fireEvent.click(button); });
}

it.each(['remount', 'reread fails', 'same page'] as const)(
  'protects disk edits across repeated confirmations after recovering an attachment (%s)', async scenario => {
    const fixture = prefillDraftFixture();
    try {
      await fixture.start();
      await fixture.seed();
      let click = await contactButton();

      for (const text of ['first edit on disk', 'second edit on disk']) {
        const decision = Promise.withResolvers<boolean>();
        h.confirm.mockReturnValueOnce(decision.promise);
        await click();
        expect(getDraft(local)?.attachments.map(file => file.id)).toEqual(['photo']);
        await fixture.writeText(text);
        if (scenario === 'reread fails' && text === 'second edit on disk') {
          fixture.get.mockRejectedValueOnce(new Error('read unavailable'));
        }
        await act(async () => { decision.resolve(true); });
        expect(await fixture.disk()).toMatchObject({ text, attachments: [{ id: 'photo' }] });
        expect(fixture.mutate).not.toHaveBeenCalled();
        expect(h.navigate).not.toHaveBeenCalled();
        if (scenario === 'remount') {
          cleanup();
          click = await contactButton();
        }
      }
      expect(h.confirm).toHaveBeenCalledTimes(2);
      expect(h.readError).toHaveBeenCalledTimes(2);
      expect(fixture.get).toHaveBeenCalledTimes(3);

      h.confirm.mockResolvedValue(true);
      await click();
      if (scenario === 'reread fails') {
        expect(h.navigate).not.toHaveBeenCalled();
        expect(getDraft(local)?.text).toEqual(plainTextToTiptapDoc('second edit on disk'));
        await click();
      }
      expect(h.navigate).toHaveBeenCalledOnce();
      await fixture.flush();
      expect(await fixture.disk()).toMatchObject({ text: 'Send to Alice', attachments: [] });
    } finally {
      fixture.dispose();
    }
  },
);

it.each(['new text', 'formatting only'])(
  'blocks replacement when %s was synced but not shown while confirmation was open', async kind => {
    const fixture = prefillDraftFixture();
    try {
      await fixture.writeText('initial text');
      await fixture.start();
      const localText = 'still typing here';
      const localDoc = plainTextToTiptapDoc(localText);
      saveDraft(local, { text: localDoc, attachments: [] });
      const visible = getDraft(local);
      const click = await contactButton();
      const decision = Promise.withResolvers<boolean>();
      h.confirm.mockReturnValueOnce(decision.promise);
      await click();
      expect(h.confirm).toHaveBeenCalledOnce();
      expect(fixture.get).not.toHaveBeenCalled();

      const incomingText = kind === 'new text' ? 'another window wrote this' : localText;
      const incomingDoc = { type: 'doc', content: [{
        type: 'paragraph', content: [{ type: 'text', text: incomingText, marks: [{ type: 'bold' }] }],
      }] };
      await act(async () => { await fixture.writeText(incomingText, incomingDoc, true); });
      expect(getDraft(local)).toBe(visible);
      const stored = await fixture.disk();
      expect(stored).toMatchObject({ text: incomingText, richDoc: incomingDoc });
      await act(async () => { decision.resolve(true); });
      expect(h.readError).toHaveBeenCalledOnce();
      expect(h.navigate).not.toHaveBeenCalled();
      expect(fixture.mutate).not.toHaveBeenCalled();
      expect(await fixture.disk()).toEqual(stored);
      expect(getDraft(local)?.text).toEqual(localDoc);

      h.confirm.mockResolvedValueOnce(true);
      await click();
      expect(h.navigate).toHaveBeenCalledOnce();
      await fixture.flush();
      expect(await fixture.disk()).toMatchObject({ text: 'Send to Alice', attachments: [] });
    } finally {
      fixture.dispose();
    }
  },
);

it('protects unseen text carried by a local attachment acknowledgement during confirmation', async () => {
  const fixture = prefillDraftFixture();
  const attachment = {
    id: 'added-here', name: 'here.png', mimeType: 'image/png', category: 'image' as const,
    url: 'cindy-media://blobs/' + 'b'.repeat(64) + '.png', path: '', size: 4096, ext: '.png',
  };
  const dispatch = Promise.withResolvers<void>();
  try {
    await fixture.writeText('visible text');
    await fixture.start();
    fixture.mutate.mockImplementationOnce(async mutation => {
      await dispatch.promise;
      return fixture.store.mutate(mutation, { caller: 'local' });
    });
    saveDraft(local, { text: getDraft(local)!.text, attachments: [attachment] });
    const click = await contactButton();
    const decision = Promise.withResolvers<boolean>();
    h.confirm.mockReturnValueOnce(decision.promise);
    await click();
    expect(h.confirm).toHaveBeenCalledOnce();

    await fixture.writeText('unseen text');
    await act(async () => { dispatch.resolve(); await fixture.mutate.mock.results[0]?.value; });
    expect(getDraft(local)?.text).toEqual(plainTextToTiptapDoc('visible text'));
    await act(async () => { decision.resolve(true); });

    expect(h.readError).toHaveBeenCalledOnce();
    expect(h.navigate).not.toHaveBeenCalled();
    expect(await fixture.disk()).toMatchObject({ text: 'unseen text', attachments: [{ id: attachment.id }] });
    expect(getDraft(local)?.text).toEqual(plainTextToTiptapDoc('unseen text'));

    h.confirm.mockResolvedValueOnce(true);
    await click();
    expect(h.navigate).toHaveBeenCalledOnce();
    await fixture.flush();
    expect(await fixture.disk()).toMatchObject({ text: 'Send to Alice', attachments: [] });
  } finally {
    dispatch.resolve();
    fixture.dispose();
  }
});

it('blocks replacement when another window only adds an attachment', async () => {
  const fixture = prefillDraftFixture();
  try {
    await fixture.writeText('visible text');
    await fixture.start();
    const decision = Promise.withResolvers<boolean>();
    h.confirm.mockReturnValueOnce(decision.promise);
    const click = await contactButton();
    await click();
    await fixture.addPhoto('unseen-file');
    const stored = await fixture.disk();
    await act(async () => { decision.resolve(true); });

    expect(h.readError).toHaveBeenCalledOnce();
    expect(h.navigate).not.toHaveBeenCalled();
    expect(fixture.mutate).not.toHaveBeenCalled();
    expect(await fixture.disk()).toEqual(stored);
    expect(getDraft(local)?.attachments.map(file => file.id)).toEqual(['unseen-file']);
    h.confirm.mockResolvedValueOnce(true);
    await click();
    expect(h.navigate).toHaveBeenCalledOnce();
    await fixture.flush();
    expect(await fixture.disk()).toMatchObject({ text: 'Send to Alice', attachments: [] });
  } finally {
    fixture.dispose();
  }
});

it.each(['setText', 'addAttachment', 'removeAttachment'] as const)(
  'allows confirming while its own %s is still in flight', async op => {
    const fixture = prefillDraftFixture();
    const acknowledge = Promise.withResolvers<void>();
    const dispatched = Promise.withResolvers<void>();
    const attachment = {
      id: 'here', name: 'here.png', mimeType: 'image/png', category: 'image' as const,
      url: 'cindy-media://blobs/' + 'b'.repeat(64) + '.png', path: '', size: 4096, ext: '.png',
    };
    try {
      await fixture.writeText('visible text');
      if (op === 'removeAttachment') await fixture.addPhoto('previous');
      await fixture.start();
      fixture.mutate.mockImplementationOnce(async mutation => {
        if (op === 'removeAttachment') {
          dispatched.resolve();
          await acknowledge.promise;
        }
        const result = await fixture.store.mutate(mutation, { caller: 'local' });
        dispatched.resolve();
        await acknowledge.promise;
        return result;
      });
      const text = op === 'setText' ? plainTextToTiptapDoc('written here') : getDraft(local)!.text;
      saveDraft(local, { text, attachments: op === 'addAttachment' ? [attachment] : [] });
      if (op === 'setText') flushComposerDraftPersistence();
      await dispatched.promise;
      expect(fixture.mutate.mock.calls[0]?.[0].op).toBe(op);
      if (op === 'setText') saveDraft(local, { text: plainTextToTiptapDoc('typed after sending the write'), attachments: [] });
      h.confirm.mockResolvedValueOnce(true);
      await (await contactButton())();

      expect(h.readError).not.toHaveBeenCalled();
      expect(h.navigate).toHaveBeenCalledOnce();

      await act(async () => { acknowledge.resolve(); await fixture.mutate.mock.results[0]?.value; });
      await fixture.flush();
      expect(await fixture.disk()).toMatchObject({ text: 'Send to Alice', attachments: [] });
    } finally {
      acknowledge.resolve();
      fixture.dispose();
    }
  },
);

it.each(['text', 'account', 'target'] as const)(
  'ignores an initial draft read after a change of %s', async change => {
    const fixture = prefillDraftFixture();
    try {
      await fixture.start();
      await fixture.seed();
      const stored = await fixture.store.get('__new__');
      const read = Promise.withResolvers<typeof stored>();
      fixture.get.mockReturnValueOnce(read.promise);
      const click = await contactButton();
      await click();
      const text = plainTextToTiptapDoc('typing here');
      if (change === 'text') saveDraft(local, { text, attachments: [] });
      if (change === 'account') {
        setDataOwnerGeneration('owner-b');
        setComposerDraftOwner('owner-b');
      }
      if (change === 'target') h.device = 'remote';
      await act(async () => { read.resolve(stored); });
      expect(h.confirm).not.toHaveBeenCalled();
      expect(h.navigate).not.toHaveBeenCalled();
      expect(fixture.mutate).not.toHaveBeenCalled();
      expect(getDraft(local)).toEqual(change === 'text' ? { text, attachments: [] } : undefined);
      expect(getDraft(newMakerDraftKeyForDevice('remote'))).toBeUndefined();
      expect(await fixture.disk()).toEqual(stored.draft);
    } finally {
      fixture.dispose();
    }
  },
);

it.each(['added', 'replaced', 'unchanged', 'other device'])(
  'checks the same pending attachments after confirmation (%s)', async change => {
    const first = trackPendingDraftAttachment(local);
    const decision = Promise.withResolvers<boolean>();
    h.confirm.mockReturnValueOnce(decision.promise);
    const click = await contactButton();
    await click();
    if (change === 'replaced') first.release();
    const other = newMakerDraftKeyForDevice('other');
    const second = change === 'unchanged' ? null : trackPendingDraftAttachment(change === 'other device' ? other : local);
    try {
      await act(async () => { decision.resolve(true); });
      if (change === 'added' || change === 'replaced') {
        expect(second?.destination()).toBe(local);
        if (change === 'added') expect(first.destination()).toBe(local);
        expect(getDraft(local)).toBeUndefined();
        expect(h.navigate).not.toHaveBeenCalled();
      } else {
        expect(first.destination()).toBeUndefined();
        if (second) expect(second.destination()).toBe(other);
        expect(h.navigate).toHaveBeenCalledOnce();
        expect(getDraft(local)?.text).toEqual(plainTextToTiptapDoc('Send to Alice'));
      }
    } finally {
      first.release();
      second?.release();
    }
  },
);

it('leaves a new empty-preview dictation armed after an old confirmation', async () => {
  armDetachedVoiceDraftPersist(local, '');
  const decision = Promise.withResolvers<boolean>();
  h.confirm.mockReturnValueOnce(decision.promise);
  const click = await contactButton();
  await click();
  settleArmedDetachedVoiceDraft('');
  armDetachedVoiceDraftPersist(local, '');
  await act(async () => { decision.resolve(true); });
  expect(hasArmedDetachedVoiceDraft(local)).toBe(true);
  settleArmedDetachedVoiceDraft('new voice');
  expect(getDraft(local)?.text).toEqual(plainTextToTiptapDoc('new voice'));
  expect(h.navigate).not.toHaveBeenCalled();
});

it.each(['empty', 'keep', 'replace', 'changed'])(
  'stops after a failed draft read and retries on the next click (%s)', async scenario => {
    const owner = 'read-failure-' + scenario;
    const api = window.electronAPI;
    setComposerDraftOwner(null);
    setDataOwnerGeneration(owner);
    const listed = Promise.withResolvers<never>();
    const record = { sessionKey: '__new__', text: 'earlier draft', revision: 3, attachments: [], updatedAt: 123 };
    const get = vi.fn().mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValue({ sessionKey: '__new__', draft: scenario === 'empty' ? null : record, revision: 3 });
    const mutate = vi.fn(async () => ({ applied: true, draft: null, revision: 4 }));
    const composerDraft = { list: () => listed.promise, get, mutate, onChanged: () => () => {} };
    Object.assign(window, { electronAPI: { composerDraft } });
    try {
      setComposerDraftOwner(owner);
      const click = await contactButton();
      await click();
      await act(async () => {
        listed.reject(new Error('list failed'));
        await waitForComposerDraftHydration();
      });
      flushComposerDraftPersistence();
      expect(mutate).not.toHaveBeenCalled();
      expect(h.confirm).not.toHaveBeenCalled();
      expect(h.navigate).not.toHaveBeenCalled();
      expect(getDraft(local)).toBeUndefined();

      h.confirm.mockImplementationOnce(async () => {
        if (scenario === 'changed') get.mockResolvedValue({ sessionKey: '__new__', draft: { ...record, revision: 4, text: 'later' }, revision: 4 });
        return scenario !== 'keep';
      });
      await click();
      expect(get).toHaveBeenCalledWith('__new__');
      expect(h.confirm).toHaveBeenCalledTimes(scenario === 'empty' ? 0 : 1);
      if (scenario === 'empty' || scenario === 'replace') {
        expect(h.navigate).toHaveBeenCalledOnce();
        expect(getDraft(local)?.text).toEqual(plainTextToTiptapDoc('Send to Alice'));
      } else {
        flushComposerDraftPersistence();
        expect(mutate).not.toHaveBeenCalled();
        expect(h.navigate).not.toHaveBeenCalled();
      }
    } finally {
      setComposerDraftOwner(null);
      Object.assign(window, { electronAPI: api });
      setDataOwnerGeneration('owner-a');
      setComposerDraftOwner('owner-a');
    }
  },
);
