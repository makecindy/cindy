import type { DeepLinkAskPayload } from '../../../../shared/askDeepLink';
import type { GhostSetupStatus, InstalledGhost } from '../../../../shared/ghost';
import {
  installedGhostStoragePart,
  resolvePluginInstanceQuery,
} from '../../../../shared/pluginIdentity';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import {
  getDraft,
  plainTextToTiptapDoc,
  saveDraft,
  tiptapDocHasContent,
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
  | 'cancelled-draft-replace';

export async function applyAskDeepLink(
  payload: DeepLinkAskPayload,
  deps: AskDeepLinkDeps,
): Promise<AskDeepLinkOutcome> {
  let pendingGhostId: string | undefined;

  if (payload.plugin) {
    const resolved = resolvePluginInstanceQuery(
      deps.getInstalledGhosts(),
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
    if (!ghost.enabled || Boolean(ghost.retirement) || !ghost.manifest.command) {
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
    if (setupStatus && !setupStatus.ready) {
      deps.notifyError(deps.t('ccAgent.sidebar.deepLink.pluginNeedsSetup', { name: displayName }));
      deps.navigate(`/plugins?ghost=${encodeURIComponent(storagePart)}`);
      return 'plugin-needs-setup';
    }

    pendingGhostId = storagePart;
  }

  const existing = getDraft(NEW_MAKER_DRAFT_KEY);
  const hasExistingText = Boolean(existing?.text && tiptapDocHasContent(existing.text));
  const replacingPrompt = Boolean(payload.prompt);

  if (replacingPrompt && hasExistingText) {
    if (!deps.confirmReplaceDraft) return 'cancelled-draft-replace';
    const accepted = await deps.confirmReplaceDraft({
      title: deps.t('ccAgent.sidebar.deepLink.replaceDraftTitle'),
      description: deps.t('ccAgent.sidebar.deepLink.replaceDraftDescription'),
      confirmText: deps.t('ccAgent.sidebar.deepLink.replaceDraftConfirm'),
      cancelText: deps.t('ccAgent.sidebar.deepLink.replaceDraftCancel'),
    });
    if (!accepted) return 'cancelled-draft-replace';
  }

  saveDraft(NEW_MAKER_DRAFT_KEY, {
    text: payload.prompt ? plainTextToTiptapDoc(payload.prompt) : (existing?.text ?? null),
    attachments: replacingPrompt && hasExistingText ? [] : (existing?.attachments ?? []),
    quotes: replacingPrompt && hasExistingText ? [] : (existing?.quotes ?? []),
    browserComments: replacingPrompt && hasExistingText ? [] : (existing?.browserComments ?? []),
    ...(pendingGhostId ? { pendingGhostId } : {}),
    focusAtEnd: true,
  });
  resetDraftWorkspaceTargets();
  deps.navigate('/cc-agent/new');
  return 'opened-new-chat';
}
