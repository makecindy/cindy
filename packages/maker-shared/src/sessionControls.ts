import { messageContentToPreview } from './messageNormalize.js';
import type {
  MobileCodexRateLimitResetCredit,
  MobileCodexRateLimitsResult,
} from './deviceLinkContract.js';
import {
  presentationDate,
  presentationText,
  presentationTime,
  type PresentationLocalizer,
} from './presentationLocalization.js';

export interface SessionControlsSessionLike {
  contextTokens?: number;
  contextWindow?: number;
  effort?: string;
  fastMode: boolean | 'ultrafast';
  model: string;
  permissionMode: string;
  status: 'active' | 'archived' | 'deleted' | string;
  title?: string | null;
  totalCostUsd?: number;
  totalTokenUsage?: number;
  workingDir?: string | null;
}

export function summarizeSessionSpend(session: Pick<
  SessionControlsSessionLike,
  'contextTokens' | 'contextWindow' | 'totalCostUsd' | 'totalTokenUsage'
> | null, localizer?: PresentationLocalizer): {
  title: string;
  detail: string;
  available: boolean;
} {
  const title = presentationText(localizer, 'session.presentation.controls.spend.title', 'Session spend');
  const unavailable = presentationText(localizer, 'session.presentation.controls.spend.unavailable', '暂无任务用量');
  if (!session) {
    return { title, detail: unavailable, available: false };
  }

  const totalCostUsd = readNumber(session.totalCostUsd);
  const totalTokenUsage = readNumber(session.totalTokenUsage);
  const contextTokens = readNumber(session.contextTokens);
  const contextWindow = readNumber(session.contextWindow);
  const parts: string[] = [];

  if (totalCostUsd !== null && totalCostUsd > 0) {
    const cost = formatUsd(totalCostUsd);
    parts.push(presentationText(localizer, 'session.presentation.controls.spend.taskCost', `本任务 ${cost}`, { cost }));
  }
  if (totalTokenUsage !== null && totalTokenUsage > 0) {
    parts.push(`${formatCompactNumber(totalTokenUsage)} tokens`);
  }
  if (contextTokens !== null && contextTokens > 0) {
    if (contextWindow !== null && contextWindow > 0) {
      const percent = Math.min(100, Math.max(0, (contextTokens / contextWindow) * 100));
      const used = formatCompactNumber(contextTokens);
      const total = formatCompactNumber(contextWindow);
      const percentage = formatPercent(percent);
      parts.push(presentationText(localizer, 'session.presentation.controls.spend.contextWithLimit', `上下文 ${used} / ${total} · ${percentage}`, {
        percentage,
        total,
        used,
      }));
    } else {
      const used = formatCompactNumber(contextTokens);
      parts.push(presentationText(localizer, 'session.presentation.controls.spend.context', `上下文 ${used} tokens`, { used }));
    }
  }

  if (parts.length === 0) {
    return { title, detail: unavailable, available: false };
  }
  return { title, detail: parts.join(' · '), available: true };
}

export interface ContextTextEstimate {
  method: 'text-heuristic';
  scope?: 'acp-host';
  mcpCatalogTrimmed?: boolean;
  items: Array<{ source: string; tokens: number }>;
}

