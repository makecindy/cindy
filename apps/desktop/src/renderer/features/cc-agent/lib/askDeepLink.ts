import type { DeepLinkAskPayload } from '../../../../shared/askDeepLink';
import type { GhostSetupStatus, InstalledGhost } from '../../../../shared/ghost';
import { projectGhostComposerEntries } from '../../../../shared/ghostComposer';
import {
  installedGhostStoragePart,
  resolveInstalledGhost,
} from '../../../../shared/pluginIdentity';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import {
  clearArmedDetachedVoiceDraft,
  hasArmedDetachedVoiceDraft,
  waitForPendingComposerSend,
} from '@/components/new-chat/composerSendOwnership';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import { cancelComposerSubmitRequest } from '@/lib/composerActionsBus';
import {
  cancelPendingDraftAttachments,
  draftHasContent,
  flushDraft,
  getDraft,
  hasPendingDraftAttachments,
  plainTextToTiptapDoc,
  saveDraft,
  waitForComposerDraftHydration,
} from '@/lib/composerDraftStore';
import { resetDraftWorkspaceTargets } from '@/state/newMakerDraft';

export interface AskDeepLinkDeps {
  getInstalledGhosts: () => readonly InstalledGhost[];
  getSetupStatus: (instanceId: string) => Promise<GhostSetupStatus | null>;
  navigate: (to: string) => void;
  notifyError: (message: string) => void;
  confirmReplaceDraft?: (options: {
    title: string;
    description: string;
    confirmText: string;
    cancelText: string;
  }) => Promise<boolean>;
  t: (key: string, params?: Record<string, string>) => string;
}

export type AskDeepLinkOutcome =
  | 'opened-new-chat'
  | 'plugin-missing'
  | 'plugin-ambiguous'
  | 'plugin-unavailable'
  | 'plugin-needs-setup'
  | 'cancelled-draft-replace'
  | 'stale-owner';

let askDeepLinkQueue: Promise<void> = Promise.resolve();

export function applyAskDeepLink(
  payload: DeepLinkAskPayload,
  deps: AskDeepLinkDeps,
): Promise<AskDeepLinkOutcome> {
  const ownerAtEntry = getDataOwnerGeneration();
  const run = askDeepLinkQueue.then(
    () => runAskDeepLink(payload, deps, ownerAtEntry),
    () => runAskDeepLink(payload, deps, ownerAtEntry),
  );
  askDeepLinkQueue = run.then(() => {}, () => {});
  return run;
}

