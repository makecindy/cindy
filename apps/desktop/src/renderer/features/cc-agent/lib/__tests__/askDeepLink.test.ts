// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GhostSetupStatus, InstalledGhost } from '../../../../../shared/ghost';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import { clearDraft, getDraft, plainTextToTiptapDoc, saveDraft } from '@/lib/composerDraftStore';
import { getDraft as getWorkspaceDraft, patchDraft, resetDraftWorkspaceTargets } from '@/state/newMakerDraft';
import { applyAskDeepLink, type AskDeepLinkDeps } from '../askDeepLink';

function makeGhost(overrides: {
  id?: string;
  name?: string;
  command?: string;
  namespace?: string | null;
  enabled?: boolean;
  retirement?: InstalledGhost['retirement'];
} = {}): InstalledGhost {
  const id = overrides.id ?? 'workforce-ai-analysis';
  const namespace = overrides.namespace === undefined ? 'xd' : overrides.namespace;
  const dir = namespace === null ? `/plugins/${id}` : `/plugins/_ns/${namespace}/${id}`;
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
  clearDraft(NEW_MAKER_DRAFT_KEY);
  resetDraftWorkspaceTargets();
});

afterEach(() => {
  clearDraft(NEW_MAKER_DRAFT_KEY);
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

  it('preserves existing draft text when link specifies only plugin without prompt', async () => {
    saveDraft(NEW_MAKER_DRAFT_KEY, {
      text: plainTextToTiptapDoc('already typed question'),
      attachments: [],
    });
    const { deps, navigate, confirmReplaceDraft } = makeDeps();

    const outcome = await applyAskDeepLink({ type: 'ask', plugin: 'workforce-ai-analysis' }, deps);

    expect(outcome).toBe('opened-new-chat');
    expect(confirmReplaceDraft).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/new');
    const draft = getDraft(NEW_MAKER_DRAFT_KEY);
    expect(draft?.pendingGhostId).toBe('_ns__xd__workforce-ai-analysis');
    expect(draft?.text).toEqual(plainTextToTiptapDoc('already typed question'));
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

  it('disambiguates multiple installed instances using namespace', async () => {
    const rootGhost = makeGhost({ id: 'shared-tool', namespace: null, name: 'Public Tool' });
    const orgGhost = makeGhost({ id: 'shared-tool', namespace: 'xd', name: 'Org Tool' });
    const { deps, navigate } = makeDeps({ getInstalledGhosts: () => [rootGhost, orgGhost] });

    const outcome = await applyAskDeepLink(
      { type: 'ask', plugin: 'shared-tool', namespace: null, prompt: 'ping' },
      deps,
    );

    expect(outcome).toBe('opened-new-chat');
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/new');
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

    const needsSetup = makeDeps({
      getSetupStatus: async () => ({ ready: false } as GhostSetupStatus),
    });
    expect(await applyAskDeepLink({ type: 'ask', plugin: 'workforce-ai-analysis', prompt: 'hi' }, needsSetup.deps)).toBe('plugin-needs-setup');
    expect(needsSetup.notifyError).toHaveBeenCalledOnce();
    expect(needsSetup.navigate).toHaveBeenCalledExactlyOnceWith('/plugins?ghost=_ns__xd__workforce-ai-analysis');
    expect(getDraft(NEW_MAKER_DRAFT_KEY)).toBeUndefined();
  });

  it('asks for confirmation before overwriting an existing unsent draft and keeps it on cancel', async () => {
    saveDraft(NEW_MAKER_DRAFT_KEY, {
      text: plainTextToTiptapDoc('my unsent work'),
      attachments: [],
    });
    const cancelled = makeDeps({ confirmReplaceDraft: vi.fn(async () => false) });

    expect(
      await applyAskDeepLink({ type: 'ask', plugin: 'workforce-ai-analysis', prompt: 'external prompt' }, cancelled.deps),
    ).toBe('cancelled-draft-replace');
    expect(cancelled.confirmReplaceDraft).toHaveBeenCalledOnce();
    expect(cancelled.navigate).not.toHaveBeenCalled();
    expect(getDraft(NEW_MAKER_DRAFT_KEY)?.text).toEqual(plainTextToTiptapDoc('my unsent work'));

    const confirmed = makeDeps({ confirmReplaceDraft: vi.fn(async () => true) });
    expect(
      await applyAskDeepLink({ type: 'ask', plugin: 'workforce-ai-analysis', prompt: 'external prompt' }, confirmed.deps),
    ).toBe('opened-new-chat');
    expect(confirmed.navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/new');
    expect(getDraft(NEW_MAKER_DRAFT_KEY)?.text).toEqual(plainTextToTiptapDoc('external prompt'));
  });
});
