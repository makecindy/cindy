import {
  MAX_LIVE_WORK_ACTIVITIES,
  buildWorkRhythm,
  clipToColumns,
  mergeWorkPhaseSummaries,
  pickLiveWorkPreview,
  projectWorkTimeline,
  segmentTeammateWork,
  summarizeTeammateWork,
  summarizeWorkPhase,
  teammateWorkSummaryText,
  type WorkBeatLevel,
  type WorkPhaseSummary,
  type WorkTimelineNode,
} from '@cindy/maker-shared/work-activity-projection';
import { formatToolRowText, type ToolRowWording } from '@cindy/maker-shared/message-presentation';
import { narrationHeadline } from './workPhaseHeadline';

import { CHAT_CHEVRON_TRANSITION_CLASS, CHAT_MESSAGE_LOCATE_TRANSITION_CLASS } from './chatChrome';
import {
  Fragment,
  createContext,
  memo,
  useContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { ChevronRight, Sparkles, Terminal } from 'lucide-react';
import {
  TOOL_ROW_VERB_I18N_KEY,
  INTENT_ROW_VERB_KEY,
  UPDATED_VERB_I18N_KEY,
  FILE_CHANGE_FILES_I18N_KEY,
} from '../../../shared/agentActionVerbKeys';
import { formatCollabRowLabel } from '@/lib/agent-actions/verbAggregator';
import { useStableTranslation as useTranslation } from '@/hooks/useStableTranslation';

import { cn } from '@/lib/utils';
import type { ChatMessage } from '@/lib/makerChatStore';
import { useExpandedBlockMemory } from '@/hooks/useExpandedBlockMemory';
import { Collapse } from '@/components/ui/collapse';
import { Spinner } from '@/components/ui/spinner';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';

import {
  WORK_STEP_CHEVRON_CLASS,
  ACTIVITY_ROW_COLOR_TRANSITION_CLASS,
  ACTIVITY_ROW_HOVER_SURFACE_CLASS,
  ACTIVITY_ROW_RADIUS_CLASS,
} from './activityRowChrome';
import { AgentActionRow } from './AgentActionRow';
import {
  PersistentWorkGroupPreviewScope,
  PreviewHostScope,
  WorkGroupPreviewAncestors,
  WorkGroupPreviewScope,
} from './AttachmentCollectionContext';
import {
  focusAnnotationPreviewForHost,
  focusPersistentAnnotationPreviewForHost,
} from './messageStreamAnnotationGuard';
import { WorkStepSheen } from './ToolActivityRow';
import { ThinkingCard, formatDuration } from './ThinkingCard';
import { ThinkingSheenText, ThinkingText } from './ThinkingText';
import {
  projectLiveWorkPreview,
  projectRunningToolActivities,
  projectWorkActivities,
  type ProjectedThinkingActivity,
  type ProjectedToolActivity,
  type ProjectedWorkActivity,
} from '@/lib/agent-actions/workActivityProjection';

export type WorkGroupChild =
  | {
      kind: 'tools';
      key: string;
      toolCalls: ChatMessage[];
      resultMap: Map<string, string>;
      settledIds: Set<string>;
    }
  | { kind: 'thinking'; key: string; message: ChatMessage }
  | {
      kind: 'group';
      key: string;
      blockId: string;
      durationMs?: number;
      isStreaming: boolean;
      hasRunningTools?: boolean;
      startedAtMs?: number;
      childItems: WorkGroupChild[];
      deferred?: import('@cindy/maker-shared/message-window').DeferredHistoryWork;
    }
  | {
      kind: 'rendered';
      key: string;
      renderNode: () => ReactNode;
      text?: string;
    };

export type LiveWorkActivity = ProjectedWorkActivity;

export { MAX_LIVE_WORK_ACTIVITIES };

function thinkingActivityForMessage(message: ChatMessage): ProjectedThinkingActivity | null {
  if (message.thinkingRedacted) return null;
  const rawContent = message.content.trim();
  const content = rawContent.replace(/\s+/g, ' ');
  return content ? { kind: 'thinking', key: message.clientId, rawContent, content } : null;
}

function collectDeferredRunningToolLines(
  children: readonly WorkGroupChild[],
  deferred?: import('@cindy/maker-shared/message-window').DeferredHistoryWork,
  limit = MAX_LIVE_WORK_ACTIVITIES,
): Extract<import('@cindy/maker-shared/message-window').HistoryWorkLine, { kind: 'tool' }>[] {
  const seen = new Set<string>();
  const running: Extract<import('@cindy/maker-shared/message-window').HistoryWorkLine, { kind: 'tool' }>[] = [];
  const pushLines = (source?: import('@cindy/maker-shared/message-window').DeferredHistoryWork) => {
    if (!source?.hasRunningTools || !source.lines?.length) return;
    for (const line of source.lines) {
      if (line.kind !== 'tool' || line.status !== 'running' || seen.has(line.key)) continue;
      seen.add(line.key);
      running.push(line);
    }
  };
  pushLines(deferred);
  const visit = (items: readonly WorkGroupChild[]) => {
    for (const child of items) {
      if (child.kind !== 'group') continue;
      pushLines(child.deferred);
      visit(child.childItems);
    }
  };
  visit(children);
  return running.length > limit ? running.slice(-limit) : running;
}

export function collectLiveWorkActivities(
  childItems: WorkGroupChild[],
  isStreaming: boolean,
): LiveWorkActivity[] {
  return projectLiveWorkPreview(childItems, isStreaming).activities;
}

export interface WorkGroupBlockProps {
  pluginUi: import('@/cindy-brain/PluginUiContributions').PluginUiMessageCandidates;
  compact?: boolean;
  deferred?: import('@cindy/maker-shared/message-window').DeferredHistoryWork;
  blockId: string;
  durationMs?: number;
  isStreaming?: boolean;
  hasRunningTools?: boolean;
  startedAtMs?: number;
  childItems: WorkGroupChild[];
  fitHeader?: boolean;
  journal?: boolean;
  journalTitle?: ReactNode | ((elapsed: ReactNode) => ReactNode);
  autoExpand?: boolean;
  expandable?: boolean;
  summary?: boolean;
  openTail?: number;
  expandRequestKey?: string;
  onExpandSummary?: () => boolean;
  onJumpToMessage?: (clientId: string) => void;
  highlightClientId?: string | null;
}

const LOCATED_STEP_CLASS = 'bg-[var(--msg-code-inline-bg)]';

function WorkStepFrame({ node, children }: { node?: WorkTimelineNode; children: ReactNode }) {
  if (!node) return <>{children}</>;
  return (
    <div
      className="work-step"
      data-step-state={node.state}
      data-step-live={node.live || undefined}
      data-step-last={node.last || undefined}
      aria-current={node.live ? 'step' : undefined}
    >
      <span className="work-step-dot" aria-hidden="true" />
      {children}
    </div>
  );
}

function ToolActivityRow({
  activity,
  node,
  pluginUi,
  located = false,
}: {
  activity: ProjectedToolActivity;
  node?: WorkTimelineNode;
  pluginUi: WorkGroupBlockProps['pluginUi'];
  located?: boolean;
}) {
  return (
    <WorkStepFrame node={node}>
      <div
        data-live-work-activity="tool"
        data-located={located || undefined}
        className={cn(
          'w-full min-w-0',
          ACTIVITY_ROW_RADIUS_CLASS,
          CHAT_MESSAGE_LOCATE_TRANSITION_CLASS,
          located && LOCATED_STEP_CLASS,
        )}
      >
        <AgentActionRow
          pluginUi={pluginUi}
          message={activity.message}
          toolResult={activity.toolResult}
          showRawCommand
          timelineState={node?.state}
          timelineLive={node?.live}
          status={activity.status}
          intentOverride={activity.intentOverride}
          repeatCount={activity.repeatCount}
        />
      </div>
    </WorkStepFrame>
  );
}

function ThinkingActivityRow({
  activity,
  node,
  located = false,
}: {
  activity: ProjectedThinkingActivity;
  node?: WorkTimelineNode;
  located?: boolean;
}) {
  const rawContent = activity.rawContent;
  const hasExplicitLineBreak = /[\r\n]/.test(rawContent);
  const textRef = useRef<HTMLSpanElement>(null);
  const [canExpand, setCanExpand] = useState(hasExplicitLineBreak);
  const { expanded, setExpanded } = useExpandedBlockMemory(`thinking:${activity.key}`);

  useLayoutEffect(() => {
    if (expanded) {
      setCanExpand(true);
      return;
    }
    const textElement = textRef.current;
    if (!textElement) return;
    const updateOverflow = () => {
      setCanExpand(hasExplicitLineBreak || textElement.scrollWidth > textElement.clientWidth + 1);
    };
    updateOverflow();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateOverflow);
    observer.observe(textElement);
    return () => observer.disconnect();
  }, [activity.content, expanded, hasExplicitLineBreak]);

  return (
    <WorkStepFrame node={node}>
      <button
        type="button"
        data-live-work-activity="thinking"
        data-message-client-id={activity.key}
        data-located={located || undefined}
        data-work-thinking-expandable={canExpand ? 'true' : 'false'}
        data-scroll-disclosure-header=""
        disabled={!canExpand}
        aria-expanded={canExpand ? expanded : undefined}
        onClick={() => setExpanded((value) => !value)}
        className={cn(
          'work-step-button flex w-full min-w-0 gap-1.5 px-2 py-0.5 text-left outline-none',
          ACTIVITY_ROW_RADIUS_CLASS,
          CHAT_MESSAGE_LOCATE_TRANSITION_CLASS,
          located && LOCATED_STEP_CLASS,
          expanded ? 'items-start' : 'items-center',
          canExpand
            ? [
                'group cursor-pointer select-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                ACTIVITY_ROW_COLOR_TRANSITION_CLASS,
                ACTIVITY_ROW_HOVER_SURFACE_CLASS,
              ]
            : 'cursor-default',
        )}
      >
        <span className="work-step-text">
          <span
            ref={textRef}
            className={cn(
              'work-step-label min-w-0 text-14 italic text-[var(--thinking-body-text)]',
              expanded ? 'whitespace-pre-wrap break-words' : 'truncate',
            )}
            title={expanded ? undefined : activity.content}
          >
            <ThinkingText content={expanded ? rawContent : activity.content} />
          </span>
          {node?.live && (
            <WorkStepSheen>
              <span
                className={cn(
                  'work-step-label min-w-0 text-14 italic',
                  expanded ? 'whitespace-pre-wrap break-words' : 'truncate',
                )}
              >
                <ThinkingSheenText content={expanded ? rawContent : activity.content} />
              </span>
            </WorkStepSheen>
          )}
        </span>
        {canExpand && (
          <span aria-hidden="true" className={WORK_STEP_CHEVRON_CLASS}>
            <ChevronRight
              size={13}
              className={cn(CHAT_CHEVRON_TRANSITION_CLASS, expanded && 'rotate-90')}
            />
          </span>
        )}
      </button>
    </WorkStepFrame>
  );
}

