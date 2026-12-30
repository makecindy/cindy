import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { localizeAutoReviewReason } from '@/lib/autoReviewReason';
import {
  describePermissionAction,
  formatPermissionPreview,
  hasPluginInstallAlwaysAllowForge,
  permissionActionShownWhole,
  permissionHiddenNotice,
  permissionTitle,
  PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE,
  type PermissionPreview,
} from '@cindy/maker-shared/interaction';

import type { PresentationLocalizer } from '@cindy/maker-shared/presentation-localization';

import { BotAvatar } from '@/features/bots/BotAvatar';
import type { BotChatIdentity } from '@/features/bots/BotSessionContentHeader';

import { shouldCardShortcutYield } from '@/lib/editableKeyboardTarget';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { useSplitPaneFocus } from '@/features/cc-agent/splitPaneFocus';
import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';
import { Kbd } from '@/components/ui/kbd';
import { Button } from '@/components/ui/button';
import type { PendingPermission } from '@/lib/makerChatStore';
import { describeSessionPermissionScope } from '@cindy/maker-shared/permission-suggestion-scope';
import { useCardInputDeviceActions } from './useCardInputDeviceActions';
import { GHOST_INSTALL_CONSENT_TOOL_NAME } from '../../../shared/ghostInstallConsent';
import {
  PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE,
  hasProviderShareCredentialSessionApproval,
  hasProviderShareCredentialTrustShare,
} from '../../../shared/providerShareCredentialConsent';

