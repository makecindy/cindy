import { ErrorNotice } from '@/components/ui/error-notice';
import { Button } from '@/components/ui/button';

import { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, ChevronDown, LoaderCircle, SendHorizontal, Square } from 'lucide-react';
import type {
  SubagentChildRun,
  SubagentRunDetail,
  SubagentTranscriptEntry,
} from '@cindy/maker-shared/subagent-workspace';

import { AssistantMessage } from '@/components/chat/AssistantMessage';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { UserMessage } from '@/components/chat/UserMessage';
import { usePluginUiMessageCandidates } from '@/cindy-brain/PluginUiContributions';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import {
  getComposerModifierShortcutLabel,
  getComposerSendShortcutLabel,
  resolveComposerEnterIntent,
  useComposerSendShortcutPreference,
} from '@/hooks/useComposerSendShortcutPreference';
import { isMultilineComposerText } from '@/components/new-chat/composerDocState';
import { cn } from '@/lib/utils';
import { ConversationStream } from './ConversationStream';
import {
  ActivityRow,
  CenteredState,
  HeaderBack,
  SectionTitle,
  StatusGlyph,
  SubagentErrorNotice,
  SystemLogRow,
} from './SubagentChrome';
import {
  buildSubagentConversation,
  lastAssistantItemId,
} from './subagentConversation';
import {
  childMetadata,
  childStatusLabel,
  reportedActivityLabel,
  metadata,
  piThinkingLabel,
  providerLabel,
  runTitle,
} from './subagentFormat';

import type { ErrorDiagnosisSource } from '@/lib/errorDiagnosisPrompt';
import { FieldVoiceInputNotice } from '@/voice-input/FieldVoiceInputNotice';
import { useFieldVoiceInput } from '@/voice-input/useFieldVoiceInput';
import { VoiceInputButton } from '@/voice-input/VoiceInputButton';

export type SubagentControlIntent = 'steer' | 'follow_up' | 'resume';

export interface SubagentDetailViewProps {
  detail: SubagentRunDetail | null;
  onDiagnose?: (source: ErrorDiagnosisSource) => void;
  loading: boolean;
  workdir: string;
  allowPrivilegedLinks: boolean;
  stopping: boolean;
  transcript: readonly SubagentTranscriptEntry[];
  transcriptLoading: boolean;
  transcriptCursor: string | null;
  onLoadMoreTranscript: () => void;
  onBack: () => void;
  onStop: (run: SubagentRunDetail, childId?: string) => void;
  onControl: (
    run: SubagentRunDetail,
    action: SubagentControlIntent,
    message: string,
    childId?: string,
  ) => Promise<'ok' | 'upgrade' | 'failed'>;
}

