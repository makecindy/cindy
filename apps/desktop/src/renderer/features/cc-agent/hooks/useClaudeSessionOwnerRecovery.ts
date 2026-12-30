import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ErrorRecoverySwitchOffer } from '@/components/chat/ErrorBanner';
import { useForkAtMessage } from '@/components/chat/useForkAtMessage';
import type { SessionModelPick } from '@/components/new-chat/ChatInput';
import type { Session } from '@/lib/ccAgent.types';
import type { ChatMessage } from '@/lib/makerChatStore';
import { createLogger } from '@/lib/logger';
import { isAfterTaskMove, messageFileDeviceId } from '@/lib/rewindDraftAttachments';
import { toast } from '@/lib/toast';
import {
  buildClaudeUnsentDraft,
  findClaudeHistoryOrigin,
  findClaudeUnsentTurn,
  type ClaudeHistoryOrigin,
} from '../lib/claudeSessionOwnerRecovery';

const log = createLogger('ClaudeSessionOwnerRecovery');

export interface ClaudeSessionOwnerRecovery {
  switchBack: ErrorRecoverySwitchOffer | null;
  continueInCopy: (() => Promise<void>) | undefined;
}

export function useClaudeSessionOwnerRecovery({
  session,
  refused,
  messages,
  copySupported,
  taskDeviceId,
  locationName,
  pick,
}: {
  session: Session | null | undefined;
  refused: boolean;
  messages: readonly ChatMessage[];
  copySupported: boolean;
  taskDeviceId: string | null;
  locationName: (deviceId: string) => string;
  pick: { current: SessionModelPick | null };
}): ClaudeSessionOwnerRecovery {
  const { t } = useTranslation();
  const active = refused && session?.agentKind === 'cc' && !session.remoteHostId;
  const sessionId = active ? session.id : undefined;
  const agentDeviceId = session?.agentDeviceId ?? null;
  const startedAtMs = session?.forkedAtMessageId ? Date.parse(session.createdAt) : 0;
  const originKey = sessionId ? `${sessionId}\u0000${agentDeviceId ?? ''}` : null;
  const [found, setFound] = useState<{ key: string; origin: ClaudeHistoryOrigin | null } | null>(null);
  useEffect(() => {
    if (!originKey || !sessionId) return;
    let cancelled = false;
    findClaudeHistoryOrigin(sessionId, agentDeviceId, startedAtMs)
      .then((origin) => { if (!cancelled) setFound({ key: originKey, origin }); })
      .catch((error: unknown) => log.warn('Claude history origin unavailable', error));
    return () => { cancelled = true; };
  }, [originKey, sessionId, agentDeviceId, startedAtMs]);
  const origin = found && found.key === originKey ? found.origin : null;

  const model = session?.model;
  const effort = session?.effort;
  const fastMode = session?.fastMode;
  const switchBack = useMemo<ErrorRecoverySwitchOffer | null>(() => {
    if (!origin || !model) return null;
    const namedDeviceId = origin.agentDeviceId ?? taskDeviceId;
    return {
      label: namedDeviceId
        ? t('chat.errorBanner.claudeSessionOwnerSwitchBack', { computer: locationName(namedDeviceId) })
        : t('chat.errorBanner.claudeSessionOwnerSwitchBackLocal'),
      onSwitch: async () => {
        const applied = await pick.current?.({
          agent: 'claude-code',
          providerId: origin.providerId,
          modelId: model,
          ...(effort ? { effort } : {}),
          ...(fastMode !== undefined ? { fastMode } : {}),
          agentDeviceId: origin.agentDeviceId,
        }) ?? false;
        if (!applied) toast.warning(t('chat.errorBanner.claudeSessionOwnerSwitchBackFailed'));
        return applied;
      },
    };
  }, [origin, model, effort, fastMode, taskDeviceId, locationName, pick, t]);

  const unsentTurn = useMemo(
    () => (active && copySupported ? findClaudeUnsentTurn(messages) : null),
    [active, copySupported, messages],
  );
  const draft = useMemo(
    () => buildClaudeUnsentDraft(unsentTurn?.unsent ?? [], ({ clientId }) =>
      messageFileDeviceId(taskDeviceId, session, !!session && isAfterTaskMove(messages, session.id, clientId))),
    [unsentTurn, taskDeviceId, session, messages],
  );
  const confirmation = useMemo(() => ({
    title: t('chat.errorBanner.claudeSessionOwnerCopyConfirmTitle'),
    description: t('chat.errorBanner.claudeSessionOwnerCopyConfirmDescription'),
    confirmText: t('chat.errorBanner.claudeSessionOwnerCopyConfirm'),
  }), [t]);
  const continueInCopy = useForkAtMessage({
    sessionId,
    messageClientId: unsentTurn?.messageClientId,
    draftDocument: draft.document,
    draftAttachments: draft.attachments,
    confirmation,
  });

  return { switchBack, continueInCopy: unsentTurn ? continueInCopy : undefined };
}