export function summarizeContextUsage(value: unknown, localizer?: PresentationLocalizer): {
  title: string;
  detail: string;
  rows: Array<{ label: string; value: string }>;
} {
  const title = presentationText(localizer, 'session.presentation.controls.context.title', 'Context usage');
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      title,
      detail: presentationText(localizer, 'session.presentation.controls.context.unavailable', '暂无上下文数据'),
      rows: [],
    };
  }
  const record = value as Record<string, unknown>;
  const acpEstimate = readRecord(record.textEstimate)?.scope === 'acp-host';
  const contextTokens = readNumber(record.totalTokens ?? record.contextTokens);
  const maxContextTokens = readNumber(
    record.rawMaxTokens
    ?? record.maxTokens
    ?? record.maxContextTokens
    ?? record.contextWindow,
  );
  const percent = readNumber(record.percent);
  const percentage = readNumber(record.percentage ?? record.contextPercent);
  const costUsd = readNumber(record.costUsd ?? record.totalCostUsd);
  const parts: string[] = [];
  const engineUsageUnavailable = acpEstimate && !maxContextTokens;
  if (engineUsageUnavailable) {
    parts.push(presentationText(localizer, 'session.presentation.controls.context.estimate.engineUsageUnavailable', 'Engine context usage unavailable'));
  } else if (contextTokens !== null) {
    parts.push(maxContextTokens !== null
      ? `${formatNumber(contextTokens)} / ${formatNumber(maxContextTokens)} tokens`
      : `${formatNumber(contextTokens)} tokens`);
  }
  if (!engineUsageUnavailable) {
    if (percent !== null) {
      parts.push(`${Math.round(percent > 1 ? percent : percent * 100)}%`);
    } else if (percentage !== null) {
      parts.push(`${Math.round(percentage)}%`);
    } else if (contextTokens !== null && maxContextTokens !== null && maxContextTokens > 0) {
      parts.push(`${Math.round((contextTokens / maxContextTokens) * 100)}%`);
    }
  }
  if (costUsd !== null) {
    parts.push(`$${costUsd.toFixed(4)}`);
  }
  const rows = buildContextUsageRows(record, maxContextTokens);
  rows.push(...summarizeContextTextEstimate(record.textEstimate, localizer));
  if (parts.length > 0) {
    return { title, detail: parts.join(' · '), rows };
  }
  return { title, detail: messageContentToPreview(value), rows };
}

export function summarizeContextTextEstimate(value: unknown, localizer?: PresentationLocalizer): Array<{ label: string; value: string }> {
  const estimate = readRecord(value);
  if (estimate?.method !== 'text-heuristic') return [];
  const labels: Record<string, string> = {
    delivery: 'Answer delivery', host: 'Cindy instructions', plugins: 'Plugin catalogue',
    memoryRules: 'Memory instructions', memoryIndex: 'Memory index', profile: 'Buddy profile',
    user: 'User instructions', directories: 'Additional directories', native: 'Pi instructions',
    skills: 'Skill catalogue', project: 'Project instructions', tools: 'Tool definitions',
    messages: 'Conversation text', other: 'Other instructions',
  };
  const rows = readRecordArray(estimate.items).flatMap((item) => {
    const source = readString(item.source);
    const tokens = readNumber(item.tokens);
    if (!source || !Object.hasOwn(labels, source) || tokens === null || tokens <= 0) return [];
    const formattedTokens = formatNumber(tokens);
    return [{
      label: presentationText(localizer, `session.presentation.controls.context.estimate.${source}`, labels[source]),
      value: source === 'tools' && typeof estimate.mcpCatalogTrimmed === 'boolean'
        ? presentationText(localizer,
          `session.presentation.controls.context.estimate.${estimate.mcpCatalogTrimmed ? 'mcpTrimmed' : 'mcpUntrimmed'}`,
          estimate.mcpCatalogTrimmed ? `≈ ${formattedTokens} tokens (12 KB projection applied)` : `≈ ${formattedTokens} tokens (full declarations)`,
          { tokens: formattedTokens })
        : `≈ ${formattedTokens} tokens`,
    }];
  });
  if (!rows.length && estimate.scope !== 'acp-host') return [];
  return [{
    label: presentationText(localizer, 'session.presentation.controls.context.estimate.title', 'Text estimates'),
    value: estimate.scope === 'acp-host'
      ? presentationText(localizer, 'session.presentation.controls.context.estimate.acpNote',
        'Estimate of Cindy-supplied and visible text. Excludes engine instructions and tools, internal compressed history, and actual tokenization. Displayed separately from reported input and context totals.')
      : presentationText(localizer, 'session.presentation.controls.context.estimate.note',
      'Estimated from current text, not model tokenization. Excludes images and provider formatting; does not add up to the native total.'),
  }, ...rows];
}