async function runAskDeepLink(
  payload: DeepLinkAskPayload,
  deps: AskDeepLinkDeps,
  ownerAtEntry: ReturnType<typeof getDataOwnerGeneration>,
): Promise<AskDeepLinkOutcome> {
  if (!isDataOwnerGenerationCurrent(ownerAtEntry)) return 'stale-owner';
  let pendingGhostId: string | undefined;

  if (payload.plugin) {
    const installedGhosts = deps.getInstalledGhosts();
    const resolved = resolveInstalledGhost(
      installedGhosts,
      payload.plugin,
      payload.namespace,
    );
    if (resolved.status === 'missing') {
      deps.notifyError(deps.t('ccAgent.sidebar.deepLink.pluginNotFound', { plugin: payload.plugin }));
      deps.navigate('/plugins');
      return 'plugin-missing';
    }
    if (resolved.status === 'ambiguous') {
      deps.notifyError(deps.t('ccAgent.sidebar.deepLink.pluginAmbiguous', { plugin: payload.plugin }));
      deps.navigate('/plugins');
      return 'plugin-ambiguous';
    }

    const ghost = resolved.ghost;
    const storagePart = installedGhostStoragePart(ghost);
    const displayName = ghost.manifest.name || ghost.manifest.id;
    const composerEligible = projectGhostComposerEntries(installedGhosts).some(
      (entry) => entry.instanceKey === storagePart && entry.enabled && Boolean(entry.manifest.command),
    );
    if (!composerEligible) {
      deps.notifyError(deps.t('ccAgent.sidebar.deepLink.pluginUnavailable', { name: displayName }));
      deps.navigate(`/plugins?ghost=${encodeURIComponent(storagePart)}`);
      return 'plugin-unavailable';
    }

    let setupStatus: GhostSetupStatus | null = null;
    try {
      setupStatus = await deps.getSetupStatus(storagePart);
    } catch {
      setupStatus = null;
    }
    if (!isDataOwnerGenerationCurrent(ownerAtEntry)) return 'stale-owner';
    if (setupStatus && !setupStatus.ready) {
      deps.notifyError(deps.t('ccAgent.sidebar.deepLink.pluginNeedsSetup', { name: displayName }));
      deps.navigate(`/plugins?ghost=${encodeURIComponent(storagePart)}`);
      return 'plugin-needs-setup';
    }

    pendingGhostId = storagePart;
  }

  await waitForComposerDraftHydration();
  if (!isDataOwnerGenerationCurrent(ownerAtEntry)) return 'stale-owner';

  await waitForPendingComposerSend(NEW_MAKER_DRAFT_KEY);
  if (!isDataOwnerGenerationCurrent(ownerAtEntry)) return 'stale-owner';

  cancelComposerSubmitRequest(NEW_MAKER_DRAFT_KEY);
  flushDraft(NEW_MAKER_DRAFT_KEY);
  const existing = getDraft(NEW_MAKER_DRAFT_KEY);
  const hasExistingDraft =
    draftHasContent(existing) ||
    hasPendingDraftAttachments(NEW_MAKER_DRAFT_KEY) ||
    hasArmedDetachedVoiceDraft(NEW_MAKER_DRAFT_KEY);
  const replacingPrompt = Boolean(payload.prompt);

  if (replacingPrompt && hasExistingDraft) {
    if (!deps.confirmReplaceDraft) return 'cancelled-draft-replace';
    const accepted = await deps.confirmReplaceDraft({
      title: deps.t('ccAgent.sidebar.deepLink.replaceDraftTitle'),
      description: deps.t('ccAgent.sidebar.deepLink.replaceDraftDescription'),
      confirmText: deps.t('ccAgent.sidebar.deepLink.replaceDraftConfirm'),
      cancelText: deps.t('ccAgent.sidebar.deepLink.replaceDraftCancel'),
    });
    if (!isDataOwnerGenerationCurrent(ownerAtEntry)) return 'stale-owner';
    if (!accepted) return 'cancelled-draft-replace';
  }

  await waitForPendingComposerSend(NEW_MAKER_DRAFT_KEY);
  if (!isDataOwnerGenerationCurrent(ownerAtEntry)) return 'stale-owner';

  if (payload.prompt) {
    cancelPendingDraftAttachments(NEW_MAKER_DRAFT_KEY);
    if (hasArmedDetachedVoiceDraft(NEW_MAKER_DRAFT_KEY)) clearArmedDetachedVoiceDraft();
    saveDraft(NEW_MAKER_DRAFT_KEY, {
      text: plainTextToTiptapDoc(payload.prompt),
      attachments: [],
      quotes: [],
      browserComments: [],
      ...(pendingGhostId ? { pendingGhostId } : {}),
      focusAtEnd: true,
    });
  } else {
    flushDraft(NEW_MAKER_DRAFT_KEY);
    const latest = getDraft(NEW_MAKER_DRAFT_KEY);
    saveDraft(NEW_MAKER_DRAFT_KEY, {
      text: latest?.text ?? null,
      attachments: latest?.attachments ?? [],
      quotes: latest?.quotes ?? [],
      browserComments: latest?.browserComments ?? [],
      ...(latest?.builtInSkillIntent ? { builtInSkillIntent: latest.builtInSkillIntent } : {}),
      ...(pendingGhostId ? { pendingGhostId } : {}),
      focusAtEnd: true,
    });
  }
  resetDraftWorkspaceTargets();
  deps.navigate('/cc-agent/new');
  return 'opened-new-chat';
}
