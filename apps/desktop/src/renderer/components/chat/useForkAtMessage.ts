import { createElement, useCallback, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { toast } from '@/lib/toast';
import { ApiError } from '@/lib/httpClient';
import { forkAtMessage, getForkCapabilities, requestFork } from '@/lib/sessionService';
import { forkChoiceKey, createForkRequestId, teamForkFailure, shouldForgetForkRequest, type ForkRequest, type ForkTarget, type ForkOutcome } from '@cindy/maker-shared/fork-request';
import { ForkTargetPicker } from './ForkTargetPicker';
import { saveDraft as saveComposerDraft } from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';
import type { JSONContent } from '@tiptap/core';
import { emitRefresh as emitSessionsRefresh } from '@/lib/sessionsBus';
import { getSessionDeviceId } from '@/features/device-link/remoteProjectsStore';
import { refreshRemoteDeviceSessions } from '@/features/device-link/refreshRemoteSessions';
import {
  useSessionNavigationIntent,
  useSessionNavigationMode,
} from '@/features/cc-agent/embeddedSessionNavigation';
import { createLogger } from '@/lib/logger';
import { isCodexResumeNotReadyProjectionError } from '@cindy/maker-shared/agent-input-projection';
import { remoteAgentErrorCode } from '@cindy/device-link';
import { formatRemoteError } from '@cindy/maker-shared/device-link-contract';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { sharedTaskRecoveryI18nKey } from '../../../shared/sharedTaskRecovery';
import { remoteAgentLimitErrorKey } from '../../../shared/remoteAgentLimits';

const log = createLogger('useForkAtMessage');

export function textToTiptapDoc(text: string) {
  const trimmed = text ?? '';
  if (!trimmed) return null;
  return {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'text', text: trimmed }],
      },
    ],
  };
}

interface UseForkAtMessageOptions {
  sessionId?: string;
  messageClientId?: string;
  forkBlocked?: boolean;
  draftText?: string;
  draftDocument?: JSONContent | null;
  draftAttachments?: AttachedFile[];
  confirmation?: { title: string; description: string; confirmText: string };
}

export interface ForkAtMessageRunOptions {
  anchorClientId?: string;
  onConfirmed?: () => void;
}

