import { stripStrictGoalVerdictBlock } from '@cindy/maker-shared/goal-verdict';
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

async function listMarkdownSectionsNewestFirst(sessionId: string): Promise<string[]> {
  const sections: string[] = [];
  const pendingVerdicts: { index: number; visible: string }[] = [];
  let olderMessagesInGoal = false;
  const seenCursors = new Set<string>();
  let cursor: { before?: string; beforeTs?: number } = {};
  for (;;) {
    const page = await listMessagesFor(sessionId, { limit: MESSAGE_PAGE_LIMIT, ...cursor });
    for (const message of page) {
      const meta = message.agentMeta;
      if (message.role === 'assistant' && meta?.goalCompletion) {
        pendingVerdicts.length = 0;
        olderMessagesInGoal = true;
      }
      if ((message.role === 'user' && meta?.goalObjective) || (message.role === 'assistant' && meta?.goalNotice)) {
        for (const { index, visible } of pendingVerdicts) sections[index] = visible;
        pendingVerdicts.length = 0;
        olderMessagesInGoal = meta.goalObjective?.updated ?? true;
      }
      const heading =
        message.role === 'user' ? 'User' : message.role === 'assistant' ? 'Cindy' : null;
      if (!heading) continue;
      const text = sessionMessageDisplayText(message, 'markdown', olderMessagesInGoal ? 'hide' : 'preserve');
      if (!text) continue;
      if (!olderMessagesInGoal && message.role === 'assistant') {
        const visible = stripStrictGoalVerdictBlock(text);
        if (visible !== text) {
          pendingVerdicts.push({ index: sections.length, visible: visible ? `## Cindy\n\n${visible}` : '' });
        }
      }
      sections.push(`## ${heading}\n\n${text}`);
    }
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
  return sections.filter(Boolean);
}

function forkErrorMessage(error: unknown, t: (key: string) => string): string {
  const code = error instanceof ApiError ? error.code : 'UNKNOWN';
  if (code === 'FORK_UNSUPPORTED_HISTORY') return t('chat.userMessage.forkErrors.unsupportedHistory');
  if (code === 'NO_PRIOR_ASSISTANT') return t('chat.userMessage.forkErrors.noPriorAssistant');
  if (code === 'SOURCE_NEVER_RAN') return t('chat.userMessage.forkErrors.sourceNeverRan');
  return t('chat.userMessage.forkErrors.generic');
}
