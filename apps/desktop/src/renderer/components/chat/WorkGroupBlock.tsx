import {
  MAX_LIVE_WORK_ACTIVITIES,
  buildWorkRhythm,
  pickLiveWorkPreview,
  projectWorkTimeline,
  segmentTeammateWork,
  summarizeTeammateWork,
  teammateWorkSummaryText,
  workBeatForStep,
  type WorkBeat,
  type WorkTimelineNode,
} from '@cindy/maker-shared/work-activity-projection';
/**
 * WorkGroupBlock
 * ---------------------------------------------------------------------------
 * 「工作过程」组 — 运行中的连续动作由 MessageStream 聚成稳定 work_group;
 * 一轮里出现已完成的前置阶段(动作组 + 说明文字)后,外层 work_group(摘要)边跑边折:
 * 运行中摘要行为「正在工作 <用时> › 节奏条」,下方只留当前这句说明与正在跑的动作组
 * (headless,不再有第二行「正在工作」);完成后为「已工作 <用时> › 节奏条」。
 * 文字之间的动作段仍保留为内层 work_group。运行中默认展示最近 3 条活动。
 *
 * 交互契约:
 *   - 运行中动作组默认露出最近 3 条的 preview;最近 3 条都已结束而更早仍有调用在跑时,
 *     最近那条仍在跑的调用占第一行(并行慢调用不被挤出)。点组头在 preview 与全部明细
 *     之间切换,不会把活动完全隐藏。完成态默认 collapsed。
 *   - 运行中若展开也不会露出更多内容(全部活动 ≤ 3 条且没有 preview 之外的
 *     子项),组头不提供折叠交互也不显示箭头,避免"点了闪一下又弹回来"。
 *   - 完成态外组展开后直接显示 assistant 文字,动作仍是内层「已工作 Xs」。
 *   - 运行态或完成态的动作组展开后直接显示 thinking 内容和工具行;长 thinking
 *     可再点行展开全文,工具行沿用 AgentActionRow 的详情交互。
 *   - 展开状态走 useExpandedBlockMemory(`work:<groupKey>`),app 运行期内记住;
 *     外层、内层和长 thinking 各自独立记忆。
 *
 * 时长缺失(老历史数据没有 createdAt)时退化为「工作过程」文案,不显示时间。
 */

import { CHAT_CHEVRON_TRANSITION_CLASS } from './chatChrome';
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
  type ReactNode,
} from 'react';
import { ChevronRight, Layers, Sparkles, Terminal } from 'lucide-react';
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
import { WorkGroupPreviewScope } from './AttachmentCollectionContext';

import {
  WORK_STEP_CHEVRON_CLASS,
  ACTIVITY_ROW_COLOR_TRANSITION_CLASS,
  ACTIVITY_ROW_HOVER_SURFACE_CLASS,
  ACTIVITY_ROW_RADIUS_CLASS,
} from './activityRowChrome';
import { AgentActionRow } from './AgentActionRow';
import { WorkStepSheen } from './ToolActivityRow';
import { ThinkingCard, formatDuration } from './ThinkingCard';
import { ThinkingSheenText, ThinkingText } from './ThinkingText';
import {
  projectLiveWorkPreview,
  projectWorkActivities,
  type ProjectedThinkingActivity,
  type ProjectedToolActivity,
  type ProjectedWorkActivity,
} from '@/lib/agent-actions/workActivityProjection';

/** work_group 子项的窄类型 — 与 MessageStream 的 RenderItem 解耦,由调用方映射。 */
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
      startedAtMs?: number;
      childItems: WorkGroupChild[];
      deferred?: import('@cindy/maker-shared/message-window').DeferredHistoryWork;
    }
  | { kind: 'rendered'; key: string; renderNode: () => ReactNode };

export type LiveWorkActivity = ProjectedWorkActivity;

/** 运行中默认露出的活动行数,Desktop、Mobile 与 Host 投影的活动行共用(maker-shared)。 */
export { MAX_LIVE_WORK_ACTIVITIES };

