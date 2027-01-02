import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { standardSessionRoute } from '@/lib/orcaSessionIdentity';

import { AskUserQuestionPrompt } from '@/components/new-chat/AskUserQuestionPrompt';
import { PermissionPrompt } from '@/components/new-chat/PermissionPrompt';
import { InputHandoffCard } from '@/features/input-handoff/InputHandoffCard';
import { makerChatStore } from '@/lib/makerChatStore';
import { useQuestionDecisionInFlight } from '@/lib/questionDecisionsInFlight';
import * as sessionService from '@/lib/sessionService';
import { useAgentIslandActivity } from '@/state/agentIslandActivity';
import { BotGroupViewSessionContext } from './botGroupViewSessionContext';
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
  const viewSession = useContext(BotGroupViewSessionContext);
  const subscribe = useCallback(
    (listener: () => void) => makerChatStore.subscribeLight(sessionId, listener),
    [sessionId],
  );
  const getSnapshot = useCallback(() => makerChatStore.getLightSnapshot(sessionId), [sessionId]);
  const light = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const questionRequestId = light.pendingAskUser?.requestId;
  const answeringQuestion = useQuestionDecisionInFlight(sessionId, questionRequestId);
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

  const permission = light.pendingPermission;
  if (permission ? permission.submitting : answeringQuestion) return null;
  if (permission) {
    return (
      <PermissionPrompt
        permission={permission}
        companion={bot}
        keyboardShortcutsEnabled={false}
        showShortcutHints={false}
        onRespond={(result) => makerChatStore.respondToPermission(sessionId, result, { requestId: permission.requestId })}
      />
    );
  }
  if (light.pendingAskUser) {
    return (
      <AskUserQuestionPrompt
        keyboardShortcutsEnabled={false}
        showShortcutHints={false}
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
    <ErrorNotice
      tone="warning"
      className="max-w-[560px]"
      message={<span role="status">{t('bots.groupChat.waitingConfirm', { name: bot.name })}</span>}
      actions={
        <Button
          type="button"
          variant="secondary"
          size="sm"
          compact
          onClick={() => viewSession ? viewSession(sessionId, 'local') : navigate(standardSessionRoute(sessionId))}
        >
          {t('bots.groupChat.progress.viewProcess')}
        </Button>
      }
    />
  );
}
