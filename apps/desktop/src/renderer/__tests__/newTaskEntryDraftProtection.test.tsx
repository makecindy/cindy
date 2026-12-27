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

for (const [label, view, prompt] of entries) {
  async function click() {
    render(view());
    const button = await screen.findByRole('button', { name: label });
    await act(async () => { fireEvent.click(button); });
  }
  it.each(['notification', 'reload'])(label + ' keeps unseen attachments until list recovery (%s)', async scenario => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prefill-draft-'));
    const owner = 'prefill-' + scenario;
    const file = path.join(root, owner, 'composer-drafts.json');
    fs.mkdirSync(path.dirname(file));
    const api = window.electronAPI;
    let notify: ((event: ComposerDraftChangedEvent) => void) | undefined;
    const deps = {
      resolveOwnerScope: () => owner, resolveProfileRoot: () => root, resolveFilePath: () => file,
      onChanged: (event: ComposerDraftChangedEvent) => { if (scenario === 'notification') notify?.(event); },
    };
    const store = createComposerDraftStore(deps);
    const sessionKey = '__new__';
    const writes: Promise<unknown>[] = [];
    const list = vi.fn(() => store.list()).mockRejectedValueOnce(new Error('list unavailable'));
    const get = vi.fn((key: string) => store.get(key));
    const mutate = vi.fn((mutation: ComposerDraftMutation) => {
      const write = store.mutate(mutation, { caller: 'local' });
      writes.push(write);
      return write;
    });
    const composerDraft = {
      list, get, mutate,
      onChanged(cb: (event: ComposerDraftChangedEvent) => void) {
        notify = cb;
        return () => { notify = undefined; };
      },
    };
    const disk = async () => (await createComposerDraftStore(deps).get(sessionKey)).draft;
    const flush = async () => act(async () => {
      flushComposerDraftPersistence();
      await Promise.resolve();
      await Promise.all(writes);
    });
    setComposerDraftOwner(null);
    resetComposerDraftSyncForTest();
    try {
      if (scenario === 'reload') {
        await store.mutate({ op: 'setText', sessionKey, text: 'private text' }, { caller: 'local' });
      }
      const seeded = await store.mutate({
        op: 'addAttachment', sessionKey,
        attachment: {
          id: 'photo', name: 'prior.png', mimeType: 'image/png', category: 'image',
          mediaUrl: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png', size: 4096, ext: '.png',
        },
      }, { caller: 'remote', sourceDeviceId: 'other' });
      expect(seeded.draft?.attachments).toHaveLength(1);
      Object.assign(window, { electronAPI: { composerDraft } });
      setDataOwnerGeneration(owner, 50);
      setComposerDraftOwner(owner);
      await waitForComposerDraftHydration();
      h.confirm.mockResolvedValue(true);
      render(view());
      const button = await screen.findByRole('button', { name: label });
      await act(async () => {
        fireEvent.click(button);
        await vi.waitFor(() => expect(get).toHaveBeenCalledWith(sessionKey));
      });
      await flush();
      expect(h.confirm).not.toHaveBeenCalled();
      expect(h.navigate).not.toHaveBeenCalled();
      expect(h.readError).toHaveBeenCalledOnce();
      expect(mutate).not.toHaveBeenCalled();
      expect(await disk()).toEqual(seeded.draft);
      expect(list).toHaveBeenCalledOnce();

      await act(async () => { fireEvent.click(button); });
      await vi.waitFor(() => expect(h.navigate).toHaveBeenCalledOnce());
      expect(h.confirm).toHaveBeenCalledOnce();
      expect(list).toHaveBeenCalledTimes(2);
      await flush();
      expect(mutate.mock.calls.map(([op]) => op.op)).toEqual(['removeAttachment', 'setText']);
      expect(getDraft(local)?.attachments).toEqual([]);
      expect(await disk()).toMatchObject({ text: prompt, attachments: [] });
      if (scenario === 'reload') {
        setComposerDraftOwner(null);
        setComposerDraftOwner(owner);
        await waitForComposerDraftHydration();
        expect(getDraft(local)?.attachments).toEqual([]);
      }
    } finally {
      setComposerDraftOwner(null);
      resetComposerDraftSyncForTest();
      Object.assign(window, { electronAPI: api });
      setDataOwnerGeneration('owner-a');
      setComposerDraftOwner('owner-a');
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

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
