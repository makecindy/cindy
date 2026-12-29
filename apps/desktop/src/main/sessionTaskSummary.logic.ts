import { stripGoalVerdictBlock } from '@cindy/maker-shared/goal-verdict';
import { projectPersistedAgentFacingUserText } from '@cindy/maker-shared/agent-input-projection';
import { isSyntheticTriggerText } from '../shared/interruptedTurn.js';
import { isStructuredUserContentObject } from '../shared/messageContentShape.js';

export const SUMMARY_MAX_CHARS = 26;
export const SUMMARY_SHORT_MAX_CHARS = 16;
export const SUMMARY_STALE_MAX_CHARS = 11;

export const STALE_DEMOTE_MS = 24 * 60 * 60 * 1000;
export const STALE_SHORT_MS = 3 * 24 * 60 * 60 * 1000;

export const TIER_SHORT_MAX_MESSAGES = 60;
export const TIER_LONG_MIN_MESSAGES = 200;

export type SummaryTier = 'short' | 'long' | 'auto' | 'stale';

export const TIER_DIRECTIVE: Record<SummaryTier, string> = {
  short: '本任务使用短档:不超过12字。',
  long: '本任务是重度使用的会话,优先使用长档(18~26字);例外:如果会话本质是重复的单次简单操作(如反复生图、批量翻译),仍用短档。',
  auto: '请按上面的档位说明,根据会话内容自行判断用短档还是长档。',
  stale:
    '本任务很久没有活动了:用超短档,不超过8字,几个词点出任务即可(如"生成海报。""术语表方案。")。',
};

export function maxCharsForTier(tier: SummaryTier): number {
  return tier === 'stale'
    ? SUMMARY_STALE_MAX_CHARS
    : tier === 'short'
      ? SUMMARY_SHORT_MAX_CHARS
      : SUMMARY_MAX_CHARS;
}

export const SUMMARY_PROMPT = (
  title: string,
  userMsg: string,
  assistantMsg: string,
  tier: SummaryTier,
) =>
  `你在为任务卡片生成状态摘要。用与会话内容相同的语言直接输出摘要本身(以句号结尾,不要引号,不要任何前缀)。直接说任务与进展,禁止"根据对话内容""这是一个关于…的任务"这类元描述。

档位说明(摘要长短不一是刻意的,卡片靠它错落排版):
- 短档:不超过12字,一句短话说清在做什么或最近一轮结果。示例:"生成赛博朋克海报。"、"数据源暂无新内容。"
- 长档:18~26字,一句话概括任务目标 + 当前进展,绝对不要超过26字,不要罗列细节。示例:"重构 Prompt 模板,完成 3/5 模块。"

${TIER_DIRECTIVE[tier]}

注意:用户最近的要求可能只是简短确认(如"好了""可以"),此时根据任务标题和助手答复概括任务本身,绝不要复述寒暄或确认语。

任务标题: ${title}
用户最近的要求: ${userMsg.slice(0, 300)}
助手最近的答复: ${assistantMsg.slice(0, 600)}`;

export function extractText(raw: string | null | undefined, role: string): string {
  if (!raw) return '';
  const guard = (text: string): string => {
    if (isSyntheticTriggerText(text)) return '';
    return role === 'assistant' ? stripGoalVerdictBlock(text) : text;
  };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'string') return guard(raw === raw.trim() ? parsed : raw);
    if (role === 'user' && isStructuredUserContentObject(parsed) && 'text' in parsed) {
      const projected = projectPersistedAgentFacingUserText(parsed);
      if (projected !== null) return guard(projected);
      const text = (parsed as { text?: unknown }).text;
      return typeof text === 'string' ? guard(text) : '';
    }
    if (
      (role === 'assistant' || role === 'user') &&
      (typeof parsed === 'number' || typeof parsed === 'boolean' || parsed === null)
    ) {
      return guard(raw);
    }
    return '';
  } catch {
    return typeof raw === 'string' ? guard(raw) : '';
  }
}

export function sanitize(text: string, maxChars: number): string {
  const cleaned = text
    .replace(/^["'「『""]+|["'」』""]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  const minKeep = Math.floor(maxChars * 0.75);
  const head = cleaned.slice(0, maxChars);
  const lastEnd = Math.max(
    head.lastIndexOf('。'),
    head.lastIndexOf('！'),
    head.lastIndexOf('？'),
    head.lastIndexOf('!'),
    head.lastIndexOf('?'),
    head.lastIndexOf('.'),
  );
  if (lastEnd >= minKeep) return head.slice(0, lastEnd + 1);
  const lastClause = Math.max(
    head.lastIndexOf('，'),
    head.lastIndexOf('、'),
    head.lastIndexOf('；'),
    head.lastIndexOf(','),
    head.lastIndexOf(';'),
  );
  return lastClause >= minKeep ? `${head.slice(0, lastClause)}。` : head;
}

export function isScheduledSession(source: string | null | undefined, title: string): boolean {
  return source === 'scheduler' || title.startsWith('[Schedule] ');
}

export function pickTier(args: {
  inactiveMs: number;
  messageCount: number;
  isScheduled: boolean;
}): SummaryTier {
  const { inactiveMs, messageCount, isScheduled } = args;
  if (inactiveMs >= STALE_SHORT_MS) return 'stale';
  if (inactiveMs >= STALE_DEMOTE_MS) return 'short';
  if (isScheduled) return 'short';
  if (messageCount >= TIER_LONG_MIN_MESSAGES) return 'long';
  if (messageCount <= TIER_SHORT_MAX_MESSAGES) return 'short';
  return 'auto';
}

export function hasSummarizableMaterial(userMsg: string, assistantMsg: string): boolean {
  return Boolean(userMsg || assistantMsg);
}

export function shouldGeneratePinnedCardSummary(args: {
  status: string;
  pinnedAt: number | string | null | undefined;
  pinnedSectionIsCard: boolean;
}): boolean {
  return args.status === 'active' && args.pinnedAt != null && args.pinnedSectionIsCard;
}

export function shouldVoidSummaryAfterGenerationAttempt(args: {
  wroteFresh: boolean;
  pinnedSectionIsCard: boolean;
}): boolean {
  return !args.wroteFresh && !args.pinnedSectionIsCard;
}

export function nonCardTurnDisplayPatch(preview: string | null): {
  summary: null;
  preview: string | null;
} {
  return { summary: null, preview };
}

export function sessionListPreviewPatch(preview: string | null): {
  preview: string | null;
} {
  return { preview };
}

export function shouldForceGenerateOnClear(args: {
  pinnedSectionIsCard: boolean;
  sessionGenerateInFlight: boolean;
}): boolean {
  return args.pinnedSectionIsCard && !args.sessionGenerateInFlight;
}

export function shouldScheduleForceGenerateAfterInFlight(args: {
  pinnedSectionIsCard: boolean;
  sessionGenerateInFlight: boolean;
}): boolean {
  return args.pinnedSectionIsCard && args.sessionGenerateInFlight;
}
