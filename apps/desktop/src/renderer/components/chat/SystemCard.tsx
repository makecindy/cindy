import { formatTurnModelChange } from '@cindy/maker-shared/model-route';
import { formatCompactionDuration, formatSessionDuration, formatShellDuration } from '@/lib/sessionDurationFormat';
import { formatCompactTokens } from '@/lib/usageFormat';
import { IMPORT_SOURCE_NAMES, ImportSourceMark } from '@/components/icons/ImportSourceMark';
import { isImportSourceId } from '../../../shared/sessionImport';
import { InputHandoffRecordRow, readInputHandoffRecordData } from '@/features/input-handoff/InputHandoffRecordRow';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { BotSessionTaskResultCard } from '@/features/bots/BotSessionTaskResultCard';
/**
 * SystemCard
 * ---------------------------------------------------------------------------
 * F-CMD: Local-only system information cards for slash commands.
 * Renders /help, /cost, /context, /pwd, /status as styled info panels in the chat stream.
 */

import { BotAuthorizationCardView } from '@/features/bots/BotAuthorizationCard';
import { useState, type ReactNode } from 'react';
import type { PluginModelRouteNote } from '@/lib/ccAgent.types';
import {
  ArrowLeftRight,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Info,
  Layers,
  MonitorUp,
  Plug,
  RefreshCw,
  Sparkles,
  Target,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { summarizeContextTextEstimate } from '@cindy/maker-shared/session-controls';
import { formatModelRecoveryAction, formatModelSourceSwitch } from '@cindy/maker-shared/agent-input-projection';
import { useNavigate } from 'react-router-dom';

import {
  hasInterruptionContext,
  readAutoResumeInfo,
  type AutoResumeCardInfo,
} from '@/lib/autoResumePresentation';
import { cn } from '@/lib/utils';
import { Collapse } from '@/components/ui/collapse';
import { Spinner } from '@/components/ui/spinner';
import { LearnStatusCard } from '@/features/learn/LearnStatusCard';
import {
  isStaleReviewFailureCode,
  readReviewFailureCode,
  reviewFailureCodeFromLegacyError,
  type ReviewFailureCode,
} from '../../../shared/reviewRun';
import {
  BotSessionTaskCard,
  BotSessionTaskMessageTrace,
} from '@/features/bots/BotCollaborationCard';
import { BotDirectMessageCard } from '@/features/bots/BotDirectMessageCard';
import { VoiceCallCard, VoiceCallTaskEntry } from '@/features/bots/voice/VoiceCallTranscript';
import { readVoiceCallRecord } from '@/../shared/voiceConversation';
import {
  ACTIVITY_ROW_CHEVRON_SLOT_CLASS,
  ACTIVITY_ROW_COLOR_TRANSITION_CLASS,
  ACTIVITY_ROW_HOVER_SURFACE_CLASS,
  ACTIVITY_ROW_RADIUS_CLASS,
} from './activityRowChrome';
import { MarkdownRenderer } from './MarkdownRenderer';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '@/../shared/pluginEngines';
import { builtInSkillDescriptionKey } from '@/features/skillhub/lib/builtInSkillPresentation';
import { getSessionDeviceId } from '@/features/device-link/remoteProjectsStore';

interface SystemCardProps {
  cardType:
    | 'plugin-model-route'
    | 'voice-call'
    | 'voice-call-task'
    | 'mcp-app'
    | 'input-handoff'
    | 'cindy-make-doctor'
    | 'cindy-make'
    | 'help'
    | 'cost'
    | 'context'
    | 'pwd'
    | 'status'
    | 'compact'
    | 'cmd'
    | 'goal-complete'
    | 'goal-resumed'
    | 'cindy-make-complete'
    | 'learn'
    | 'review'
    | 'auto-resume'
    | 'auto-resume-pending'
    | 'agent-switch'
    | 'bot-session-task-message'
    | 'bot-session-task'
    | 'bot-session-task-result'
    | 'bot-direct-message'
    | 'bot-authorization'
    | 'context-rebuild'
    | 'session-import'
    | 'task-move';
  data?: Record<string, unknown>;
  /**
   * 这条自愈记录此刻是否真的在飞（会话有在跑的 turn，且它就是那个 turn 的发起者）。
   * 由 MessageStream 注入，判据见那里的注释。只影响 `auto-resume` 卡。
   */
  autoResumeInFlight?: boolean;
  /** 卡片所在消息流的 sessionId(MessageStream 注入)。learn 卡按它路由 / 判定
   *  归属会话 —— 嵌入式视图(Orca split pane)里 URL 参数是 lead 而非本 pane,
   *  不能用 useParams(Codex review #548)。 */
  sessionId?: string;
  workingDir?: string;
  /** 历史语音通话卡的对方说话人无障碍标签：普通任务为 Cindy，伙伴会话默认回退「伙伴」。 */
  voiceCallAssistantLabel?: string;
}

const cardClass = cn(
  'w-full rounded-xl border',
  'border-[var(--msg-user-border)]',
  'bg-[var(--msg-user-bg)]',
  'px-5 py-4',
  'text-14 leading-[1.6]',
  'text-[var(--msg-user-text)]',
  'select-text',
);

const titleClass = 'text-15 font-medium mb-2';
const labelClass = 'text-[var(--msg-tool-text)]';
const valueClass = 'font-medium';
const rowClass = 'flex items-baseline justify-between gap-3 py-0.5';
const descClass = cn(labelClass, 'text-right flex-1');
const codeClass = cn(
  'inline shrink-0 px-1 py-px rounded-[4px] font-mono text-13',
  'bg-[var(--status-bar-accent)]/15',
  'text-[var(--status-bar-accent)]',
);

function HelpCard({ data }: { data?: Record<string, unknown> }) {
  const { t } = useTranslation();
  const commands =
    (data?.commands as Array<{
      name: string;
      description?: string;
      source: string;
      builtIn?: boolean;
    }>) ?? [];
  const desktopCmds = commands.filter((c) => c.source === 'desktop');
  const agentBuiltinCmds = commands.filter((c) => c.source === 'agent-builtin');
  const projectCmds = commands.filter((c) => c.source === 'user' || c.source === 'skill');

  const renderCommandRows = (
    items: Array<{
      name: string;
      description?: string;
      source: string;
      builtIn?: boolean;
    }>,
  ) => (
    <div className="flex flex-col gap-0.5">
      {items.map((c) => {
        const descriptionKey = builtInSkillDescriptionKey(c);
        return (
          <div key={c.name} className={rowClass}>
            <span className={codeClass}>/{c.name}</span>
            <span className={descClass}>
              {descriptionKey ? t(descriptionKey) : c.description ?? ''}
            </span>
          </div>
        );
      })}
    </div>
  );

  return (
    <div className={cardClass}>
      <div className={titleClass}>{t('chat.systemCard.help.title')}</div>
      {desktopCmds.length > 0 && renderCommandRows(desktopCmds)}
      {agentBuiltinCmds.length > 0 && (
        <>
          <div className={cn(titleClass, desktopCmds.length > 0 && 'mt-3')}>
            {t('chat.systemCard.help.builtInCommands')}
          </div>
          {renderCommandRows(agentBuiltinCmds)}
        </>
      )}
      {projectCmds.length > 0 && (
        <>
          <div
            className={cn(
              titleClass,
              (desktopCmds.length > 0 || agentBuiltinCmds.length > 0) && 'mt-3',
            )}
          >
            {t('chat.systemCard.help.projectCommands')}
          </div>
          {renderCommandRows(projectCmds)}
        </>
      )}
      {commands.length === 0 && <div className={labelClass}>{t('chat.systemCard.help.empty')}</div>}
    </div>
  );
}

function CostCard({ data }: { data?: Record<string, unknown> }) {
  const { t } = useTranslation();
  const tokenUsage = (data?.tokenUsage as number) ?? 0;
  const tokenText = tokenUsage >= 1000 ? `${(tokenUsage / 1000).toFixed(1)}k` : String(tokenUsage);

  return (
    <div className={cardClass}>
      <div className={titleClass}>{t('chat.systemCard.cost.title')}</div>
      <div className="flex flex-col gap-0.5">
        <div className={rowClass}>
          <span className={labelClass}>{t('chat.systemCard.cost.tokensUsed')}</span>
          <span className={valueClass}>{tokenText}</span>
        </div>
      </div>
    </div>
  );
}

function ContextCard({ data }: { data?: Record<string, unknown> }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [expandedDetails, setExpandedDetails] = useState<Record<string, boolean>>({});
  // null = session not live / unsupported; undefined = still loading
  const rawUsage = data?.usage;
  const usage =
    rawUsage === undefined || rawUsage === null || isContextUsageData(rawUsage) ? rawUsage : null;
  const error = typeof data?.error === 'string' ? data.error : '';

  if (usage === undefined) {
    return (
      <div className={cardClass}>
        <div className={titleClass}>{t('chat.systemCard.context.title')}</div>
        <span className={labelClass}>{t('chat.systemCard.context.loading')}</span>
      </div>
    );
  }

  if (usage === null) {
    return (
      <div className={cardClass}>
        <div className={titleClass}>{t('chat.systemCard.context.title')}</div>
        <span className={labelClass}>{error || t('chat.systemCard.context.noLiveSession')}</span>
      </div>
    );
  }

  const categories = Array.isArray(usage.categories) ? usage.categories : [];
  const estimateRows = summarizeContextTextEstimate(usage.textEstimate, {
    translate: (key, fallback, params) => t(key.replace('session.presentation.controls.context.', 'chat.systemCard.context.'), { defaultValue: fallback, ...params }),
  });
  const mcpTools = Array.isArray(usage.mcpTools) ? usage.mcpTools : [];
  const memoryFiles = Array.isArray(usage.memoryFiles) ? usage.memoryFiles : [];
  const agents = Array.isArray(usage.agents) ? usage.agents : [];
  const skillFrontmatter = Array.isArray(usage.skills?.skillFrontmatter)
    ? usage.skills.skillFrontmatter
    : [];

  const totalTokens = Math.max(0, finiteNumber(usage.totalTokens));
  const rawMaxTokens = Math.max(
    finiteNumber(usage.rawMaxTokens) || finiteNumber(usage.maxTokens),
    0,
  );
  const pct =
    rawMaxTokens > 0
      ? Math.min(
          100,
          Math.max(0, finiteNumber(usage.percentage) || (totalTokens / rawMaxTokens) * 100),
        )
      : 0;
  const visibleCategories = categories.filter((cat) => finiteNumber(cat.tokens) > 0);
  const hasDetails =
    mcpTools.length > 0 ||
    memoryFiles.length > 0 ||
    agents.length > 0 ||
    !!usage.skills ||
    !!usage.slashCommands ||
    !!usage.messageBreakdown ||
    !!usage.apiUsage;
  const toggleDetail = (key: ContextDetailKey) => {
    setExpandedDetails((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const detailRows: ContextDetailRow[] = [
    {
      key: 'mcpTools',
      label: t('chat.systemCard.context.mcpTools'),
      tokens: sumTokens(mcpTools),
      count: String(mcpTools.length),
      content: (
        <ContextDetailSection
          rows={mcpTools.map((tool) => [
            `${tool.serverName}/${tool.name}${tool.isLoaded === false ? ` ${t('chat.systemCard.context.deferred')}` : ''}`,
            tool.tokens,
          ])}
          showZeroRows
        />
      ),
    },
    {
      key: 'memoryFiles',
      label: t('chat.systemCard.context.memoryFiles'),
      tokens: sumTokens(memoryFiles),
      count: String(memoryFiles.length),
      content: (
        <ContextDetailSection
          rows={memoryFiles.map((file) => [
            `${lastPathPart(file.path)} · ${file.type}`,
            file.tokens,
          ])}
          showZeroRows
        />
      ),
    },
    {
      key: 'customAgents',
      label: t('chat.systemCard.context.customAgents'),
      tokens: sumTokens(agents),
      count: String(agents.length),
      content: (
        <ContextDetailSection
          rows={agents.map((agent) => [`${agent.agentType} · ${agent.source}`, agent.tokens])}
          showZeroRows
        />
      ),
    },
  ];
  if (usage.skills) {
    detailRows.push({
      key: 'skills',
      label: t('chat.systemCard.context.skills'),
      tokens: finiteNumber(usage.skills.tokens),
      count: `${finiteNumber(usage.skills.includedSkills)} / ${finiteNumber(usage.skills.totalSkills)}`,
      content: (
        <ContextDetailSection
          rows={[
            [
              t('chat.systemCard.context.includedCount', {
                included: usage.skills.includedSkills,
                total: usage.skills.totalSkills,
              }),
              usage.skills.tokens,
            ],
            ...skillFrontmatter.map(
              (skill) => [`${skill.name} · ${skill.source}`, skill.tokens] as [string, number],
            ),
          ]}
          showZeroRows
        />
      ),
    });
  }
  if (usage.slashCommands) {
    detailRows.push({
      key: 'slashCommands',
      label: t('chat.systemCard.context.slashCommands'),
      tokens: finiteNumber(usage.slashCommands.tokens),
      count: `${finiteNumber(usage.slashCommands.includedCommands)} / ${finiteNumber(usage.slashCommands.totalCommands)}`,
      content: (
        <ContextDetailSection
          rows={[
            [
              t('chat.systemCard.context.includedCount', {
                included: usage.slashCommands.includedCommands,
                total: usage.slashCommands.totalCommands,
              }),
              usage.slashCommands.tokens,
            ],
          ]}
        />
      ),
    });
  }
  const visibleDetailRows = detailRows.filter(
    (row) => finiteNumber(row.tokens) > 0 || row.count !== '0',
  );

  return (
    <div
      className={cn(
        'w-full rounded-xl border border-[var(--msg-user-border)] bg-[var(--msg-user-bg)]',
        'px-3 py-3 text-13 leading-none text-[var(--msg-user-text)] select-text',
      )}
    >
      <button
        data-chat-copy-content
        type="button"
        className="flex w-full items-center gap-2 text-left"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        aria-label={
          expanded ? t('chat.systemCard.context.collapse') : t('chat.systemCard.context.expand')
        }
      >
        <Layers size={14} strokeWidth={1.8} className="shrink-0 text-[var(--msg-user-text)]" />
        <span className="min-w-0 flex-1 truncate text-15 font-medium">
          {t('chat.systemCard.context.title')}
        </span>
        <span className="shrink-0 text-12 font-medium tabular-nums text-[var(--msg-tool-text)]">
          {t('chat.systemCard.context.tokensSummary', {
            used: fmtContextTokens(totalTokens),
            total: fmtContextTokens(rawMaxTokens),
            pct: Math.round(pct),
          })}
        </span>
        <ChevronRight
          size={13}
          strokeWidth={1.8}
          className={cn(
            'shrink-0 text-[var(--msg-tool-text)] transition-transform',
            expanded && 'rotate-90',
          )}
        />
      </button>

      <div
        className="mt-2 flex h-[7px] w-full overflow-hidden rounded-full bg-[var(--msg-tool-card-bg)]"
        aria-label={t('chat.systemCard.context.barAria')}
      >
        {visibleCategories.length === 0 && totalTokens > 0 && (
          <div className="h-full bg-[var(--msg-tool-text)]" style={{ width: `${pct}%` }} />
        )}
        {visibleCategories
          .filter((cat) => !cat.isDeferred)
          .map((cat) => (
            <div
              key={cat.name}
              className="h-full shrink-0"
              style={{
                width: `${rawMaxTokens > 0 ? Math.max((cat.tokens / rawMaxTokens) * 100, cat.tokens > 0 ? 0.6 : 0) : 0}%`,
                backgroundColor: contextColor(cat),
                opacity: cat.name === 'Free space' ? 0.24 : 1,
              }}
            />
          ))}
      </div>

      <Collapse open={expanded}>
        <div className="mt-2">
          {usage.model && (
            <div className="mb-2 truncate text-12 leading-[1.3] text-[var(--msg-tool-text)]">
              {t('chat.systemCard.context.model', { model: usage.model })}
            </div>
          )}

          <div className="flex flex-col gap-1">
            {visibleCategories.map((cat) => (
              <div
                key={cat.name}
                className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-3"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <span
                    className="h-2 w-2 shrink-0 rounded-[2px]"
                    style={{
                      backgroundColor: contextColor(cat),
                      opacity: cat.name === 'Free space' ? 0.28 : 1,
                    }}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 truncate text-12 leading-none text-[var(--msg-user-text)]">
                    {localizeContextCategory(t, cat.name)}
                    {cat.isDeferred && (
                      <span className="ml-1 text-12 text-[var(--msg-tool-text)]">
                        {t('chat.systemCard.context.deferred')}
                      </span>
                    )}
                  </span>
                </div>
                <span className="shrink-0 text-12 tabular-nums text-[var(--msg-tool-text)]">
                  {fmtContextTokens(cat.tokens)}
                </span>
                <span className="w-[42px] shrink-0 text-right text-12 tabular-nums text-[var(--msg-user-text)]">
                  {fmtPercent(finiteNumber(cat.tokens), rawMaxTokens)}
                </span>
              </div>
            ))}
          </div>

          {hasDetails && (
            <div className="mt-2 flex flex-col gap-1.5">
              {visibleDetailRows.map((row) => {
                const isDetailExpanded = !!expandedDetails[row.key];
                return (
                  <div key={row.key}>
                    <button
                      type="button"
                      className={cn(
                        'grid w-full grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-3',
                        'text-left text-12 text-[var(--msg-tool-text)] select-none',
                      )}
                      onClick={() => toggleDetail(row.key)}
                      aria-expanded={isDetailExpanded}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <ChevronRight
                          size={11}
                          strokeWidth={1.8}
                          className={cn(
                            'shrink-0 transition-transform',
                            isDetailExpanded && 'rotate-90',
                          )}
                        />
                        <span className="min-w-0 truncate">{row.label}</span>
                      </span>
                      <span className="shrink-0 tabular-nums">{fmtContextTokens(row.tokens)}</span>
                      <span className="w-[42px] shrink-0 text-right tabular-nums">{row.count}</span>
                    </button>
                    {isDetailExpanded && <div className="mt-1 pl-4">{row.content}</div>}
                  </div>
                );
              })}
            </div>
          )}

          {estimateRows.length > 0 && (
            <div className="mt-3 space-y-1.5 border-t border-[var(--msg-tool-card-border)] pt-3">
              {estimateRows.map((row, index) => (
                index === 0 ? (
                  <div key={row.label} className="space-y-1">
                    <div className={labelClass}>{row.label}</div>
                    <p className="text-12 text-[var(--msg-tool-text)]">{row.value}</p>
                  </div>
                ) : (
                  <div key={row.label} className="flex items-start justify-between gap-3 text-12 text-[var(--msg-tool-text)]">
                    <span className="min-w-0 break-words">{row.label}</span>
                    <span className="shrink-0 tabular-nums">{row.value}</span>
                  </div>
                )
              ))}
            </div>
          )}

          {(usage.messageBreakdown || usage.apiUsage) && (
            <div className="mt-3 space-y-3 border-t border-[var(--msg-tool-card-border)] pt-3">
              {usage.messageBreakdown && (
                <ContextDetailSection
                  title={t('chat.systemCard.context.messageBreakdown')}
                  rows={[
                    [
                      t('chat.systemCard.context.userMessages'),
                      usage.messageBreakdown.userMessageTokens,
                    ],
                    [
                      t('chat.systemCard.context.assistantMessages'),
                      usage.messageBreakdown.assistantMessageTokens,
                    ],
                    [t('chat.systemCard.context.toolCalls'), usage.messageBreakdown.toolCallTokens],
                    [
                      t('chat.systemCard.context.toolResults'),
                      usage.messageBreakdown.toolResultTokens,
                    ],
                    [
                      t('chat.systemCard.context.attachments'),
                      usage.messageBreakdown.attachmentTokens,
                    ],
                  ]}
                />
              )}
              {usage.apiUsage && (
                <ContextDetailSection
                  title={t('chat.systemCard.context.apiUsage')}
                  rows={[
                    [t('chat.systemCard.context.inputTokens'), usage.apiUsage.input_tokens],
                    [
                      t('chat.systemCard.context.cacheCreate'),
                      usage.apiUsage.cache_creation_input_tokens,
                    ],
                    [
                      t('chat.systemCard.context.cacheRead'),
                      usage.apiUsage.cache_read_input_tokens,
                    ],
                    [t('chat.systemCard.context.outputTokens'), usage.apiUsage.output_tokens],
                  ]}
                />
              )}
            </div>
          )}
        </div>
      </Collapse>
    </div>
  );
}

type ContextDetailKey = 'mcpTools' | 'memoryFiles' | 'customAgents' | 'skills' | 'slashCommands';

interface ContextDetailRow {
  key: ContextDetailKey;
  label: string;
  tokens: number;
  count: string;
  content: ReactNode;
}

interface ContextUsageData {
  textEstimate?: unknown;
  categories: Array<{ name: string; tokens: number; color: string; isDeferred?: boolean }>;
  totalTokens: number;
  maxTokens: number;
  rawMaxTokens: number;
  percentage: number;
  gridRows: Array<
    Array<{
      color: string;
      isFilled: boolean;
      categoryName: string;
      tokens: number;
      percentage: number;
      squareFullness: number;
    }>
  >;
  model: string;
  memoryFiles: Array<{ path: string; type: string; tokens: number }>;
  mcpTools: Array<{ name: string; serverName: string; tokens: number; isLoaded?: boolean }>;
  agents: Array<{ agentType: string; source: string; tokens: number }>;
  slashCommands?: { totalCommands: number; includedCommands: number; tokens: number };
  skills?: {
    totalSkills: number;
    includedSkills: number;
    tokens: number;
    skillFrontmatter: Array<{ name: string; source: string; tokens: number }>;
  };
  messageBreakdown?: {
    toolCallTokens: number;
    toolResultTokens: number;
    attachmentTokens: number;
    assistantMessageTokens: number;
    userMessageTokens: number;
  };
  apiUsage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens: number;
    cache_read_input_tokens: number;
  } | null;
}

function ContextDetailSection({
  title,
  rows,
  showZeroRows = false,
}: {
  title?: string;
  rows: Array<[string, number]>;
  showZeroRows?: boolean;
}) {
  const visibleRows = rows.filter(([, tokens]) => showZeroRows || finiteNumber(tokens) > 0);

  return (
    <div>
      {title && <div className="mb-1 text-12 font-medium text-[var(--msg-user-text)]">{title}</div>}
      <div className="flex flex-col gap-0.5">
        {visibleRows.map(([label, tokens]) => (
          <div key={label} className="flex items-baseline justify-between gap-3 text-12">
            <span className="min-w-0 flex-1 truncate text-[var(--msg-tool-text)]">{label}</span>
            <span className="shrink-0 font-medium tabular-nums text-[var(--msg-tool-text)]">
              {fmtContextTokens(tokens)}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function contextColor(category: { name: string; color?: string }): string {
  const categoryName = category.name;
  if (categoryName === 'Free space') return 'var(--msg-tool-card-border)';
  if (isCssColor(category.color)) return category.color;
  if (categoryName.includes('buffer') || categoryName.includes('deferred'))
    return 'var(--text-tertiary)';
  if (categoryName.includes('System prompt')) return 'var(--msg-user-text)';
  if (categoryName.includes('tools')) return 'var(--msg-tool-text)';
  if (categoryName.includes('Messages')) return 'var(--msg-tool-card-chevron)';
  if (categoryName.includes('Memory')) return 'var(--text-secondary)';
  return 'var(--msg-tool-text)';
}

function isCssColor(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return /^(#[0-9a-fA-F]{3,8}|rgb\(|rgba\(|hsl\(|hsla\(|var\(--)/.test(value.trim());
}

function localizeContextCategory(t: ReturnType<typeof useTranslation>['t'], name: string): string {
  const keyByName: Record<string, string> = {
    'System prompt': 'systemPrompt',
    'System tools': 'systemTools',
    '[ANT-ONLY] System tools': 'systemTools',
    'MCP tools': 'mcpTools',
    'MCP tools (deferred)': 'mcpToolsDeferred',
    'System tools (deferred)': 'systemToolsDeferred',
    'Custom agents': 'customAgents',
    'Memory files': 'memoryFiles',
    Skills: 'skills',
    Messages: 'messages',
    'Autocompact buffer': 'autocompactBuffer',
    'Compact buffer': 'compactBuffer',
    'Free space': 'freeSpace',
  };
  const key = keyByName[name];
  return key ? t(`chat.systemCard.context.categories.${key}`) : name;
}

function lastPathPart(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function finiteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function sumTokens(items: Array<{ tokens: number }>): number {
  return items.reduce((sum, item) => sum + finiteNumber(item.tokens), 0);
}

function isContextUsageData(value: unknown): value is ContextUsageData {
  if (!value || typeof value !== 'object') return false;
  const usage = value as Partial<ContextUsageData>;
  return (
    Array.isArray(usage.categories) &&
    typeof usage.totalTokens === 'number' &&
    typeof usage.maxTokens === 'number' &&
    typeof usage.rawMaxTokens === 'number' &&
    typeof usage.percentage === 'number' &&
    typeof usage.model === 'string'
  );
}

function fmtPercent(tokens: number, total: number): string {
  if (total <= 0) return '0.0%';
  return `${((tokens / total) * 100).toFixed(1)}%`;
}

function fmtContextTokens(n: number): string {
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (n >= 1_000) {
    const k = n / 1_000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}K`;
  }
  return String(Math.max(0, Math.round(n)));
}

function PwdCard({ data }: { data?: Record<string, unknown> }) {
  const { t } = useTranslation();
  const workingDir = (data?.workingDir as string) ?? t('chat.systemCard.pwd.notSet');

  return (
    <div className={cardClass}>
      <div className={titleClass}>{t('chat.systemCard.pwd.title')}</div>
      <span className={cn(codeClass, 'text-14')}>{workingDir}</span>
    </div>
  );
}

function StatusCard({ data }: { data?: Record<string, unknown> }) {
  const { t } = useTranslation();
  const model = (data?.model as string) ?? '';
  const effort = (data?.effort as string) ?? '';
  const permissionMode = (data?.permissionMode as string) ?? '';
  const workingDir = (data?.workingDir as string) ?? t('chat.systemCard.pwd.notSet');
  const isRunning = (data?.isRunning as boolean) ?? false;

  return (
    <div className={cardClass}>
      <div className={titleClass}>{t('chat.systemCard.status.title')}</div>
      <div className="flex flex-col gap-0.5">
        <div className={rowClass}>
          <span className={labelClass}>{t('chat.systemCard.status.agent')}</span>
          <span className={valueClass}>
            {isRunning ? t('chat.systemCard.status.running') : t('chat.systemCard.status.idle')}
          </span>
        </div>
        <div className={rowClass}>
          <span className={labelClass}>{t('chat.systemCard.status.model')}</span>
          <span className={valueClass}>{model}</span>
        </div>
        <div className={rowClass}>
          <span className={labelClass}>{t('chat.systemCard.status.effort')}</span>
          <span className={valueClass}>{effort}</span>
        </div>
        <div className={rowClass}>
          <span className={labelClass}>{t('chat.systemCard.status.permissionMode')}</span>
          <span className={valueClass}>{permissionMode}</span>
        </div>
        <div className={rowClass}>
          <span className={labelClass}>{t('chat.systemCard.pwd.title')}</span>
          <span className={valueClass}>{workingDir}</span>
        </div>
      </div>
    </div>
  );
}

/**
 * F-COMPACT-1 — horizontal divider rendered when SDK auto-compacts the
 * conversation. Visually distinct from the other "info panel" cards because
 * this isn't info to read — it's a transition marker telling the user
 * "old context was summarized; everything below this line is the new context."
 */
function CompactBoundaryCard({ data }: { data?: Record<string, unknown> }) {
  const { t } = useTranslation();
  const trigger = (data?.trigger as 'manual' | 'auto') ?? 'auto';
  const tokenCount = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
  const preTokens = tokenCount(data?.preTokens);
  const postTokens = tokenCount(data?.postTokens);
  const durationMs = typeof data?.durationMs === 'number' ? data.durationMs : 0;

  // Build a single line of stats — only show pieces that have real data. The
  // context before and after appear together only when both are known and it
  // shrank: Codex reports zeros, and an engine that compacted on its own may
  // know only the size before (a missing size after is not "everything saved").
  const stats: string[] = [];
  if (preTokens !== undefined && postTokens !== undefined && preTokens > postTokens) {
    stats.push(t('chat.systemCard.compact.tokensBeforeAfter', {
      before: formatCompactTokens(preTokens),
      after: formatCompactTokens(postTokens),
    }));
  }
  if (durationMs > 0) {
    stats.push(formatCompactionDuration(durationMs, t));
  }
  const triggerLabel =
    trigger === 'manual' ? t('chat.systemCard.compact.manual') : t('chat.systemCard.compact.auto');

  return (
    <div
      className="flex w-full items-center gap-3 py-2 select-none"
      role="separator"
      aria-label={t('chat.systemCard.compact.aria')}
    >
      <div className="h-px flex-1 bg-[var(--msg-tool-card-border)]" />
      <div className="flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--msg-tool-card-border)] bg-background/50 px-2.5 py-1 text-11 text-muted-foreground tabular-nums">
        <Layers size={12} className="shrink-0" />
        <span>{triggerLabel}</span>
        {stats.length > 0 && (
          <>
            <span className="opacity-50">·</span>
            <span>{stats.join(' · ')}</span>
          </>
        )}
      </div>
      <div className="h-px flex-1 bg-[var(--msg-tool-card-border)]" />
    </div>
  );
}

/**
 * /goal 达成分隔记录 —— 复用 CompactBoundaryCard 的"分隔条 + 居中 chip"语言:
 * 它不是要读的信息面板,而是会话里的一条达成标记("目标已达成 · N 轮 · 耗时 X")。
 * 由 mapServerMessages 从持久化的 agentMeta.goalCompletion 派生(重开会话仍在)。
 */
function GoalCompleteCard({ data }: { data?: Record<string, unknown> }) {
  const { t } = useTranslation();
  const turnsUsed = typeof data?.turnsUsed === 'number' ? data.turnsUsed : 0;
  const elapsedMs = typeof data?.elapsedMs === 'number' ? data.elapsedMs : 0;
  const reason = typeof data?.reason === 'string' ? data.reason : '';
  const label = t('goal.complete.record', {
    turns: turnsUsed,
    duration: formatSessionDuration(elapsedMs, t, { minimumSeconds: 0 }),
  });

  return (
    <div
      className="flex w-full items-center gap-3 py-2 select-none"
      role="separator"
      aria-label={label}
      title={reason || undefined}
    >
      <div className="h-px flex-1 bg-[var(--msg-tool-card-border)]" />
      <div className="flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--msg-tool-card-border)] bg-background/50 px-2.5 py-1 text-11 text-muted-foreground tabular-nums">
        <Target size={12} className="shrink-0" />
        <span>{label}</span>
      </div>
      <div className="h-px flex-1 bg-[var(--msg-tool-card-border)]" />
    </div>
  );
}

/**
 * 新任务「让插件选」的结果：第一条消息下方一行，左对齐、次级小字(设计稿 2026-10-31 r1)。
 * routed 说插件为这个任务选了什么；kept 说明插件没给可用结果、沿用了原来的模型。
 */
function PluginModelRouteCard({ data }: { data?: Partial<PluginModelRouteNote> }) {
  const { t } = useTranslation();
  if (!data?.pluginName || !data.modelName) return null;
  const model = data.effort
    ? `${data.modelName} · ${t(`effortLevels.${data.effort}`, { defaultValue: data.effort })}`
    : data.modelName;
  const strong = (text: string) => <span className="font-medium text-[var(--text-secondary)]">{text}</span>;
  return (
    <div className="flex items-start gap-2 py-0.5 text-12 leading-[1.5] text-[var(--text-tertiary)]">
      {data.outcome !== 'routed' ? <Info size={13} className="mt-[3px] shrink-0" aria-hidden />
        : data.source === 'model-group' ? <Sparkles size={13} className="mt-[3px] shrink-0" aria-hidden />
        : <Plug size={13} className="mt-[3px] shrink-0" aria-hidden />}
      <span className="min-w-0">
        {data.outcome === 'routed' ? (
          <>
            {strong(data.pluginName)} {t('chat.pluginModelRoute.routed')} {strong(model)}
            {data.reason ? ` · ${data.reason}` : ''}
          </>
        ) : (
          <>
            {t(`chat.pluginModelRoute.kept.${data.why ?? 'no-opinion'}`, { plugin: data.pluginName })} {strong(model)}
          </>
        )}
      </span>
    </div>
  );
}

/**
 * /goal 提示分隔条(目前:usageLimited 到点自动续跑的"用量已恢复,继续目标")。
 * 同 GoalCompleteCard 复用 CompactBoundaryCard 的分隔条语言。
 */
function GoalResumedCard({ data }: { data?: { kind?: string } }) {
  const { t } = useTranslation();
  // 两种续跑原因共用同一张分隔条,但说法必须分开:
  //   - 账号限流续跑:重置时刻来自账号额度信息, 说「用量已恢复」有依据;
  //   - 上游过载续跑:只是干等了 60s, **没有**任何容量探测。因此文案只能说
  //     「正在重试目标」—— 说「模型服务已恢复」在持续故障期会在每次重试前插一条
  //     假恢复通知, 紧接着又是一次容量失败(review #844 codex P1)。
  // 存档里的 kind 仍是 'capacity-resumed'(已落库的卡片按这个值渲染), 只有文案改。
  const label =
    data?.kind === 'capacity-resumed'
      ? t('goal.capacityRetryNotice')
      : data?.kind === 'network-resumed'
        ? t('goal.networkResumeNotice')
        : t('goal.usageResumeNotice');
  return (
    <div
      className="flex w-full items-center gap-3 py-2 select-none"
      role="separator"
      aria-label={label}
    >
      <div className="h-px flex-1 bg-[var(--msg-tool-card-border)]" />
      <div className="flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--msg-tool-card-border)] bg-background/50 px-2.5 py-1 text-11 text-muted-foreground tabular-nums">
        <Target size={12} className="shrink-0" />
        <span>{label}</span>
      </div>
      <div className="h-px flex-1 bg-[var(--msg-tool-card-border)]" />
    </div>
  );
}

/**
 * 把中断原文压成一行摘要，放进活动行的 param 位（对齐 AgentActionRow 的
 * 「动词 + 命令 / 文件名」结构）。
 *
 * 为什么必须有这一位：只写「已重新连接」是句没有信息量的结论，而这条行存在的唯一理由
 * 就是解释「这里的回复为什么断成两段」。原因得直接看得见，不能只藏在展开区里。
 *
 * 处理：去掉 `API Error:` 这类前缀噪音、只取首句、压掉换行、限长；完整原文仍在展开区。
 */
function summarizeInterruption(detail?: string): string | undefined {
  if (!detail) return undefined;
  const compact = detail
    .replace(/^\s*API Error:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (compact.length === 0) return undefined;
  const firstSentence = compact.split(/(?<=[.。!?！？])\s/)[0] ?? compact;
  return firstSentence.length > 72 ? `${firstSentence.slice(0, 71)}…` : firstSentence;
}

/** 上游回复为空时，使用独立分隔条说明已自动继续。 */
function AutoResumeSeparator() {
  const { t } = useTranslation();
  const label = t('chat.systemCard.autoResumeSeparator.label');
  return (
    <div
      className="flex w-full items-center gap-3 py-2 select-none"
      role="separator"
      aria-label={label}
    >
      <div className="h-px flex-1 bg-[var(--msg-tool-card-border)]" />
      <div className="flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--msg-tool-card-border)] bg-background/50 px-2.5 py-1 text-11 text-muted-foreground tabular-nums">
        <RefreshCw size={12} className="shrink-0" />
        <span>{label}</span>
      </div>
      <div className="h-px flex-1 bg-[var(--msg-tool-card-border)]" />
    </div>
  );
}

/**
 * 中断自愈活动行（进行中 / 已完成共用）。
 *
 * **形态刻意对齐 AgentActionRow（工具活动行）**：inner-control 8px / `px-2 py-[3px]` / 16px 状态
 * 图标槽位 / 14px `--msg-tool-card-chevron` 文字 / param 位 / 尾部 18×18 槽始终占位 / hover 抬到
 * `--msg-code-inline-bg`。产品语义就是「这是 agent 干活流程里的一步，只不过这一步在
 * 重连」，而不是一条系统公告——所以它读起来必须像正常工作行，不是横幅、不是警告。
 *
 * 展开详情给三件事：为什么重连（完整原文）、本轮第几次 / 上限、本会话累计多少次。
 * 自愈成功时 error 行**不落库**，所以这里是中断原因唯一的用户可见出口。
 *
 * **只服务「中断重连」这一条路径**：silent-stop 那套（空回复后自动续跑）没有中断原因也
 * 没有重试次数，它继续用原来的 `AutoResumeSeparator`。判据见 `hasInterruptionContext`。
 */
function AutoResumeActionRow({
  state,
  info,
  inFlight,
}: {
  /**
   * `live` = 退避窗口里的 ephemeral 行（一定是"正在重连"）。
   * `recorded` = 落库的那条续跑记录，结果看 `info.outcome` 与 `inFlight`。
   */
  state: 'live' | 'recorded';
  info: AutoResumeCardInfo;
  /**
   * 落库记录**此刻是否真的在飞**：会话有在跑的 turn，且这条续跑指令就是那个 turn 的
   * 发起者（判据在 MessageStream）。为真且结果还没回填时，这一行按"正在重连"呈现。
   */
  inFlight?: boolean;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  // 用量上限重置或断网恢复后的自动继续不是重连：不展示「第几次重试 / 累计重连」。
  const usageLimitReset = info.usageLimitReset === true;
  const networkRecovery = info.networkRecovery === true;
  const hasProgress =
    !usageLimitReset && !networkRecovery && info.recoveryAction !== 'switch-source'
    && info.attempt !== undefined && info.maxAttempts !== undefined;
  const showSessionTotal = !usageLimitReset && !networkRecovery && !info.recoveryAction && info.sessionTotal !== undefined;
  // **转圈的判据是"此刻真的有 turn 在跑",不是"是不是 ephemeral 行"。**
  //
  // 一次中断的进行中状态跨两种载体:退避那 3–20 秒是 ephemeral 行(state='live'),续跑
  // 指令发出去之后交棒给落库的这一行 —— 那时任务确实在跑,只是还没吐出第一个可见字符。
  // 早先把"落库行"一律做成静态,导致转圈在交棒那一刻断掉,用户看到一个静止的「重新连接」
  // 却不知道是不是还在跑(实测截图)。
  //
  // 但也**不能**只看"结果未回填":app 在回填前退出的话 outcome 永远回不来,会话重开后
  // 一堆历史记录会集体转圈,那是假的。所以由 `inFlight` 把两者分开:
  //   - 未回填 + 正在飞 → 「重新连接中 N/5」+ 转圈(与退避那段文案连续,不跳变)
  //   - 未回填 + 没在飞 → 静态 ⟳ +「重新连接」(中性、无时态,不骗人)
  //   - 已回填          → ✓ / ✗ 定格,`inFlight` 不参与(终态优先)
  const live = state === 'live' || (inFlight === true && info.outcome === undefined);
  const outcome = live ? undefined : info.outcome;
  const routeRecovery = formatModelRecoveryAction(info, live, t);
  const label = info.groupSwitchPending
    ? t('chat.systemCard.autoResumePending.groupSwitch')
    : info.agentSwitch
    ? formatModelSourceSwitch(info.agentSwitch, t)
    : info.agentReconnect
    ? info.agentReconnect.computer
      ? t('chat.systemCard.autoResume.agentReconnect.named', { computer: info.agentReconnect.computer })
      : t('chat.systemCard.autoResume.agentReconnect.unnamed')
    : info.groupSwitch
    ? t('chat.systemCard.autoResume.groupSwitch')
    : info.geminiInputRetry
    ? t('chat.geminiRateLimit.retried')
    : usageLimitReset
    ? t('chat.systemCard.autoResume.labelUsageReset')
    : networkRecovery
    ? t('chat.systemCard.autoResume.labelNetworkRecovered')
    : routeRecovery !== null
    ? routeRecovery
    : live
    ? hasProgress
      ? t(
          info.providerRestarting
            ? 'chat.systemCard.autoResumePending.providerRestartingWithProgress'
            : info.reconnectStalled
            ? 'chat.systemCard.autoResumePending.continuingWithProgress'
            : 'chat.systemCard.autoResumePending.labelWithProgress',
          {
            attempt: info.attempt,
            total: info.maxAttempts,
          },
        )
      : t(
          info.providerRestarting
            ? 'chat.systemCard.autoResumePending.providerRestarting'
            : 'chat.systemCard.autoResumePending.label',
        )
    : outcome === 'succeeded'
      ? t('chat.systemCard.autoResume.label')
      : outcome === 'failed'
        ? t('chat.systemCard.autoResume.labelFailed')
        : t('chat.systemCard.autoResume.labelNeutral');
  // 供应商组正在换电脑时错误先不呈现：行内不带原始错误(它只用来认出终态 event 的回声)。
  const shownError = info.groupSwitchPending ? undefined : info.error;
  const summary = live && info.recoveryAction && !info.agentSwitch ? undefined : info.reconnectStalled && !info.groupSwitchPending
    ? t('logic.errors.codexReconnectStalled')
    : summarizeInterruption(shownError);
  const canExpand = Boolean(shownError) || hasProgress || showSessionTotal;
  return (
    <div className="flex flex-col">
      <button
        type="button"
        onClick={canExpand ? () => setExpanded((v) => !v) : undefined}
        aria-expanded={canExpand ? expanded : undefined}
        // 刻意**不设 aria-label**:设了会覆盖按钮的可见文本,读屏就只念得到「已重新连接」,
        // 听不到紧跟其后的中断原因摘要 —— 而那句摘要正是这行存在的理由(copilot review)。
        // 图标与 chevron 都是 aria-hidden,可见文本(动词 + 摘要)本身就是正确的无障碍名。
        disabled={!canExpand}
        className={cn(
          'flex w-full items-center gap-1.5',
          ACTIVITY_ROW_RADIUS_CLASS,
          'px-2 py-0.5',
          'text-left outline-none',
          canExpand
            ? cn(
                'group cursor-pointer select-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                ACTIVITY_ROW_COLOR_TRANSITION_CLASS,
                ACTIVITY_ROW_HOVER_SURFACE_CLASS,
              )
            : 'cursor-default select-none',
        )}
      >
        {/* 固定 16px 状态槽位:三态只在同槽位换图标,零布局位移(规则 7)。成功用 Check
            (与工具活动行 done 完全一致)、失败用 X;两者都走同一个灰 token —— 设计规范
            禁止在正文引入 chromatic 色,失败**不给红**,靠图形与文案区分。 */}
        <span
          aria-hidden="true"
          className="inline-flex h-[18px] w-4 items-center justify-center shrink-0 text-[var(--msg-tool-card-chevron)]"
        >
          {live ? (
            <Spinner size={13} />
          ) : outcome === 'succeeded' ? (
            <Check size={13} />
          ) : outcome === 'failed' ? (
            <X size={13} />
          ) : (
            <RefreshCw size={13} />
          )}
        </span>
        <span
          aria-live={live && routeRecovery ? 'polite' : undefined}
          className={cn('text-14 text-[var(--msg-tool-card-chevron)]', routeRecovery ? 'min-w-0 break-words' : 'shrink-0')}
        >{label}</span>
        {/* param 位:中断原因摘要。与动词同色同字号(工具行的命令同款处理),
            不加色 —— 设计规范禁止在正文里引入 chromatic 色。 */}
        {summary && (
          <span
            title={summary}
            className={cn('min-w-0 truncate text-14 text-[var(--msg-tool-card-chevron)]', routeRecovery && 'flex-1')}
          >
            {summary}
          </span>
        )}
        {(!routeRecovery || !summary) && <span className="flex-1" />}
        <span aria-hidden="true" className={ACTIVITY_ROW_CHEVRON_SLOT_CLASS}>
          {canExpand ? expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} /> : null}
        </span>
      </button>
      {canExpand && expanded && (
        <div
          className={cn(
            'mx-2 mt-1 mb-1 rounded-lg px-[10px] py-2',
            'bg-[var(--msg-user-bg)]',
            'border border-[var(--msg-user-border)]',
            'text-[var(--msg-tool-card-chevron)]',
            'select-text cursor-text',
          )}
        >
          {info.error && (
            <>
              <div className="text-12 text-[var(--text-secondary)]">
                {t('chat.systemCard.autoResume.detail.reason')}
              </div>
              <pre className="m-0 mt-0.5 whitespace-pre-wrap break-words font-mono text-[length:calc(var(--app-code-font-size)_-_1px)] leading-[calc(var(--app-code-font-size)_+_4px)]">
                {info.error}
              </pre>
            </>
          )}
          {(hasProgress || showSessionTotal) && (
            <div className={cn('flex flex-wrap gap-x-4 gap-y-0.5 text-12', info.error && 'mt-2')}>
              {hasProgress && (
                <span>
                  {t('chat.systemCard.autoResume.detail.attempt', {
                    attempt: info.attempt,
                    total: info.maxAttempts,
                  })}
                </span>
              )}
              {showSessionTotal && (
                <span>
                  {t('chat.systemCard.autoResume.detail.sessionTotal', {
                    count: info.sessionTotal,
                  })}
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 交接正文是否为英文格式。
 *
 * `content.handoff` 是持久化数据:英文化之前落库的行仍是中文正文,升级后展开老卡片
 * 看到的就是中文。标题里"原文为英文"那句只能对新格式说,否则会自相矛盾。判据取英文
 * 结束标记的公共尾巴——三种英文标记(handoff / rebuild / fork)都含它,旧中文标记不含。
 * main 侧对应常量见 maker-ipc/agentHandoff.ts 的 *_TERMINATOR。
 */
const ENGLISH_HANDOFF_TERMINATOR_TAIL = "; the user's new message follows ==";

function isEnglishSourceHandoff(handoff: string): boolean {
  // 锚在**尾部**而不是 includes:交接正文里嵌着用户与助手的历史原文,里面完全可能
  // 出现这段尾串(比如聊过这段代码),那样旧中文交接会被误判成英文。结束标记只可能
  // 在整段的最末尾。
  return handoff.trimEnd().endsWith(ENGLISH_HANDOFF_TERMINATOR_TAIL);
}

/**
 * session-agent-switch 边界分隔条:复用 CompactBoundaryCard 的"分隔线 + 居中
 * chip"语言标记"此处引擎从 X 切换到 Y"。chip 可点展开交接内容面板(发给新引擎
 * 的上下文摘要全文)——默认不打扰,想看时可核查我们替用户做了什么交接。
 * 全灰度(docs/design-rules/cindy-design-system.md §4),无 chromatic 色;展开面板复用 msg-tool 系 token。
 */
/**
 * 远程 Agent 换电脑的分隔条文案:只有边界行带 toAgentDeviceId 时才是换电脑。null = 任务所在电脑 ——
 * 在本机打开的任务就是「本机」;远程控制另一台电脑上的任务时那台不是本机,用切换时快照的名字。
 * 用户确认为了先用那台的配额换过去的(switchReason: 'quota-rebalance')在后面写明原因。
 */
function agentRelocationLabel(
  data: Record<string, unknown> | undefined,
  sessionId: string | undefined,
  t: ReturnType<typeof useTranslation>['t'],
): string | null {
  const place = agentRelocationPlace(data, sessionId, t);
  if (place === null || data?.switchReason !== 'quota-rebalance') return place;
  return `${place} · ${t('chat.systemCard.agentSwitch.quotaRebalance')}`;
}

function agentRelocationPlace(
  data: Record<string, unknown> | undefined,
  sessionId: string | undefined,
  t: ReturnType<typeof useTranslation>['t'],
): string | null {
  if (!data || !('toAgentDeviceId' in data)) return null;
  const name =
    typeof data.toAgentDeviceName === 'string' && data.toAgentDeviceName ? data.toAgentDeviceName : null;
  if (data.toAgentDeviceId === null && (!sessionId || !getSessionDeviceId(sessionId))) {
    return t('chat.systemCard.agentSwitch.relocatedHere');
  }
  if (name) return t('chat.systemCard.agentSwitch.relocatedTo', { device: name });
  return data.toAgentDeviceId === null
    ? t('chat.systemCard.agentSwitch.relocatedTaskComputer')
    : t('chat.systemCard.agentSwitch.relocatedElsewhere');
}

function handoffCoverageKey(data: Record<string, unknown> | undefined) {
  if (data?.handoffCoverage === 'complete') return 'chat.systemCard.handoffCoverage.complete';
  if (data?.handoffCoverage === 'condensed') return 'chat.systemCard.handoffCoverage.condensed';
  return null;
}

function AgentSwitchCard({ data, sessionId }: { data?: Record<string, unknown>; sessionId?: string }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  // 'acp' = 插件引擎(docs/plans/acp-plugin-bridge.md)：用切换时记下的引擎名，缺名称时用通用名称。
  const engineLabel = (kind: unknown, name: unknown): string =>
    kind === 'acp'
      ? (typeof name === 'string' && name ? name : t('newChat.pluginEngines.genericName'))
      : kind === 'codex' ? 'Codex' : kind === 'pi' ? 'Pi' : 'Claude Code';
  const fromLabel = engineLabel(data?.fromAgentKind, data?.fromEngineName);
  const toLabel = engineLabel(data?.toAgentKind, data?.toEngineName);
  const rawToModel = typeof data?.toModel === 'string' ? data.toModel : '';
  // 插件引擎的 'default' 是「让引擎自己选」，不把内部取值当模型名显示。
  const toModel = data?.toAgentKind === 'acp' && rawToModel === PLUGIN_ENGINE_DEFAULT_MODEL
    ? t('newChat.pluginEngines.defaultModel')
    : rawToModel;
  const coverageKey = handoffCoverageKey(data);
  const coverage = coverageKey ? t(coverageKey) : null;
  const handoff = typeof data?.handoff === 'string' ? data.handoff : '';
  const modelOnly = data?.modelOnly === true;
  const label = modelOnly ? formatTurnModelChange(data) :
    agentRelocationLabel(data, sessionId, t) ??
    t('chat.systemCard.agentSwitch.label', { from: fromLabel, to: toLabel });

  return (
    <div className="w-full select-none py-2" role="separator" aria-label={coverage ? `${label} · ${coverage}` : label}>
      <div className="flex w-full items-center gap-3">
        <div className="h-px flex-1 bg-[var(--msg-tool-card-border)]" />
        <button
          type="button"
          onClick={() => handoff && setExpanded((v) => !v)}
          className={cn(
            // min-w-0(而非 shrink-0):自定义供应商的模型 id 可以很长,胶囊必须
            // 能收缩、由内部模型名 truncate 让位,不许把整行顶出卡片宽度。
            'flex min-w-0 items-center gap-1.5 rounded-full border border-[var(--msg-tool-card-border)]',
            'bg-background/50 px-2.5 py-1 text-11 text-muted-foreground',
            handoff && 'cursor-pointer hover:bg-[var(--msg-tool-card-bg)]',
          )}
          aria-expanded={expanded}
          title={handoff ? t('chat.systemCard.agentSwitch.toggleHint') : undefined}
        >
          <ArrowLeftRight size={12} className="shrink-0" />
          <span className="min-w-0 truncate" title={label}>{label}</span>
          {toModel && !modelOnly && (
            <>
              <span className="opacity-50">·</span>
              <span title={toModel} className="min-w-0 truncate font-mono">
                {toModel}
              </span>
            </>
          )}
          {coverage && (
            <>
              <span className="opacity-50">·</span>
              <span className="min-w-0 break-words">{coverage}</span>
            </>
          )}
          {!coverage && (Boolean(data?.resumed) || data?.nativeHistory === 'fallback') && (
            <>
              <span className="opacity-50">·</span>
              <span className="shrink-0 whitespace-nowrap">{t(data?.nativeHistory === 'fallback' ? 'chat.systemCard.agentSwitch.fallbackBadge' : 'chat.systemCard.agentSwitch.resumedBadge')}</span>
            </>
          )}
          {handoff && (
            <ChevronRight
              size={12}
              className={cn('shrink-0 transition-transform', expanded && 'rotate-90')}
            />
          )}
        </button>
        <div className="h-px flex-1 bg-[var(--msg-tool-card-border)]" />
      </div>
      <Collapse open={expanded && !!handoff}>
        {handoff ? (
          <div
            className={cn(
              'mx-auto mt-2 max-w-full rounded-xl border border-[var(--msg-tool-card-border)]',
              'bg-[var(--msg-tool-card-bg)] px-4 py-3 select-text',
            )}
          >
            <div className="mb-1.5 text-11 font-medium text-muted-foreground">
              {t(
                coverage
                  ? 'chat.systemCard.handoffCoverage.details'
                  : isEnglishSourceHandoff(handoff)
                    ? 'chat.systemCard.agentSwitch.handoffTitleEnglishSource'
                    : 'chat.systemCard.agentSwitch.handoffTitle',
              )}
            </div>
            <pre className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words font-mono text-12 leading-[1.55] text-[var(--msg-tool-text)]">
              {handoff}
            </pre>
          </div>
        ) : null}
      </Collapse>
    </div>
  );
}

function ContextRebuildCard({ data }: { data?: Record<string, unknown> }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const coverageKey = handoffCoverageKey(data);
  const coverage = coverageKey ? t(coverageKey) : null;
  const handoff = typeof data?.handoff === 'string' ? data.handoff : '';
  const reason =
    data?.reason === 'pi-prompt-timeout'
      ? 'timeout'
      : data?.reason === 'codex-history-strip'
        ? 'strip'
        : data?.reason === 'idle-gap'
          ? 'idle'
          : 'overflow';
  const label = t(
    reason === 'timeout'
      ? 'chat.systemCard.contextRebuild.labelTimeout'
      : reason === 'strip'
        ? 'chat.systemCard.contextRebuild.labelStrip'
        : reason === 'idle'
          ? 'chat.systemCard.contextRebuild.labelIdleGap'
          : 'chat.systemCard.contextRebuild.labelOverflow',
  );

  return (
    <div className="w-full select-none py-2" role="separator" aria-label={coverage ? `${label} · ${coverage}` : label}>
      <div className="flex w-full items-center gap-3">
        <div className="h-px flex-1 bg-[var(--msg-tool-card-border)]" />
        <button
          type="button"
          onClick={() => handoff && setExpanded((v) => !v)}
          className={cn(
            'flex min-w-0 items-center gap-1.5 rounded-full border border-[var(--msg-tool-card-border)]',
            'bg-background/50 px-2.5 py-1 text-11 text-muted-foreground',
            handoff && 'cursor-pointer hover:bg-[var(--msg-tool-card-bg)]',
          )}
          aria-expanded={expanded}
          title={handoff ? t('chat.systemCard.contextRebuild.toggleHint') : undefined}
        >
          <RefreshCw size={12} className="shrink-0" />
          <span>{label}</span>
          {coverage && (
            <>
              <span className="opacity-50">·</span>
              <span className="min-w-0 break-words">{coverage}</span>
            </>
          )}
          {handoff && (
            <ChevronRight
              size={12}
              className={cn('shrink-0 transition-transform', expanded && 'rotate-90')}
            />
          )}
        </button>
        <div className="h-px flex-1 bg-[var(--msg-tool-card-border)]" />
      </div>
      <Collapse open={expanded && !!handoff}>
        {handoff ? (
          <div
            className={cn(
              'mx-auto mt-2 max-w-full rounded-xl border border-[var(--msg-tool-card-border)]',
              'bg-[var(--msg-tool-card-bg)] px-4 py-3 select-text',
            )}
          >
            <div className="mb-1.5 text-11 font-medium text-muted-foreground">
              {t(
                coverage
                  ? 'chat.systemCard.handoffCoverage.details'
                  : isEnglishSourceHandoff(handoff)
                    ? 'chat.systemCard.contextRebuild.handoffTitleEnglishSource'
                    : 'chat.systemCard.contextRebuild.handoffTitle',
              )}
            </div>
            <pre className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words font-mono text-12 leading-[1.55] text-[var(--msg-tool-text)]">
              {handoff}
            </pre>
          </div>
        ) : null}
      </Collapse>
    </div>
  );
}

/** The task moved between computers here: one line in both conversations. */
function TaskMoveSeparator({ data }: { data?: Record<string, unknown> }) {
  const { t } = useTranslation();
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : '');
  const from = text(data?.from) || t('taskMove.divider.anotherComputer');
  const to = text(data?.to) || t('taskMove.divider.anotherComputer');
  const label = t('taskMove.divider.moved', { from, to });
  const model =
    data?.model && typeof data.model === 'object'
      ? (data.model as { from?: unknown; to?: unknown })
      : null;
  const modelNote =
    model && text(model.from) && text(model.to)
      ? t('taskMove.divider.modelChanged', { from: text(model.from), to: text(model.to) })
      : '';
  return (
    <div className="flex w-full select-none flex-col items-center gap-1 py-2" role="separator" aria-label={label}>
      <div className="flex w-full items-center gap-3">
        <div className="h-px flex-1 bg-[var(--msg-tool-card-border)]" />
        {/* Both computer names matter here, so a narrow pane wraps the line instead of cutting it. */}
        <div className="flex max-w-[78%] shrink-0 items-center gap-1.5 rounded-[12px] border border-[var(--msg-tool-card-border)] bg-background/50 px-2.5 py-1 text-11 text-muted-foreground">
          <MonitorUp size={12} className="shrink-0" />
          <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
        </div>
        <div className="h-px flex-1 bg-[var(--msg-tool-card-border)]" />
      </div>
      {modelNote && (
        <span className="max-w-[78%] text-center text-11 text-[var(--text-tertiary)]">{modelNote}</span>
      )}
    </div>
  );
}

const IMPORT_HARNESS_LABEL: Record<string, string> = { cc: 'Claude Code', codex: 'Codex', pi: 'Pi' };

/** 任务导入的时间线标记：开头说明来源与原文件夹，结尾一条分隔说明之后由谁接着做。 */
function SessionImportCard({ data }: { data?: Record<string, unknown> }) {
  const { t, i18n } = useTranslation();
  const source = typeof data?.source === 'string' && isImportSourceId(data.source) ? data.source : null;
  const sourceLabel = source ? IMPORT_SOURCE_NAMES[source] : typeof data?.sourceLabel === 'string' ? data.sourceLabel : '';
  if (data?.phase === 'end') {
    const customHarness = typeof data.harnessLabel === 'string' && data.harnessLabel.trim() ? data.harnessLabel.trim() : undefined;
    const harness = customHarness ?? (typeof data.harness === 'string' ? IMPORT_HARNESS_LABEL[data.harness] : undefined);
    const label = data.mode === 'handoff' && harness
      ? t('settings.sessionImport.marker.endHandoff', { source: sourceLabel, harness })
      : t('settings.sessionImport.marker.end', { source: sourceLabel });
    return (
      <div className="flex w-full select-none items-center gap-3 py-2 text-12 leading-[1.33] text-[var(--text-tertiary)]" role="separator" aria-label={label}>
        <div className="h-px flex-1 bg-[var(--msg-tool-card-border)]" />
        <span className="max-w-[78%] text-center">{label}</span>
        <div className="h-px flex-1 bg-[var(--msg-tool-card-border)]" />
      </div>
    );
  }
  const importedAt = typeof data?.importedAt === 'number' ? data.importedAt : 0;
  const date = importedAt > 0
    ? new Intl.DateTimeFormat(i18n.language, { month: 'short', day: 'numeric' }).format(new Date(importedAt))
    : '';
  const folder = typeof data?.originalCwd === 'string' && data.originalCwd ? data.originalCwd : null;
  return (
    <div className="flex w-full select-none flex-col items-center gap-1 py-2 text-center">
      <span className="inline-flex items-center gap-2 text-13 font-medium leading-[1.38] text-[var(--text-secondary)]">
        {source && <ImportSourceMark source={source} size={16} />}
        {date
          ? t('settings.sessionImport.marker.from', { source: sourceLabel, date })
          : sourceLabel}
      </span>
      {folder && (
        <span className="max-w-full truncate text-12 leading-[1.33] text-[var(--text-tertiary)] select-text" title={folder}>
          {t('settings.sessionImport.marker.folder', { path: folder })}
        </span>
      )}
    </div>
  );
}

const REVIEW_FAILURE_I18N_KEY: Record<ReviewFailureCode, string> = {
  'no-visible-result': 'chat.systemCard.review.noResult',
  'reviewer-closed': 'chat.systemCard.review.failure.reviewerClosed',
  'cancelled-before-start': 'chat.systemCard.review.failure.cancelledBeforeStart',
  interrupted: 'chat.systemCard.review.failure.interrupted',
  'source-workspace-changed': 'chat.systemCard.review.failure.sourceWorkspaceChanged',
  'source-conversation-changed': 'chat.systemCard.review.failure.sourceConversationChanged',
  'source-files-changed': 'chat.systemCard.review.failure.sourceFilesChanged',
  'artifact-changed': 'chat.systemCard.review.failure.artifactChanged',
  'artifact-unavailable': 'chat.systemCard.review.failure.artifactUnavailable',
  'provider-failed': 'chat.systemCard.review.failure.providerFailed',
};

function ReviewCard({ data, workingDir }: { data?: Record<string, unknown>; workingDir?: string }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const reviewerSessionId =
    typeof data?.reviewerSessionId === 'string' ? data.reviewerSessionId : '';
  const result = typeof data?.result === 'string' ? data.result : '';
  const workspace = data?.workspace && typeof data.workspace === 'object'
    ? data.workspace as Record<string, unknown> : null;
  const reviewedDir = typeof workspace?.workingDir === 'string' ? workspace.workingDir : workingDir;
  const reviewedBase = typeof workspace?.baseRef === 'string' ? workspace.baseRef : '';
  const additionalDirs = Array.isArray(workspace?.additionalWorkingDirs)
    ? workspace.additionalWorkingDirs.filter((dir): dir is string => typeof dir === 'string' && !!dir)
    : [];
  const error = typeof data?.error === 'string' ? data.error : '';
  const failureCode =
    readReviewFailureCode(data?.failureCode) ?? reviewFailureCodeFromLegacyError(error);
  const status =
    data?.status === 'failed' && reviewerSessionId && isStaleReviewFailureCode(failureCode)
      ? 'stale'
      : data?.status === 'completed' || data?.status === 'failed'
        ? data.status
        : 'running';
  const failureMessage = failureCode
    ? t(REVIEW_FAILURE_I18N_KEY[failureCode])
    : error || t('chat.systemCard.review.noResult');

  return (
    <div className="my-2 rounded-lg border border-border bg-[var(--surface-chip)] px-3.5 py-3 text-sm">
      <div className="flex items-center gap-2">
        {status === 'running' ? (
          <Spinner size={15} className="text-muted-foreground" />
        ) : status === 'completed' ? (
          <Check size={15} className="shrink-0 text-muted-foreground" />
        ) : status === 'stale' ? (
          <RefreshCw size={15} className="shrink-0 text-muted-foreground" />
        ) : (
          <X size={15} className="shrink-0 text-[var(--error-fg)]" />
        )}
        <span className="min-w-0 flex-1 font-medium">{t(`chat.systemCard.review.${status}`)}</span>
        {reviewerSessionId && (
          <Button
            variant="secondary"
            size="xs"
            compact
            tone="quiet"
            type="button"
            onClick={() =>
              navigate(`/cc-agent/${reviewerSessionId}`, {
                state: {
                  from: 'review-source',
                  sourceSessionId:
                    typeof data?.sourceSessionId === 'string' ? data.sourceSessionId : undefined,
                },
              })
            }
          >
            {t('chat.systemCard.review.openTask')}
            <ArrowRight size={12} />
          </Button>
        )}
      </div>
      {workspace && reviewedDir && (
        <p className="mt-1 break-all pl-[23px] text-xs text-muted-foreground">
          {t('chat.systemCard.review.directory')}{reviewedDir}
          {reviewedBase && <> · {t('chat.systemCard.review.baseline')}{reviewedBase}</>}
        </p>
      )}
      {workspace && additionalDirs.length > 0 && (
        <p className="mt-0.5 break-all pl-[23px] text-xs text-muted-foreground">
          {t('chat.systemCard.review.additionalDirectories')}{additionalDirs.join(', ')}
        </p>
      )}
      {status === 'running' && (
        <p className="mt-1 pl-[23px] text-xs text-muted-foreground">
          {t('chat.systemCard.review.readOnlyHint')}
        </p>
      )}
      {(status === 'stale' || status === 'failed') && (
        <p
          className={cn(
            'mt-1.5 pl-[23px] text-xs',
            status === 'stale' ? 'text-muted-foreground' : 'text-[var(--error-fg)]',
          )}
        >
          {failureMessage}
        </p>
      )}
      {result && status !== 'running' && (
        <div className="mt-3 border-t border-border pt-3">
          {status === 'failed' && <p className="mb-2 text-xs text-muted-foreground">{t('chat.systemCard.review.unverifiedResult')}</p>}
          <MarkdownRenderer
            content={result}
            workingDir={reviewedDir ?? ''}
            allowPrivilegedLinks={status === 'completed'}
          />
        </div>
      )}
    </div>
  );
}

export function SystemCard({
  cardType,
  data,
  sessionId,
  workingDir,
  autoResumeInFlight,
  voiceCallAssistantLabel,
}: SystemCardProps) {
  if (
    cardType === 'cindy-make-doctor' ||
    cardType === 'cindy-make' ||
    cardType === 'cindy-make-complete'
  ) return null;
  switch (cardType) {
    case 'help':
      return <HelpCard data={data} />;
    case 'cost':
      return <CostCard data={data} />;
    case 'context':
      return <ContextCard data={data} />;
    case 'pwd':
      return <PwdCard data={data} />;
    case 'status':
      return <StatusCard data={data} />;
    case 'compact':
      return <CompactBoundaryCard data={data} />;
    case 'cmd':
      return <CmdCard data={data} />;
    case 'goal-complete':
      return <GoalCompleteCard data={data} />;
    case 'goal-resumed':
      return <GoalResumedCard data={data as { kind?: string } | undefined} />;
    case 'plugin-model-route':
      return <PluginModelRouteCard data={data as Partial<PluginModelRouteNote> | undefined} />;
    case 'auto-resume': {
      // 同一个卡类型承载两套自愈:带中断上下文的是本份的「重连」记录,没有的是 silent-stop
      // 的「已自动继续」分隔条 —— 后者保持原形态原文案,不被重连三态改写(copilot review)。
      const info = readAutoResumeInfo(data);
      return hasInterruptionContext(info) ? (
        <AutoResumeActionRow state="recorded" info={info} inFlight={autoResumeInFlight === true} />
      ) : (
        <AutoResumeSeparator />
      );
    }
    case 'auto-resume-pending':
      return <AutoResumeActionRow state="live" info={readAutoResumeInfo(data)} />;
    case 'agent-switch':
      return <AgentSwitchCard data={data} sessionId={sessionId} />;
    case 'context-rebuild':
      return <ContextRebuildCard data={data} />;
    case 'session-import':
      return <SessionImportCard data={data} />;
    case 'task-move':
      return <TaskMoveSeparator data={data} />;
    case 'learn':
      return <LearnStatusCard data={data} contextSessionId={sessionId} />;
    case 'review':
      return <ReviewCard data={data} workingDir={workingDir} />;
    case 'voice-call': {
      const record = readVoiceCallRecord(data?.record);
      return record ? (
        <VoiceCallCard record={record} assistantLabel={voiceCallAssistantLabel} />
      ) : null;
    }
    case 'voice-call-task':
      return typeof data?.text === 'string' ? <VoiceCallTaskEntry text={data.text} /> : null;
    case 'bot-session-task-message':
      return <BotSessionTaskMessageTrace data={data} />;
    case 'bot-session-task-result':
      return <BotSessionTaskResultCard data={data} sessionId={sessionId} />;
    case 'bot-session-task':
      return <BotSessionTaskCard data={data} sessionId={sessionId} />;
    case 'bot-authorization':
      return <BotAuthorizationCardView data={data} sessionId={sessionId} />;
    case 'bot-direct-message':
      return <BotDirectMessageCard data={data} sessionId={sessionId} />;
    case 'input-handoff': {
      const record = readInputHandoffRecordData(data);
      return record ? <InputHandoffRecordRow record={record} at={typeof data?.at === 'string' ? data.at : undefined} /> : null;
    }
    default:
      return null;
  }
}

// ── CmdCard ──────────────────────────────────────────────────────────────
// /cmd shell 执行结果 —— 终端风格, 严格遵守 docs/design-rules/cindy-design-system.md 的"全灰度"规则:
//   - 不允许任何 chromatic 色 (无绿/红/橙)
//   - 状态/cmdLine/输出全部走 msg-* 灰度 token
//   - exit 0 / exit !=0 / TIMEOUT 通过文案区分, 不通过颜色
// 字段从 main 端 CmdExecutionResult broadcast 过来, 形状契约见
// apps/desktop/src/main/commands/builtins.ts:CmdExecutionResult。

function CmdCard({ data }: { data?: Record<string, unknown> }) {
  const { t } = useTranslation();
  const cmdLine = (data?.cmdLine as string) ?? '';
  const cwd = (data?.cwd as string) ?? '';
  const exitCode = (data?.exitCode as number) ?? -1;
  const stdout = (data?.stdout as string) ?? '';
  const stderr = (data?.stderr as string) ?? '';
  const elapsedMs = (data?.elapsedMs as number) ?? 0;
  const timedOut = Boolean(data?.timedOut);
  const spawnError = data?.spawnError as string | undefined;

  // 状态 chip —— 全灰度, pill 形状 (docs/design-rules/cindy-design-system.md §4 Chip & Button Neutrals)。
  // 文案区分 ok / timeout / spawn-err / exit code。
  const statusText = timedOut ? 'timeout' : spawnError ? 'spawn err' : `exit ${exitCode}`;
  const statusChip = (
    <Badge tone="outline" mono className="bg-[var(--msg-tool-card-bg)] text-[var(--msg-tool-text)]">
      {statusText}
    </Badge>
  );

  // cmdLine + 各种输出块共用同一个等宽 + 灰度 Card-tone block (12px radius 是
  // docs/design-rules/cindy-design-system.md §5 内置容器圆角)。stderr 和 stdout 视觉一致, 仅靠上方 label 区分,
  // 不用红色 (违反 §2 grayscale 硬规则)。
  const blockClass = cn(
    'mt-1 max-h-[320px] overflow-auto whitespace-pre-wrap break-words',
    'rounded-xl px-3 py-2.5',
    'font-mono text-[length:calc(var(--app-code-font-size)_-_1.5px)] leading-[1.55]',
    'bg-[var(--msg-code-block-bg)] text-[var(--msg-user-text)]',
    'border border-[var(--msg-code-block-border)]',
  );
  const cmdLineClass = cn(
    'mt-2 px-3 py-2 rounded-xl overflow-x-auto',
    'font-mono text-[length:calc(var(--app-code-font-size)_-_1px)] leading-[1.5]',
    'bg-[var(--msg-code-block-bg)] text-[var(--msg-user-text)]',
    'border border-[var(--msg-code-block-border)]',
  );
  const sectionLabelClass = cn(labelClass, 'mt-3 text-12');

  return (
    <div className={cardClass}>
      <div className="flex items-center gap-2">
        <span className={cn(titleClass, 'mb-0')}>$ Shell</span>
        {statusChip}
        <span className={cn(labelClass, 'text-12 ml-auto')}>
          {formatShellDuration(elapsedMs, t)}
        </span>
      </div>

      <pre className={cmdLineClass}>{cmdLine || '<empty>'}</pre>

      {cwd && (
        <div className={cn(labelClass, 'mt-1 text-12 truncate')} title={cwd}>
          cwd: {cwd}
        </div>
      )}

      {spawnError && (
        <>
          <div className={sectionLabelClass}>spawn error</div>
          <pre className={blockClass}>{spawnError}</pre>
        </>
      )}
      {stdout && (
        <>
          <div className={sectionLabelClass}>stdout</div>
          <pre className={blockClass}>{stdout}</pre>
        </>
      )}
      {stderr && (
        <>
          <div className={sectionLabelClass}>stderr</div>
          <pre className={blockClass}>{stderr}</pre>
        </>
      )}
      {!stdout && !stderr && !spawnError && (
        <div className={cn(labelClass, 'mt-2 text-12 italic')}>(no output)</div>
      )}
    </div>
  );
}