/** 把一段可见 thinking 投影成单行动作;empty / redacted 不生成内容行。 */
function thinkingActivityForMessage(message: ChatMessage): ProjectedThinkingActivity | null {
  if (message.thinkingRedacted) return null;
  const rawContent = message.content.trim();
  const content = rawContent.replace(/\s+/g, ' ');
  return content ? { kind: 'thinking', key: message.clientId, rawContent, content } : null;
}

/** 把完整 work_group 历史投影成轻量 live preview。rendered assistant 文本
 *  不属于动作;空 / redacted thinking 也不生成「Thought for 1s」之类噪音行。 */
export function collectLiveWorkActivities(
  childItems: WorkGroupChild[],
  isStreaming: boolean,
): LiveWorkActivity[] {
  return projectLiveWorkPreview(childItems, isStreaming).activities;
}

export interface WorkGroupBlockProps {
  pluginUi: import('@/cindy-brain/PluginUiContributions').PluginUiMessageCandidates;
  /** Teammates keep public execution details collapsed, including while running. */
  compact?: boolean;
  deferred?: import('@cindy/maker-shared/message-window').DeferredHistoryWork;
  /** Stable persistence key:动作段 `work:<clientId>`,外层 `work:summary-<clientId>`. */
  blockId: string;
  /** Wall-clock span of the run; undefined when timestamps are unavailable. */
  durationMs?: number;
  /** True while this is the active trailing work run. */
  isStreaming?: boolean;
  /** Work-run start epoch ms for the live elapsed ticker: the previous
   *  boundary (user message / preceding text) when available — may predate
   *  the first activity — falling back to the first activity timestamp. */
  startedAtMs?: number;
  childItems: WorkGroupChild[];
  /** Limit the header hit target to its content (teammate chats). */
  fitHeader?: boolean;
  journal?: boolean;
  journalTitle?: ReactNode | ((elapsed: ReactNode) => ReactNode);
  /** Journal only: opens by itself while streaming. A group gives this to one run at a time. */
  autoExpand?: boolean;
  /** Journal only: nothing inside to read (another member's teammate), so a plain status line. */
  expandable?: boolean;
  /**
   * Outer summary of a turn's process (`work-summary-*`): its header carries the rhythm bar.
   * Completed turns fold everything; an unanswered turn keeps `openTail` children below it.
   */
  summary?: boolean;
  /** Summary only: trailing children shown while closed (current narration and group). */
  openTail?: number;
  expandRequestKey?: string;
  /**
   * Running group shown under a summary that already says the turn is working and for how
   * long: only its live steps are drawn, without a second “Working” header.
   */
  onExpandSummary?: () => void;
}

/** The two rail segments span the entire row, including opened tool details. */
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
}: {
  activity: ProjectedToolActivity;
  node?: WorkTimelineNode;
  pluginUi: WorkGroupBlockProps['pluginUi'];
}) {
  return (
    <WorkStepFrame node={node}>
      <div data-live-work-activity="tool" className="w-full min-w-0">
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
}: {
  activity: ProjectedThinkingActivity;
  node?: WorkTimelineNode;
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
        data-work-thinking-expandable={canExpand ? 'true' : 'false'}
        data-scroll-disclosure-header=""
        disabled={!canExpand}
        aria-expanded={canExpand ? expanded : undefined}
        onClick={() => setExpanded((value) => !value)}
        className={cn(
          'work-step-button flex w-full min-w-0 gap-1.5 px-2 py-0.5 text-left outline-none',
          ACTIVITY_ROW_RADIUS_CLASS,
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

/** Remote running line: the Host already resolved the descriptor from the full input. */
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

/** Remote running thought: only its opening is on this device; the full text opens with the group. */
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

/** 展开动作段里的 thinking:与 live preview 共用 ThinkingActivityRow,
 *  保证节点与展开箭头布局一致;redacted 仍走 ThinkingCard。 */
function ExpandedThinkingRow({ message, node }: { message: ChatMessage; node?: WorkTimelineNode }) {
  const activity = thinkingActivityForMessage(message);
  if (!activity) {
    if (!message.thinkingRedacted) return null;
    return (
      <div data-message-client-id={message.clientId}>
        <ThinkingCard blockKey={message.clientId} content={message.content} isRedacted />
      </div>
    );
  }

  return <ThinkingActivityRow activity={activity} node={node} />;
}

/** 同一个子项渲染器递归服务运行态动作组、完成态内层动作组和外层文字时间线。 */
function ExpandedWorkGroupChild({
  child,
  toolActivities,
  timeline,
  compact,
  pluginUi,
  onExpandSummary,
}: {
  child: WorkGroupChild;
  toolActivities?: ProjectedToolActivity[];
  timeline?: ReadonlyMap<string, WorkTimelineNode>;
  compact?: boolean;
  pluginUi: WorkGroupBlockProps['pluginUi'];
  onExpandSummary?: () => void;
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
          />
        ))}
      </>
    );
  }
  if (child.kind === 'thinking') {
    return (
      <ExpandedThinkingRow message={child.message} node={timeline?.get(child.message.clientId)} />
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
        startedAtMs={child.startedAtMs}
        childItems={child.childItems}
        deferred={child.deferred}
        onExpandSummary={onExpandSummary}
      />
    );
  }
  return <>{child.renderNode()}</>;
}