type HistoryWorkLine = import('@cindy/maker-shared/message-window').HistoryWorkLine;

function ToolLineRow({
  line,
  node,
  onActivate,
  pluginUi,
}: {
  line: Extract<HistoryWorkLine, { kind: 'tool' }>;
  node?: WorkTimelineNode;
  onActivate: () => void;
  pluginUi: WorkGroupBlockProps['pluginUi'];
}) {
  const message = useMemo<ChatMessage>(
    () => ({
      clientId: line.key,
      role: 'tool_use',
      content: '',
      toolName: line.toolName,
      toolInput: line.ghost ? { ghost_id: line.ghost.id, tool: line.ghost.tool } : null,
    }),
    [line.key, line.toolName, line.ghost],
  );
  return (
    <WorkStepFrame node={node}>
      <div data-live-work-activity="tool" className="w-full min-w-0">
        <AgentActionRow
          pluginUi={pluginUi}
          message={message}
          showRawCommand
          timelineState={node?.state}
          timelineLive={node?.live}
          status={line.status}
          repeatCount={line.repeatCount}
          descriptorOverride={line.descriptor}
          onActivateOverride={onActivate}
        />
      </div>
    </WorkStepFrame>
  );
}

function ThinkingLineRow({
  line,
  node,
  onActivate,
}: {
  line: Extract<HistoryWorkLine, { kind: 'thinking' }>;
  node?: WorkTimelineNode;
  onActivate: () => void;
}) {
  return (
    <WorkStepFrame node={node}>
      <button
        type="button"
        data-live-work-activity="thinking"
        data-message-client-id={line.key}
        data-scroll-disclosure-header=""
        onClick={onActivate}
        className={cn(
          'work-step-button group flex w-full min-w-0 cursor-pointer select-none items-center gap-1.5 px-2 py-0.5 text-left outline-none',
          'focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
          ACTIVITY_ROW_RADIUS_CLASS,
          ACTIVITY_ROW_COLOR_TRANSITION_CLASS,
          ACTIVITY_ROW_HOVER_SURFACE_CLASS,
        )}
      >
        <span className="work-step-text">
          <span
            className="work-step-label min-w-0 truncate text-14 italic text-[var(--thinking-body-text)]"
            title={line.text}
          >
            <ThinkingText content={line.text} />
          </span>
          {node?.live && (
            <WorkStepSheen>
              <span className="work-step-label min-w-0 truncate text-14 italic">
                <ThinkingSheenText content={line.text} />
              </span>
            </WorkStepSheen>
          )}
        </span>
        <span aria-hidden="true" className={WORK_STEP_CHEVRON_CLASS}>
          <ChevronRight size={13} />
        </span>
      </button>
    </WorkStepFrame>
  );
}

