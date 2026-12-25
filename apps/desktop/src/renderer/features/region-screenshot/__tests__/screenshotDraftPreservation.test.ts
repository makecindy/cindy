// @vitest-environment jsdom
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPOSER_DRAFT_NEW_SESSION_KEY,
  type ComposerDraftAttachment,
  type ComposerDraftMutation,
  type ComposerDraftRecord,
} from '@cindy/device-link';
import type { RegionScreenshotComposeRequest } from '../../../../shared/regionScreenshot';

vi.mock('@/i18n', async () => {
  const { createInstance } = await import('i18next');
  const { default: en } = await import('@/i18n/locales/en/common.json');
  const instance = createInstance();
  await instance.init({ lng: 'en', fallbackLng: 'en', resources: { en: { translation: en } } });
  return { default: instance };
});

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import { peekComposerSubmitRequest, takeComposerSubmitRequest } from '@/lib/composerActionsBus';
import {
  captureDraftRecoveryScope,
  clearDraft,
  getAllDraftAttachmentUrls,
  getDraft,
  plainTextToTiptapDoc,
  resetComposerDraftSyncForTest,
  saveDraft,
  setComposerDraftOwner,
  waitForComposerDraftHydration,
} from '@/lib/composerDraftStore';
import { readPersistedComposerDrafts } from '@/lib/composerDraftPersistence';
import { applyScreenshotComposeRequest } from '../screenshotTaskHandoff';

interface HostOwnerState {
  records: Map<string, ComposerDraftRecord>;
  revision: number;
  mutations: Array<{ ownerId: string; mutation: ComposerDraftMutation }>;
}

function makeScreenshotRequest(
  id: string,
  action: RegionScreenshotComposeRequest['action'] = 'translate',
  ownerId = 'owner-a',
  ownerGeneration = 1,
): RegionScreenshotComposeRequest {
  return {
    id,
    ownerStamp: { dataOwnerId: ownerId, ownerGeneration },
    action,
    url: `cindy-media://blobs/${id.padEnd(64, 'a')}.png`,
    filename: `${id}.png`,
    bytes: 64,
    width: 10,
    height: 10,
  };
}