export function summarizeAccountRateLimits(
  value: unknown,
  nowMs: number,
  localizer?: PresentationLocalizer,
  resetLabel?: (resetsAt: number, windowMinutes: number | null) => string | null,
): {
  rows: Array<{ label: string; value: string }>;
} | null {
  const record = readRecord(value);
  if (!record) return null;
  const rows: Array<{ label: string; value: string }> = [];

  const planType = readString(record.planType);
  if (planType) {
    rows.push({
      label: presentationText(localizer, 'session.presentation.controls.rateLimit.plan', '套餐'),
      value: formatPlanTypeLabel(planType),
    });
  }

  for (const window of [readRecord(record.primary), readRecord(record.secondary)]) {
    if (!window) continue;
    const usedPercent = readNumber(window.usedPercent);
    if (usedPercent === null) continue;
    const used = Math.min(100, Math.max(0, usedPercent));
    const parts = [
      presentationText(localizer, 'session.presentation.controls.rateLimit.remaining', `剩余 ${formatRateLimitPercent(100 - used)}`, {
        percent: formatRateLimitPercent(100 - used),
      }),
      presentationText(localizer, 'session.presentation.controls.rateLimit.used', `已用 ${formatRateLimitPercent(used)}`, {
        percent: formatRateLimitPercent(used),
      }),
    ];
    const resetsAt = readNumber(window.resetsAt);
    if (resetLabel && resetsAt !== null && resetsAt > 0 && resetsAt * 1000 <= nowMs) continue;
    const countdownLabel =
      resetLabel && resetsAt !== null && resetsAt > 0
        ? resetLabel(resetsAt, readNumber(window.windowMinutes))
        : null;
    if (!resetLabel) {
      const resetText = formatRateLimitResetAt(resetsAt, nowMs, localizer);
      if (resetText) {
        parts.push(presentationText(localizer, 'session.presentation.controls.rateLimit.resetsAt', `${resetText} 重置`, {
          time: resetText,
        }));
      }
    }
    rows.push({
      label: countdownLabel ?? rateLimitWindowLabel(readNumber(window.windowMinutes), localizer),
      value: parts.join(' · '),
    });
  }

  const reached = readString(record.rateLimitReachedType);
  if (reached && !reached.includes('credits_depleted')) {
    rows.push({
      label: presentationText(localizer, 'session.presentation.controls.rateLimit.status', '状态'),
      value: presentationText(localizer, 'session.presentation.controls.rateLimit.reached', '已触发账号限额'),
    });
  }

  return rows.length > 0 ? { rows } : null;
}

export interface CodexRateLimitResetSummary {
  rows: Array<{ label: string; value: string }>;
  hasResetCreditCount: boolean;
  earliestExpiryAt: number | null;
  availableCount: number;
  canReset: boolean;
  shouldPrompt: boolean;
}