function ExpandedThinkingRow({
  message,
  node,
  located,
}: {
  message: ChatMessage;
  node?: WorkTimelineNode;
  located?: boolean;
}) {
  const activity = thinkingActivityForMessage(message);
  if (!activity) {
    if (!message.thinkingRedacted) return null;
    return (
      <div data-message-client-id={message.clientId}>
        <ThinkingCard blockKey={message.clientId} content={message.content} isRedacted />
      </div>
    );
  }

  return <ThinkingActivityRow activity={activity} node={node} located={located} />;
}

function ExpandedWorkGroupChild({
  child,
  toolActivities,
  timeline,
  compact,
  pluginUi,
  onExpandSummary,
  expandRequestKey,
  highlightClientId,
}: {
  child: WorkGroupChild;
  toolActivities?: ProjectedToolActivity[];
  timeline?: ReadonlyMap<string, WorkTimelineNode>;
  compact?: boolean;
  pluginUi: WorkGroupBlockProps['pluginUi'];
  onExpandSummary?: () => boolean;
  expandRequestKey?: string;
  highlightClientId?: string | null;
}) {
  if (child.kind === 'tools') {
    return (
      <>
        {toolActivities?.map((activity) => (
          <ToolActivityRow
            key={activity.key}
            activity={activity}
            node={timeline?.get(activity.key)}
            pluginUi={pluginUi}
            located={!!highlightClientId && activity.message.clientId === highlightClientId}
          />
        ))}
      </>
    );
  }
  if (child.kind === 'thinking') {
    return (
      <ExpandedThinkingRow
        message={child.message}
        node={timeline?.get(child.message.clientId)}
        located={!!highlightClientId && child.message.clientId === highlightClientId}
      />
    );
  }
  if (child.kind === 'group') {
    return (
      <WorkGroupBlock
        pluginUi={pluginUi}
        compact={compact}
        blockId={child.blockId}
        durationMs={child.durationMs}
        isStreaming={child.isStreaming}
        hasRunningTools={child.hasRunningTools}
        startedAtMs={child.startedAtMs}
        childItems={child.childItems}
        deferred={child.deferred}
        onExpandSummary={onExpandSummary}
        expandRequestKey={expandRequestKey}
        highlightClientId={highlightClientId}
      />
    );
  }
  return <>{child.renderNode()}</>;
}

export function WorkGroupBlock(props: WorkGroupBlockProps) {
  const ancestors = useContext(WorkGroupPreviewAncestors);
  const scopeIds = useMemo(() => [...ancestors, props.blockId], [ancestors, props.blockId]);
  return (
    <WorkGroupPreviewAncestors.Provider value={scopeIds}>
      {props.journal ? (
        <WorkGroupPreviewScope.Provider value={props.blockId}>
          <TeammateProcessBlock {...props} />
        </WorkGroupPreviewScope.Provider>
      ) : (
        <ActivityWorkGroupBlock {...props} />
      )}
    </WorkGroupPreviewAncestors.Provider>
  );
}

const InspectTeammateProcess = createContext<(() => void) | null>(null);

function TeammateProcessBlock({
  blockId,
  childItems,
  isStreaming = false,
  journalTitle,
  deferred,
  durationMs,
  startedAtMs,
  pluginUi,
  autoExpand = true,
  expandable = true,
}: WorkGroupBlockProps) {
  const { t } = useTranslation();
  const memory = useExpandedBlockMemory(blockId);
  const manual = useExpandedBlockMemory(`${blockId}:manual`);
  const expanded = expandable && (manual.expanded ? memory.expanded : isStreaming && autoExpand);
  const flattened = useMemo(() => {
    const leaves: WorkGroupChild[] = [];
    const loaders: NonNullable<WorkGroupBlockProps['deferred']>[] = [];
    if (deferred) loaders.push(deferred);
    const walk = (children: WorkGroupChild[]) =>
      children.forEach((child) => {
        if (child.kind === 'group') {
          if (child.deferred) loaders.push(child.deferred);
          walk(child.childItems);
        } else leaves.push(child);
      });
    walk(childItems);
    return { leaves, loaders };
  }, [childItems, deferred]);
  const loadersRef = useRef(flattened.loaders);
  loadersRef.current = flattened.loaders;
  const loaderKey = flattened.loaders.map((loader) => `${loader.owner}:${loader.key}`).join('|');
  useLayoutEffect(() => {
    const loaders = loadersRef.current;
    const releases = loaders.map((loader) => {
      if (loader.setVisible) return loader.setVisible(expanded, false);
      if (expanded && !loader.expanded) loader.toggle();
      return undefined;
    });
    return () => releases.forEach((release) => release?.());
  }, [loaderKey, expanded]);
  const segments = useMemo(
    () =>
      segmentTeammateWork(
        flattened.leaves,
        (child) => child.kind === 'tools' || child.kind === 'thinking',
      ),
    [flattened.leaves],
  );
  const loadingDetails = flattened.loaders.some((loader) => loader.loading);
  const inspect = () => {
    memory.setExpanded(true);
    manual.setExpanded(true);
  };
  const elapsed = (
    <TeammateElapsedTitle running={isStreaming} durationMs={durationMs} startedAtMs={startedAtMs} />
  );
  const title =
    typeof journalTitle === 'function' ? journalTitle(elapsed) : journalTitle || elapsed;
  if (!expandable)
    return (
      <div className="min-w-0" data-teammate-process="" data-expandable="false">
        <div className="inline-flex min-h-7 w-fit max-w-full items-center gap-1.5 py-1 text-left text-12 text-[var(--text-tertiary)]">
          {isStreaming ? (
            <span className="inline-flex w-3.5 shrink-0 items-center justify-center" aria-hidden>
              <Spinner size={12} />
            </span>
          ) : null}
          <span className="min-w-0 break-words">{title}</span>
        </div>
      </div>
    );
  return (
    <div className="min-w-0" data-teammate-process="">
      <button
        type="button"
        data-scroll-disclosure-header=""
        aria-expanded={expanded}
        onClick={() => {
          if (expanded && focusAnnotationPreviewForHost(blockId)) return;
          memory.setExpanded(!expanded);
          manual.setExpanded(true);
        }}
        className="-ml-2 inline-flex min-h-7 w-fit max-w-full items-center gap-1.5 rounded-lg px-2 py-1 text-left text-12 text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)] focus-ring"
      >
        {isStreaming || loadingDetails ? (
          <span className="inline-flex w-3.5 shrink-0 items-center justify-center" aria-hidden>
            <Spinner size={12} />
          </span>
        ) : null}
        <span className="min-w-0 break-words">{title}</span>
        <ChevronRight
          size={13}
          className={cn(CHAT_CHEVRON_TRANSITION_CLASS, 'shrink-0', expanded && 'rotate-90')}
        />
      </button>
      <Collapse open={expanded}>
        <div className="relative ml-2 mb-2 mt-1 min-w-0 pl-4 py-0.5">
          <span
            aria-hidden
            data-process-guide=""
            className="pointer-events-none absolute -left-[0.5px] top-0.5 bottom-0.5 w-px bg-[var(--agent-actions-rail)]"
          />
          <InspectTeammateProcess.Provider value={inspect}>
            <div className="flex min-w-0 flex-col gap-3 text-[var(--text-primary)]">
              {segments.map((segment, index) =>
                segment.kind === 'content' ? (
                  <Fragment key={segment.key}>
                    {segment.item.kind === 'rendered' && segment.item.renderNode()}
                  </Fragment>
                ) : (
                  <TeammateWorkSegment
                    key={segment.key}
                    blockId={`${blockId}:${segment.key}`}
                    childItems={segment.items}
                    pluginUi={pluginUi}
                    active={isStreaming && index === segments.length - 1}
                    onInspect={inspect}
                  />
                ),
              )}
              {flattened.loaders
                .filter((loader) => loader.failed)
                .map((loader) => (
                  <Button key={loader.key} variant="secondary" onClick={loader.retry}>
                    {t('chat.errorBanner.retry')}
                  </Button>
                ))}
            </div>
          </InspectTeammateProcess.Provider>
        </div>
      </Collapse>
    </div>
  );
}

