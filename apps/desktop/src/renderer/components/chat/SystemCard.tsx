import { formatTurnModelChange, type TurnModelProvider } from '@cindy/maker-shared/model-route';
import { formatCompactionDuration, formatSessionDuration, formatShellDuration } from '@/lib/sessionDurationFormat';
import { formatCompactTokens } from '@/lib/usageFormat';
import { IMPORT_SOURCE_NAMES, ImportSourceMark } from '@/components/icons/ImportSourceMark';
import { isImportSourceId } from '../../../shared/sessionImport';
import { InputHandoffRecordRow, readInputHandoffRecordData } from '@/features/input-handoff/InputHandoffRecordRow';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { BotSessionTaskResultCard } from '@/features/bots/BotSessionTaskResultCard';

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
  Stethoscope,
  Target,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { summarizeContextTextEstimate } from '@cindy/maker-shared/session-controls';
import { formatModelRecoveryAction, formatModelSourceSwitch } from '@cindy/maker-shared/agent-input-projection';
import { useNavigate } from 'react-router-dom';

import {
  autoResumeInterruptionKind,
  hasInterruptionContext,
  readAutoResumeInfo,
  type AutoResumeCardInfo,
  type AutoResumeInterruptionKind,
} from '@/lib/autoResumePresentation';
import type { ErrorDiagnosisSource } from '@/lib/errorDiagnosisPrompt';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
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
import { OrcaTeamEnableChatCard } from '@/features/cc-agent/OrcaTeamEnableChatCard';