export function WorkGroupBlock(props: WorkGroupBlockProps) {
  return props.journal ? (
    <TeammateProcessBlock {...props} />
  ) : (
    <ActivityWorkGroupBlock {...props} />
  );
}

const InspectTeammateProcess = createContext<(() => void) | null>(null);

/** One turn contains ordered work segments separated by unchanged public prose. */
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
  // Detail reads also refresh while work is running. Keep their feedback in the
  // existing heading slot so each read cannot add/remove a row and shift the chat.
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
        <div className="flex min-h-8 w-fit max-w-full items-center gap-2 py-1 text-left text-14 text-[var(--text-secondary)]">
          <span className="inline-flex w-4 shrink-0 items-center justify-center" aria-hidden>
            {isStreaming ? <Spinner size={14} /> : <Layers size={14} />}
          </span>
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
          memory.setExpanded(!expanded);
          manual.setExpanded(true);
        }}
        className="flex min-h-8 w-fit max-w-full items-center gap-2 rounded-none py-1 text-left text-14 text-[var(--text-secondary)] focus-ring"
      >
        <span className="inline-flex w-4 shrink-0 items-center justify-center" aria-hidden>
          {isStreaming || loadingDetails ? <Spinner size={14} /> : <Layers size={14} />}
        </span>
        <span className="min-w-0 break-words">{title}</span>
        <ChevronRight
          size={14}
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
  const title = teammateWorkSummaryText(summary, active, t, {
    verb: (key) => t(TOOL_ROW_VERB_I18N_KEY[key]),
    intentVerb: (action) => t(INTENT_ROW_VERB_KEY[action]),
    updateFilesLabel: (count) =>
      `${t(UPDATED_VERB_I18N_KEY)} ${t(FILE_CHANGE_FILES_I18N_KEY, { count })}`,
    collabLabel: (descriptor) => formatCollabRowLabel(descriptor, t),
  });
  const tools = childItems.filter((child) => child.kind === 'tools');
  const icon =
    active && (summary.running || !summary.toolCount) ? (
      <Spinner size={14} />
    ) : summary.toolCount ? (
      <Terminal size={14} />
    ) : (
      <Sparkles size={14} />
    );
  // 折叠态单行截断后原文不可见，悬停用原生 title 提示完整摘要（同文件思考行的做法）。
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
    <div className="min-w-0" data-teammate-segment="">
      {tools.length ? (
        <button
          type="button"
          aria-expanded={memory.expanded}
          data-scroll-disclosure-header=""
          onClick={() => {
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
        </Collapse>
      )}
    </div>
  );
}