export function TeammateElapsedTitle({
  running,
  durationMs,
  startedAtMs,
}: {
  running: boolean;
  durationMs?: number;
  startedAtMs?: number;
}) {
  const { t } = useTranslation();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running || startedAtMs === undefined) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running, startedAtMs]);
  const elapsed =
    running && startedAtMs !== undefined ? Math.max(0, now - startedAtMs) : durationMs;
  return (
    <>
      {elapsed !== undefined && Number.isFinite(elapsed)
        ? t(running ? 'chat.teammateProcess.elapsed' : 'chat.teammateProcess.took', {
            duration: formatDuration(elapsed, t),
          })
        : t(running ? 'chat.teammateProcess.processing' : 'chat.teammateProcess.worked')}
    </>
  );
}

function toolRowWording(t: ReturnType<typeof useTranslation>['t']): ToolRowWording {
  return {
    verb: (key) => t(TOOL_ROW_VERB_I18N_KEY[key]),
    intentVerb: (action) => t(INTENT_ROW_VERB_KEY[action]),
    updateFilesLabel: (count) =>
      `${t(UPDATED_VERB_I18N_KEY)} ${t(FILE_CHANGE_FILES_I18N_KEY, { count })}`,
    collabLabel: (descriptor) => formatCollabRowLabel(descriptor, t),
  };
}

export function TeammateWorkSegment({
  blockId,
  childItems,
  active = false,
  onInspect,
  pluginUi,
}: {
  blockId: string;
  childItems: WorkGroupChild[];
  active?: boolean;
  onInspect?(): void;
  pluginUi: WorkGroupBlockProps['pluginUi'];
}) {
  const { t } = useTranslation();
  const memory = useExpandedBlockMemory(blockId);
  const inspectParent = useContext(InspectTeammateProcess);
  const projection = useMemo(
    () => projectWorkActivities(childItems, active, true),
    [childItems, active],
  );
  const summary = useMemo(
    () => ({
      ...summarizeTeammateWork(projection.activities),
      thinking: childItems.some((child) => child.kind === 'thinking'),
    }),
    [projection, childItems],
  );
  const title = teammateWorkSummaryText(summary, active, t, toolRowWording(t));
  const tools = childItems.filter((child) => child.kind === 'tools');
  const icon =
    active && (summary.running || !summary.toolCount) ? (
      <Spinner size={14} />
    ) : summary.toolCount ? (
      <Terminal size={14} />
    ) : (
      <Sparkles size={14} />
    );
  const collapsed = tools.length > 0 && !memory.expanded;
  const content = (
    <>
      <span aria-hidden className="inline-flex w-4 shrink-0 items-center justify-center">
        {icon}
      </span>
      <span
        className={cn('min-w-0', collapsed ? 'truncate' : 'break-words')}
        title={collapsed ? title : undefined}
      >
        {title}
      </span>
    </>
  );
  return (
    <div className="min-w-0" data-teammate-segment="" data-work-group-segment-host={blockId}>
      {tools.length ? (
        <button
          type="button"
          aria-expanded={memory.expanded}
          data-scroll-disclosure-header=""
          onClick={() => {
            if (memory.expanded && focusAnnotationPreviewForHost(blockId)) return;
            memory.setExpanded((value) => !value);
            (onInspect ?? inspectParent)?.();
          }}
          className="flex min-h-7 w-fit max-w-full items-center gap-2 rounded-none text-left text-14 text-[var(--text-secondary)] focus-ring"
        >
          {content}
          <ChevronRight
            size={12}
            className={cn(
              CHAT_CHEVRON_TRANSITION_CLASS,
              'shrink-0',
              memory.expanded && 'rotate-90',
            )}
          />
        </button>
      ) : (
        <div className="flex min-h-7 items-center gap-2 text-14 text-[var(--text-secondary)]">
          {content}
        </div>
      )}
      {tools.length > 0 && (
        <Collapse open={memory.expanded}>
          <PreviewHostScope.Provider value={blockId}>
            <div className="mt-1 ml-6 flex min-w-0 flex-col gap-1">
              {tools.map((child) => (
                <ExpandedWorkGroupChild
                  key={child.key}
                  child={child}
                  pluginUi={pluginUi}
                  toolActivities={projection.toolActivitiesByChildKey.get(child.key)}
                />
              ))}
            </div>
          </PreviewHostScope.Provider>
        </Collapse>
      )}
    </div>
  );
}

function WorkGroupElapsed({ startedAtMs }: { startedAtMs: number }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, []);
  return (
    <span className="shrink-0 text-12 tabular-nums text-[var(--msg-tool-card-chevron)]">
      {formatDuration(Math.max(0, now - startedAtMs), t)}
    </span>
  );
}

interface RhythmPhase {
  key: string;
  summary: WorkPhaseSummary;
  title: string;
  running: boolean;
  durationMs?: number;
}

const NO_PHASES: RhythmPhase[] = [];

const summaryBySteps = new WeakMap<readonly unknown[], WorkPhaseSummary>();

