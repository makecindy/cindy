import { memo, useCallback, useLayoutEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  ChevronRight,
  CircleStop,
  PanelRight,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  formatAgentTaskTitle,
  PI_SUBAGENT_TOOL_NAME,
  type AgentTaskStatus,
} from '@cindy/maker-shared/agent-task';
import { isScopedPeer } from '@cindy/device-link';
import { Collapse } from '@/components/ui/collapse';
import { useExpandedBlockMemory } from '@/hooks/useExpandedBlockMemory';
import { useSidebarPanelReachable } from '@/features/cc-agent/embeddedSessionNavigation';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { openSubagentsTab } from '@/features/right-sidebar/lib/openSubagentsTab';
import { settleUserSidebarOpen } from '@/features/right-sidebar/lib/sidebarTabLimit';
import { formatModelShortLabel } from '@/lib/modelShortLabel';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { formatCompactTokens } from '@/lib/usageFormat';
import { cn } from '@/lib/utils';
import { AgentTaskCard } from './AgentTaskCard';
import {
  CHAT_MESSAGE_LOCATE_HIGHLIGHT_CLASS,
  CHAT_MESSAGE_LOCATE_TRANSITION_CLASS,
} from './chatChrome';
import {
  renderItemEndMs,
  renderItemStartMs,
  resolveAgentTaskItemStatus,
  type AgentTaskRenderItem,
} from './messageWorkGroups';

const MAX_VISIBLE_ROLE_CHIPS = 5;

export interface SubagentBatchCardProps {
  renderItemKey?: string;
  batchKey: string;
  items: AgentTaskRenderItem[];
  sessionId?: string;
  sessionAgentKind?: 'cc' | 'codex' | 'pi';
  subagentModelByToolUseId?: ReadonlyMap<string, string>;
  focusClientId?: string | null;
  focusRequestKey?: string | null;
  highlightClientId?: string | null;
}

type ProviderKey = 'claude-code' | 'codex' | 'pi' | 'acp';

function readInputString(input: unknown, keys: string[]): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const obj = input as Record<string, unknown>;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function providerOf(item: AgentTaskRenderItem): ProviderKey {
  if (item.update?.provider) return item.update.provider;
  if (item.toolCall?.toolName?.startsWith('collab:')) return 'codex';
  if (item.toolCall?.toolName === 'acp:subagent') return 'acp';
  if (item.toolCall?.toolName === PI_SUBAGENT_TOOL_NAME) return 'pi';
  return 'claude-code';
}

function compactTitle(text: string | undefined, max = 36): string | undefined {
  if (!text) return undefined;
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= max) return oneLine;
  return `${oneLine.slice(0, max - 1)}…`;
}

function titleOf(item: AgentTaskRenderItem, provider: ProviderKey, fallback: string): string {
  const raw = formatAgentTaskTitle(
    provider,
    item.update?.title ??
      readInputString(item.toolCall?.toolInput, ['description', 'task', 'name']) ??
      readInputString(item.toolCall?.toolInput, ['prompt']),
  );
  return compactTitle(raw) ?? fallback;
}

function modelLabelOf(
  item: AgentTaskRenderItem,
  subagentModelByToolUseId?: ReadonlyMap<string, string>,
): string | undefined {
  if (item.update?.model === null) return undefined;
  const subagentModel = item.toolCall?.toolUseId
    ? subagentModelByToolUseId?.get(item.toolCall.toolUseId)
    : undefined;
  const codexSpawnModel =
    item.toolCall?.toolName?.startsWith('collab:') === true
      ? readInputString(item.toolCall.toolInput, ['model'])
      : undefined;
  return formatModelShortLabel(item.update?.model ?? subagentModel ?? codexSpawnModel);
}