export function summarizeCodexRateLimitReset(
  value: MobileCodexRateLimitsResult | null,
  nowMs: number,
  localizer?: PresentationLocalizer,
): CodexRateLimitResetSummary | null {
  if (!value) return null;
  const rows: Array<{ label: string; value: string }> = [];
  if (value.account.email) {
    rows.push({
      label: presentationText(localizer, 'session.presentation.controls.rateLimit.account', '账号'),
      value: value.account.email,
    });
  }
  if (value.account.accountId) rows.push({ label: 'Workspace', value: value.account.accountId });

  const hasResetCreditCount = Boolean(value.rateLimitResetCredits);
  const availableCount = Math.max(0, Math.floor(value.rateLimitResetCredits?.availableCount ?? 0));
  if (hasResetCreditCount) {
    rows.push({
      label: presentationText(localizer, 'session.presentation.controls.rateLimit.availableResets', '可用重置'),
      value: presentationText(localizer, 'session.presentation.controls.rateLimit.resetCount', `${availableCount} 次`, {
        count: availableCount,
      }),
    });
  }

  const earliestExpiryAt = value.resetOffer?.expiresAt ?? earliestCreditExpiry(
    value.rateLimitResetCredits?.credits ?? null,
  );
  const expiryText = formatRateLimitResetAt(earliestExpiryAt, nowMs, localizer);
  if (expiryText) {
    rows.push({
      label: presentationText(localizer, 'session.presentation.controls.rateLimit.earliestExpiry', '最早过期'),
      value: expiryText,
    });
  }

  const snapshots = [
    value.rateLimits,
    ...Object.values(value.rateLimitsByLimitId ?? {}),
  ];
  const shouldPrompt = snapshots.some((snapshot) => {
    const reached = readString(snapshot.rateLimitReachedType);
    if (reached?.includes('credits_depleted')) return false;
    if (reached) return true;
    return [snapshot.primary, snapshot.secondary].some((window) => {
      const used = readNumber(window?.usedPercent);
      return used !== null && used >= 100;
    });
  });

  return {
    rows,
    hasResetCreditCount,
    earliestExpiryAt,
    availableCount,
    shouldPrompt,
    canReset: availableCount > 0
      && Boolean(value.resetOffer),
  };
}

function earliestCreditExpiry(
  credits: MobileCodexRateLimitResetCredit[] | null,
): number | null {
  if (!credits) return null;
  const expiries = credits
    .filter((credit) => credit.status === 'available')
    .map((credit) => credit.expiresAt)
    .filter((expiresAt): expiresAt is number => typeof expiresAt === 'number' && expiresAt > 0);
  return expiries.length > 0 ? Math.min(...expiries) : null;
}

function rateLimitWindowLabel(
  minutes: number | null,
  localizer?: PresentationLocalizer,
): string {
  if (minutes === null || minutes <= 0) {
    return presentationText(localizer, 'session.presentation.controls.rateLimit.window.default', '限额');
  }
  if (minutes % (24 * 60) === 0 && minutes < 7 * 24 * 60) {
    const count = minutes / (24 * 60);
    return presentationText(localizer, 'session.presentation.controls.rateLimit.window.days', `${count}天`, { count });
  }
  if (minutes >= 7 * 24 * 60) {
    return presentationText(localizer, 'session.presentation.controls.rateLimit.window.week', '周');
  }
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${Math.round(minutes)}m`;
}

function formatRateLimitPercent(value: number): string {
  if (Math.abs(value - Math.round(value)) < 0.05) return `${Math.round(value)}%`;
  return `${value.toFixed(1).replace(/\.0$/, '')}%`;
}

function formatRateLimitResetAt(
  epochSeconds: number | null,
  nowMs: number,
  localizer?: PresentationLocalizer,
): string | null {
  if (epochSeconds === null || epochSeconds <= 0) return null;
  const date = new Date(epochSeconds * 1000);
  const now = new Date(nowMs);
  const hhmm = localizer
    ? presentationTime(localizer, date)
    : `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  return sameDay
    ? hhmm
    : localizer
      ? `${presentationDate(localizer, date)} ${hhmm}`
      : `${date.getMonth() + 1}月${date.getDate()}日 ${hhmm}`;
}

function formatPlanTypeLabel(planType: string): string {
  return planType.replace(/[_-]+/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase());
}

function readNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readRecordArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const record = readRecord(item);
    return record ? [record] : [];
  });
}