export function useForkAtMessage({
  sessionId,
  messageClientId: defaultAnchor,
  forkBlocked,
  draftText,
  draftDocument,
  draftAttachments,
  confirmation,
}: UseForkAtMessageOptions): (options?: ForkAtMessageRunOptions) => Promise<void> {
  const { t } = useTranslation();
  const { confirm, confirmThree } = useConfirmDialog();
  const navigate = useNavigate();
  const navigationMode = useSessionNavigationMode();
  const reportSessionNavigation = useSessionNavigationIntent();
  const active = useRef(false);
  const generation = useRef(0);
  const request = useRef<ForkRequest | undefined>(undefined);
  const sourceKey = `${sessionId ?? ''}\u0000${defaultAnchor ?? ''}`;
  const sourceKeyRef = useRef(sourceKey);
  sourceKeyRef.current = sourceKey;
  useEffect(() => {
    generation.current += 1;
    request.current = undefined;
    return () => { generation.current += 1; };
  }, [sessionId, defaultAnchor]);

  return useCallback(async (options?: ForkAtMessageRunOptions) => {
    const messageClientId = options?.anchorClientId ?? defaultAnchor;
    if (!sessionId || !messageClientId || active.current || sourceKeyRef.current !== sourceKey) return;
    if (request.current?.messageClientId !== messageClientId) request.current = undefined;
    const captured = generation.current;
    const owner = getDataOwnerGeneration();
    const current = () => generation.current === captured && sourceKeyRef.current === sourceKey && isDataOwnerGenerationCurrent(owner);
    const legacyKey = `cindy.fork-request.v1:${JSON.stringify([owner.dataOwnerId, getSessionDeviceId(sessionId), sessionId, messageClientId])}`;
    let storageKey = legacyKey;
    const remember = (next: ForkRequest) => {
      if (!current()) return;
      localStorage.setItem(storageKey, JSON.stringify(next));
      request.current = next;
    };
    const forget = (finished: ForkRequest) => {
      if (!current()) return;
      try {
        if (JSON.parse(localStorage.getItem(storageKey) ?? 'null')?.requestId === finished.requestId) localStorage.removeItem(storageKey);
      } catch { }
      if (request.current?.requestId === finished.requestId) request.current = undefined;
    };
    if (navigationMode === 'sidebar-embedded') {
      log.info('message fork ignored by embedded sidebar view', { sessionId, messageClientId });
      return;
    }
    if (forkBlocked) {
      toast.error(t('chat.userMessage.forkBusy'));
      return;
    }
    active.current = true;
    try {
      const capabilities = await getForkCapabilities(sessionId, messageClientId);
      const members = capabilities.handoffMembers;
      if (!current()) return;
      const choice = capabilities.forkTeamContext ? await confirmThree({
        title: t('chat.messageActionBar.forkConfirmTitle'),
        description: [t('chat.messageActionBar.forkTeamDescription'), members?.length && t('chat.messageActionBar.forkTeamHandoff', { members: members.join(t('commonUi.listSeparator')) })].filter(Boolean).join('\n\n'),
        textClassName: 'whitespace-pre-line [overflow-wrap:anywhere]',
        maxWidth: 520,
        autoFocusConfirm: true,
        confirmText: t('chat.messageActionBar.forkTeam'),
        tertiaryText: t('chat.messageActionBar.forkOrdinary'),
        cancelText: t('chat.messageActionBar.forkCancel'),
      }) : undefined;
      const confirmed = choice === undefined ? await confirm({
        title: confirmation?.title ?? t('chat.messageActionBar.forkConfirmTitle'),
        description: confirmation?.description ?? t('chat.messageActionBar.forkConfirmDescription'),
        confirmText: confirmation?.confirmText ?? t('chat.messageActionBar.forkConfirm'),
        cancelText: t('chat.messageActionBar.forkCancel'),
        autoFocusConfirm: true,
      }) : choice !== 'cancel';
      if (!confirmed || !current()) return;
      const collaboration = choice === 'confirm' ? { forkTeamContext: true as const, ...(members?.length ? { allowPluginHandoff: true as const } : {}) } : {};
      const mode = forkChoiceKey(collaboration);
      storageKey = legacyKey + ':' + mode;
      request.current = undefined;
      const legacy = localStorage.getItem(legacyKey);
      if (legacy && legacy.length > 8192) throw new Error(t('chat.forkRecovery.pendingDescription'));
      if (legacy && forkChoiceKey(JSON.parse(legacy)) === mode) {
        if (!localStorage.getItem(storageKey)) localStorage.setItem(storageKey, legacy);
        localStorage.removeItem(legacyKey);
      }
      options?.onConfirmed?.();
      let outcome: ForkOutcome | undefined;
      let completedRequest: ForkRequest | undefined;
      let selectedTarget: ForkTarget | undefined;
      const confirmRecovery = async (pending: boolean, options: Parameters<typeof confirm>[0]) => {
        if (choice === 'confirm') {
          const accepted = await confirm({
            title: t(pending ? 'chat.forkRecovery.pendingTitle' : 'chat.userMessage.forkErrors.generic'),
            confirmText: options.confirmText, cancelText: options.cancelText,
          });
          return accepted ? 'confirm' : 'cancel';
        }
        return confirmThree({ ...options, tertiaryText: t(capabilities.historyHandoff ? 'chat.forkRecovery.choose' : 'chat.forkRecovery.update') });
      };
      const chooseTarget = async () => {
        let target: ForkTarget | undefined;
        const accepted = await confirm({
          title: t('chat.forkRecovery.choose'), description: t('chat.forkRecovery.handoffDescription'),
          confirmText: t('chat.forkRecovery.continue'), maxWidth: 460,
          content: createElement(ForkTargetPicker, {
            deviceId: getSessionDeviceId(sessionId) ?? undefined,
            onChange: (selection: ForkTarget) => { target = selection; },
          }),
        });
        if (!accepted || !current()) return false;
        if (!target) { toast.error(t('chat.forkRecovery.selectModel')); return false; }
        selectedTarget = target;
        remember({ version: 1, action: 'create', requestId: createForkRequestId(), sourceSessionId: sessionId,
          messageClientId, ...collaboration, target });
        return true;
      };
      let newSession;
      if (capabilities.forkRequestVersion === 1) {
        const saved = localStorage.getItem(storageKey);
        if (!request.current && saved) {
          if (saved.length > 8192) throw new Error(t('chat.forkRecovery.pendingDescription'));
          const prior = JSON.parse(saved) as ForkRequest;
          if (forkChoiceKey(prior) !== mode || prior.version !== 1 || prior.sourceSessionId !== sessionId || prior.messageClientId !== messageClientId || !prior.requestId) {
            throw new Error(t('chat.forkRecovery.pendingDescription'));
          }
          request.current = prior;
        }
        if (!request.current) remember({ version: 1, action: 'create', requestId: createForkRequestId(), sourceSessionId: sessionId, messageClientId, ...collaboration });
        while (current()) {
          const attempt = request.current!;
          let confirmedFailure = false;
          try {
            if (attempt.action === 'create') remember({ ...attempt, action: 'status' });
            const receipt = await requestFork(attempt);
            if (!current()) return;
            if (receipt.state === 'complete' && receipt.session) {
              newSession = receipt.session; outcome = receipt.outcome;
              completedRequest = request.current;
              break;
            }
            const failed = receipt.state === 'failed' || receipt.state === 'not-sent';
            if (failed) {
              confirmedFailure = true;
              forget(attempt);
              if (receipt.failure) throw receipt.failure;
            }
            const choice = await confirmRecovery(!failed, { title: t(failed ? 'chat.forkRecovery.choose' : 'chat.forkRecovery.pendingTitle'),
              description: t(failed ? 'chat.userMessage.forkErrors.generic' : 'chat.forkRecovery.pendingDescription'),
              confirmText: t(failed ? 'chat.forkRecovery.retry' : 'chat.forkRecovery.check'),
              cancelText: t('chat.messageActionBar.forkCancel') });
            if (!current() || choice === 'cancel') return;
            if (choice === 'tertiary') {
              if (!capabilities.historyHandoff || !await chooseTarget()) return;
            } else remember(failed ? { ...attempt, target: selectedTarget, requestId: createForkRequestId(), action: 'create' } : { ...attempt, action: 'status' });
          } catch (error) {
            if (!current()) return;
            if (shouldForgetForkRequest(attempt.action, error)) forget(attempt);
            if (attempt.action === 'status') throw error;
            const formatted = formatRemoteError(error);
            const recoveryKey = sharedTaskRecoveryI18nKey(formatted);
            const limitKey = remoteAgentLimitErrorKey(formatted);
            const targetFailure = confirmedFailure && Boolean(attempt.target);
            if (!targetFailure && !recoveryKey && !remoteAgentErrorCode(formatted)) throw error;
            const choice = await confirmRecovery(false, {
              title: t(targetFailure ? 'chat.forkRecovery.choose' : 'chat.forkRecovery.unavailableTitle'),
              description: t(
                targetFailure
                  ? (recoveryKey ?? limitKey ?? 'settings.ghosts.modelPicker.unavailable')
                  : (recoveryKey ?? limitKey ?? 'chat.forkRecovery.unavailableDescription'),
              ),
              confirmText: t('chat.forkRecovery.retry'),
              cancelText: t('chat.messageActionBar.forkCancel'),
            });
            if (!current() || choice === 'cancel') return;
            if (choice === 'tertiary') {
              if (!capabilities.historyHandoff) { toast.error(t('chat.forkRecovery.update')); return; }
              if (!await chooseTarget()) return;
            } else remember(request.current ?? { ...attempt, requestId: createForkRequestId(), action: 'create' });
          }
        }
      } else {
        if (choice === 'confirm' || request.current || localStorage.getItem(storageKey) || localStorage.getItem(legacyKey)) {
          toast.error(t('chat.forkRecovery.update'));
          return;
        }
        try { newSession = await forkAtMessage(sessionId, messageClientId); }
        catch (error) {
          const formatted = formatRemoteError(error);
          const recoveryKey = sharedTaskRecoveryI18nKey(formatted);
          const limitKey = remoteAgentLimitErrorKey(formatted);
          if (recoveryKey && recoveryKey !== 'sharedTaskRecovery.reason.unsupported') {
            if (current()) toast.error(t(recoveryKey));
            return;
          }
          if (limitKey) {
            if (current()) toast.error(t(limitKey));
            return;
          }
          if (remoteAgentErrorCode(formatted)) {
            if (current()) toast.error(t('chat.forkRecovery.update'));
            return;
          }
          throw error;
        }
      }
      if (!newSession || !current()) return;
      const draftDoc =
        draftDocument === undefined ? textToTiptapDoc(draftText ?? '') : draftDocument;
      if (draftDoc || draftAttachments?.length) {
        saveComposerDraft(newSession.id, {
          text: draftDoc,
          attachments: draftAttachments ?? [],
        });
      }
      emitSessionsRefresh();
      const deviceId = getSessionDeviceId(sessionId);
      if (deviceId) await refreshRemoteDeviceSessions(deviceId);
      if (!current()) return;
      reportSessionNavigation?.(newSession.id, newSession.id);
      navigate(`/cc-agent/${newSession.id}`);
      if (completedRequest) {
        try {
          if (JSON.parse(localStorage.getItem(storageKey) ?? 'null')?.requestId === completedRequest.requestId) localStorage.removeItem(storageKey);
        } catch { }
        if (request.current?.requestId === completedRequest.requestId) request.current = undefined;
      }
      if (outcome) toast.success(t(outcome === 'native' ? 'chat.forkRecovery.nativeSuccess' : 'chat.forkRecovery.handoffSuccess'));
    } catch (err) {
      if (!current()) return;
      const reason = teamForkFailure(err);
      if (reason) { toast.error(t('chat.messageActionBar.forkTeamFailure.' + reason)); return; }
      const code = err instanceof ApiError ? err.code : 'UNKNOWN';
      const detail = err instanceof Error ? err.message : String(err);
      const formattedRemote = formatRemoteError(err);
      const recoveryKey = sharedTaskRecoveryI18nKey(formattedRemote);
      const limitKey = remoteAgentLimitErrorKey(formattedRemote);
      const remoteCode = remoteAgentErrorCode(formattedRemote);
      const msg =
        recoveryKey
          ? t(recoveryKey, { defaultValue: t('chat.userMessage.forkErrors.generic') })
          : limitKey
            ? t(limitKey, { defaultValue: t('chat.userMessage.forkErrors.generic') })
            : remoteCode
              ? t(`chat.remoteError.${remoteCode}`, { defaultValue: t('chat.userMessage.forkErrors.generic') })
              : code === 'FORK_UNSUPPORTED_HISTORY'
                ? t('chat.userMessage.forkErrors.unsupportedHistory')
                : code === 'NO_PRIOR_ASSISTANT'
                  ? t('chat.userMessage.forkErrors.noPriorAssistant')
                  : code === 'SOURCE_NEVER_RAN'
                    ? t('chat.userMessage.forkErrors.sourceNeverRan')
                    : code === 'CODEX_FORK_STATE_UNAVAILABLE'
                      ? isCodexResumeNotReadyProjectionError(detail)
                        ? t('chat.errorBanner.codexResumeNotReady')
                        : t('chat.userMessage.forkErrors.codexStateUnavailable', { detail })
                      : t('chat.userMessage.forkErrors.generic');
      toast.error(msg);
      throw err;
    } finally {
      active.current = false;
    }
  }, [
    sessionId,
    defaultAnchor,
    sourceKey,
    navigationMode,
    reportSessionNavigation,
    forkBlocked,
    draftText,
    draftDocument,
    draftAttachments,
    confirmation,
    confirm,
    confirmThree,
    navigate,
    t,
  ]);
}