/** Keep the elapsed clock independent of the tool rows, including an expanded long run. */
function WorkGroupElapsed({ startedAtMs }: { startedAtMs: number }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, []);
  return (
    <span className="shrink-0 font-mono text-12 tabular-nums text-[var(--msg-tool-card-chevron)]">
      {formatDuration(Math.max(0, now - startedAtMs), t)}
    </span>
  );
}

/** Beats per activity list. Unchanged groups return the same cached projection, so a streaming
 *  summary only classifies the steps of the group that is still growing. */
const beatsByActivities = new WeakMap<readonly unknown[], WorkBeat[]>();

function groupBeats(child: Extract<WorkGroupChild, { kind: 'group' }>): WorkBeat[] {
  // A remote running group may carry only the Host's latest lines before its details load.
  const lines = child.isStreaming ? child.deferred?.lines : undefined;
  const steps = lines?.length
    ? lines
    : projectWorkActivities(child.childItems, child.isStreaming).activities;
  let beats = beatsByActivities.get(steps);
  if (!beats) {
    beats = steps.map(workBeatForStep);
    beatsByActivities.set(steps, beats);
  }
  return beats;
}

/** Serialised rhythm (`2341|13e2`: digit = level, `e` = failed step, `|` between groups), so the
 *  strip only re-renders when a tick changes, not on every streamed token. */
function summaryRhythm(childItems: WorkGroupChild[]): string {
  const groups = childItems.flatMap((child) => (child.kind === 'group' ? [groupBeats(child)] : []));
  return buildWorkRhythm(groups)
    .map((cluster) => cluster.map((beat) => `${beat.level}${beat.error ? 'e' : ''}`).join(''))
    .join('|');
}

/**
 * Rhythm bar after a summary header: one tick per step, height by kind (thinking, looking, acting,
 * editing), failed steps in the error color, and the newest tick marked while the turn runs.
 * Decorative: the header text already states the work and its duration.
 */
const WorkRhythmBar = memo(function WorkRhythmBar({
  rhythm,
  running,
}: {
  rhythm: string;
  running: boolean;
}) {
  const clusters = useMemo(
    () =>
      rhythm.split('|').map((cluster) =>
        [...cluster.matchAll(/(\d)(e?)/g)].map((tick) => ({
          level: tick[1],
          error: tick[2] === 'e',
        })),
      ),
    [rhythm],
  );
  if (clusters.reduce((sum, cluster) => sum + cluster.length, 0) < 2) return null;
  const lastCluster = clusters.length - 1;
  return (
    <span className="work-rhythm" aria-hidden="true" data-work-rhythm="">
      {clusters.map((cluster, clusterIndex) => (
        <span key={clusterIndex} className="work-rhythm-cluster">
          {cluster.map((beat, beatIndex) => (
            <i
              key={beatIndex}
              className="work-rhythm-beat"
              data-level={beat.level}
              data-error={beat.error || undefined}
              data-live={
                (running && clusterIndex === lastCluster && beatIndex === cluster.length - 1) ||
                undefined
              }
            />
          ))}
        </span>
      ))}
    </span>
  );
});