function groupSummary(child: Extract<WorkGroupChild, { kind: 'group' }>): WorkPhaseSummary {
  const lines = child.isStreaming ? child.deferred?.lines : undefined;
  const steps = lines?.length
    ? lines
    : projectWorkActivities(child.childItems, child.isStreaming).activities;
  let summary = summaryBySteps.get(steps);
  if (!summary) {
    summary = summarizeWorkPhase(steps);
    summaryBySteps.set(steps, summary);
  }
  return summary;
}

function rhythmPhases(childItems: WorkGroupChild[]): RhythmPhase[] {
  const phases: RhythmPhase[] = [];
  let narration: string | undefined;
  for (const child of childItems) {
    if (child.kind !== 'group') {
      narration = child.kind === 'rendered' ? child.text : undefined;
      continue;
    }
    const summary = groupSummary(child);
    if (summary.beats.length > 0) {
      phases.push({
        key: child.key,
        summary,
        title: narration ? narrationHeadline(narration) : '',
        running: child.isStreaming,
        durationMs: child.durationMs,
      });
    }
    narration = undefined;
  }
  return phases;
}

function samePhases(a: readonly RhythmPhase[], b: readonly RhythmPhase[]): boolean {
  return (
    a.length === b.length &&
    a.every((phase, index) => {
      const other = b[index];
      return (
        phase.key === other.key &&
        phase.summary === other.summary &&
        phase.title === other.title &&
        phase.running === other.running &&
        phase.durationMs === other.durationMs
      );
    })
  );
}

function useRhythmPhases(childItems: WorkGroupChild[], enabled: boolean): RhythmPhase[] {
  const stable = useRef(NO_PHASES);
  return useMemo(() => {
    const next = enabled ? rhythmPhases(childItems) : NO_PHASES;
    if (!samePhases(stable.current, next)) stable.current = next;
    return stable.current;
  }, [childItems, enabled]);
}

const BEAT_KINDS: ReadonlyArray<{ level: WorkBeatLevel; label: string }> = [
  { level: 1, label: 'chat.workGroup.rhythm.kind.thinking' },
  { level: 2, label: 'chat.workGroup.rhythm.kind.looking' },
  { level: 3, label: 'chat.workGroup.rhythm.kind.acting' },
  { level: 4, label: 'chat.workGroup.rhythm.kind.editing' },
];

type RhythmBrush = WorkBeatLevel | 'error';

function RhythmCount({
  level,
  error = false,
  label,
  count,
}: {
  level: WorkBeatLevel;
  error?: boolean;
  label: string;
  count: number;
}) {
  return (
    <>
      <i
        className="work-rhythm-beat"
        data-level={level}
        data-error={error || undefined}
        aria-hidden="true"
      />
      <span>{label}</span>
      <span className="tabular-nums">{count}</span>
    </>
  );
}

const CARD_FILE_NAMES = 3;
const CARD_LINE_COLUMNS = 84;

function WorkPhaseCard({
  summary,
  title,
  position,
  running = false,
  durationMs,
}: {
  summary: WorkPhaseSummary;
  title?: string;
  position?: string;
  running?: boolean;
  durationMs?: number;
}) {
  const { t } = useTranslation();
  const heading = title || (summary.firstThought ? narrationHeadline(summary.firstThought) : '');
  const failed = summary.firstFailure
    ? formatToolRowText(summary.firstFailure.descriptor, toolRowWording(t))
    : null;
  const failedStep = failed
    ? clipToColumns(
        [
          failed.label,
          summary.firstFailure?.descriptor.kind === 'command' ? failed.detail : undefined,
        ]
          .filter(Boolean)
          .join(' · '),
        CARD_LINE_COLUMNS,
      )
    : '';
  const separator = t('chat.teammateProcess.separator');
  const files = summary.editedFiles;
  const nameCounts = new Map<string, number>();
  for (const { fileName } of files) nameCounts.set(fileName, (nameCounts.get(fileName) ?? 0) + 1);
  const fileLabels = files
    .slice(0, CARD_FILE_NAMES)
    .map(({ path, fileName }) =>
      (nameCounts.get(fileName) ?? 0) > 1 ? path || fileName : fileName,
    )
    .join(separator);
  const edited =
    files.length > CARD_FILE_NAMES
      ? t('chat.workGroup.rhythm.editedMore', { files: fileLabels, count: files.length })
      : files.length > 0
        ? t('chat.workGroup.rhythm.edited', { files: fileLabels })
        : '';
  const state = running
    ? t('chat.workGroup.rhythm.running')
    : durationMs !== undefined
      ? formatDuration(durationMs, t)
      : '';
  const foot = [position, position ? state : ''].filter(Boolean).join(' · ');
  const hint = failed
    ? t('chat.workGroup.rhythm.openFailure')
    : t('chat.workGroup.rhythm.openPhase');
  return (
    <div className="work-rhythm-card-body" data-work-rhythm-card="">
      {heading && <div className="work-rhythm-card-title">{heading}</div>}
      <div className="work-rhythm-card-counts">
        {BEAT_KINDS.filter((kind) => summary.counts[kind.level] > 0).map((kind) => (
          <span key={kind.level} className="work-rhythm-count">
            <RhythmCount
              level={kind.level}
              label={t(kind.label)}
              count={summary.counts[kind.level]}
            />
          </span>
        ))}
      </div>
      {edited && <div className="work-rhythm-card-line">{edited}</div>}
      {failedStep && (
        <div className="work-rhythm-card-line work-rhythm-count">
          <i className="work-rhythm-beat" data-level="3" data-error="true" aria-hidden="true" />
          <span className="min-w-0">
            {t('chat.workGroup.rhythm.failedStep', { step: failedStep })}
          </span>
        </div>
      )}
      {(foot || hint) && (
        <div className="work-rhythm-card-foot">
          {foot && <span>{foot}</span>}
          {hint && <span>{hint}</span>}
        </div>
      )}
    </div>
  );
}

const RHYTHM_CARD_DELAY_MS = 200;