interface SystemCardProps {
  catalogDeviceId?: string | null;
  providers?: readonly TurnModelProvider[];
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
    | 'runtime-notice'
    | 'orca-team-enable'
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
  autoResumeInFlight?: boolean;
  sessionId?: string;
  workingDir?: string;
  voiceCallAssistantLabel?: string;
  onDiagnoseError?: (error: ErrorDiagnosisSource) => void;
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
  const engineUsageUnavailable = rawMaxTokens <= 0 && usage.textEstimate != null
    && typeof usage.textEstimate === 'object' && 'scope' in usage.textEstimate
    && usage.textEstimate.scope === 'acp-host';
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
          {engineUsageUnavailable ? t('chat.systemCard.context.estimate.engineUsageUnavailable') : t('chat.systemCard.context.tokensSummary', {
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

      {!engineUsageUnavailable && (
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
      )}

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
                      usage.apiUsage.cacheUsageUnavailable ? null : usage.apiUsage.cache_creation_input_tokens,
                    ],
                    [
                      t('chat.systemCard.context.cacheRead'),
                      usage.apiUsage.cacheUsageUnavailable ? null : usage.apiUsage.cache_read_input_tokens,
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
    cacheUsageUnavailable?: true;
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
  rows: Array<[string, number | null]>;
  showZeroRows?: boolean;
}) {
  const visibleRows = rows.filter(([, tokens]) => showZeroRows || tokens === null || finiteNumber(tokens) > 0);

  return (
    <div>
      {title && <div className="mb-1 text-12 font-medium text-[var(--msg-user-text)]">{title}</div>}
      <div className="flex flex-col gap-0.5">
        {visibleRows.map(([label, tokens]) => (
          <div key={label} className="flex items-baseline justify-between gap-3 text-12">
            <span className="min-w-0 flex-1 truncate text-[var(--msg-tool-text)]">{label}</span>
            <span className="shrink-0 font-medium tabular-nums text-[var(--msg-tool-text)]">
              {tokens === null ? '—' : fmtContextTokens(tokens)}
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

function CompactBoundaryCard({ data }: { data?: Record<string, unknown> }) {
  const { t } = useTranslation();
  const trigger = (data?.trigger as 'manual' | 'auto') ?? 'auto';
  const tokenCount = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
  const preTokens = tokenCount(data?.preTokens);
  const postTokens = tokenCount(data?.postTokens);
  const durationMs = typeof data?.durationMs === 'number' ? data.durationMs : 0;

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

function GoalResumedCard({ data }: { data?: { kind?: string } }) {
  const { t } = useTranslation();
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

function RuntimeNoticeCard({ data }: { data?: { text?: string } }) {
  const text = data?.text?.trim();
  if (!text) return null;
  return (
    <div className="flex w-full items-center gap-3 py-2" role="status">
      <div className="h-px min-w-4 flex-1 bg-[var(--msg-tool-card-border)]" />
      <div className="flex min-w-0 items-start gap-1.5 rounded-lg border border-[var(--msg-tool-card-border)] bg-background/50 px-2.5 py-1 text-11 text-muted-foreground">
        <Info size={12} className="mt-0.5 shrink-0" />
        <span className="min-w-0 select-text break-words">{text}</span>
      </div>
      <div className="h-px min-w-4 flex-1 bg-[var(--msg-tool-card-border)]" />
    </div>
  );
}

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

const NETWORK_RECOVERY_LABEL_KEYS: Record<AutoResumeInterruptionKind, string> = {
  stream: 'chat.systemCard.autoResume.labelStreamInterrupted',
  'no-response': 'chat.systemCard.autoResume.labelNoResponse',
  server: 'chat.systemCard.autoResume.labelServerError',
  empty: 'chat.systemCard.autoResumeSeparator.label',
  network: 'chat.systemCard.autoResume.labelNetworkRecovered',
};

function AutoResumeActionRow({
  state,
  info,
  inFlight,
  onDiagnose,
}: {
  state: 'live' | 'recorded';
  info: AutoResumeCardInfo;
  inFlight?: boolean;
  onDiagnose?: (error: ErrorDiagnosisSource) => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const usageLimitReset = info.usageLimitReset === true;
  const networkRecovery = info.networkRecovery === true;
  const hasProgress =
    !usageLimitReset && info.recoveryAction !== 'switch-source'
    && info.attempt !== undefined && info.maxAttempts !== undefined;
  const networkRecoveryLabel = networkRecovery
    ? t(NETWORK_RECOVERY_LABEL_KEYS[autoResumeInterruptionKind(info)])
    : null;
  const showAttemptDetail = hasProgress && networkRecoveryLabel === null;
  const showSessionTotal = !usageLimitReset && !networkRecovery && !info.recoveryAction && info.sessionTotal !== undefined;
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
    : networkRecoveryLabel !== null
    ? hasProgress
      ? t('chat.systemCard.autoResume.labelWithAttempt', {
          label: networkRecoveryLabel,
          attempt: info.attempt,
          total: info.maxAttempts,
        })
      : networkRecoveryLabel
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
  const hideSourceError = Boolean(info.groupSwitchPending || info.agentSwitch);
  const shownError = hideSourceError || !info.error ? undefined : redactSensitiveText(info.error);
  const summary = networkRecoveryLabel !== null || hideSourceError || (live && info.recoveryAction && !info.agentSwitch)
    ? undefined
    : info.reconnectStalled && !info.groupSwitchPending
    ? t('logic.errors.codexReconnectStalled')
    : info.hasFoldedError ? undefined : summarizeInterruption(shownError);
  const canExpand = Boolean(shownError) || showAttemptDetail || showSessionTotal;
  return (
    <div className="flex flex-col">
      <button
        type="button"
        onClick={canExpand ? () => setExpanded((v) => !v) : undefined}
        aria-expanded={canExpand ? expanded : undefined}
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
          {shownError && (
            <>
              <div className="text-12 text-[var(--text-secondary)]">
                {t('chat.systemCard.autoResume.detail.reason')}
              </div>
              <pre className="m-0 mt-0.5 whitespace-pre-wrap break-words font-mono text-[length:calc(var(--app-code-font-size)_-_1px)] leading-[calc(var(--app-code-font-size)_+_4px)]">
                {shownError}
              </pre>
            </>
          )}
          {(showAttemptDetail || showSessionTotal) && (
            <div className={cn('flex flex-wrap gap-x-4 gap-y-0.5 text-12', shownError && 'mt-2')}>
              {showAttemptDetail && (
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
          {shownError && onDiagnose && (
            <div className="mt-2 flex">
              <Button
                size="sm"
                compact
                type="button"
                data-split-pane-route-action=""
                onClick={() => onDiagnose({ message: label, details: shownError, reason: info.interruptionReason })}
                title={t('chat.errorBanner.diagnoseTitle')}
              >
                <Stethoscope size={12} />
                {t('chat.errorBanner.diagnose')}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const ENGLISH_HANDOFF_TERMINATOR_TAIL = "; the user's new message follows ==";

function isEnglishSourceHandoff(handoff: string): boolean {
  return handoff.trimEnd().endsWith(ENGLISH_HANDOFF_TERMINATOR_TAIL);
}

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

function AgentSwitchCard({ data, sessionId, providers, catalogDeviceId }: Pick<SystemCardProps, 'data' | 'sessionId' | 'providers' | 'catalogDeviceId'>) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const engineLabel = (kind: unknown, name: unknown): string =>
    kind === 'acp'
      ? (typeof name === 'string' && name ? name : t('newChat.pluginEngines.genericName'))
      : kind === 'codex' ? 'Codex' : kind === 'pi' ? 'Pi' : 'Claude Code';
  const fromLabel = engineLabel(data?.fromAgentKind, data?.fromEngineName);
  const toLabel = engineLabel(data?.toAgentKind, data?.toEngineName);
  const rawToModel = typeof data?.toModel === 'string' ? data.toModel : '';
  const toModel = data?.toAgentKind === 'acp' && rawToModel === PLUGIN_ENGINE_DEFAULT_MODEL
    ? t('newChat.pluginEngines.defaultModel')
    : rawToModel;
  const coverageKey = handoffCoverageKey(data);
  const resumed = data?.resumed === true && data.nativeHistory !== 'fallback';
  const coverage = coverageKey && resumed
    ? t(data.handoffCoverage === 'complete' ? 'chat.systemCard.agentSwitch.resumedComplete' : 'chat.systemCard.agentSwitch.resumedCondensed')
    : coverageKey ? t(coverageKey) : null;
  const workCount = data?.handoffWorkLedgerCount;
  const showWorkLog = typeof workCount === 'number' && Number.isSafeInteger(workCount) && workCount > 0;
  const handoff = typeof data?.handoff === 'string' ? data.handoff : '';
  const detailTitle = coverageKey ? t('chat.systemCard.handoffCoverage.details')
    : isEnglishSourceHandoff(handoff)
      ? t('chat.systemCard.agentSwitch.handoffTitleEnglishSource')
      : t('chat.systemCard.agentSwitch.handoffTitle');
  const modelOnly = data?.modelOnly === true;
  const label = modelOnly ? formatTurnModelChange(data, providers, catalogDeviceId) :
    agentRelocationLabel(data, sessionId, t) ??
    t('chat.systemCard.agentSwitch.label', { from: fromLabel, to: toLabel });

  return (
    <div className="w-full select-none py-2 [container-type:inline-size]" role="separator" aria-label={coverage ? `${label} · ${coverage}` : label}>
      <div className="flex w-full items-center gap-3">
        <div className="h-px flex-1 bg-[var(--msg-tool-card-border)]" />
        <button
          type="button"
          onClick={() => handoff && setExpanded((v) => !v)}
          className={cn(
            'flex min-w-0 items-center gap-1.5 rounded-full border border-[var(--msg-tool-card-border)]',
            'bg-background/50 px-2.5 py-1 text-11 text-muted-foreground',
            coverage && '[@container(max-width:480px)]:rounded-xl',
            handoff && 'cursor-pointer hover:bg-[var(--msg-tool-card-bg)]',
          )}
          aria-expanded={expanded}
          title={handoff ? t('chat.systemCard.agentSwitch.toggleHint') : undefined}
        >
          <ArrowLeftRight size={12} className="shrink-0" />
          <span className="flex min-w-0 items-center gap-1.5 [@container(max-width:480px)]:flex-col [@container(max-width:480px)]:gap-0.5">
            <span className="flex min-w-0 max-w-full flex-wrap items-center justify-center gap-x-1.5">
              <span className="min-w-0 truncate" title={label}>{label}</span>
              {toModel && !modelOnly && (
                <>
                  <span className="opacity-50 [@container(max-width:380px)]:hidden">·</span>
                  <span title={toModel} className="min-w-0 truncate font-mono">
                    {toModel}
                  </span>
                </>
              )}
            </span>
            {coverage && (
              <>
                <span className="opacity-50 [@container(max-width:480px)]:hidden">·</span>
                <span className="min-w-0 break-words">{coverage}</span>
              </>
            )}
          </span>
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
            {showWorkLog ? (
              <div className="mb-1.5 text-12 font-medium tabular-nums">
                {t('chat.systemCard.agentSwitch.workLogSize', { total: workCount })}
              </div>
            ) : null}
            <details open={!showWorkLog}>
              <summary className="cursor-pointer text-11 text-muted-foreground">{detailTitle}</summary>
              <pre className="mt-1.5 max-h-64 overflow-y-auto whitespace-pre-wrap break-words font-mono text-12 leading-[1.55] text-muted-foreground">
                {handoff}
              </pre>
            </details>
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
          : data?.continuesInNewSession === true
            ? 'chat.systemCard.contextRebuild.labelNewSession'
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

function SessionImportCard({ data }: { data?: Record<string, unknown> }) {
  const { t, i18n } = useTranslation();
  const source = typeof data?.source === 'string' && isImportSourceId(data.source) ? data.source : null;
  const sourceLabel = source ? IMPORT_SOURCE_NAMES[source] : typeof data?.sourceLabel === 'string' ? data.sourceLabel : '';
  const originalHistory = data?.originalHistory === 'shown' || data?.originalHistory === 'unavailable' ? data.originalHistory : null;
  if (data?.phase === 'end') {
    const customHarness = typeof data.harnessLabel === 'string' && data.harnessLabel.trim() ? data.harnessLabel.trim() : undefined;
    const harness = customHarness ?? (typeof data.harness === 'string' ? IMPORT_HARNESS_LABEL[data.harness] : undefined);
    const label = originalHistory
      ? t(`settings.sessionImport.original.marker.${originalHistory}`, { source: sourceLabel })
      : data.mode === 'handoff' && harness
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
          ? t(originalHistory ? 'settings.sessionImport.original.marker.from' : 'settings.sessionImport.marker.from', { source: sourceLabel, date })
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
      {status === 'completed' && (data?.delivery === 'delivered' || data?.delivery === 'not-sent' || data?.delivery === 'unknown') && (
        <p role="status" className="mt-1 pl-[23px] text-xs text-muted-foreground">
          {t(data.delivery === 'delivered' ? 'chat.systemCard.review.deliverySent' :
            data.delivery === 'not-sent' ? 'chat.systemCard.review.deliveryNotSent' : 'chat.systemCard.review.deliveryUnknown')}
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
  catalogDeviceId,
  providers,
  cardType,
  data,
  sessionId,
  workingDir,
  autoResumeInFlight,
  voiceCallAssistantLabel,
  onDiagnoseError,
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
    case 'runtime-notice':
      return <RuntimeNoticeCard data={data as { text?: string } | undefined} />;
    case 'orca-team-enable':
      return <OrcaTeamEnableChatCard sessionId={sessionId} runId={data?.runId} />;
    case 'plugin-model-route':
      return <PluginModelRouteCard data={data as Partial<PluginModelRouteNote> | undefined} />;
    case 'auto-resume': {
      const info = readAutoResumeInfo(data);
      return hasInterruptionContext(info) ? (
        <AutoResumeActionRow
          state="recorded"
          info={info}
          inFlight={autoResumeInFlight === true}
          onDiagnose={onDiagnoseError}
        />
      ) : (
        <AutoResumeSeparator />
      );
    }
    case 'auto-resume-pending':
      return <AutoResumeActionRow state="live" info={readAutoResumeInfo(data)} onDiagnose={onDiagnoseError} />;
    case 'agent-switch':
      return <AgentSwitchCard data={data} sessionId={sessionId} providers={providers} catalogDeviceId={catalogDeviceId} />;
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

  const statusText = timedOut ? 'timeout' : spawnError ? 'spawn err' : `exit ${exitCode}`;
  const statusChip = (
    <Badge tone="outline" mono className="bg-[var(--msg-tool-card-bg)] text-[var(--msg-tool-text)]">
      {statusText}
    </Badge>
  );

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
