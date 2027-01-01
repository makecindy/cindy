import { projectAcpLocations } from '@cindy/maker-shared/message-normalize';
import { BotGroupProcessEntries } from './BotGroupProcess';
import { isBotGroupProcessMessageVisible, type BotGroupProcessMessage } from '../../../shared/botGroupChat';
import { useRemoteSessionSync } from '@/features/cc-agent/hooks/useRemoteSessionSync';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';

import { makerChatStore, type ChatMessage } from '@/lib/makerChatStore';
import { cn } from '@/lib/utils';
import { isBotGroupNoReplyPrefix } from '../../../shared/botGroupChat';

export function botGroupLiveTail(text: string, lines: number): string {
  if (isBotGroupNoReplyPrefix(text)) return '';
  return text.split('\n').map((line) => line.trim()).filter(Boolean).slice(-lines).join('\n');
}

export function botGroupWorkPreview(state: {
  streamingText: string;
  messages: readonly ChatMessage[];
  agentStatus: { startedAt: number | null };
}, lines: number): string {
  if (state.streamingText.trim()) return botGroupLiveTail(state.streamingText, lines);
  const since = state.agentStatus.startedAt;
  if (since === null) return '';
  for (let i = state.messages.length - 1; i >= 0; i--) {
    const message = state.messages[i]!;
    const createdAt = message.createdAt ? Date.parse(message.createdAt) : NaN;
    if (message.role !== 'assistant' || message.assistantPhase !== 'commentary'
      || message.botPrivateReply || message.failedSamplingAttempt || !Number.isFinite(createdAt) || createdAt < since) continue;
    return botGroupLiveTail(message.content, lines);
  }
  return '';
}

export function BotGroupLivePreview({ sessionId, lines = 2, className }: { sessionId: string; lines?: number; className?: string }) {
  const subscribe = useCallback((listener: () => void) => makerChatStore.subscribe(sessionId, listener), [sessionId]);
  const read = useCallback(() => botGroupWorkPreview(makerChatStore.getSnapshot(sessionId), lines), [sessionId, lines]);
  const tail = useSyncExternalStore(subscribe, read, read);
  if (!tail) return null;
  return (
    <div data-testid="bot-group-live-preview" className={cn('flex min-w-0 flex-col text-13 leading-5 text-[var(--text-secondary)]', className)}>
      {tail.split('\n').map((line, index) => (
        <span key={index} className="min-w-0 truncate">{line}</span>
      ))}
    </div>
  );
}

const EMPTY_PROCESS_NOTES: readonly BotGroupProcessMessage[] = [];

export function BotGroupProcessNotes({ sessionId, executionId, since }: { sessionId: string; executionId?: string; since: number }) {
  useEffect(() => makerChatStore.pinVisibleSurfaceSession(sessionId), [sessionId]);
  const subscribe = useCallback((listener: () => void) => makerChatStore.subscribe(sessionId, listener), [sessionId]);
  const cacheRef = useRef<{ source: readonly ChatMessage[] | null; since: number; projected: readonly BotGroupProcessMessage[] }>({
    source: null,
    since,
    projected: EMPTY_PROCESS_NOTES,
  });
  const read = useCallback(() => {
    const source = makerChatStore.getSnapshot(sessionId).messages;
    if (cacheRef.current.source === source && cacheRef.current.since === since) {
      return cacheRef.current.projected;
    }
    const next: BotGroupProcessMessage[] = [];
    for (const message of source) {
      if (!isBotGroupProcessMessageVisible({ ...message, agentMeta: message })
        || !message.createdAt || Date.parse(message.createdAt) < since) continue;
      next.push({
        clientId: message.clientId,
        role: message.role,
        createdAt: message.createdAt,
        toolUseId: message.toolUseId,
        content: message.role === 'tool_use' ? {
          toolName: message.toolName, input: message.toolInput, mcpToolName: message.mcpToolName,
          acpKind: message.acp?.kind, ...projectAcpLocations(message.acp?.path, () => true),
          mobilePayloadProjected: message.acp?.legacyCommandPreview,
        } : message.role === 'thinking' ? '' : message.content,
        agentMeta: {
          assistantPhase: message.assistantPhase,
          turnCompleted: message.turnCompleted,
          ...(typeof message.toolResultIsError === 'boolean' ? { toolResultIsError: message.toolResultIsError } : {}),
        },
      });
    }
    const projected = next.length === 0 ? EMPTY_PROCESS_NOTES : next;
    cacheRef.current = { source, since, projected };
    return projected;
  }, [sessionId, since]);
  const messages = useSyncExternalStore(subscribe, read, read);
  return <BotGroupProcessEntries messages={messages} id={`group-process:${executionId ?? sessionId}`} running />;
}

export function BotGroupRemoteProcessNotes({ sessionId, deviceId, executionId, since }: { sessionId: string; deviceId: string; executionId?: string; since: number }) {
  useLayoutEffect(() => { remoteProjectsStore.pinSessionOrigin(deviceId, sessionId); }, [deviceId, sessionId]);
  useRemoteSessionSync(sessionId, deviceId);
  return <BotGroupProcessNotes sessionId={sessionId} executionId={executionId} since={since} />;
}