function buildContextUsageRows(
  record: Record<string, unknown>,
  maxTokens: number | null,
): Array<{ label: string; value: string }> {
  const rows: Array<{ label: string; value: string }> = [];
  const model = readString(record.model);
  if (model) rows.push({ label: 'model', value: model });

  for (const category of readRecordArray(record.categories)) {
    const tokens = readNumber(category.tokens) ?? 0;
    if (tokens <= 0) continue;
    const suffix = category.isDeferred === true ? ' · deferred' : '';
    rows.push({
      label: categoryLabel(readString(category.name) ?? 'category'),
      value: `${formatNumber(tokens)} tokens${formatTokenPercent(tokens, maxTokens)}${suffix}`,
    });
  }

  appendTokenListSummary(rows, 'MCP tools', readRecordArray(record.mcpTools), (item) => {
    const server = readString(item.serverName);
    const name = readString(item.name);
    const label = [server, name].filter(Boolean).join('/');
    return item.isLoaded === false ? `${label} deferred` : label;
  });
  appendTokenListSummary(rows, 'System tools', readRecordArray(record.systemTools), (item) => readString(item.name));
  appendTokenListSummary(rows, 'Deferred tools', readRecordArray(record.deferredBuiltinTools), (item) => readString(item.name));
  appendTokenListSummary(rows, 'System prompt', readRecordArray(record.systemPromptSections), (item) => readString(item.name));
  appendTokenListSummary(rows, 'Memory files', readRecordArray(record.memoryFiles), (item) => {
    const path = readString(item.path);
    const type = readString(item.type);
    return [path ? lastPathPart(path) : null, type].filter(Boolean).join(' · ');
  });
  appendTokenListSummary(rows, 'Custom agents', readRecordArray(record.agents), (item) =>
    [readString(item.agentType), readString(item.source)].filter(Boolean).join(' · '));

  const skills = readRecord(record.skills);
  if (skills) {
    const included = readNumber(skills.includedSkills) ?? 0;
    const total = readNumber(skills.totalSkills) ?? 0;
    const tokens = readNumber(skills.tokens) ?? 0;
    const topSkills = readRecordArray(skills.skillFrontmatter)
      .slice(0, 3)
      .map((item) => [readString(item.name), readString(item.source)].filter(Boolean).join(' · '))
      .filter(Boolean);
    rows.push({
      label: 'Skills',
      value: [
        `${included} / ${total}`,
        tokens > 0 ? `${formatNumber(tokens)} tokens` : '',
        topSkills.join(', '),
      ].filter(Boolean).join(' · '),
    });
  }

  const slashCommands = readRecord(record.slashCommands);
  if (slashCommands) {
    const included = readNumber(slashCommands.includedCommands) ?? 0;
    const total = readNumber(slashCommands.totalCommands) ?? 0;
    const tokens = readNumber(slashCommands.tokens) ?? 0;
    rows.push({
      label: 'Slash commands',
      value: [
        `${included} / ${total}`,
        tokens > 0 ? `${formatNumber(tokens)} tokens` : '',
      ].filter(Boolean).join(' · '),
    });
  }

  const messageBreakdown = readRecord(record.messageBreakdown);
  if (messageBreakdown) {
    appendMetricRow(rows, 'User messages', messageBreakdown.userMessageTokens);
    appendMetricRow(rows, 'Assistant messages', messageBreakdown.assistantMessageTokens);
    appendMetricRow(rows, 'Tool calls', messageBreakdown.toolCallTokens);
    appendMetricRow(rows, 'Tool results', messageBreakdown.toolResultTokens);
    appendMetricRow(rows, 'Attachments', messageBreakdown.attachmentTokens);
    appendMetricRow(rows, 'Redirected context', messageBreakdown.redirectedContextTokens);
    appendMetricRow(rows, 'Unattributed', messageBreakdown.unattributedTokens);
    appendTokenListSummary(rows, 'Tool types', readRecordArray(messageBreakdown.toolCallsByType), (item) => readString(item.name), [
      'callTokens',
      'resultTokens',
    ]);
    appendTokenListSummary(rows, 'Attachment types', readRecordArray(messageBreakdown.attachmentsByType), (item) => readString(item.name));
  }

  const apiUsage = readRecord(record.apiUsage);
  if (apiUsage) {
    appendMetricRow(rows, 'API input', apiUsage.input_tokens);
    if (apiUsage.cacheUsageUnavailable === true) {
      rows.push({ label: 'Cache create', value: '—' }, { label: 'Cache read', value: '—' });
    } else {
      appendMetricRow(rows, 'Cache create', apiUsage.cache_creation_input_tokens);
      appendMetricRow(rows, 'Cache read', apiUsage.cache_read_input_tokens);
    }
    appendMetricRow(rows, 'API output', apiUsage.output_tokens);
  }

  return rows;
}