interface PermissionPromptProps {
  permission: PendingPermission;
  companion?: BotChatIdentity | null;
  allowPersistentGrant?: boolean;
  keyboardShortcutsEnabled?: boolean;
  showShortcutHints?: boolean;
  onRespond: (result: CCAgentPermissionResult) => void;
  inputDeviceActionsEnabled?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function unwrapOrcaSavedTeamBatchInput(toolName: string, input: Record<string, unknown>): Record<string, unknown> | null {
  if (toolName === 'mcp__cindy_orca__start_team' || toolName === 'mcp__cindy_orca__create_workers') {
    return typeof input.saved_team_id === 'string' && Array.isArray(input.workers) ? input : null;
  }
  const unwrapEnvelope = (envelope: unknown): Record<string, unknown> | null => {
    if (!isPlainObject(envelope)) return null;
    if (!Object.keys(envelope).every((key) => key === 'name' || key === 'args')) return null;
    if (envelope.name !== 'start_team' && envelope.name !== 'create_workers') return null;
    if (!isPlainObject(envelope.args)) return null;
    return typeof envelope.args.saved_team_id === 'string' && Array.isArray(envelope.args.workers)
      ? envelope.args
      : null;
  };
  if (toolName === 'mcp__cindy_orca__call_tool' || toolName === 'mcp:cindy_orca:call_tool') {
    return unwrapEnvelope(input);
  }
  if (toolName === 'mcp:cindy_orca') {
    if ('serverName' in input && input.serverName !== 'cindy_orca') return null;
    if (input.toolName !== undefined && input.toolName !== 'call_tool') return null;
    return unwrapEnvelope(input.toolParams);
  }
  return null;
}

const COLLAPSED_PREVIEW_MAX = 500;

export function previewToolInput(
  toolName: string,
  input: Record<string, unknown>,
  options: { showAll?: boolean; localizer?: PresentationLocalizer } = {},
): PermissionPreview {
  const whole = (text: string) => ({ text, hiddenCharacters: 0, hiddenFiles: 0 });
  if (toolName.toLowerCase() === 'cindy.media.download' && typeof input.source === 'string') return whole(input.source);
  const savedTeamBatch = unwrapOrcaSavedTeamBatchInput(toolName, input);
  if (savedTeamBatch) return whole(JSON.stringify(savedTeamBatch, null, 2));
  const action = describePermissionAction(toolName, input);
  return formatPermissionPreview(
    action.kind === 'tool' ? { preview: JSON.stringify(input, null, 2) } : action,
    {
      maxLength: options.showAll || permissionActionShownWhole(action) ? Number.POSITIVE_INFINITY : COLLAPSED_PREVIEW_MAX,
      listAllFiles: true,
      localizer: options.localizer,
    },
  );
}

export function formatToolInput(toolName: string, input: Record<string, unknown>): string {
  const { text, hiddenCharacters } = previewToolInput(toolName, input);
  return hiddenCharacters ? `${text}...` : text;
}

function filterSessionScopedSuggestions(suggestions?: unknown[]): unknown[] {
  if (!Array.isArray(suggestions)) return [];
  return suggestions.filter((suggestion) =>
    !!suggestion &&
    typeof suggestion === 'object' &&
    !Array.isArray(suggestion) &&
    (suggestion as Record<string, unknown>).destination === 'session'
  );
}

const actionClass = 'h-auto min-h-9 max-w-full gap-2 px-3 py-1.5';
const secondaryActionClass = cn(
  actionClass,
  '[--button-face-border:var(--chat-input-border)] [--button-face-bg:transparent] text-[var(--chat-input-text)]',
);
const allowActionClass = cn(actionClass, '[--button-face-border:var(--chat-input-border)]');

const initialInteraction = { pointerId: null as number | null, spaceDown: false, reviewed: false, avatarLoaded: false, showAll: false, linkOpenFailed: false };

export function PermissionPrompt({
  permission,
  onRespond,
  inputDeviceActionsEnabled = false,
  companion,
  allowPersistentGrant = true,
  keyboardShortcutsEnabled: keyboardShortcutsRequested = true,
  showShortcutHints = true,
}: PermissionPromptProps) {
  const { t } = useTranslation();
  const deviceList = useDeviceLinkDeviceList();
  const paneFocused = useSplitPaneFocus();
  const keyboardShortcutsEnabled = keyboardShortcutsRequested && paneFocused;
  const cardRef = useRef<HTMLDivElement>(null);
  const { requestId } = permission;
  const [interaction, setInteraction] = useState({ ...initialInteraction, requestId, generation: 0 });
  const { pointerId, spaceDown, showAll, linkOpenFailed } = interaction;
  const pressing = pointerId !== null || spaceDown;
  if (interaction.requestId !== requestId) {
    setInteraction({ ...initialInteraction, requestId, generation: interaction.generation + (pressing ? 1 : 0) });
  }
  const updateInteraction = useCallback((change: Partial<typeof initialInteraction>) => {
    setInteraction((current) => current.requestId === requestId ? { ...current, ...change } : current);
  }, [requestId]);
  useEffect(() => {
    if (!pressing) return;
    const releasePointer = (event: PointerEvent) => {
      if (event.pointerId === pointerId) updateInteraction({ pointerId: null });
    };
    const releaseSpace = (event: KeyboardEvent) => {
      if (event.key === ' ') updateInteraction({ spaceDown: false });
    };
    window.addEventListener('pointerup', releasePointer, true);
    window.addEventListener('pointercancel', releasePointer, true);
    window.addEventListener('keyup', releaseSpace, true);
    return () => {
      window.removeEventListener('pointerup', releasePointer, true);
      window.removeEventListener('pointercancel', releasePointer, true);
      window.removeEventListener('keyup', releaseSpace, true);
    };
  }, [pointerId, pressing, updateInteraction]);
  const { toolName, input, description, suggestions, autoReviewUnavailable,
    autoReviewReason, submitting, submissionFailed } = permission;
  const isMcpUrl = toolName === 'mcp_url' && typeof input.url === 'string' && /^https?:\/\//i.test(input.url);
  const avatar = toolName === 'cindy.group.avatar';
  const preview = avatar && typeof input.preview === 'string' && input.preview.startsWith('data:image/jpeg;base64,')
    ? input.preview : null;
  const awaitingPreview = avatar && !interaction.avatarLoaded;
  const isMediaDownload = toolName === 'cindy.media.download';
  const isReviewReply = toolName === 'ghost_reply_to_review' && Boolean(description);
  const isPluginInstallConsent = toolName === GHOST_INSTALL_CONSENT_TOOL_NAME;
  const isFirstInstall = isPluginInstallConsent && input.operation === 'install';
  const [consentHead, ...consentBody] = isPluginInstallConsent
    ? (description ?? '').split('\n')
    : [];
  const showInstallSummary = isPluginInstallConsent && !interaction.reviewed;
  const promptDescription = autoReviewUnavailable
    ? t(permission.autoReviewQuotaExhausted
      ? 'chat.remoteError.AUTO_REVIEW_UNAVAILABLE_QUOTA' : 'newChat.permissionPrompt.autoReviewUnavailable')
    : isPluginInstallConsent
      ? consentHead
      : description;

  const displayTitle = permissionTitle({ ...permission }, {
    resolveDeviceName: (deviceId) => deviceList?.find((d) => d.deviceId === deviceId)?.name,
    translate: (key, fallback, values) => key === 'interaction.presentation.permission.title'
      ? t('agentIsland.native.permissionPromptTitleWithTool', { toolName: values?.tool })
      : t(key.replace('interaction.presentation.permission.', 'newChat.permissionPrompt.'), { defaultValue: fallback, ...values }),
  });
  const { codeContent, hiddenNotice } = useMemo(() => {
    if (avatar) return { codeContent: '', hiddenNotice: null };
    const localizer: PresentationLocalizer = {
      translate: (key, fallback, values) =>
        t(key.replace('interaction.presentation.permission.', 'newChat.permissionPrompt.'), { defaultValue: fallback, ...values }),
    };
    const collapsed = previewToolInput(toolName, input, { localizer });
    const notice = permissionHiddenNotice(collapsed, localizer);
    const shown = notice && showAll ? previewToolInput(toolName, input, { showAll, localizer }) : collapsed;
    return { codeContent: notice && !showAll ? `${shown.text}…` : shown.text, hiddenNotice: notice };
  }, [avatar, toolName, input, showAll, t]);
  const sessionSuggestions = useMemo(() => filterSessionScopedSuggestions(suggestions), [suggestions]);
  const canAlwaysAllowForSession = !isPluginInstallConsent && sessionSuggestions.length > 0;
  const canAlwaysAllowForgePlugin =
    isPluginInstallConsent &&
    allowPersistentGrant &&
    (isFirstInstall || !showInstallSummary) &&
    hasPluginInstallAlwaysAllowForge(suggestions);
  const isSharedProviderCredentialSession = hasProviderShareCredentialSessionApproval(suggestions);
  const sharedProviderTrust =
    !isPluginInstallConsent && permission.sharedProviderTrust && hasProviderShareCredentialTrustShare(suggestions)
      ? permission.sharedProviderTrust
      : null;
  const scopeLabels = useMemo(
    () => describeSessionPermissionScope(sessionSuggestions, {
      editFolder: (path) => t('newChat.permissionPrompt.scopeEditFolder', { path }),
      accessFolder: (path) => t('newChat.permissionPrompt.scopeAccessFolder', { path }),
    }),
    [sessionSuggestions, t],
  );
  const allowScope = scopeLabels?.join(t('newChat.permissionPrompt.ruleSeparator')) ?? null;

  const handleAllowOnce = useCallback(() => {
    if (submitting || awaitingPreview) return;
    if (showInstallSummary && !isFirstInstall) {
      updateInteraction({ reviewed: true });
      return;
    }
    onRespond({ behavior: 'allow', ...(avatar ? { updatedInput: { groupAvatarPreview: requestId } } : {}) });
  }, [avatar, awaitingPreview, requestId, onRespond, updateInteraction, showInstallSummary, isFirstInstall, submitting]);

  const handleAlwaysAllow = useCallback(() => {
    if (submitting) return;
    if (canAlwaysAllowForgePlugin) {
      onRespond({
        behavior: 'allow',
        updatedPermissions: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
        decisionClassification: 'user_permanent',
      });
      return;
    }
    if (!canAlwaysAllowForSession) {
      handleAllowOnce();
      return;
    }
    onRespond({
      behavior: 'allow',
      updatedPermissions: sessionSuggestions,
      decisionClassification: 'user_permanent',
    });
  }, [canAlwaysAllowForgePlugin, canAlwaysAllowForSession, handleAllowOnce, onRespond, sessionSuggestions, submitting]);

  const handleTrustShare = useCallback(() => {
    if (submitting || !sharedProviderTrust) return;
    onRespond({
      behavior: 'allow',
      updatedPermissions: [PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE],
      decisionClassification: 'user_permanent',
    });
  }, [onRespond, sharedProviderTrust, submitting]);

  const handleDeny = useCallback(() => {
    if (submitting) return;
    onRespond({
      behavior: 'deny',
      message: 'User denied',
      decisionClassification: 'user_reject',
    });
  }, [onRespond, submitting]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== 'Escape') return;
      if (e.repeat) {
        if (e.target instanceof Element && cardRef.current?.contains(e.target)) e.preventDefault();
        return;
      }
      if (!keyboardShortcutsEnabled) return;
      const shortcutKind =
        e.key === 'Escape' ? 'dismiss' : e.ctrlKey || e.metaKey ? 'modifiedActivate' : 'activate';
      if (shouldCardShortcutYield(e, shortcutKind, cardRef.current)) return;
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        handleAlwaysAllow();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        handleAllowOnce();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        handleDeny();
      }
    };

    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [keyboardShortcutsEnabled, handleAllowOnce, handleAlwaysAllow, handleDeny]);

  useCardInputDeviceActions({
    enabled: inputDeviceActionsEnabled,
    cardRef,
    onApprove: handleAllowOnce,
    onDecline: handleDeny,
  });

  return (
    <div
      key={interaction.generation}
      ref={cardRef}
      onPointerDownCapture={(event) => {
        if (event.isPrimary && event.button === 0) updateInteraction({ pointerId: event.pointerId });
      }}
      onKeyDownCapture={(event) => {
        if (event.key === ' ' && !event.repeat) updateInteraction({ spaceDown: true });
      }}
      className={cn(
        'w-full max-w-[914px] rounded-xl border p-4',
        'border-[var(--chat-input-border)] bg-[var(--chat-input-bg)]',
      )}
    >
      <div className="flex items-center gap-2.5">
        {companion ? <BotAvatar bot={companion} size="sm" /> : null}
        <div className="min-w-0">
          <p className="text-15 font-medium leading-tight text-[var(--chat-input-text)]">
            {companion ? t('bots.permissionRequest', { name: companion.name }) : displayTitle}
          </p>
          {companion ? (
            <p className="mt-1 text-12 text-[var(--status-bar-meta)]">{displayTitle}</p>
          ) : null}
        </div>
      </div>

      {autoReviewUnavailable && permission.sourceDescription && !isReviewReply && (
        <p className="mt-1.5 whitespace-pre-wrap break-words text-13 font-normal text-[var(--status-bar-meta)]">
          {permission.sourceDescription}
        </p>
      )}
      {isReviewReply && autoReviewUnavailable && (
        <p className="mt-1.5 max-h-[40dvh] overflow-y-auto whitespace-pre-wrap break-words text-13 text-[var(--status-bar-meta)]">{description}</p>
      )}
      {promptDescription && (
        <p className={cn('mt-1.5 whitespace-pre-wrap break-words text-13 font-normal leading-tight text-[var(--status-bar-meta)]',
          isReviewReply && 'max-h-[40dvh] overflow-y-auto leading-relaxed')}>
          {promptDescription}
        </p>
      )}
      {!autoReviewUnavailable && autoReviewReason && (
        <p className="mt-1.5 whitespace-pre-wrap break-words text-13 font-normal leading-snug text-[var(--chat-input-text)]">
          {t('newChat.permissionPrompt.autoReviewReason', { reason: localizeAutoReviewReason(autoReviewReason, t) })}
        </p>
      )}

      {preview && <img key={requestId} src={preview} alt={description || displayTitle}
        className="mt-3 size-28 rounded-full" onLoad={() => updateInteraction({ avatarLoaded: true })} />}
      {!avatar && !showInstallSummary && !isReviewReply && <div
        className={cn(
          'mt-3 overflow-auto rounded-lg border px-3.5 py-2.5',
          'border-[var(--perm-code-border)] bg-[var(--perm-code-bg)]',
          isPluginInstallConsent
            ? 'max-h-[240px] text-13 leading-relaxed text-[var(--chat-input-text)]'
            : cn(showAll ? 'max-h-[360px]' : 'max-h-[120px]', 'font-mono text-[length:calc(var(--app-code-font-size)_-_1px)] leading-relaxed text-[var(--chat-input-text)]'),
        )}
      >
        {isMcpUrl ? (
          <a href={String(input.url)} className="break-all underline" onClick={(event) => {
            event.preventDefault();
            updateInteraction({ linkOpenFailed: false });
            void window.electronAPI.openExternal(String(input.url)).then((result) => {
              updateInteraction({ linkOpenFailed: !result.success });
            }).catch(() => updateInteraction({ linkOpenFailed: true }));
          }}>{String(input.url)}</a>
        ) : isPluginInstallConsent ? (
          <p className="whitespace-pre-wrap break-words">{consentBody.join('\n')}</p>
        ) : (
          <pre className="whitespace-pre-wrap break-all">{codeContent}</pre>
        )}
      </div>}
      {hiddenNotice && !isPluginInstallConsent && !isMcpUrl && (
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-12 text-[var(--status-bar-meta)]">
          <span>{showAll ? null : hiddenNotice}</span>
          <button type="button" className="min-h-6 underline" aria-expanded={showAll}
            onClick={() => updateInteraction({ showAll: !showAll })}>
            {t(showAll ? 'newChat.permissionPrompt.showLess' : 'newChat.permissionPrompt.viewAll')}
          </button>
        </div>
      )}

      {sharedProviderTrust && (
        <div
          data-testid="shared-provider-trust-strip"
          className={cn(
            'mt-2.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-lg border px-3 py-2.5',
            'border-[var(--perm-code-border)] bg-[var(--perm-code-bg)]',
          )}
        >
          <div className="flex min-w-[210px] flex-1 items-start gap-2">
            <ShieldCheck
              className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--status-bar-meta)]"
              aria-hidden="true"
            />
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-12 font-medium leading-snug text-[var(--chat-input-text)]">
                {sharedProviderTrust.providerLabel
                  ? t('newChat.sharedProviderCredential.trustHintWithProvider', {
                      name: sharedProviderTrust.ownerName,
                      provider: sharedProviderTrust.providerLabel,
                    })
                  : t('newChat.sharedProviderCredential.trustHint', {
                      name: sharedProviderTrust.ownerName,
                    })}
              </span>
              <span className="text-12 leading-snug text-[var(--status-bar-meta)]">
                {t('newChat.sharedProviderCredential.trustScope')}
              </span>
            </div>
          </div>
          <Button
            pressFeedback={false}
            variant="secondary"
            size="sm"
            compact
            onClick={handleTrustShare}
            disabled={submitting}
            className="ml-auto"
          >
            {t('newChat.sharedProviderCredential.trustAction')}
          </Button>
        </div>
      )}

      {(submitting || submissionFailed || linkOpenFailed) && (
        <p role="status" className="mt-3 text-13 text-[var(--status-bar-meta)]">
          {t(submitting ? 'newChat.permissionPrompt.submitting' : linkOpenFailed ? 'newChat.pluginSetup.form.openLinkFailed' : 'newChat.permissionPrompt.submissionFailed')}
        </p>
      )}
      <div className="mt-4 flex flex-wrap items-center justify-end gap-2 [&_button:disabled]:cursor-wait [&_button:disabled]:opacity-50">
        {isFirstInstall && (
          <button type="button" className="mr-auto min-h-9 text-13 text-[var(--status-bar-meta)] underline"
            aria-expanded={!showInstallSummary} disabled={submitting}
            onClick={() => updateInteraction({ reviewed: showInstallSummary })}>
            {t('settings.ghosts.contribution.viewDetails')}
          </button>
        )}
        <Button
          pressFeedback={false}
          variant="secondary"
          size="lg"
          onClick={handleDeny}
          disabled={submitting}
          className={secondaryActionClass}
        >
          <span>{t(isMcpUrl ? 'newChat.permissionPrompt.mcpCancel' : isMediaDownload ? 'newChat.mediaDownload.defer' : 'agentIsland.native.deny')}</span>
          {showShortcutHints && <Kbd>
            Esc
          </Kbd>}
        </Button>

        {canAlwaysAllowForgePlugin && (
          <Tip
            text={t('newChat.permissionPrompt.alwaysAllowForgePluginHint')}
            side="top"
            contentClassName="max-w-[320px] whitespace-pre-line break-all text-left"
          >
            <Button
              pressFeedback={false}
              variant="secondary"
              size="lg"
              onClick={handleAlwaysAllow}
              disabled={submitting}
              className={cn(secondaryActionClass, 'min-w-0 max-w-[min(100%,460px)]')}
            >
              <span className="min-w-0 truncate">
                {t('newChat.permissionPrompt.alwaysAllowForgePlugin')}
              </span>
              {showShortcutHints && <>
                <Kbd className="shrink-0">
                  Ctrl
                </Kbd>
                <Kbd className="-ml-1 shrink-0">
                  Enter
                </Kbd>
              </>}
            </Button>
          </Tip>
        )}

        {canAlwaysAllowForSession && (
          <Tip
            text={
              allowScope
                ? `${allowScope}\n${t('newChat.permissionPrompt.alwaysAllowScopedHint')}`
                : isSharedProviderCredentialSession
                  ? t('newChat.sharedProviderCredential.sessionApprovalHint')
                  : t('newChat.permissionPrompt.alwaysAllowSessionHint')
            }
            side="top"
            contentClassName="max-w-[320px] whitespace-pre-line break-all text-left"
          >
            <Button
              pressFeedback={false}
              variant="secondary"
              size="lg"
              onClick={handleAlwaysAllow}
              disabled={submitting}
              className={cn(secondaryActionClass, 'min-w-0 max-w-[min(100%,460px)]')}
            >
              <span className="min-w-0 truncate">
                {allowScope
                  ? t('newChat.permissionPrompt.alwaysAllowScoped', { scope: allowScope })
                  : t('agentIsland.native.alwaysAllowForSession')}
              </span>
              {showShortcutHints && <>
                <Kbd className="shrink-0">
                  Ctrl
                </Kbd>
                <Kbd className="-ml-1 shrink-0">
                  Enter
                </Kbd>
              </>}
            </Button>
          </Tip>
        )}

        <Button
          pressFeedback={false}
          variant="secondary"
          palette="permission"
          size="lg"
          onClick={handleAllowOnce}
          disabled={submitting || awaitingPreview}
          className={allowActionClass}
        >
          <span>{t(isFirstInstall ? 'settings.ghosts.installConsent.confirmInstall' : showInstallSummary ? 'settings.ghosts.contribution.viewDetails' : isMcpUrl ? 'newChat.permissionPrompt.mcpComplete' : isMediaDownload ? 'newChat.mediaDownload.allow' : 'agentIsland.native.allowOnce')}</span>
          {showShortcutHints && <Kbd tone="onSolid">
            Enter
          </Kbd>}
        </Button>
      </div>
    </div>
  );
}
