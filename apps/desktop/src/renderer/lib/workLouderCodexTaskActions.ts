import { stripStrictGoalVerdictBlock } from '@cindy/maker-shared/goal-verdict';
import type { Message } from '@/lib/ccAgent.types';
import { ApiError } from '@/lib/httpClient';
import { toast } from '@/lib/toast';
import { forkAtMessage } from '@/lib/sessionService';
import { listMessagesFor } from '@/lib/makerTransport';
import { sessionMessageDisplayText } from '@/lib/sessionMessageText';
import { emitRefresh } from '@/lib/sessionsBus';
import { getSessionDeviceId } from '@/features/device-link/remoteProjectsStore';
import { refreshRemoteDeviceSessions } from '@/features/device-link/refreshRemoteSessions';
import { createLogger } from '@/lib/logger';

const log = createLogger('workLouderCodexTaskActions');

export interface WorkLouderCodexTaskActionHost {
  navigate(path: string): void;
  t(key: string): string;
}

export async function forkCurrentTaskFromKeyboard(
  sessionId: string,
  host: WorkLouderCodexTaskActionHost,
): Promise<void> {
  try {
    const messages = await listRecentMessages(sessionId);
    const latestAssistant = messages.find(
      (message) => message.role === 'assistant' && message.clientId,
    );
    if (!latestAssistant?.clientId) {
      toast.error(host.t('chat.userMessage.forkErrors.noPriorAssistant'));
      return;
    }
    const newSession = await forkAtMessage(sessionId, latestAssistant.clientId);
    emitRefresh();
    const deviceId = getSessionDeviceId(sessionId);
    if (deviceId) await refreshRemoteDeviceSessions(deviceId);
    host.navigate(`/cc-agent/${newSession.id}`);
  } catch (error) {
    log.warn('fork from keyboard failed', error);
    toast.error(forkErrorMessage(error, host.t));
  }
}

export async function copyCurrentTaskMarkdown(
  sessionId: string,
  host: WorkLouderCodexTaskActionHost,
): Promise<void> {
  try {
    const sections = await listMarkdownSectionsNewestFirst(sessionId);
    if (sections.length === 0) {
      toast.warning(host.t('settings.shortcuts.workLouderCodex.commands.copyConversationMarkdown.empty'));
      return;
    }
    await navigator.clipboard.writeText(sections.reverse().join('\n\n').trimEnd());
    toast.success(host.t('settings.shortcuts.workLouderCodex.commands.copyConversationMarkdown.copied'));
  } catch (error) {
    log.warn('copy conversation markdown failed', error);
    toast.error(host.t('settings.shortcuts.workLouderCodex.commands.copyConversationMarkdown.failed'));
  }
}

const MESSAGE_PAGE_LIMIT = 100;

async function listRecentMessages(
  sessionId: string,
): Promise<Awaited<ReturnType<typeof listMessagesFor>>> {
  return listMessagesFor(sessionId, { limit: MESSAGE_PAGE_LIMIT });
}

export type GoalVerdictMode = 'hide' | 'preserve';

export interface GoalVerdictMarkdownTracker {
  observe(message: Message): GoalVerdictMode;
  record(section: string | null, hiddenSection?: string | null): void;
  finish(): string[];
}

export function createGoalVerdictMarkdownTracker(): GoalVerdictMarkdownTracker {
  const sections: string[] = [];
  const pendingVerdicts: { index: number; visible: string }[] = [];
  let olderMessagesInGoal = false;

  return {
    observe(message: Message): GoalVerdictMode {
      const meta = message.agentMeta;
      if (message.role === 'assistant' && meta?.goalCompletion) {
        pendingVerdicts.length = 0;
        olderMessagesInGoal = true;
      }
      if (
        (message.role === 'user' && meta?.goalObjective) ||
        (message.role === 'assistant' && meta?.goalNotice)
      ) {
        for (const { index, visible } of pendingVerdicts) sections[index] = visible;
        pendingVerdicts.length = 0;
        olderMessagesInGoal = meta.goalObjective?.updated ?? true;
      }
      return olderMessagesInGoal ? 'hide' : 'preserve';
    },
    record(section: string | null, hiddenSection?: string | null): void {
      if (!section) return;
      if (!olderMessagesInGoal && hiddenSection !== undefined && hiddenSection !== section) {
        pendingVerdicts.push({ index: sections.length, visible: hiddenSection ?? '' });
      }
      sections.push(section);
    },
    finish(): string[] {
      return sections.filter(Boolean);
    },
  };
}

export async function forEachTaskMessagePageNewestFirst(
  sessionId: string,
  visit: (page: Message[]) => boolean | void | Promise<boolean | void>,
): Promise<boolean> {
  const seenCursors = new Set<string>();
  let cursor: { before?: string; beforeTs?: number } = {};
  for (;;) {
    const page = await listMessagesFor(sessionId, { limit: MESSAGE_PAGE_LIMIT, ...cursor });
    if ((await visit(page)) === false) return false;
    const hasMore =
      page.length >= MESSAGE_PAGE_LIMIT || page.some((row) => row.agentMeta?.remoteRowsTrimmed === true);
    if (!hasMore) break;
    const oldest = page[page.length - 1];
    if (!oldest?.id || seenCursors.has(oldest.id)) {
      throw new Error('Conversation history cursor did not advance');
    }
    seenCursors.add(oldest.id);
    const nextBeforeTs = Date.parse(oldest.createdAt);
    cursor = {
      before: oldest.id,
      ...(Number.isFinite(nextBeforeTs) ? { beforeTs: nextBeforeTs } : {}),
    };
  }
  return true;
}

async function listMarkdownSectionsNewestFirst(sessionId: string): Promise<string[]> {
  const tracker = createGoalVerdictMarkdownTracker();
  await forEachTaskMessagePageNewestFirst(sessionId, (page) => {
    for (const message of page) {
      const goalVerdicts = tracker.observe(message);
      const heading =
        message.role === 'user' ? 'User' : message.role === 'assistant' ? 'Cindy' : null;
      if (!heading) continue;
      const text = sessionMessageDisplayText(message, 'markdown', goalVerdicts);
      if (!text) continue;
      let hiddenSection: string | null | undefined;
      if (goalVerdicts === 'preserve' && message.role === 'assistant') {
        const visible = stripStrictGoalVerdictBlock(text);
        if (visible !== text) {
          hiddenSection = visible ? `## Cindy\n\n${visible}` : '';
        }
      }
      tracker.record(`## ${heading}\n\n${text}`, hiddenSection);
    }
  });
  return tracker.finish();
}

function forkErrorMessage(error: unknown, t: (key: string) => string): string {
  const code = error instanceof ApiError ? error.code : 'UNKNOWN';
  if (code === 'FORK_UNSUPPORTED_HISTORY') return t('chat.userMessage.forkErrors.unsupportedHistory');
  if (code === 'NO_PRIOR_ASSISTANT') return t('chat.userMessage.forkErrors.noPriorAssistant');
  if (code === 'SOURCE_NEVER_RAN') return t('chat.userMessage.forkErrors.sourceNeverRan');
  return t('chat.userMessage.forkErrors.generic');
}