export const SubagentBatchCard = memo(function SubagentBatchCard({
  renderItemKey,
  batchKey,
  items,
  sessionId,
  sessionAgentKind,
  subagentModelByToolUseId,
  focusClientId,
  focusRequestKey,
  highlightClientId,
}: SubagentBatchCardProps) {
  const { t } = useTranslation();
  const blockId = `subagent-batch:${batchKey.startsWith('subagent-batch-') ? batchKey.slice('subagent-batch-'.length) : batchKey}`;
  const { expanded, setExpanded } = useExpandedBlockMemory(blockId);
  const toggle = useCallback(() => setExpanded((current) => !current), [setExpanded]);

  const entries = useMemo(
    () =>
      items.map((item) => {
        const provider = providerOf(item);
        const status: AgentTaskStatus = resolveAgentTaskItemStatus(item);
        return {
          item,
          provider,
          status,
          title: titleOf(item, provider, t('chat.agentTask.emptyTitle')),
          modelLabel: modelLabelOf(item, subagentModelByToolUseId),
        };
      }),
    [items, subagentModelByToolUseId, t],
  );

  const messageClientIds = useMemo(
    () =>
      items
        .map((item) => item.toolCall?.clientId)
        .filter((clientId): clientId is string => Boolean(clientId))
        .join(' '),
    [items],
  );

  const [appliedFocusKey, setAppliedFocusKey] = useState<string | null>(null);
  const focusTargetsFoldedEntry = Boolean(
    focusRequestKey &&
      focusClientId &&
      appliedFocusKey !== focusRequestKey &&
      entries.some(
        (entry) => entry.item.toolCall?.clientId === focusClientId && entry.status !== 'failed',
      ),
  );
  const effectiveExpanded = expanded || focusTargetsFoldedEntry;
  useLayoutEffect(() => {
    if (!focusTargetsFoldedEntry || !focusRequestKey) return;
    setAppliedFocusKey(focusRequestKey);
    setExpanded(true);
  }, [focusTargetsFoldedEntry, focusRequestKey, setExpanded]);

  const counts = useMemo(() => {
    let completed = 0;
    let failed = 0;
    let stopped = 0;
    for (const entry of entries) {
      if (entry.status === 'failed') failed += 1;
      else if (entry.status === 'stopped') stopped += 1;
      else completed += 1;
    }
    return { completed, failed, stopped };
  }, [entries]);

  const failedEntries = useMemo(
    () => entries.filter((entry) => entry.status === 'failed'),
    [entries],
  );

  const meta = useMemo(() => {
    const providerLabels = Array.from(
      new Set(
        entries.map((entry) =>
          entry.provider === 'codex'
            ? t('chat.agentTask.provider.codex')
            : entry.provider === 'pi'
              ? t('chat.agentTask.provider.pi')
              : entry.provider === 'acp'
                ? 'ACP'
                : t('chat.agentTask.provider.claude'),
        ),
      ),
    );
    const models = Array.from(
      new Set(entries.map((entry) => entry.modelLabel).filter((m): m is string => Boolean(m))),
    );
    const singleModel = models.length === 1 ? models[0] : undefined;

    let totalTokens = 0;
    let hasTokens = false;
    let totalToolUses = 0;
    let hasToolUses = false;
    let sumDurationMs = 0;
    let hasDurationSum = false;
    let minStartMs: number | null = null;
    let maxEndMs: number | null = null;

    for (const entry of entries) {
      const usage = entry.item.update?.usage;
      if (typeof usage?.totalTokens === 'number' && Number.isFinite(usage.totalTokens)) {
        totalTokens += usage.totalTokens;
        hasTokens = true;
      }
      if (typeof usage?.toolUses === 'number' && Number.isFinite(usage.toolUses)) {
        totalToolUses += usage.toolUses;
        hasToolUses = true;
      }
      if (typeof usage?.durationMs === 'number' && Number.isFinite(usage.durationMs)) {
        sumDurationMs += usage.durationMs;
        hasDurationSum = true;
      }
      const startMs = renderItemStartMs(entry.item);
      const endMs = renderItemEndMs(entry.item);
      if (startMs !== null) {
        minStartMs = minStartMs === null ? startMs : Math.min(minStartMs, startMs);
      }
      if (endMs !== null) {
        maxEndMs = maxEndMs === null ? endMs : Math.max(maxEndMs, endMs);
      }
    }

    const spanMs =
      minStartMs !== null && maxEndMs !== null && maxEndMs >= minStartMs
        ? maxEndMs - minStartMs
        : hasDurationSum
          ? sumDurationMs
          : undefined;
    const duration =
      spanMs !== undefined && spanMs > 0
        ? spanMs < 1000
          ? `${spanMs}ms`
          : formatSessionDuration(spanMs, t)
        : undefined;

    return {
      providerText: providerLabels.join(' · '),
      singleModel,
      tokensText: hasTokens
        ? t('chat.agentTask.tokens', { count: formatCompactTokens(totalTokens) })
        : undefined,
      toolUsesText: hasToolUses
        ? t('chat.agentTask.toolUses', { count: totalToolUses })
        : undefined,
      duration,
    };
  }, [entries, t]);

  const panelReachable = useSidebarPanelReachable(sessionId);
  const panelFocusTarget = useMemo(() => {
    if (!sessionId || !panelReachable || isScopedPeer(getStickySessionDeviceId(sessionId) ?? '')) {
      return undefined;
    }
    const candidate = failedEntries[0] ?? entries[0];
    if (!candidate) return undefined;
    const focusRunId = candidate.item.update?.taskId ?? candidate.item.toolCall?.toolUseId;
    if (!focusRunId) return undefined;
    if (
      candidate.provider === 'pi' &&
      !(candidate.item.update?.taskType === 'pi_subagent' && sessionAgentKind === 'pi')
    ) {
      return undefined;
    }
    return { focusRunId, focusProvider: candidate.provider };
  }, [entries, failedEntries, panelReachable, sessionAgentKind, sessionId]);

  const handleOpenPanel = useCallback(() => {
    if (!sessionId || !panelFocusTarget) return;
    void settleUserSidebarOpen(openSubagentsTab(sessionId, panelFocusTarget));
  }, [panelFocusTarget, sessionId]);

  const visibleChips = entries.slice(0, MAX_VISIBLE_ROLE_CHIPS);
  const overflowCount = Math.max(0, entries.length - visibleChips.length);

  return (
    <div
      data-render-item-key={renderItemKey}
      data-subagent-batch="true"
      data-message-client-ids={messageClientIds || undefined}
      className="flex w-full flex-col gap-1.5"
    >
      <div
        className={cn(
          'w-full rounded-xl border border-[var(--border-default)] border-l-[3px] bg-[var(--surface-elevated)] px-3 py-2',
          counts.failed > 0
            ? 'border-l-[var(--error-fg)]'
            : 'border-l-[var(--status-success)]',
        )}
      >
        <div className="flex w-full items-start gap-2">
          <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]">
            <Bot size={14} aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="text-14 font-medium leading-[1.428571] tabular-nums text-[var(--text-primary)]">
                {t('chat.agentTask.batch.count', { count: entries.length })}
              </span>
              {counts.completed > 0 && (
                <span className="inline-flex items-center gap-1 text-12 font-medium leading-[1.333333] tabular-nums text-[var(--status-success)]">
                  <CheckCircle2 size={12} aria-hidden="true" />
                  {t('chat.agentTask.batch.completedCount', { count: counts.completed })}
                </span>
              )}
              {counts.failed > 0 && (
                <span className="inline-flex items-center gap-1 text-12 font-medium leading-[1.333333] tabular-nums text-[var(--error-fg)]">
                  <AlertCircle size={12} aria-hidden="true" />
                  {t('chat.agentTask.batch.failedCount', { count: counts.failed })}
                </span>
              )}
              {counts.stopped > 0 && (
                <span className="inline-flex items-center gap-1 text-12 leading-[1.333333] tabular-nums text-[var(--text-secondary)]">
                  <CircleStop size={12} aria-hidden="true" />
                  {t('chat.agentTask.batch.stoppedCount', { count: counts.stopped })}
                </span>
              )}
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-12 leading-[1.333333] tabular-nums text-[var(--text-tertiary)]">
              <span>{meta.providerText}</span>
              {meta.singleModel && (
                <span className="inline-flex items-center rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5">
                  {meta.singleModel}
                </span>
              )}
              {meta.tokensText && <span>{meta.tokensText}</span>}
              {meta.toolUsesText && <span>{meta.toolUsesText}</span>}
              {meta.duration && <span>{meta.duration}</span>}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={toggle}
              data-subagent-batch-toggle="true"
              aria-expanded={effectiveExpanded}
              className={cn(
                'inline-flex items-center gap-1 rounded-full border border-[var(--border-default)] bg-[var(--surface)] px-2 py-0.5 text-11 font-medium leading-[1.454545] text-[var(--text-secondary)]',
                'transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
              )}
            >
              <span>
                {t(effectiveExpanded ? 'chat.agentTask.batch.collapseAll' : 'chat.agentTask.batch.expandAll')}
              </span>
              <ChevronRight
                size={12}
                aria-hidden="true"
                className={cn(
                  'transition-transform duration-[var(--motion-fast,150ms)] motion-reduce:transition-none',
                  effectiveExpanded && 'rotate-90',
                )}
              />
            </button>
            {panelFocusTarget && (
              <button
                type="button"
                onClick={handleOpenPanel}
                data-subagent-batch-open-panel="true"
                className={cn(
                  'inline-flex items-center gap-1 rounded-full border border-[var(--border-default)] bg-[var(--surface)] px-2 py-0.5 text-11 font-medium leading-[1.454545] text-[var(--text-secondary)]',
                  'transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                )}
              >
                <PanelRight size={12} aria-hidden="true" />
                <span>{t('chat.agentTask.batch.openPanel')}</span>
              </button>
            )}
          </div>
        </div>

        {!effectiveExpanded && (
          <div
            data-subagent-batch-chips="true"
            className="mt-2 flex flex-wrap items-center gap-1.5 pl-7"
          >
            {visibleChips.map((entry) => (
              <span
                key={entry.item.key}
                className={cn(
                  'inline-flex max-w-[180px] items-center gap-1.5 rounded-full border px-2 py-0.5 text-11 leading-[1.454545]',
                  entry.status === 'failed'
                    ? 'border-[var(--error-border)] bg-[var(--error-bg)] text-[var(--error-fg)]'
                    : 'border-[var(--border-default)] bg-[var(--surface)] text-[var(--text-secondary)]',
                )}
                title={entry.title}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'h-1.5 w-1.5 shrink-0 rounded-full',
                    entry.status === 'failed'
                      ? 'bg-[var(--error-fg)]'
                      : entry.status === 'stopped'
                        ? 'bg-[var(--text-tertiary)]'
                        : 'bg-[var(--status-success)]',
                  )}
                />
                <span className="truncate">{entry.title}</span>
              </span>
            ))}
            {overflowCount > 0 && (
              <span className="inline-flex items-center rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-11 font-medium leading-[1.454545] tabular-nums text-[var(--text-secondary)]">
                +{overflowCount}
              </span>
            )}
          </div>
        )}

        <Collapse open={effectiveExpanded}>
          <div
            data-subagent-batch-expanded="true"
            className="mt-2 flex flex-col gap-1.5 pl-2"
          >
            {entries.map((entry) => {
              const highlighted = Boolean(
                highlightClientId && entry.item.toolCall?.clientId === highlightClientId,
              );
              return (
                <div
                  key={entry.item.key}
                  data-subagent-batch-highlighted={highlighted ? 'true' : undefined}
                  className={cn(
                    'rounded-xl',
                    CHAT_MESSAGE_LOCATE_TRANSITION_CLASS,
                    highlighted && CHAT_MESSAGE_LOCATE_HIGHLIGHT_CLASS,
                  )}
                >
                  <AgentTaskCard
                    toolCall={entry.item.toolCall}
                    update={entry.item.update}
                    result={entry.item.result}
                    persistedStatus={entry.item.persistedStatus}
                    durableStatus={entry.item.durableStatus}
                    sessionAgentKind={sessionAgentKind}
                    {...(sessionId ? { sessionId } : {})}
                    subagentModel={
                      entry.item.toolCall?.toolUseId
                        ? subagentModelByToolUseId?.get(entry.item.toolCall.toolUseId)
                        : undefined
                    }
                  />
                </div>
              );
            })}
          </div>
        </Collapse>
      </div>

      {!effectiveExpanded && failedEntries.length > 0 && (
        <div
          data-subagent-batch-failed-surfaced="true"
          className="flex flex-col gap-1.5"
        >
          {failedEntries.map((entry) => {
            const highlighted = Boolean(
              highlightClientId && entry.item.toolCall?.clientId === highlightClientId,
            );
            return (
              <div
                key={entry.item.key}
                data-subagent-batch-highlighted={highlighted ? 'true' : undefined}
                className={cn(
                  'rounded-xl',
                  CHAT_MESSAGE_LOCATE_TRANSITION_CLASS,
                  highlighted && CHAT_MESSAGE_LOCATE_HIGHLIGHT_CLASS,
                )}
              >
                <AgentTaskCard
                  toolCall={entry.item.toolCall}
                  update={entry.item.update}
                  result={entry.item.result}
                  persistedStatus={entry.item.persistedStatus}
                  durableStatus={entry.item.durableStatus}
                  sessionAgentKind={sessionAgentKind}
                  {...(sessionId ? { sessionId } : {})}
                  subagentModel={
                    entry.item.toolCall?.toolUseId
                      ? subagentModelByToolUseId?.get(entry.item.toolCall.toolUseId)
                      : undefined
                  }
                />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});
