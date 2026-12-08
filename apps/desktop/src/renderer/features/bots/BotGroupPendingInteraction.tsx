import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { CircleAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { standardSessionRoute } from '@/lib/orcaSessionIdentity';

import { AskUserQuestionPrompt } from '@/components/new-chat/AskUserQuestionPrompt';
import { PermissionPrompt } from '@/components/new-chat/PermissionPrompt';
import { InputHandoffCard } from '@/features/input-handoff/InputHandoffCard';
import { makerChatStore } from '@/lib/makerChatStore';
import * as sessionService from '@/lib/sessionService';
import { useAgentIslandActivity } from '@/state/agentIslandActivity';
import type { BotChatIdentity } from './BotSessionContentHeader';

export function BotGroupPendingInteraction({
  sessionId,
  bot,
}: {
  sessionId: string;
  bot: BotChatIdentity;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const subscribe = useCallback(
    (listener: () => void) => makerChatStore.subscribeLight(sessionId, listener),
    [sessionId],
  );
  const getSnapshot = useCallback(() => makerChatStore.getLightSnapshot(sessionId), [sessionId]);
  const light = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const questionRequestId = light.pendingAskUser?.requestId;
  const [questionFiles, setQuestionFiles] = useState<{
    sessionId: string; requestId: string; workingDir: string; remoteHostId: string | null;
  } | null>(null);
  useEffect(() => {
    if (!questionRequestId) return;
    let cancelled = false;
    void (async () => {
      try {
        const session = await sessionService.get(sessionId);
        if (!cancelled) setQuestionFiles({ sessionId, requestId: questionRequestId,
          workingDir: session.workingDir ?? '', remoteHostId: session.remoteHostId ?? null });
      } catch {
      }
    })();
    return () => { cancelled = true; };
  }, [sessionId, questionRequestId]);
  const currentQuestionFiles = questionFiles?.sessionId === sessionId && questionFiles.requestId === questionRequestId
    ? questionFiles : null;
  const activity = useAgentIslandActivity(sessionId);
  const missedCard =
    activity?.phase === 'needs-interaction' && !light.pendingPermission && !light.pendingAskUser;
  const recoveredSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!missedCard || recoveredSessionRef.current === sessionId) return;
    recoveredSessionRef.current = sessionId;
    makerChatStore.ensureInitialMessages(sessionId);
  }, [missedCard, sessionId]);

  if (light.pendingPermission) {
    return (
      <PermissionPrompt
        permission={light.pendingPermission}
        companion={bot}
        onRespond={(result) => makerChatStore.respondToPermission(sessionId, result)}
      />
    );
  }
  if (light.pendingAskUser) {
    return (
      <AskUserQuestionPrompt
        sessionId={sessionId}
        workingDir={currentQuestionFiles?.workingDir ?? ''}
        remoteHostId={currentQuestionFiles?.remoteHostId}
        pending={light.pendingAskUser}
        pendingQuestions={light.pendingAskUserQueue}
        onSelectQuestion={(requestId) => makerChatStore.selectAskUserQuestion(sessionId, requestId)}
        onAnswer={(requestId, answers, options) => makerChatStore.answerUserQuestion(sessionId, requestId, answers, options)}
        viewerState={light.askUserViewerState}
        onViewerStateChange={(next) => makerChatStore.setAskUserViewerState(sessionId, next)}
        draft={light.askUserDraft}
        onDraftChange={(next) => makerChatStore.setAskUserDraft(sessionId, next)}
      />
    );
  }
  if (light.pendingInputHandoff) {
    return (
      <InputHandoffCard
        key={light.pendingInputHandoff.requestId}
        sessionId={sessionId}
        snapshot={light.pendingInputHandoff}
      />
    );
  }
  const waiting =
    activity?.phase === 'needs-interaction' ||
    light.pendingPlanReview !== null ||
    light.pendingPluginSetup !== null ||
    light.pendingIssueConfirm !== null ||
    light.pendingRenameSessionsConfirm !== null ||
    light.pendingGhostGrantConfirm !== null ||
    light.pendingRemoteDesktopConfirmation !== null;
  if (!waiting) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-13 text-[var(--text-secondary)]">
      <p role="status" className="flex items-center gap-1.5">
        <CircleAlert size={14} className="shrink-0 text-[var(--warning-fg)]" aria-hidden />
        {t('bots.groupChat.waitingConfirm', { name: bot.name })}
      </p>
      <Button type="button" variant="secondary" tone="quiet" size="sm" compact
        onClick={() => navigate(standardSessionRoute(sessionId))}>
        {t('bots.groupChat.progress.viewProcess')}
      </Button>
    </div>
  );
}
