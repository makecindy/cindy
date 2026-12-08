import { useEffect, useRef } from 'react';

import { makerChatStore, type AgentStatus, type ChatMessage } from '@/lib/makerChatStore';

import { wasFileChangedInLastTurn } from '../../lib/lastTurnChangedFiles';
import { fileUrlToAbsPath, isLocalHtmlFileUrl } from '../../lib/openInSidebarBrowser';

export interface UseLocalHtmlAutoReloadOptions {
  sessionId: string;
  workdir: string;
  url: string;
  reload: () => void;
  enabled?: boolean;
}

function isTurnRunning(status: AgentStatus): boolean {
  return status.isRunning && status.sideTaskRunning !== true;
}

function latestUserMessageIndex(messages: readonly ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'user') return i;
  }
  return 0;
}

export function useLocalHtmlAutoReload({
  sessionId,
  workdir,
  url,
  reload,
  enabled = true,
}: UseLocalHtmlAutoReloadOptions): void {
  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  useEffect(() => {
    if (!enabled || !isLocalHtmlFileUrl(url)) return;
    const absPath = fileUrlToAbsPath(url);
    if (!absPath) return;

    const initialSnapshot = makerChatStore.getSnapshot(sessionId);
    let wasRunning = isTurnRunning(initialSnapshot.agentStatus);
    let priorMessageIds = new Set(initialSnapshot.messages.slice(0, wasRunning
      ? latestUserMessageIndex(initialSnapshot.messages)
      : initialSnapshot.messages.length).map(message => message.clientId));
    return makerChatStore.subscribe(sessionId, () => {
      const snapshot = makerChatStore.getSnapshot(sessionId);
      const running = isTurnRunning(snapshot.agentStatus);
      if (!wasRunning && running) {
        priorMessageIds = new Set(snapshot.messages.map(message => message.clientId));
      } else if (wasRunning && !running) {
        const currentTurnMessages = snapshot.messages.filter(message => !priorMessageIds.has(message.clientId));
        if (wasFileChangedInLastTurn(currentTurnMessages, workdir, absPath)) {
          reloadRef.current();
        }
        priorMessageIds.clear();
      }
      wasRunning = running;
    });
  }, [enabled, sessionId, url, workdir]);
}
