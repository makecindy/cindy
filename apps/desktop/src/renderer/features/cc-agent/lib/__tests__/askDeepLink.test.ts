// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { COMPOSER_DRAFT_NEW_SESSION_KEY } from '@cindy/device-link';
import type { GhostSetupStatus, InstalledGhost } from '../../../../../shared/ghost';
import type { AttachedFile } from '@/lib/fileTypes';
import {
  __testing as dataOwnerTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  armDetachedVoiceDraftPersist,
  clearArmedDetachedVoiceDraft,
  hasArmedDetachedVoiceDraft,
  registerPendingComposerSend,
  settleArmedDetachedVoiceDraft,
} from '@/components/new-chat/composerSendOwnership';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import { peekComposerSubmitRequest, requestComposerSubmit } from '@/lib/composerActionsBus';
import {
  clearDraft,
  getDraft,
  plainTextToTiptapDoc,
  registerDraftFlush,
  resetComposerDraftSyncForTest,
  saveDraft,
  setComposerDraftOwner,
  trackPendingDraftAttachment,
} from '@/lib/composerDraftStore';
import { getDraft as getWorkspaceDraft, patchDraft, resetDraftWorkspaceTargets } from '@/state/newMakerDraft';
import { applyAskDeepLink, type AskDeepLinkDeps } from '../askDeepLink';

function makeGhost(overrides: {
  id?: string;
  name?: string;
  command?: string;
  namespace?: string | null;
  enabled?: boolean;
  dir?: string;
  retirement?: InstalledGhost['retirement'];
} = {}): InstalledGhost {
  const id = overrides.id ?? 'workforce-ai-analysis';
  const namespace = overrides.namespace === undefined ? 'xd' : overrides.namespace;
  const dir = overrides.dir ?? (namespace === null ? `/plugins/${id}` : `/plugins/_ns/${namespace}/${id}`);
  return {
    manifest: {
      id,
      name: overrides.name ?? 'Workforce AI Analysis',
      version: '1.0.0',
      description: 'Workforce plugin',
      entry: 'main.js',
      command: overrides.command === undefined ? id : overrides.command,
    } as InstalledGhost['manifest'],
    namespace,
    namespaceState: 'confirmed',
    enabled: overrides.enabled ?? true,
    dir,
    installedAt: 1,
    approval: { approved: true, approvedAt: 1, manifestHash: 'h1' } as unknown as InstalledGhost['approval'],
    ...(overrides.retirement ? { retirement: overrides.retirement } : {}),
  } as InstalledGhost;
}

function makeDeps(overrides: Partial<AskDeepLinkDeps> = {}) {
  const navigate = overrides.navigate ?? vi.fn();
  const notifyError = overrides.notifyError ?? vi.fn();
  const confirmReplaceDraft = overrides.confirmReplaceDraft ?? vi.fn(async () => true);
  const getSetupStatus = overrides.getSetupStatus ?? vi.fn(async (): Promise<GhostSetupStatus | null> => ({ ready: true } as GhostSetupStatus));
  const deps: AskDeepLinkDeps = {
    getInstalledGhosts: () => [makeGhost()],
    ...overrides,
    getSetupStatus,
    navigate,
    notifyError,
    confirmReplaceDraft,
    t: overrides.t ?? ((key, params) => `${key}:${JSON.stringify(params ?? {})}`),
  };
  return { deps, navigate, notifyError, confirmReplaceDraft, getSetupStatus };
}

beforeEach(() => {
  dataOwnerTesting.reset();
  setDataOwnerGeneration('owner-a', 1);
  setComposerDraftOwner('owner-a');
  clearDraft(NEW_MAKER_DRAFT_KEY);
  resetDraftWorkspaceTargets();
});

afterEach(() => {
  clearArmedDetachedVoiceDraft();
  clearDraft(NEW_MAKER_DRAFT_KEY);
  setComposerDraftOwner('owner-b');
  clearDraft(NEW_MAKER_DRAFT_KEY);
  setComposerDraftOwner('owner-a');
  dataOwnerTesting.reset();
  resetDraftWorkspaceTargets();
  vi.restoreAllMocks();
});