function ActivityWorkGroupBlock({
  pluginUi,
  compact = false,
  deferred,
  blockId,
  durationMs,
  isStreaming = false,
  startedAtMs,
  childItems,
  fitHeader = false,
  summary = false,
  openTail = 0,
  expandRequestKey,
  onExpandSummary,
}: WorkGroupBlockProps) {
  const { t } = useTranslation();
  const { expanded: rememberedExpanded, setExpanded } = useExpandedBlockMemory(blockId);
  const [appliedReveal, setAppliedReveal] = useState<{
    requestKey: string;
    collapseKey?: string;
  }>();
  const reveal = expandRequestKey !== undefined && appliedReveal?.requestKey !== expandRequestKey;
  const collapseKey = reveal && !rememberedExpanded ? expandRequestKey : appliedReveal?.collapseKey;
  useLayoutEffect(() => {
    if (!reveal) return;
    setExpanded(true);
    setAppliedReveal({ requestKey: expandRequestKey, collapseKey });
  }, [reveal, expandRequestKey, collapseKey, setExpanded]);
  // A headless group is the current phase under a working summary: its own detail toggle is
  // gone, so it always shows the live steps (the summary toggle opens the whole process).
  const liveHeadless = onExpandSummary !== undefined && isStreaming && !compact;
  const expanded = liveHeadless
    ? false
    : reveal ||
      (deferred?.setVisible ? rememberedExpanded : (deferred?.expanded ?? rememberedExpanded));
  const deferredRef = useRef(deferred);
  deferredRef.current = deferred;
  // A Host that projects running lines makes the folded preview need no detail read.
  // Older Hosts omit them and keep the detail-tail preview below. Lines from a Host older
  // than the three-line preview hold up to five rows; pick the same rows a current Host would.
  const hostLines = !compact && isStreaming ? deferred?.lines : undefined;
  const workLines = useMemo(() => hostLines && pickLiveWorkPreview(hostLines), [hostLines]);
  const lineMode = workLines !== undefined;
  // Register before paint. Switching back to a running task remounts this group;
  // a passive effect can lag 50–300ms behind the stream's mount, showing a
  // preview-less header until the cached tail reappears and the pinned list jumps.
  // The read tail regroups this item, so its own isStreaming must not drive the read.
  useLayoutEffect(
    () => deferredRef.current?.setVisible?.(expanded, !compact),
    [deferred?.owner, deferred?.key, deferred?.livePreview, expanded, compact],
  );
  // 多取一条即可判断展开是否能露出更多活动;显示最近 3 条,更早仍在跑的慢调用占第一行。
  const liveActivityPreview = useMemo(
    () => (!compact && isStreaming && !lineMode ? projectLiveWorkPreview(childItems, true) : null),
    [childItems, isStreaming, compact, lineMode],
  );
  const liveActivities = useMemo(
    () => liveActivityPreview?.activities ?? [],
    [liveActivityPreview],
  );
  // preview 只投影 tools / thinking；嵌套组、rendered 文字和 redacted thinking
  // 只在展开态可见，存在它们时展开仍有意义。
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
  // 运行中预览已经等于全部内容时，折叠/展开是视觉空操作 — 组头不提供交互。
  const canToggle =
    compact ||
    lineMode ||
    (!!deferred && !deferred.previewComplete) ||
    !isStreaming ||
    hasBeyondPreviewChild ||
    liveActivityPreview?.hasHidden === true;
  const effectiveExpanded = expanded && canToggle;
  // Expanding keeps the running lines on screen until the detail read has rows to replace them.
  // The body opens right away (spinner only), so the handoff swaps rows inside an open Collapse.
  const holdLines = effectiveExpanded && deferred?.awaitingDetails === true && !!workLines?.length;
  const isLivePreviewVisible =
    !compact &&
    isStreaming &&
    (!effectiveExpanded || holdLines) &&
    (workLines ? workLines.length > 0 : liveActivities.length > 0);
  // 完成态只计算一次完整摘要；运行态保持折叠时走上面的反向 latest-N
  // 热路径，用户主动展开后才投影全部历史。
  const activityProjection = useMemo(
    () =>
      effectiveExpanded || (!compact && !isStreaming)
        ? projectWorkActivities(childItems, isStreaming)
        : null,
    [childItems, effectiveExpanded, isStreaming, compact],
  );

  const visibleSteps = isLivePreviewVisible
    ? (workLines ?? liveActivities)
    : effectiveExpanded
      ? activityProjection?.activities
      : undefined;
  const timeline = useMemo(
    () => projectWorkTimeline(visibleSteps ?? [], isStreaming),
    [visibleSteps, isStreaming],
  );
  // Summary rows: the rhythm of the folded steps, and the children an unanswered turn keeps open.
  const rhythm = useMemo(
    () => (summary && !compact ? summaryRhythm(childItems) : ''),
    [summary, compact, childItems],
  );
  const tailCount = summary ? Math.max(0, Math.min(openTail, childItems.length)) : 0;
  const foldedChildren =
    tailCount > 0 ? childItems.slice(0, childItems.length - tailCount) : childItems;
  const tailChildren = tailCount > 0 ? childItems.slice(childItems.length - tailCount) : [];

  // 外层完成态组展开成文字 + 内层动作组;内层动作组与运行态组复用本组件,
  // 展开后直接渲染 thinking /工具行,不再多套一层子卡摘要。
  const onToggle = useCallback(() => {
    // ImageLightbox portals to document.body, so match the unsaved preview by
    // the work-group identity carried through React context instead of DOM ancestry.
    if (effectiveExpanded) {
      const blockingPreview = Array.from(
        document.querySelectorAll<HTMLElement>('[data-preview-annotation-unsaved="true"]'),
      ).find((preview) => preview.dataset.workGroupPreview === blockId);
      if (blockingPreview) {
        blockingPreview.focus({ preventScroll: true });
        return;
      }
    }
    if (deferred && !deferred.setVisible) {
      deferred.toggle();
      return;
    }
    setExpanded((v) => !v);
  }, [blockId, deferred, effectiveExpanded, setExpanded]);
  const onActivatePreview = useCallback(() => {
    if (!liveHeadless) {
      onToggle();
      return;
    }
    if (deferred && !deferred.setVisible) {
      if (!deferred.expanded) deferred.toggle();
    } else {
      setExpanded(true);
    }
    onExpandSummary();
  }, [deferred, liveHeadless, onExpandSummary, onToggle, setExpanded]);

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
              />
            ) : (
              <ThinkingActivityRow
                key={activity.key}
                activity={activity}
                node={timeline.get(activity.key)}
              />
            ),
          )}
    </div>
  );

  // The summary header above already reads “Working <elapsed>”: draw only the live steps.
  if (liveHeadless) {
    return livePreview ? (
      <div className="work-group flex w-full min-w-0 justify-start" data-work-group-headless="">
        <div className="w-full min-w-0">{livePreview}</div>
      </div>
    ) : null;
  }

  // durationMs === 0(同毫秒时间戳的极短 run)也显示时长 — formatDuration
  // 自带最小 1s 钳制;只有时间戳缺失(undefined)才退化为无时长文案。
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

  return (
    <WorkGroupPreviewScope.Provider value={blockId}>
      <div
        className="work-group flex w-full min-w-0 justify-start"
        data-work-summary={summary || undefined}
      >
        <div className="w-full min-w-0">
          <button
            type="button"
            onClick={canToggle ? onToggle : undefined}
            data-scroll-disclosure-header=""
            disabled={!canToggle}
            className={cn(
              fitHeader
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
            {rhythm && <WorkRhythmBar rhythm={rhythm} running={isStreaming} />}
          </button>

          {livePreview}

          <Collapse key={collapseKey} open={effectiveExpanded}>
            <div
              className={cn(
                'mt-1 flex min-w-0 flex-col',
                compact && 'ml-2',
                !timeline.size && 'gap-2 border-l border-[var(--agent-actions-rail)] py-0.5 pl-3',
              )}
            >
              {effectiveExpanded &&
                !holdLines &&
                foldedChildren.map((child) => (
                  <Fragment key={child.key}>
                    <ExpandedWorkGroupChild
                      pluginUi={pluginUi}
                      child={child}
                      compact={compact}
                      timeline={timeline}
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
            // The phase the turn is on (or stopped on) stays out of the fold, at the stream's own
            // indentation, so a phase change never remounts it inside a collapsing container.
            <div className="mt-2 flex min-w-0 flex-col gap-2" data-work-fold-tail="">
              {tailChildren.map((child) => (
                <Fragment key={child.key}>
                  <ExpandedWorkGroupChild
                    pluginUi={pluginUi}
                    child={child}
                    compact={compact}
                    onExpandSummary={isStreaming && !effectiveExpanded ? onToggle : undefined}
                  />
                </Fragment>
              ))}
            </div>
          )}
        </div>
      </div>
    </WorkGroupPreviewScope.Provider>
  );
}