const WorkRhythmBar = memo(function WorkRhythmBar({
  phases,
  brush,
  onOpenPhase,
}: {
  phases: RhythmPhase[];
  brush?: RhythmBrush;
  onOpenPhase: (phase: RhythmPhase | null) => void;
}) {
  const { t } = useTranslation();
  const layout = useMemo(() => {
    const clusters = buildWorkRhythm(phases.map((phase) => phase.summary.beats));
    return {
      clusters,
      whole:
        clusters.length === phases.length
          ? null
          : mergeWorkPhaseSummaries(phases.map((phase) => phase.summary)),
    };
  }, [phases]);
  if (layout.clusters.reduce((sum, cluster) => sum + cluster.length, 0) < 2) return null;
  const onKeyDown = (event: KeyboardEvent<HTMLSpanElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const clusters = [
      ...event.currentTarget.querySelectorAll<HTMLButtonElement>('.work-rhythm-cluster'),
    ];
    const next =
      clusters[
        clusters.indexOf(event.target as HTMLButtonElement) + (event.key === 'ArrowRight' ? 1 : -1)
      ];
    if (!next) return;
    event.preventDefault();
    next.focus();
  };
  const label = t('chat.workGroup.rhythm.label');
  return (
    <span
      className="work-rhythm"
      role="group"
      aria-label={label}
      data-work-rhythm=""
      data-brush={brush}
      onKeyDown={onKeyDown}
    >
      {layout.clusters.map((cluster, index) => {
        const phase = layout.whole ? null : phases[index];
        const position = phase
          ? t('chat.workGroup.rhythm.phase', { index: index + 1, total: phases.length })
          : undefined;
        return (
          <Tip
            key={phase?.key ?? 'whole'}
            delay={RHYTHM_CARD_DELAY_MS}
            contentClassName="work-rhythm-card"
            text={
              <WorkPhaseCard
                summary={phase?.summary ?? layout.whole!}
                title={phase?.title}
                position={position}
                running={phase?.running}
                durationMs={phase?.durationMs}
              />
            }
          >
            <button
              type="button"
              className="work-rhythm-cluster focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
              tabIndex={index === 0 ? 0 : -1}
              aria-label={[position ?? label, phase?.title].filter(Boolean).join(' · ')}
              data-failed={(phase?.summary ?? layout.whole!).failedCount > 0 || undefined}
              onClick={() => onOpenPhase(phase)}
            >
              {cluster.map((beat, beatIndex) => (
                <i
                  key={beatIndex}
                  className="work-rhythm-beat"
                  data-level={beat.level}
                  data-error={beat.error || undefined}
                />
              ))}
            </button>
          </Tip>
        );
      })}
    </span>
  );
});

function WorkOverviewLine({
  total,
  onBrush,
  onOpenFailure,
}: {
  total: WorkPhaseSummary;
  onBrush: (brush: RhythmBrush | undefined) => void;
  onOpenFailure: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="work-rhythm-overview" data-work-rhythm-overview="">
      <span>{t('chat.workGroup.rhythm.steps', { count: total.beats.length })}</span>
      {BEAT_KINDS.filter((kind) => total.counts[kind.level] > 0).map((kind) => (
        <span
          key={kind.level}
          className="work-rhythm-count"
          data-rhythm-kind={kind.level}
          onPointerEnter={() => onBrush(kind.level)}
          onPointerLeave={() => onBrush(undefined)}
        >
          <RhythmCount level={kind.level} label={t(kind.label)} count={total.counts[kind.level]} />
        </span>
      ))}
      {total.failedCount > 0 && (
        <Tip text={t('chat.workGroup.rhythm.openFirstFailure')}>
          <button
            type="button"
            className="work-rhythm-count work-rhythm-count-action focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
            data-rhythm-kind="error"
            onPointerEnter={() => onBrush('error')}
            onPointerLeave={() => onBrush(undefined)}
            onFocus={() => onBrush('error')}
            onBlur={() => onBrush(undefined)}
            onClick={onOpenFailure}
          >
            <RhythmCount
              level={3}
              error
              label={t('chat.workGroup.rhythm.kind.failed')}
              count={total.failedCount}
            />
          </button>
        </Tip>
      )}
    </div>
  );
}