describe('applyAskDeepLink', () => {
  it('prefills plugin and prompt into new-chat draft without sending and resets workspace targets', async () => {
    patchDraft({ workingDir: '/stale/project', extraDirs: ['/stale/extra'] });
    const { deps, navigate, notifyError, confirmReplaceDraft } = makeDeps();

    const outcome = await applyAskDeepLink(
      { type: 'ask', plugin: 'workforce-ai-analysis', namespace: 'xd', prompt: '查一下本月人力统计' },
      deps,
    );

    expect(outcome).toBe('opened-new-chat');
    expect(notifyError).not.toHaveBeenCalled();
    expect(confirmReplaceDraft).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/new');
    expect(getWorkspaceDraft().workingDir).toBeNull();
    const draft = getDraft(NEW_MAKER_DRAFT_KEY);
    expect(draft?.pendingGhostId).toBe('_ns__xd__workforce-ai-analysis');
    expect(draft?.focusAtEnd).toBe(true);
    expect(draft?.text).toEqual(plainTextToTiptapDoc('查一下本月人力统计'));
  });

  it('preserves existing draft text and flushed edits when link specifies only plugin without prompt', async () => {
    const unregister = registerDraftFlush(NEW_MAKER_DRAFT_KEY, () => {
      saveDraft(NEW_MAKER_DRAFT_KEY, {
        text: plainTextToTiptapDoc('just typed before debounce'),
        attachments: [],
      });
    });
    try {
      const { deps, navigate, confirmReplaceDraft } = makeDeps();

      const outcome = await applyAskDeepLink({ type: 'ask', plugin: 'workforce-ai-analysis' }, deps);

      expect(outcome).toBe('opened-new-chat');
      expect(confirmReplaceDraft).not.toHaveBeenCalled();
      expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/new');
      const draft = getDraft(NEW_MAKER_DRAFT_KEY);
      expect(draft?.pendingGhostId).toBe('_ns__xd__workforce-ai-analysis');
      expect(draft?.text).toEqual(plainTextToTiptapDoc('just typed before debounce'));
    } finally {
      unregister();
    }
  });

  it('supports prompt-only ask links without attaching a plugin', async () => {
    const { deps, navigate } = makeDeps({ getInstalledGhosts: () => [] });

    const outcome = await applyAskDeepLink({ type: 'ask', prompt: 'summarize today' }, deps);

    expect(outcome).toBe('opened-new-chat');
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/new');
    const draft = getDraft(NEW_MAKER_DRAFT_KEY);
    expect(draft?.pendingGhostId).toBeUndefined();
    expect(draft?.text).toEqual(plainTextToTiptapDoc('summarize today'));
  });

  it('disambiguates multiple installed instances using namespace and treats legacy root + org as ambiguous when unqualified', async () => {
    const legacyRootGhost = makeGhost({ id: 'shared-tool', namespace: null, dir: '/plugins/shared-tool', name: 'Public Tool' });
    const orgGhost = makeGhost({ id: 'shared-tool', namespace: 'xd', dir: '/plugins/_ns/xd/shared-tool', name: 'Org Tool' });
    const unqualified = makeDeps({ getInstalledGhosts: () => [legacyRootGhost, orgGhost] });

    expect(
      await applyAskDeepLink({ type: 'ask', plugin: 'shared-tool', prompt: 'ping' }, unqualified.deps),
    ).toBe('plugin-ambiguous');
    expect(unqualified.notifyError).toHaveBeenCalledOnce();
    expect(unqualified.navigate).toHaveBeenCalledExactlyOnceWith('/plugins');

    const qualified = makeDeps({ getInstalledGhosts: () => [legacyRootGhost, orgGhost] });
    expect(
      await applyAskDeepLink({ type: 'ask', plugin: 'shared-tool', namespace: null, prompt: 'ping' }, qualified.deps),
    ).toBe('opened-new-chat');
    expect(qualified.navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/new');
    expect(getDraft(NEW_MAKER_DRAFT_KEY)?.pendingGhostId).toBe('shared-tool');
  });

  it('routes to plugins page with error when plugin is missing or ambiguous', async () => {
    const { deps: missingDeps, navigate: nav1, notifyError: err1 } = makeDeps({
      getInstalledGhosts: () => [],
    });
    expect(await applyAskDeepLink({ type: 'ask', plugin: 'not-installed', prompt: 'hi' }, missingDeps)).toBe('plugin-missing');
    expect(err1).toHaveBeenCalledOnce();
    expect(nav1).toHaveBeenCalledExactlyOnceWith('/plugins');
    expect(getDraft(NEW_MAKER_DRAFT_KEY)).toBeUndefined();

    const { deps: ambDeps, navigate: nav2, notifyError: err2 } = makeDeps({
      getInstalledGhosts: () => [
        makeGhost({ id: 'dup', namespace: 'org-a' }),
        makeGhost({ id: 'dup', namespace: 'org-b' }),
      ],
    });
    expect(await applyAskDeepLink({ type: 'ask', plugin: 'dup', prompt: 'hi' }, ambDeps)).toBe('plugin-ambiguous');
    expect(err2).toHaveBeenCalledOnce();
    expect(nav2).toHaveBeenCalledExactlyOnceWith('/plugins');
  });

  it('routes to plugin detail when plugin is disabled, retired, has no command, or needs setup', async () => {
    const disabled = makeDeps({ getInstalledGhosts: () => [makeGhost({ enabled: false })] });
    expect(await applyAskDeepLink({ type: 'ask', plugin: 'workforce-ai-analysis' }, disabled.deps)).toBe('plugin-unavailable');
    expect(disabled.navigate).toHaveBeenCalledExactlyOnceWith('/plugins?ghost=_ns__xd__workforce-ai-analysis');

    const noCommand = makeDeps({ getInstalledGhosts: () => [makeGhost({ command: '' })] });
    expect(await applyAskDeepLink({ type: 'ask', plugin: 'workforce-ai-analysis' }, noCommand.deps)).toBe('plugin-unavailable');
    expect(noCommand.navigate).toHaveBeenCalledExactlyOnceWith('/plugins?ghost=_ns__xd__workforce-ai-analysis');

    const excludedFromComposer = makeDeps({
      getInstalledGhosts: () => [
        makeGhost({ id: 'cindy-mivo', namespace: null, name: 'Cindy Mivo' }),
        makeGhost({ id: 'xd-mivo', namespace: 'xd', name: 'XD Mivo' }),
      ],
    });
    expect(await applyAskDeepLink({ type: 'ask', plugin: 'cindy-mivo', prompt: 'hi' }, excludedFromComposer.deps)).toBe('plugin-unavailable');
    expect(excludedFromComposer.navigate).toHaveBeenCalledExactlyOnceWith('/plugins?ghost=cindy-mivo');
    expect(getDraft(NEW_MAKER_DRAFT_KEY)).toBeUndefined();

    const needsSetup = makeDeps({
      getSetupStatus: async () => ({ ready: false } as GhostSetupStatus),
    });
    expect(await applyAskDeepLink({ type: 'ask', plugin: 'workforce-ai-analysis', prompt: 'hi' }, needsSetup.deps)).toBe('plugin-needs-setup');
    expect(needsSetup.notifyError).toHaveBeenCalledOnce();
    expect(needsSetup.navigate).toHaveBeenCalledExactlyOnceWith('/plugins?ghost=_ns__xd__workforce-ai-analysis');
    expect(getDraft(NEW_MAKER_DRAFT_KEY)).toBeUndefined();
  });

  it('flushes pending composer edits before checking draft replacement', async () => {
    const unregister = registerDraftFlush(NEW_MAKER_DRAFT_KEY, () => {
      saveDraft(NEW_MAKER_DRAFT_KEY, {
        text: plainTextToTiptapDoc('freshly typed text'),
        attachments: [],
      });
    });
    try {
      const cancelled = makeDeps({ confirmReplaceDraft: vi.fn(async () => false) });
      expect(await applyAskDeepLink({ type: 'ask', prompt: 'external prompt' }, cancelled.deps)).toBe('cancelled-draft-replace');
      expect(cancelled.confirmReplaceDraft).toHaveBeenCalledOnce();
      expect(cancelled.navigate).not.toHaveBeenCalled();
      expect(getDraft(NEW_MAKER_DRAFT_KEY)?.text).toEqual(plainTextToTiptapDoc('freshly typed text'));
    } finally {
      unregister();
    }
  });

  it('confirms before replacing attachment-only or comment-only drafts and clears old attachments on confirm', async () => {
    const attachment: AttachedFile = {
      id: 'att-1',
      name: 'report.pdf',
      path: '/tmp/report.pdf',
      ext: '.pdf',
      size: 128,
      category: 'pdf',
      mimeType: 'application/pdf',
    };
    const screenshot: AttachedFile = {
      id: 'shot-1',
      name: 'shot.png',
      path: '/tmp/shot.png',
      ext: '.png',
      size: 64,
      category: 'image',
      mimeType: 'image/png',
    };
    saveDraft(NEW_MAKER_DRAFT_KEY, {
      text: null,
      attachments: [attachment],
      browserComments: [{
        id: 'c1',
        markerNumber: 1,
        pageUrl: 'https://example.test',
        target: { tagName: 'h1', selector: 'h1', textSnippet: 'title' } as never,
        comment: 'note',
        screenshot,
      }],
    });

    const cancelled = makeDeps({ confirmReplaceDraft: vi.fn(async () => false) });
    expect(await applyAskDeepLink({ type: 'ask', prompt: 'external prompt' }, cancelled.deps)).toBe('cancelled-draft-replace');
    expect(cancelled.confirmReplaceDraft).toHaveBeenCalledOnce();
    expect(getDraft(NEW_MAKER_DRAFT_KEY)?.attachments).toHaveLength(1);
    expect(getDraft(NEW_MAKER_DRAFT_KEY)?.browserComments).toHaveLength(1);

    const confirmed = makeDeps({ confirmReplaceDraft: vi.fn(async () => true) });
    expect(await applyAskDeepLink({ type: 'ask', prompt: 'external prompt' }, confirmed.deps)).toBe('opened-new-chat');
    expect(confirmed.confirmReplaceDraft).toHaveBeenCalledOnce();
    expect(confirmed.navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/new');
    const next = getDraft(NEW_MAKER_DRAFT_KEY);
    expect(next?.text).toEqual(plainTextToTiptapDoc('external prompt'));
    expect(next?.attachments).toEqual([]);
    expect(next?.quotes).toEqual([]);
    expect(next?.browserComments).toEqual([]);
  });

  it('cancels without writing or navigating if data owner switches during setup check or confirmation', async () => {
    let resolveSetup: ((status: GhostSetupStatus | null) => void) | undefined;
    const setupSwitch = makeDeps({
      getSetupStatus: () => new Promise((resolve) => { resolveSetup = resolve; }),
    });
    const pendingSetup = applyAskDeepLink(
      { type: 'ask', plugin: 'workforce-ai-analysis', prompt: 'owner-a private prompt' },
      setupSwitch.deps,
    );
    setDataOwnerGeneration('owner-b', 2);
    setComposerDraftOwner('owner-b');
    resolveSetup?.({ ready: true } as GhostSetupStatus);

    expect(await pendingSetup).toBe('stale-owner');
    expect(setupSwitch.navigate).not.toHaveBeenCalled();
    expect(setupSwitch.notifyError).not.toHaveBeenCalled();
    expect(getDraft(NEW_MAKER_DRAFT_KEY)).toBeUndefined();

    setDataOwnerGeneration('owner-a', 3);
    setComposerDraftOwner('owner-a');
    saveDraft(NEW_MAKER_DRAFT_KEY, { text: plainTextToTiptapDoc('owner-a draft'), attachments: [] });
    let resolveConfirm: ((accepted: boolean) => void) | undefined;
    const confirmSwitch = makeDeps({
      confirmReplaceDraft: () => new Promise((resolve) => { resolveConfirm = resolve; }),
    });
    const pendingConfirm = applyAskDeepLink(
      { type: 'ask', prompt: 'owner-a external prompt' },
      confirmSwitch.deps,
    );
    setDataOwnerGeneration('owner-b', 4);
    setComposerDraftOwner('owner-b');
    resolveConfirm?.(true);

    expect(await pendingConfirm).toBe('stale-owner');
    expect(confirmSwitch.navigate).not.toHaveBeenCalled();
    expect(getDraft(NEW_MAKER_DRAFT_KEY)).toBeUndefined();
  });

  it('waits for persisted drafts to hydrate before checking replacement and cancels if owner switches during hydration', async () => {
    let resolveList: ((value: unknown) => void) | undefined;
    const list = vi.fn(() => new Promise((resolve) => { resolveList = resolve; }));
    const mutate = vi.fn(async () => ({ applied: true, draft: null, revision: 1 }));
    vi.stubGlobal('window', {
      electronAPI: {
        composerDraft: { list, mutate, onChanged: () => () => {} },
      },
    });
    try {
      resetComposerDraftSyncForTest();
      setDataOwnerGeneration('hydrate-owner', 10);
      setComposerDraftOwner('hydrate-owner');

      const cancelled = makeDeps({ confirmReplaceDraft: vi.fn(async () => false) });
      const pendingAsk = applyAskDeepLink({ type: 'ask', prompt: 'external prompt' }, cancelled.deps);

      expect(cancelled.confirmReplaceDraft).not.toHaveBeenCalled();
      resolveList?.({
        drafts: [{
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: 'persisted unsent draft',
          attachments: [],
          revision: 1,
          updatedAt: Date.now(),
        }],
        revision: 1,
        clearedBySessionKey: {},
      });

      expect(await pendingAsk).toBe('cancelled-draft-replace');
      expect(cancelled.confirmReplaceDraft).toHaveBeenCalledOnce();
      expect(cancelled.navigate).not.toHaveBeenCalled();
      expect(getDraft(NEW_MAKER_DRAFT_KEY)?.text).toEqual(plainTextToTiptapDoc('persisted unsent draft'));

      let resolveSecondList: ((value: unknown) => void) | undefined;
      list.mockImplementationOnce(() => new Promise((resolve) => { resolveSecondList = resolve; }));
      resetComposerDraftSyncForTest();
      setDataOwnerGeneration('hydrate-owner-1', 11);
      setComposerDraftOwner('hydrate-owner-1');
      const ownerSwitch = makeDeps();
      const pendingSwitch = applyAskDeepLink({ type: 'ask', prompt: 'owner-1 prompt' }, ownerSwitch.deps);
      setDataOwnerGeneration('hydrate-owner-2', 12);
      setComposerDraftOwner('hydrate-owner-2');
      resolveSecondList?.({ drafts: [], revision: 0, clearedBySessionKey: {} });
      expect(await pendingSwitch).toBe('stale-owner');
      expect(ownerSwitch.navigate).not.toHaveBeenCalled();
      expect(getDraft(NEW_MAKER_DRAFT_KEY)).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      resetComposerDraftSyncForTest();
      setComposerDraftOwner('owner-a');
    }
  });

  it('cancels pending attachment registrations on prompt replacement while preserving them for plugin-only links', async () => {
    const pendingForPluginOnly = trackPendingDraftAttachment(NEW_MAKER_DRAFT_KEY);
    const pluginOnly = makeDeps();
    expect(await applyAskDeepLink({ type: 'ask', plugin: 'workforce-ai-analysis' }, pluginOnly.deps)).toBe('opened-new-chat');
    expect(pluginOnly.confirmReplaceDraft).not.toHaveBeenCalled();
    expect(pendingForPluginOnly.destination()).toBe(NEW_MAKER_DRAFT_KEY);

    const cancelled = makeDeps({ confirmReplaceDraft: vi.fn(async () => false) });
    expect(await applyAskDeepLink({ type: 'ask', prompt: 'external prompt' }, cancelled.deps)).toBe('cancelled-draft-replace');
    expect(cancelled.confirmReplaceDraft).toHaveBeenCalledOnce();
    expect(pendingForPluginOnly.destination()).toBe(NEW_MAKER_DRAFT_KEY);

    const confirmed = makeDeps({ confirmReplaceDraft: vi.fn(async () => true) });
    expect(await applyAskDeepLink({ type: 'ask', prompt: 'external prompt' }, confirmed.deps)).toBe('opened-new-chat');
    expect(confirmed.confirmReplaceDraft).toHaveBeenCalledOnce();
    expect(pendingForPluginOnly.destination()).toBeUndefined();
    expect(getDraft(NEW_MAKER_DRAFT_KEY)?.text).toEqual(plainTextToTiptapDoc('external prompt'));
  });

  it('clears armed detached voice writes on prompt replacement without affecting unrelated sessions', async () => {
    armDetachedVoiceDraftPersist(NEW_MAKER_DRAFT_KEY, '');
    const confirmed = makeDeps({ confirmReplaceDraft: vi.fn(async () => true) });
    expect(await applyAskDeepLink({ type: 'ask', prompt: 'external prompt' }, confirmed.deps)).toBe('opened-new-chat');
    expect(confirmed.confirmReplaceDraft).toHaveBeenCalledOnce();
    expect(hasArmedDetachedVoiceDraft(NEW_MAKER_DRAFT_KEY)).toBe(false);

    settleArmedDetachedVoiceDraft('discarded speech');
    expect(getDraft(NEW_MAKER_DRAFT_KEY)?.text).toEqual(plainTextToTiptapDoc('external prompt'));

    armDetachedVoiceDraftPersist('other-session', '');
    clearDraft(NEW_MAKER_DRAFT_KEY);
    const unrelated = makeDeps();
    expect(await applyAskDeepLink({ type: 'ask', prompt: 'fresh prompt' }, unrelated.deps)).toBe('opened-new-chat');
    expect(hasArmedDetachedVoiceDraft('other-session')).toBe(true);
  });

  it('defers ask replacement while a composer send is pending and keeps original draft untouched until send completes', async () => {
    saveDraft(NEW_MAKER_DRAFT_KEY, { text: plainTextToTiptapDoc('user message being sent'), attachments: [] });
    let finishSend: (() => void) | undefined;
    const sendPromise = new Promise<void>((resolve) => {
      finishSend = () => {
        clearDraft(NEW_MAKER_DRAFT_KEY, { reason: 'sent' });
        resolve();
      };
    });
    registerPendingComposerSend(NEW_MAKER_DRAFT_KEY, sendPromise);

    const { deps, navigate, confirmReplaceDraft } = makeDeps();
    const pendingAsk = applyAskDeepLink({ type: 'ask', plugin: 'workforce-ai-analysis', prompt: 'external prompt' }, deps);

    await Promise.resolve();
    await Promise.resolve();
    expect(getDraft(NEW_MAKER_DRAFT_KEY)?.text).toEqual(plainTextToTiptapDoc('user message being sent'));
    expect(navigate).not.toHaveBeenCalled();

    finishSend?.();
    expect(await pendingAsk).toBe('opened-new-chat');
    expect(confirmReplaceDraft).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/new');
    expect(getDraft(NEW_MAKER_DRAFT_KEY)?.text).toEqual(plainTextToTiptapDoc('external prompt'));
  });

  it('cancels queued composer submit requests before applying an ask plugin or prompt', async () => {
    requestComposerSubmit({
      storageKey: NEW_MAKER_DRAFT_KEY,
      payload: { text: 'Translate this screenshot', attachments: [] },
      onUnsent: () => saveDraft(NEW_MAKER_DRAFT_KEY, { text: plainTextToTiptapDoc('Translate this screenshot'), attachments: [] }),
    });
    expect(peekComposerSubmitRequest(NEW_MAKER_DRAFT_KEY)).not.toBeNull();

    const { deps, navigate } = makeDeps();
    expect(await applyAskDeepLink({ type: 'ask', plugin: 'workforce-ai-analysis' }, deps)).toBe('opened-new-chat');
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/new');
    expect(peekComposerSubmitRequest(NEW_MAKER_DRAFT_KEY)).toBeNull();
    expect(getDraft(NEW_MAKER_DRAFT_KEY)?.text).toEqual(plainTextToTiptapDoc('Translate this screenshot'));
  });

  it('serializes back-to-back prompt and plugin-only ask links so the plugin-only link preserves the prompt', async () => {
    let finishSend: (() => void) | undefined;
    const sendPromise = new Promise<void>((resolve) => {
      finishSend = resolve;
    });
    registerPendingComposerSend(NEW_MAKER_DRAFT_KEY, sendPromise);

    const first = makeDeps();
    const second = makeDeps();
    const p1 = applyAskDeepLink({ type: 'ask', prompt: 'first prompt' }, first.deps);
    const p2 = applyAskDeepLink({ type: 'ask', plugin: 'workforce-ai-analysis' }, second.deps);

    finishSend?.();
    expect(await p1).toBe('opened-new-chat');
    expect(await p2).toBe('opened-new-chat');
    const draft = getDraft(NEW_MAKER_DRAFT_KEY);
    expect(draft?.text).toEqual(plainTextToTiptapDoc('first prompt'));
    expect(draft?.pendingGhostId).toBe('_ns__xd__workforce-ai-analysis');
  });
});