function LegacyDetailView({
  detail,
  loading,
  workdir,
  allowPrivilegedLinks,
  onBack,
}: Pick<
  SubagentDetailViewProps,
  'detail' | 'loading' | 'workdir' | 'allowPrivilegedLinks' | 'onBack'
>) {
  const { t } = useTranslation();
  if (loading && !detail) {
    return (
      <CenteredState icon={LoaderCircle} spinning label={t('rightSidebar.subagents.loading')} />
    );
  }
  if (!detail) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <HeaderBack onBack={onBack} title={t('rightSidebar.subagents.notFound')} />
      </div>
    );
  }
  const title = runTitle(detail, t('rightSidebar.subagents.untitled'));
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-subagent-detail-mode="legacy">
      <HeaderBack onBack={onBack} title={title} status={detail.status} />
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-6 pt-3">
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-12">
          <dt className="text-[var(--text-tertiary)]">{t('rightSidebar.subagents.harness')}</dt>
          <dd className="truncate text-[var(--text-secondary)]">
            {providerLabel(detail.provider)}
          </dd>
          {detail.model ? (
            <>
              <dt className="text-[var(--text-tertiary)]">{t('rightSidebar.subagents.model')}</dt>
              <dd className="truncate text-[var(--text-secondary)]">{detail.model}</dd>
            </>
          ) : null}
          {detail.provider === 'pi' ? (
            <>
              <dt className="text-[var(--text-tertiary)]">{t('modelGroups.settings.effort')}</dt>
              <dd className="text-[var(--text-secondary)]">{piThinkingLabel(detail.observedThinking, t)}</dd>
            </>
          ) : null}
          <dt className="text-[var(--text-tertiary)]">{t('rightSidebar.subagents.context')}</dt>
          <dd className="text-[var(--text-secondary)]">
            {t(`rightSidebar.subagents.contextValues.${detail.capabilities.parentContext}`)}
          </dd>
        </dl>

        {detail.description ? (
          <section className="mt-5">
            <SectionTitle>{t('rightSidebar.subagents.assignment')}</SectionTitle>
            <p className="select-text whitespace-pre-wrap text-12 leading-5 text-[var(--text-secondary)]">
              {detail.description}
            </p>
          </section>
        ) : null}

        {detail.capabilities.viewReturnedResult && detail.returnedResult ? (
          <section className="mt-5">
            <SectionTitle>{t('rightSidebar.subagents.returnedResult')}</SectionTitle>
            <div className="text-13 leading-5 text-[var(--text-primary)]">
              <MarkdownRenderer
                workingDir={workdir}
                content={detail.returnedResult}
                allowPrivilegedLinks={allowPrivilegedLinks}
              />
            </div>
            {detail.returnedResultTruncated ? (
              <p className="mt-2 text-11 text-[var(--text-tertiary)]">
                {t('rightSidebar.subagents.resultTruncated')}
              </p>
            ) : null}
          </section>
        ) : detail.summary ? (
          <section className="mt-5">
            <SectionTitle>{t('rightSidebar.subagents.latestUpdate')}</SectionTitle>
            <p className="select-text whitespace-pre-wrap text-12 leading-5 text-[var(--text-secondary)]">
              {detail.summary}
            </p>
          </section>
        ) : null}

        {detail.capabilities.viewActivity ? (
          <section className="mt-5">
            <SectionTitle>{t('rightSidebar.subagents.activity')}</SectionTitle>
            {detail.activity.length > 0 ? (
              <div className="mt-1">
                {detail.activity.map((entry) => (
                  <ActivityRow key={entry.sequence} entry={entry} />
                ))}
              </div>
            ) : (
              <p className="text-12 text-[var(--text-tertiary)]">
                {t('rightSidebar.subagents.noActivity')}
              </p>
            )}
          </section>
        ) : null}

        {!detail.capabilities.viewFullTranscript ? (
          <p className="mt-5 rounded-xl bg-[var(--msg-code-block-bg)] px-3 py-2 text-11 leading-4 text-[var(--text-tertiary)]">
            {t('rightSidebar.subagents.transcriptUnavailable')}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function ChildOverviewCard({
  child,
  provider,
  onOpen,
}: {
  child: SubagentChildRun;
  provider: SubagentRunDetail['provider'];
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const statusLabel = childStatusLabel(child, t);
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full items-start gap-2.5 rounded-xl border border-[var(--border-default)] px-3 py-2.5 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
    >
      <span className="mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)]">
        <StatusGlyph status={child.status} label={statusLabel} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-13 font-medium leading-5 text-[var(--text-primary)]">
          {child.title ?? child.role}
        </span>
        {child.task ? (
          <span className="mt-0.5 block line-clamp-2 text-12 leading-4 text-[var(--text-secondary)]">
            {child.task}
          </span>
        ) : null}
        <span className="mt-1 block truncate text-11 leading-4 text-[var(--text-tertiary)]">
          {childMetadata(child, provider, t).join(' · ')}
        </span>
      </span>
    </button>
  );
}

function ChildChip({
  label,
  selected,
  onSelect,
}: {
  label: string;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      className={cn(
        'h-7 shrink-0 select-none rounded-full px-3 text-11 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
        selected
          ? 'bg-[var(--surface-chip)] text-[var(--text-primary)]'
          : 'text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)]',
      )}
    >
      {label}
    </button>
  );
}

function TranscriptDetailView({
  detail,
  loading,
  workdir,
  allowPrivilegedLinks,
  stopping,
  transcript,
  transcriptLoading,
  transcriptCursor,
  onLoadMoreTranscript,
  onBack,
  onStop,
  onControl,
  onDiagnose,
}: SubagentDetailViewProps) {
  const { t } = useTranslation();
  const pluginUi = usePluginUiMessageCandidates();
  const { preference: sendShortcutPreference } = useComposerSendShortcutPreference();
  const [controlDrafts, setControlDrafts] = useState<Record<string, string>>({});
  const [selectedChildId, setSelectedChildId] = useState<string | null>(null);
  const [controlBusy, setControlBusy] = useState(false);
  const [stoppingVoice, setStoppingVoice] = useState(false);
  const [dragOverSend, setDragOverSend] = useState(false);
  const [controlError, setControlError] = useState<'upgrade' | 'failed' | null>(null);
  const [technicalOpen, setTechnicalOpen] = useState(false);
  const controlInputRef = useRef<HTMLTextAreaElement | null>(null);
  const sendButtonRef = useRef<HTMLButtonElement | null>(null);
  const submittingVoiceRef = useRef(false);
  const children = detail?.children ?? [];
  const hasMultipleChildren = children.length > 1;
  const resolvedChild = selectedChildId
    ? children.find((child) => (
      child.id === selectedChildId || child.identityAliases?.includes(selectedChildId) === true
    ))
    : undefined;
  const selectedChild = resolvedChild ?? (hasMultipleChildren ? undefined : children[0]);
  const selectedChildIds = useMemo(
    () => (selectedChild
      ? new Set([selectedChild.id, ...(selectedChild.identityAliases ?? [])])
      : null),
    [selectedChild],
  );
  const visibleTranscript = useMemo(
    () => (selectedChildIds
      ? transcript.filter((entry) => !entry.childId || selectedChildIds.has(entry.childId))
      : hasMultipleChildren && detail?.provider !== 'pi' ? [] : transcript),
    [detail?.provider, hasMultipleChildren, selectedChildIds, transcript],
  );
  const conversation = useMemo(
    () => buildSubagentConversation(visibleTranscript),
    [visibleTranscript],
  );
  const selectedChildActive = !selectedChild
    || selectedChild.status === 'running'
    || selectedChild.status === 'queued';
  const controlDraftKey = selectedChild?.id ?? 'all';
  const controlMessage = controlDrafts[controlDraftKey] ?? '';
  const setControlMessage = useCallback(
    (message: string): void => {
      setControlDrafts((current) => ({ ...current, [controlDraftKey]: message }));
    },
    [controlDraftKey],
  );
  const composerActive = Boolean(
    detail
    && (detail.status !== 'running'
      ? detail.capabilities.resume
      : detail.capabilities.steer && selectedChildActive),
  );
  const controlVoice = useFieldVoiceInput({
    draftKey: `subagent-control:${detail?.id ?? 'none'}:${controlDraftKey}`,
    inputRef: controlInputRef,
    value: controlMessage,
    onChange: setControlMessage,
    active: composerActive,
    disabled: controlBusy,
    maxLength: 32_000,
  });

  if (loading && !detail) {
    return (
      <CenteredState icon={LoaderCircle} spinning label={t('rightSidebar.subagents.loading')} />
    );
  }
  if (!detail) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <HeaderBack onBack={onBack} title={t('rightSidebar.subagents.notFound')} />
      </div>
    );
  }

  const title = runTitle(detail, t('rightSidebar.subagents.untitled'));
  const rawError = selectedChild?.error
    ?? (detail.status === 'failed' && !detail.returnedResult ? detail.summary : undefined);
  const visibleResult = selectedChild
    ? selectedChild.output ?? ''
    : detail.returnedResult ?? (detail.status === 'failed' ? '' : detail.summary ?? '');
  const displayedRunStatus = selectedChild?.status ?? detail.status;
  const selectedChildResultReady = selectedChild?.resultReady
    ?? Boolean(selectedChild?.output?.trim());
  const composerActionForIntent = (
    intent: 'queue' | 'steer',
  ): SubagentControlIntent | undefined => {
    if (detail.status !== 'running') {
      return detail.capabilities.resume ? 'resume' : undefined;
    }
    if (!detail.capabilities.steer || !selectedChildActive) return undefined;
    if (intent === 'steer' && !selectedChildResultReady) return 'steer';
    return 'follow_up';
  };
  const defaultComposerAction = composerActionForIntent('queue');
  const steerAvailable = composerActionForIntent('steer') === 'steer';
  const sendShortcutLabel = getComposerSendShortcutLabel(
    sendShortcutPreference,
    window.electronAPI?.platform,
    sendShortcutPreference === 'smart'
      ? { multiline: isMultilineComposerText(controlVoice.displayText) }
      : undefined,
  );
  const controlActionBusy = controlBusy || stoppingVoice;
  const submitControl = async (action: SubagentControlIntent | undefined): Promise<void> => {
    if (!action || controlActionBusy || submittingVoiceRef.current) return;
    let nextMessage = controlMessage;
    if (controlVoice.isBusy) {
      submittingVoiceRef.current = true;
      setStoppingVoice(true);
      try {
        const stoppedMessage = await controlVoice.stop();
        if (stoppedMessage === null) return;
        nextMessage = stoppedMessage;
      } finally {
        submittingVoiceRef.current = false;
        setStoppingVoice(false);
      }
    }
    const message = nextMessage.trim();
    if (!message) return;
    setControlBusy(true);
    setControlError(null);
    void onControl(detail, action, message, selectedChild?.id).then((result) => {
      if (result === 'ok') setControlDrafts((current) => ({ ...current, [controlDraftKey]: '' }));
      else setControlError(result);
    }).finally(() => setControlBusy(false));
  };
  const reportedStatus = reportedActivityLabel(detail.capabilities.reportedActivity, t);
  const displayedStatus = selectedChild
    ? childStatusLabel(selectedChild, t)
    : reportedStatus ?? t(`chat.agentTask.status.${detail.status}`);
  const displayedMetadata = selectedChild ? childMetadata(selectedChild, detail.provider, t) : metadata(detail, t, true);
  const selectedOutputTruncated = selectedChild?.outputTruncated ?? detail.returnedResultTruncated;
  const showStop = detail.status === 'running'
    && detail.capabilities.stop
    && selectedChildActive;

  const hasConversation = conversation.items.length > 0;
  const currentGenerationChildIds = useMemo(
    () => new Set(selectedChild ? [selectedChild.id] : children.map((child) => child.id)),
    [children, selectedChild],
  );
  const hasAssistantItem = useMemo(
    () => visibleTranscript.some((entry) => (
      entry.role === 'subagent'
      && (detail.provider === 'pi' ? !entry.childId || currentGenerationChildIds.has(entry.childId)
        : entry.content.trim() === visibleResult?.trim())
    )),
    [detail.provider, visibleResult, currentGenerationChildIds, visibleTranscript],
  );
  const assignment = selectedChild?.task ?? detail.description ?? '';
  const showAssignmentFallback = Boolean(assignment)
    && !conversation.items.some((item) => item.kind === 'parent');
  const currentGenerationTruncated = useMemo(
    () => conversation.system.some((entry) => (
      entry.systemEvent?.kind === 'transcript-truncated'
      && (!entry.childId || currentGenerationChildIds.has(entry.childId))
    )),
    [conversation.system, currentGenerationChildIds],
  );
  const transcriptTailComplete = transcriptCursor === null && !currentGenerationTruncated;
  const showDurableResultFallback =
    (!hasAssistantItem || !transcriptTailComplete) && Boolean(visibleResult);
  const hasAssistantReply = hasAssistantItem || showDurableResultFallback ||
    (detail.provider !== 'pi' && visibleTranscript.some(entry => entry.role === 'subagent'));
  const activeNoticeKey = selectedChild?.awaitingApproval
    || detail.capabilities.reportedActivity === 'requires_action' ? 'awaitingApprovalDetail'
    : selectedChild?.status === 'queued'
      ? 'queuedDetail'
      : detail.status === 'running' && !reportedStatus && selectedChildActive
        ? 'waitingForReply'
        : null;
  const actionBarItemId = detail.status === 'running'
    ? null
    : lastAssistantItemId(conversation.items);
  const showTechnical = detail.capabilities.viewActivity || detail.capabilities.viewFullTranscript;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-subagent-detail-mode={detail.provider === 'pi' ? 'pi-durable' : 'conversation'}>
      <HeaderBack
        onBack={onBack}
        title={title}
        status={reportedStatus ? undefined : detail.status}
        action={showStop ? (
          <Tip text={t('chat.agentTask.stop')} side="bottom">
            <button
              type="button"
              onClick={() => onStop(detail, selectedChild?.id)}
              disabled={stopping}
              aria-label={t('chat.agentTask.stop')}
              data-subagent-stop="true"
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
            >
              <Square size={12} aria-hidden="true" />
            </button>
          </Tip>
        ) : undefined}
      />
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-8 pt-3">
        <div className="mx-auto flex w-full max-w-[720px] flex-col gap-5">
          <p className="select-none truncate text-11 leading-4 text-[var(--text-tertiary)]">
            {[displayedStatus, ...displayedMetadata].join(' · ')}
          </p>

          {hasMultipleChildren ? (
            <div
              className="flex max-w-full gap-1 overflow-x-auto"
              role="group"
              aria-label={t('rightSidebar.subagents.children')}
            >
              <ChildChip
                label={t('rightSidebar.subagents.overview')}
                selected={!selectedChild}
                onSelect={() => setSelectedChildId(null)}
              />
              {children.map((child) => (
                <ChildChip
                  key={child.id}
                  label={child.title ?? child.role}
                  selected={selectedChild?.id === child.id}
                  onSelect={() => setSelectedChildId(child.id)}
                />
              ))}
            </div>
          ) : null}

          {hasMultipleChildren && !selectedChild ? (
            <section aria-label={t('rightSidebar.subagents.children')}>
              <SectionTitle>{t('rightSidebar.subagents.children')}</SectionTitle>
              <div className="grid gap-2">
                {children.map((child) => (
                  <ChildOverviewCard
                    key={child.id}
                    child={child}
                    provider={detail.provider}
                    onOpen={() => setSelectedChildId(child.id)}
                  />
                ))}
              </div>
            </section>
          ) : null}

          {showAssignmentFallback ? (
            <UserMessage
              pluginUi={pluginUi}
              workingDir={workdir}
              allowPrivilegedLinks={allowPrivilegedLinks}
              content={assignment}
              createdAt={new Date(detail.startedAt).toISOString()}
              ownBubble={false}
            />
          ) : null}

          {hasConversation ? (
            <ConversationStream
              agentKind={detail.provider === 'claude-code' ? 'cc' : detail.provider}
              items={conversation.items}
              workdir={workdir}
              allowPrivilegedLinks={allowPrivilegedLinks}
              actionBarItemId={actionBarItemId}
            />
          ) : null}

          {showDurableResultFallback ? (
            <AssistantMessage
              pluginUi={pluginUi}
              workingDir={workdir}
              allowPrivilegedLinks={allowPrivilegedLinks}
              content={visibleResult}
              createdAt={new Date(detail.updatedAt).toISOString()}
              agentKind={detail.provider === 'claude-code' ? 'cc' : detail.provider}
              showActionBar
            />
          ) : null}

          {activeNoticeKey ? (
            <div className="flex items-center gap-2 text-13 text-[var(--text-tertiary)]">
              <Spinner icon={LoaderCircle} spinning size={14} />
              {t(`rightSidebar.subagents.${activeNoticeKey}`)}
            </div>
          ) : !hasAssistantReply && !rawError ? (
            <div className="flex items-start gap-2 text-13 leading-5 text-[var(--error-fg)]">
              <AlertCircle size={15} className="mt-0.5 shrink-0" aria-hidden="true" />
              {t(displayedRunStatus === 'failed'
                ? 'rightSidebar.subagents.failedNoReply'
                : displayedRunStatus === 'stopped'
                  ? 'rightSidebar.subagents.stoppedNoReply'
                  : 'rightSidebar.subagents.completedNoReply')}
            </div>
          ) : null}

          {rawError ? (
            <SubagentErrorNotice
              rawError={rawError}
              onDiagnose={onDiagnose ? (source) => onDiagnose({
                ...source,
                details: `subagentRunId: ${detail.id}\n${selectedChild ? `childId: ${selectedChild.id}\n` : ''}${source.details}`,
              }) : undefined}
            />
          ) : null}

          {selectedOutputTruncated ? (
            <p className="text-11 text-[var(--text-tertiary)]">
              {t('rightSidebar.subagents.resultTruncated')}
            </p>
          ) : null}

          {showTechnical ? (
            <div className="border-t border-[var(--border-default)] pt-2">
              <button
                type="button"
                aria-expanded={technicalOpen}
                onClick={() => setTechnicalOpen((current) => !current)}
                className="inline-flex h-8 select-none items-center gap-1 rounded-full px-2 text-12 text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <ChevronDown
                  size={13}
                  className={cn('transition-transform', technicalOpen && 'rotate-180')}
                  aria-hidden="true"
                />
                {t('rightSidebar.subagents.technicalDetails')}
              </button>
              {technicalOpen ? (
                <div className="mt-3 space-y-5">
                  {detail.capabilities.viewActivity && detail.activity.length > 0 ? (
                    <section>
                      <SectionTitle>{t('rightSidebar.subagents.activity')}</SectionTitle>
                      <div>
                        {detail.activity.map((entry) => (
                          <ActivityRow key={entry.sequence} entry={entry} />
                        ))}
                      </div>
                    </section>
                  ) : null}
                  {detail.capabilities.viewFullTranscript ? (
                    <section>
                      <SectionTitle>{t('rightSidebar.subagents.systemLog')}</SectionTitle>
                      {conversation.system.length > 0 ? (
                        <div className="space-y-1.5">
                          {conversation.system.map((entry) => (
                            <SystemLogRow key={entry.id} entry={entry} />
                          ))}
                        </div>
                      ) : transcriptLoading ? (
                        <div className="flex items-center gap-2 text-12 text-[var(--text-tertiary)]">
                          <Spinner icon={LoaderCircle} spinning size={13} />
                          {t('rightSidebar.subagents.loading')}
                        </div>
                      ) : (
                        <p className="text-12 text-[var(--text-tertiary)]">
                          {t('rightSidebar.subagents.noSystemLog')}
                        </p>
                      )}
                      {transcriptCursor ? (
                        <Button
                          variant="secondary"
                          size="md"
                          compact
                          loading={transcriptLoading}
                          type="button"
                          disabled={transcriptLoading}
                          onClick={onLoadMoreTranscript}
                          className="mt-3"
                        >
                          {t('rightSidebar.subagents.loadMoreTranscript')}
                        </Button>
                      ) : null}
                    </section>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      {defaultComposerAction ? (
        <div className="shrink-0 border-t border-[var(--border-default)] p-3">
          <div className="mx-auto flex max-w-[720px] flex-col gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-2">
            <div className="flex items-end gap-2">
              <textarea
                ref={controlInputRef}
                value={controlVoice.displayText}
                readOnly={controlVoice.isBusy}
                onChange={(event) => setControlMessage(event.target.value)}
                onKeyDown={(event) => {
                  const intent = resolveComposerEnterIntent(
                    event.nativeEvent,
                    sendShortcutPreference,
                    {
                      turnRunning: detail.status === 'running',
                      platform: window.electronAPI?.platform,
                      multiline:
                        event.key === 'Enter' &&
                        sendShortcutPreference === 'smart' &&
                        isMultilineComposerText(controlVoice.displayText),
                    },
                  );
                  if (intent === 'native' || intent === null) return;
                  event.preventDefault();
                  if (intent === 'ignore') return;
                  void submitControl(composerActionForIntent(intent === 'steer' ? 'steer' : 'queue'));
                }}
                disabled={controlBusy}
                maxLength={32_000}
                rows={2}
                placeholder={steerAvailable && sendShortcutPreference === 'enter'
                  ? t('rightSidebar.subagents.composerPlaceholders.runningWithSteer', {
                      steerShortcut: getComposerModifierShortcutLabel(window.electronAPI?.platform),
                    })
                  : t(`rightSidebar.subagents.composerPlaceholders.${defaultComposerAction}`)}
                aria-label={t('rightSidebar.subagents.sendDirection')}
                title={t('rightSidebar.subagents.sendShortcutHint', { shortcut: sendShortcutLabel })}
                className="min-h-10 min-w-0 flex-1 resize-none rounded-lg bg-transparent px-2 py-1.5 text-13 leading-5 text-[var(--text-primary)] placeholder:text-[var(--text-placeholder)] focus-visible:outline-none disabled:cursor-wait disabled:opacity-60"
              />
              <div className="flex shrink-0 items-center gap-1.5">
                <VoiceInputButton
                  {...controlVoice.buttonProps}
                  testId="subagent-control-voice"
                  tipSide="top"
                  sendTargetRef={sendButtonRef}
                  canReleaseToSend={Boolean(defaultComposerAction) && !controlActionBusy}
                  releaseToSendActive={dragOverSend}
                  onStopAndSend={() => submitControl(defaultComposerAction)}
                  onReleaseToSendChange={setDragOverSend}
                />
                <Tip text={t(`rightSidebar.subagents.controlActions.${defaultComposerAction}`)} side="top">
                  <button
                    ref={sendButtonRef}
                    type="button"
                    disabled={controlActionBusy || !controlVoice.displayText.trim()}
                    onClick={() => void submitControl(defaultComposerAction)}
                    aria-label={t(`rightSidebar.subagents.controlActions.${defaultComposerAction}`)}
                    className={cn(
                      'inline-flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                      dragOverSend && 'ring-2 ring-[var(--accent-cta-bg)] ring-offset-1 ring-offset-[var(--surface-elevated)]',
                    )}
                  >
                    {controlActionBusy ? (
                      <Spinner icon={LoaderCircle} spinning size={14} />
                    ) : (
                      <SendHorizontal size={14} aria-hidden="true" />
                    )}
                  </button>
                </Tip>
              </div>
            </div>
            <FieldVoiceInputNotice {...controlVoice.noticeProps} />
            {controlError ? (
              <ErrorNotice role="alert" message={controlError === 'upgrade'
                ? t('commands.toast.remoteUnsupported')
                : t('rightSidebar.subagents.controlFailed')} />
            ) : null}
          </div>
        </div>
      ) : detail.status === 'running' && selectedChild && !selectedChildActive ? (
        <div className="shrink-0 border-t border-[var(--border-default)] px-4 py-3 text-12 text-[var(--text-tertiary)]">
          {t('rightSidebar.subagents.childEndedControlHint')}
        </div>
      ) : null}
    </div>
  );
}

export function DetailView(props: SubagentDetailViewProps) {
  return props.detail?.capabilities.viewFullTranscript
    ? <TranscriptDetailView key={props.detail?.id} {...props} />
    : <LegacyDetailView {...props} />;
}