describe('region screenshot draft preservation (354 & 355)', () => {
  let tmpDir: string;
  let activeHostOwner: string;
  let hostOwners: Map<string, HostOwnerState>;
  let pendingMutations: Promise<unknown>[];

  async function flushHostMutations() {
    await Promise.resolve();
    await Promise.resolve();
    while (pendingMutations.length > 0) {
      const batch = pendingMutations.splice(0);
      await Promise.all(batch);
      await Promise.resolve();
    }
  }

  function getHostOwner(ownerId: string): HostOwnerState {
    let state = hostOwners.get(ownerId);
    if (!state) {
      state = { records: new Map(), revision: 0, mutations: [] };
      hostOwners.set(ownerId, state);
    }
    return state;
  }

  function installHostBridge() {
    const api = {
      hostClientMode: true,
      cindyMediaStorage: { reportDraftUrls: vi.fn() },
      composerDraft: {
        list: vi.fn(async () => {
          const state = getHostOwner(activeHostOwner);
          return {
            drafts: [...state.records.values()].map((rec) => structuredClone(rec)),
            clearedBySessionKey: {},
          };
        }),
        mutate: vi.fn((mutation: ComposerDraftMutation) => {
          const run = (async () => {
            const ownerId = activeHostOwner;
            const state = getHostOwner(ownerId);
            state.mutations.push({ ownerId, mutation });
            if (mutation.op === 'importLegacy') {
              return { applied: true, draft: null, revision: state.revision };
            }
            const existing = state.records.get(mutation.sessionKey);
            const nextRev = (state.revision += 1);
            const now = Date.now();
            if (mutation.op === 'setText') {
              const next: ComposerDraftRecord = {
                sessionKey: mutation.sessionKey,
                text: mutation.text,
                ...(mutation.richDoc ? { richDoc: structuredClone(mutation.richDoc) } : {}),
                attachments: existing ? existing.attachments.map((a) => ({ ...a })) : [],
                revision: nextRev,
                updatedAt: now,
              };
              state.records.set(mutation.sessionKey, next);
              return { applied: true, draft: structuredClone(next), revision: nextRev };
            }
            if (mutation.op === 'addAttachment') {
              const added: ComposerDraftAttachment = {
                id: mutation.attachment.id,
                name: mutation.attachment.name,
                mimeType: mutation.attachment.mimeType,
                size: mutation.attachment.size,
                ext: mutation.attachment.ext,
                category: mutation.attachment.category,
                ...(mutation.attachment.mediaUrl ? { mediaUrl: mutation.attachment.mediaUrl } : {}),
                ...(mutation.attachment.stagedPath ? { stagedPath: mutation.attachment.stagedPath } : {}),
                addedAt: now,
              };
              const next: ComposerDraftRecord = {
                sessionKey: mutation.sessionKey,
                text: existing?.text ?? '',
                ...(existing?.richDoc ? { richDoc: structuredClone(existing.richDoc) } : {}),
                attachments: [...(existing?.attachments ?? []), added],
                revision: nextRev,
                updatedAt: now,
              };
              state.records.set(mutation.sessionKey, next);
              return { applied: true, draft: structuredClone(next), attachment: added, revision: nextRev };
            }
            if (mutation.op === 'removeAttachment') {
              const prevAttachments = existing?.attachments ?? [];
              const removed = prevAttachments.filter((a) => a.id === mutation.attachmentId);
              const remaining = prevAttachments.filter((a) => a.id !== mutation.attachmentId);
              const next: ComposerDraftRecord = {
                sessionKey: mutation.sessionKey,
                text: existing?.text ?? '',
                ...(existing?.richDoc ? { richDoc: structuredClone(existing.richDoc) } : {}),
                attachments: remaining,
                revision: nextRev,
                updatedAt: now,
              };
              state.records.set(mutation.sessionKey, next);
              for (const att of removed) {
                if (att.stagedPath) {
                  await fs.rm(att.stagedPath, { force: true });
                }
              }
              return { applied: true, draft: structuredClone(next), revision: nextRev };
            }
            state.records.delete(mutation.sessionKey);
            return { applied: true, draft: null, revision: nextRev };
          })();
          pendingMutations.push(run);
          return run;
        }),
        onChanged: vi.fn(() => () => {}),
      },
    };
    Object.defineProperty(window, 'electronAPI', {
      value: api,
      configurable: true,
      writable: true,
    });
    return api;
  }

  async function seedMobileSyncedPdf(ownerId: string, text = 'draft with mobile pdf') {
    const stagedPath = path.join(tmpDir, `${ownerId}-mobile-doc.pdf.bin`);
    await fs.writeFile(stagedPath, Buffer.from('%PDF-1.4 mobile synced content'));
    const state = getHostOwner(ownerId);
    state.revision += 1;
    state.records.set(COMPOSER_DRAFT_NEW_SESSION_KEY, {
      sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
      text,
      richDoc: plainTextToTiptapDoc(text) as Record<string, unknown>,
      attachments: [
        {
          id: 'mobile-pdf-1',
          name: 'report.pdf',
          mimeType: 'application/pdf',
          size: 30,
          ext: '.pdf',
          category: 'file',
          stagedPath,
          addedAt: 1000,
        },
      ],
      revision: state.revision,
      updatedAt: 1000,
    });
    return stagedPath;
  }

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-shot-draft-'));
    hostOwners = new Map();
    pendingMutations = [];
    activeHostOwner = 'owner-a';
    localStorage.clear();
    resetComposerDraftSyncForTest();
    setDataOwnerGeneration('owner-a', 1);
  });

  afterEach(async () => {
    takeComposerSubmitRequest(NEW_MAKER_DRAFT_KEY);
    setDataOwnerGeneration('owner-a', 99);
    setComposerDraftOwner('owner-a');
    clearDraft(NEW_MAKER_DRAFT_KEY);
    setDataOwnerGeneration('owner-b', 100);
    setComposerDraftOwner('owner-b');
    clearDraft(NEW_MAKER_DRAFT_KEY);
    setComposerDraftOwner(null);
    resetComposerDraftSyncForTest();
    vi.useRealTimers();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it.each(['translate', 'explain', 'extract'] as const)(
    'keeps mobile-synced PDF file on disk and referenced in draft after screenshot %s',
    async (action) => {
      const api = installHostBridge();
      const pdfPath = await seedMobileSyncedPdf('owner-a');
      setComposerDraftOwner('owner-a');
      await waitForComposerDraftHydration();

      expect(getDraft(NEW_MAKER_DRAFT_KEY)?.attachments.map((a) => a.id)).toEqual(['mobile-pdf-1']);

      const shotReq = makeScreenshotRequest(`shot354${action}`, action);
      const navigate = vi.fn();
      applyScreenshotComposeRequest(shotReq, navigate, '/');
      await flushHostMutations();

      const stat = await fs.stat(pdfPath).catch(() => null);
      expect(stat).not.toBeNull();
      expect(getDraft(NEW_MAKER_DRAFT_KEY)?.attachments.map((a) => a.id)).toEqual(['mobile-pdf-1']);
      expect(JSON.stringify(getDraft(NEW_MAKER_DRAFT_KEY)?.text)).toContain('draft with mobile pdf');
      expect(getAllDraftAttachmentUrls()).toContain(shotReq.url);
      expect(api.cindyMediaStorage.reportDraftUrls).toHaveBeenCalled();
      const submit = peekComposerSubmitRequest(NEW_MAKER_DRAFT_KEY);
      expect(submit?.payload?.attachments.map((a) => a.url)).toEqual([shotReq.url]);
      expect(submit?.payload?.text.trim().length).toBeGreaterThan(0);

      const hostOwnerA = getHostOwner('owner-a');
      expect(
        hostOwnerA.mutations.some(
          (m) => m.mutation.op === 'removeAttachment' && m.mutation.attachmentId === 'mobile-pdf-1',
        ),
      ).toBe(false);
    },
  );

  it('still deletes staged PDF file on disk when user genuinely removes the attachment', async () => {
    installHostBridge();
    const pdfPath = await seedMobileSyncedPdf('owner-a');
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const current = getDraft(NEW_MAKER_DRAFT_KEY);
    saveDraft(NEW_MAKER_DRAFT_KEY, {
      text: current?.text ?? null,
      attachments: [],
    });
    await flushHostMutations();

    const stat = await fs.stat(pdfPath).catch(() => null);
    expect(stat).toBeNull();
    expect(getDraft(NEW_MAKER_DRAFT_KEY)?.attachments).toEqual([]);
  });

  it('does not leak owner-a draft into owner-b host store on account switch during screenshot wait and preserves owner-a on switch back', async () => {
    vi.useFakeTimers();
    installHostBridge();
    const pdfPath = await seedMobileSyncedPdf('owner-a', 'owner A private draft');
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    applyScreenshotComposeRequest(makeScreenshotRequest('shot355', 'translate'), vi.fn(), '/');

    activeHostOwner = 'owner-b';
    setDataOwnerGeneration('owner-b', 2);
    setComposerDraftOwner('owner-b');
    await waitForComposerDraftHydration();

    await vi.advanceTimersByTimeAsync(1_500);

    const hostOwnerB = getHostOwner('owner-b');
    expect(hostOwnerB.records.get(COMPOSER_DRAFT_NEW_SESSION_KEY)).toBeUndefined();
    expect(hostOwnerB.mutations).toEqual([]);
    expect(getDraft(NEW_MAKER_DRAFT_KEY)).toBeUndefined();
    expect(peekComposerSubmitRequest(NEW_MAKER_DRAFT_KEY)).toBeNull();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(hostOwnerB.mutations).toEqual([]);
    expect(getDraft(NEW_MAKER_DRAFT_KEY)).toBeUndefined();

    activeHostOwner = 'owner-a';
    setDataOwnerGeneration('owner-a', 3);
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    expect(JSON.stringify(getDraft(NEW_MAKER_DRAFT_KEY)?.text)).toContain('owner A private draft');
    const attachments = getDraft(NEW_MAKER_DRAFT_KEY)?.attachments ?? [];
    expect(attachments.map((a) => a.id)).toContain('mobile-pdf-1');
    expect(attachments.map((a) => a.name)).toContain('shot355.png');
    expect(await fs.stat(pdfPath).catch(() => null)).not.toBeNull();
  });

  it('keeps user edits intact when editing draft during pending screenshot wait or after expiry', async () => {
    vi.useFakeTimers();
    installHostBridge();
    const pdfPath = await seedMobileSyncedPdf('owner-a', 'initial draft');
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    applyScreenshotComposeRequest(makeScreenshotRequest('shot354edit', 'translate'), vi.fn(), '/');

    const current = getDraft(NEW_MAKER_DRAFT_KEY)!;
    saveDraft(NEW_MAKER_DRAFT_KEY, {
      ...current,
      text: plainTextToTiptapDoc('user edited during wait'),
    });

    await vi.advanceTimersByTimeAsync(20_000);

    expect(peekComposerSubmitRequest(NEW_MAKER_DRAFT_KEY)).toBeNull();
    expect(JSON.stringify(getDraft(NEW_MAKER_DRAFT_KEY)?.text)).toContain('user edited during wait');
    expect(JSON.stringify(getDraft(NEW_MAKER_DRAFT_KEY)?.text)).not.toContain('initial draft');
    expect(JSON.stringify(getDraft(NEW_MAKER_DRAFT_KEY)?.text)).toContain('Detect the languages in this screenshot');
    expect(getDraft(NEW_MAKER_DRAFT_KEY)?.attachments.map((a) => a.name)).toEqual(['report.pdf', 'shot354edit.png']);
    expect(await fs.stat(pdfPath).catch(() => null)).not.toBeNull();
  });

  it('does not write cross-owner recovery saves into active owner host store and persists local fallback across fast switches', async () => {
    vi.useFakeTimers();
    installHostBridge();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const scopeA = captureDraftRecoveryScope(NEW_MAKER_DRAFT_KEY);
    activeHostOwner = 'owner-b';
    setDataOwnerGeneration('owner-b', 2);
    setComposerDraftOwner('owner-b');
    await waitForComposerDraftHydration();

    scopeA.save({
      text: plainTextToTiptapDoc('owner A recovered text'),
      attachments: [],
    });
    await vi.advanceTimersByTimeAsync(1_000);

    const hostOwnerB = getHostOwner('owner-b');
    expect(hostOwnerB.mutations).toEqual([]);
    expect(getDraft(NEW_MAKER_DRAFT_KEY)).toBeUndefined();

    Object.defineProperty(window, 'electronAPI', {
      value: { cindyMediaStorage: { reportDraftUrls: vi.fn() } },
      configurable: true,
      writable: true,
    });
    resetComposerDraftSyncForTest();
    setDataOwnerGeneration('owner-a', 3);
    setComposerDraftOwner('owner-a');
    const localScopeA = captureDraftRecoveryScope(NEW_MAKER_DRAFT_KEY);

    setDataOwnerGeneration('owner-b', 4);
    setComposerDraftOwner('owner-b');
    localScopeA.save({
      text: plainTextToTiptapDoc('owner A local persisted text'),
      attachments: [],
    });

    setDataOwnerGeneration('owner-c', 5);
    setComposerDraftOwner('owner-c');

    const persistedA = readPersistedComposerDrafts('owner:owner-a:');
    expect(persistedA.some((entry) => JSON.stringify(entry.text).includes('owner A local persisted text'))).toBe(true);
    const persistedB = readPersistedComposerDrafts('owner:owner-b:');
    expect(persistedB).toEqual([]);
    const persistedC = readPersistedComposerDrafts('owner:owner-c:');
    expect(persistedC).toEqual([]);
  });
});