function ActivityWorkGroupBlock({
  pluginUi,
  compact = false,
  deferred,
  blockId,
  durationMs,
  isStreaming = false,
  hasRunningTools = false,
  startedAtMs,
  childItems,
  fitHeader = false,
  summary = false,
  openTail = 0,
  expandRequestKey,
  onExpandSummary,
  onJumpToMessage,
  highlightClientId,
}: WorkGroupBlockProps) {
  const { t } = useTranslation();
  const { expanded: rememberedExpanded, setExpanded } = useExpandedBlockMemory(blockId);
  const [phaseReveal, setPhaseReveal] = useState<{ key: string; requestKey: string }>();
  const [appliedReveal, setAppliedReveal] = useState<{
    requestKey?: string;
    phaseKey?: string;
    collapseKey?: string;
  }>({});
  const liveHeadless = onExpandSummary !== undefined && isStreaming && !compact;
  const storedExpanded = deferred?.setVisible
    ? rememberedExpanded
    : (deferred?.expanded ?? rememberedExpanded);
  const deferredRef = useRef(deferred);
  deferredRef.current = deferred;
  const hostLines = !compact && isStreaming ? deferred?.lines : undefined;
  const workLines = useMemo(() => hostLines && pickLiveWorkPreview(hostLines), [hostLines]);
  const lineMode = workLines !== undefined;
  const liveActivityPreview = useMemo(
    () => (!compact && isStreaming && !lineMode ? projectLiveWorkPreview(childItems, true) : null),
    [childItems, isStreaming, compact, lineMode],
  );
  const liveActivities = useMemo(
    () => liveActivityPreview?.activities ?? [],
    [liveActivityPreview],
  );
  const hasBeyondPreviewChild = useMemo(
    () =>
      childItems.some(
        (child) =>
          child.kind === 'group' ||
          child.kind === 'rendered' ||
          (child.kind === 'thinking' && child.message.thinkingRedacted === true),
      ),
    [childItems],
  );
  const canToggle =
    compact ||
    lineMode ||
    (!!deferred && !deferred.previewComplete) ||
    !isStreaming ||
    hasBeyondPreviewChild ||
    liveActivityPreview?.hasHidden === true;
  const tailCount = summary ? Math.max(0, Math.min(openTail, childItems.length)) : 0;
  const tailChangesMode = tailCount > 0 && isStreaming && !compact;
  const hasLivePreview =
    !compact && isStreaming && (workLines ? workLines.length > 0 : liveActivities.length > 0);
  const pendingExternalReveal = appliedReveal.requestKey === expandRequestKey
    ? undefined
    : expandRequestKey;
  const pendingPhaseReveal = appliedReveal.phaseKey === phaseReveal?.requestKey
    ? undefined
    : phaseReveal?.requestKey;
  const externalRevealNeedsGuard =
    pendingExternalReveal !== undefined && !liveHeadless && !storedExpanded && canToggle &&
    (tailChangesMode || hasLivePreview || (!compact && hasRunningTools));
  const immediateReveal = (externalRevealNeedsGuard ? undefined : pendingExternalReveal) ?? pendingPhaseReveal;
  const expanded = !liveHeadless && (storedExpanded || immediateReveal !== undefined);
  const effectiveExpanded = expanded && canToggle;
  const holdLines = effectiveExpanded && deferred?.awaitingDetails === true && !!workLines?.length;
  const isLivePreviewVisible = hasLivePreview && (!effectiveExpanded || holdLines);
  const showRunningInDetails = isStreaming || hasRunningTools;
  const activityProjection = useMemo(
    () =>
      effectiveExpanded || (!compact && !isStreaming)
        ? projectWorkActivities(childItems, showRunningInDetails)
        : null,
    [childItems, effectiveExpanded, isStreaming, showRunningInDetails, compact],
  );

  const phases = useRhythmPhases(childItems, summary && !compact);
  const [brush, setBrush] = useState<RhythmBrush>();
  const foldedChildren = useMemo(
    () => (tailCount > 0 ? childItems.slice(0, childItems.length - tailCount) : childItems),
    [childItems, tailCount],
  );
  const tailChildren = useMemo(
    () => (tailCount > 0 ? childItems.slice(childItems.length - tailCount) : []),
    [childItems, tailCount],
  );

  const runningToolsPreview = useMemo(
    () =>
      !compact && hasRunningTools && !effectiveExpanded && !isLivePreviewVisible
        ? projectRunningToolActivities(foldedChildren)
        : [],
    [compact, hasRunningTools, effectiveExpanded, isLivePreviewVisible, foldedChildren],
  );
  const runningToolLines = useMemo(
    () =>
      !compact && hasRunningTools && !effectiveExpanded && !isLivePreviewVisible && runningToolsPreview.length === 0
        ? collectDeferredRunningToolLines(foldedChildren, summary ? undefined : deferred)
        : [],
    [compact, hasRunningTools, effectiveExpanded, isLivePreviewVisible, runningToolsPreview.length, foldedChildren, summary, deferred],
  );
  const visibleSteps = isLivePreviewVisible ? workLines ?? liveActivities
    : runningToolsPreview.length > 0 ? runningToolsPreview
    : runningToolLines.length > 0 ? runningToolLines
    : effectiveExpanded ? activityProjection?.activities : undefined;
  const timeline = useMemo(() => projectWorkTimeline(visibleSteps ?? [], showRunningInDetails), [visibleSteps, showRunningInDetails]);
  const hasRunningPreview = runningToolsPreview.length > 0 || runningToolLines.length > 0;
  const blockDisclosureChange = useCallback((nextExpanded: boolean) => {
    if (nextExpanded === effectiveExpanded) return false;
    if (tailChangesMode && focusPersistentAnnotationPreviewForHost(blockId)) return true;
    return (effectiveExpanded || isLivePreviewVisible || hasRunningPreview) && focusAnnotationPreviewForHost(blockId);
  }, [blockId, effectiveExpanded, hasRunningPreview, isLivePreviewVisible, tailChangesMode]);
  const collapseKey = !storedExpanded && immediateReveal !== undefined
    ? immediateReveal
    : appliedReveal.collapseKey;
  useLayoutEffect(() => {
    if (immediateReveal === undefined && pendingExternalReveal === undefined) return;
    if (immediateReveal === undefined && blockDisclosureChange(true)) {
      setAppliedReveal((applied) => ({ ...applied, requestKey: pendingExternalReveal }));
      return;
    }
    setExpanded(true);
    setAppliedReveal((applied) => ({
      requestKey: pendingExternalReveal ?? applied.requestKey,
      phaseKey: pendingPhaseReveal ?? applied.phaseKey,
      collapseKey: storedExpanded ? applied.collapseKey : (immediateReveal ?? pendingExternalReveal),
    }));
  }, [blockDisclosureChange, immediateReveal, pendingExternalReveal, pendingPhaseReveal, setExpanded, storedExpanded]);
  useLayoutEffect(
    () => deferredRef.current?.setVisible?.(expanded, !compact),
    [deferred?.owner, deferred?.key, deferred?.livePreview, expanded, compact],
  );

  const onToggle = useCallback(() => {
    if (blockDisclosureChange(!effectiveExpanded)) return false;
    if (deferred && !deferred.setVisible) {
      deferred.toggle();
    } else {
      setExpanded((value) => !value);
    }
    return true;
  }, [blockDisclosureChange, deferred, effectiveExpanded, setExpanded]);
  const onActivatePreview = useCallback(() => {
    if (!liveHeadless) {
      onToggle();
      return;
    }
    if (!onExpandSummary()) return;
    if (deferred && !deferred.setVisible) {
      if (!deferred.expanded) deferred.toggle();
    } else {
      setExpanded(true);
    }
  }, [deferred, liveHeadless, onExpandSummary, onToggle, setExpanded]);

  const onOpenPhase = useCallback(
    (phase: RhythmPhase | null) => {
      const target =
        phase ?? phases.find((candidate) => candidate.summary.firstFailure) ?? phases[0];
      if (!target || blockDisclosureChange(true)) return;
      if (deferred && !deferred.setVisible && !deferred.expanded) deferred.toggle();
      setPhaseReveal((current) => ({
        key: target.key,
        requestKey: `${target.key}:${Number(current?.requestKey.split(':').at(-1) ?? 0) + 1}`,
      }));
      const stepId = target.summary.firstFailure?.stepId ?? target.summary.firstStepId;
      if (stepId) onJumpToMessage?.(stepId);
    },
    [blockDisclosureChange, deferred, onJumpToMessage, phases],
  );
  const onOpenFailure = useCallback(() => onOpenPhase(null), [onOpenPhase]);
  const overview = useMemo(() => {
    if (!effectiveExpanded || phases.length === 0) return null;
    const total = mergeWorkPhaseSummaries(phases.map((phase) => phase.summary));
    return total.beats.length < 2 ? null : total;
  }, [effectiveExpanded, phases]);

  if (childItems.length === 0 && !deferred) return null;

  const livePreview = isLivePreviewVisible && (
    <div
      data-live-work-preview="true"
      className={cn('flex min-w-0 flex-col', !liveHeadless && 'mt-1')}
    >
      {workLines
        ? workLines.map((line) =>
            line.kind === 'tool' ? (
              <ToolLineRow
                key={line.key}
                line={line}
                node={timeline.get(line.key)}
                onActivate={onActivatePreview}
                pluginUi={pluginUi}
              />
            ) : (
              <ThinkingLineRow
                key={line.key}
                line={line}
                node={timeline.get(line.key)}
                onActivate={onActivatePreview}
              />
            ),
          )
        : liveActivities.map((activity) =>
            activity.kind === 'tool' ? (
              <ToolActivityRow
                key={activity.key}
                activity={activity}
                node={timeline.get(activity.key)}
                pluginUi={pluginUi}
                located={!!highlightClientId && activity.message.clientId === highlightClientId}
              />
            ) : (
              <ThinkingActivityRow
                key={activity.key}
                activity={activity}
                node={timeline.get(activity.key)}
                located={!!highlightClientId && activity.key === highlightClientId}
              />
            ),
          )}
    </div>
  );

  if (liveHeadless) {
    return livePreview ? (
      <div className="work-group flex w-full min-w-0 justify-start" data-work-group-headless="">
        <div className="w-full min-w-0">{livePreview}</div>
      </div>
    ) : null;
  }

  const baseSummaryText = compact
    ? t('chat.workGroup.workDetails')
    : isStreaming
      ? t('chat.workGroup.working')
      : durationMs !== undefined
        ? t('chat.workGroup.worked', { duration: formatDuration(durationMs, t) })
        : t('chat.workGroup.workDetails');
  const explorationSummary =
    !compact && activityProjection?.isPureExploration
      ? [
          activityProjection.explorationCounts.read > 0
            ? t('chat.workGroup.exploration.read', {
                count: activityProjection.explorationCounts.read,
              })
            : null,
          activityProjection.explorationCounts.search > 0
            ? t('chat.workGroup.exploration.search', {
                count: activityProjection.explorationCounts.search,
              })
            : null,
          activityProjection.explorationCounts.list > 0
            ? t('chat.workGroup.exploration.list', {
                count: activityProjection.explorationCounts.list,
              })
            : null,
        ]
          .filter((part): part is string => part !== null)
          .join(' · ')
      : '';
  const summaryText = explorationSummary
    ? `${baseSummaryText} · ${explorationSummary}`
    : baseSummaryText;

  const hasRhythm = phases.length > 0;
  const header = (
    <button
      type="button"
      onClick={canToggle ? onToggle : undefined}
      data-scroll-disclosure-header=""
      disabled={!canToggle}
      className={cn(
        hasRhythm
          ? 'flex min-w-0 items-center gap-1.5 py-0.5 after:absolute after:inset-0'
          : fitHeader
            ? 'flex w-fit max-w-full items-center gap-1.5 py-0.5'
            : 'flex w-full items-center gap-1.5 py-0.5',
        'select-none',
        compact && 'min-h-8 rounded-full px-2 focus-ring hover:bg-[var(--surface-hover)]',
        'text-left',
        canToggle && 'cursor-pointer hover:opacity-80 transition-opacity',
        !canToggle && 'cursor-default',
      )}
      aria-expanded={canToggle ? effectiveExpanded || isLivePreviewVisible : undefined}
    >
      <span
        key={blockId}
        className="work-group-glyph"
        data-running={isStreaming || undefined}
        aria-hidden="true"
      >
        <span className="work-group-orbit">
          <span className="work-group-ring" />
        </span>
      </span>
      <span className="work-group-title min-w-0 truncate text-14 text-[var(--msg-tool-card-chevron)]">
        {summaryText}
      </span>
      {!compact && isStreaming && startedAtMs !== undefined && (
        <WorkGroupElapsed startedAtMs={startedAtMs} />
      )}
      {canToggle && (
        <ChevronRight
          size={14}
          className={cn(
            'shrink-0 text-[var(--msg-tool-card-chevron)]',
            CHAT_CHEVRON_TRANSITION_CLASS,
            effectiveExpanded && 'rotate-90',
          )}
        />
      )}
    </button>
  );

  return (
    <WorkGroupPreviewScope.Provider value={blockId}>
      <div
        className="work-group flex w-full min-w-0 justify-start"
        data-work-summary={summary || undefined}
      >
        <div className="w-full min-w-0">
          {hasRhythm ? (
            <div
              className={cn(
                'relative flex min-w-0 items-center',
                fitHeader ? 'w-fit max-w-full' : 'w-full',
              )}
            >
              {header}
              <WorkRhythmBar phases={phases} brush={brush} onOpenPhase={onOpenPhase} />
            </div>
          ) : (
            header
          )}

          {livePreview}

          {hasRunningPreview && (
            <div
              data-running-tools-preview="true"
              className={cn('flex min-w-0 flex-col', !liveHeadless && 'mt-1')}
            >
              {runningToolsPreview.length > 0
                ? runningToolsPreview.map((activity) => (
                    <ToolActivityRow
                      key={activity.key}
                      activity={activity}
                      node={timeline.get(activity.key)}
                      pluginUi={pluginUi}
                      located={!!highlightClientId && activity.message.clientId === highlightClientId}
                    />
                  ))
                : runningToolLines.map((line) => (
                    <ToolLineRow
                      key={line.key}
                      line={line}
                      node={timeline.get(line.key)}
                      onActivate={onActivatePreview}
                      pluginUi={pluginUi}
                    />
                  ))}
            </div>
          )}

          <Collapse key={collapseKey} open={effectiveExpanded}>
            <div
              className={cn(
                'mt-1 flex min-w-0 flex-col',
                compact && 'ml-2',
                !timeline.size && 'gap-2 border-l border-[var(--agent-actions-rail)] py-0.5 pl-3',
              )}
            >
              {overview && !holdLines && (
                <WorkOverviewLine
                  total={overview}
                  onBrush={setBrush}
                  onOpenFailure={onOpenFailure}
                />
              )}
              {effectiveExpanded &&
                !holdLines &&
                foldedChildren.map((child) => (
                  <Fragment key={child.key}>
                    <ExpandedWorkGroupChild
                      pluginUi={pluginUi}
                      child={child}
                      compact={compact}
                      timeline={timeline}
                      expandRequestKey={
                        child.key === phaseReveal?.key ? phaseReveal.requestKey : undefined
                      }
                      highlightClientId={highlightClientId}
                      toolActivities={
                        child.kind === 'tools'
                          ? activityProjection?.toolActivitiesByChildKey.get(child.key)
                          : undefined
                      }
                    />
                  </Fragment>
                ))}
              {deferred?.loading && <Spinner size={14} />}
              {deferred?.failed && (
                <Button variant="secondary" disabled={deferred.loading} onClick={deferred.retry}>
                  {t('chat.errorBanner.retry')}
                </Button>
              )}
            </div>
          </Collapse>

          {tailChildren.length > 0 && (
            <PersistentWorkGroupPreviewScope.Provider value={blockId}>
              <div className="mt-2 flex min-w-0 flex-col gap-2" data-work-fold-tail="">
                {tailChildren.map((child) => (
                  <Fragment key={child.key}>
                    <ExpandedWorkGroupChild
                      pluginUi={pluginUi}
                      child={child}
                      compact={compact}
                      onExpandSummary={isStreaming && !effectiveExpanded ? onToggle : undefined}
                      expandRequestKey={
                        child.key === phaseReveal?.key ? phaseReveal.requestKey : undefined
                      }
                      highlightClientId={highlightClientId}
                    />
                  </Fragment>
                ))}
              </div>
            </PersistentWorkGroupPreviewScope.Provider>
          )}
        </div>
      </div>
    </WorkGroupPreviewScope.Provider>
  );
}