function appendMetricRow(
  rows: Array<{ label: string; value: string }>,
  label: string,
  value: unknown,
) {
  const tokens = readNumber(value) ?? 0;
  if (tokens <= 0) return;
  rows.push({ label, value: `${formatNumber(tokens)} tokens` });
}

function appendTokenListSummary(
  rows: Array<{ label: string; value: string }>,
  label: string,
  items: Record<string, unknown>[],
  itemLabel: (item: Record<string, unknown>) => string | null,
  tokenKeys: string[] = ['tokens'],
) {
  if (items.length === 0) return;
  const tokens = items.reduce((sum, item) => {
    const itemTokens = tokenKeys.reduce((innerSum, key) => innerSum + (readNumber(item[key]) ?? 0), 0);
    return sum + itemTokens;
  }, 0);
  const topLabels = items.map(itemLabel).filter((item): item is string => !!item).slice(0, 3);
  rows.push({
    label,
    value: [
      tokens > 0 ? `${formatNumber(tokens)} tokens` : '',
      `${items.length} items`,
      topLabels.join(', '),
    ].filter(Boolean).join(' · '),
  });
}

function formatTokenPercent(tokens: number, maxTokens: number | null): string {
  if (!maxTokens || maxTokens <= 0) return '';
  return ` · ${((tokens / maxTokens) * 100).toFixed(1)}%`;
}

function categoryLabel(name: string): string {
  const labels: Record<string, string> = {
    'System prompt': 'System prompt',
    'System tools': 'System tools',
    '[ANT-ONLY] System tools': 'System tools',
    'MCP tools': 'MCP tools',
    'MCP tools (deferred)': 'MCP tools deferred',
    'System tools (deferred)': 'System tools deferred',
    'Custom agents': 'Custom agents',
    'Memory files': 'Memory files',
    Skills: 'Skills',
    Messages: 'Messages',
    'Autocompact buffer': 'Autocompact buffer',
    'Compact buffer': 'Compact buffer',
    'Free space': 'Free space',
  };
  return labels[name] ?? name;
}

function lastPathPart(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

const COMPACT_UNITS: ReadonlyArray<{ divisor: number; suffix: string }> = [
  { divisor: 1000, suffix: 'k' },
  { divisor: 1_000_000, suffix: 'M' },
  { divisor: 1_000_000_000, suffix: 'B' },
];

const COMPACT_CARRY_TENTHS = 10_000;

function formatCompactNumber(value: number): string {
  const rounded = Math.round(value);
  if (rounded < COMPACT_UNITS[0].divisor) return String(rounded);
  for (const { divisor, suffix } of COMPACT_UNITS) {
    if (Math.round((rounded * 10) / divisor) < COMPACT_CARRY_TENTHS) {
      return `${formatOneDecimal(rounded, divisor)}${suffix}`;
    }
  }
  const largest = COMPACT_UNITS[COMPACT_UNITS.length - 1];
  return `${formatOneDecimal(rounded, largest.divisor)}${largest.suffix}`;
}

function formatOneDecimal(value: number, divisor: number): string {
  const tenths = Math.round((value * 10) / divisor);
  if (tenths % 10 === 0) return String(tenths / 10);
  return `${Math.floor(tenths / 10)}.${tenths % 10}`;
}

function formatPercent(value: number): string {
  return `${value >= 10 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, '')}%`;
}

function formatUsd(value: number): string {
  if (value >= 10) return `$${Math.round(value)}`;
  if (value >= 0.01) return `$${value.toFixed(2)}`;
  if (value >= 0.001) return `$${value.toFixed(3)}`;
  return '<$0.001';
}

function formatNumber(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}
