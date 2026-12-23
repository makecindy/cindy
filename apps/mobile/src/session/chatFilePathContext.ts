import { createContext, useContext, useLayoutEffect, useMemo } from 'react';

import type { RemotePathStatFn } from '@/session/remotePathVerdict';

export interface ChatFilePathTarget {
  kind: 'file' | 'directory';
  relPath: string | null;
  absPath: string;
  line?: number;
  scope?: { sessionId: string; workdir: string };
}

export interface ChatFilePathContextValue {
  deviceId: string;
  sessionId: string;
  workdir: string;
  remoteHostId?: string;
  statPath: RemotePathStatFn;
  onOpenPath: (target: ChatFilePathTarget) => void;
  onLongPressPath?: (target: ChatFilePathTarget) => void;
}

export const ChatFilePathContext = createContext<ChatFilePathContextValue | null>(null);

interface MarkdownLinkActivation {
  active: boolean;
  pendingMail: Set<string>;
}

export const MarkdownLinkActivationContext = createContext<MarkdownLinkActivation | null>(null);

export function useMarkdownLinkActivation(enabled: boolean, revision: string): MarkdownLinkActivation | null {
  const task = useContext(ChatFilePathContext);
  const scope = useMemo(() => enabled ? { active: false, pendingMail: new Set<string>() } : null,
    [enabled, revision, task]);
  useLayoutEffect(() => {
    if (!scope) return;
    scope.active = true;
    return () => { scope.active = false; };
  }, [scope]);
  return scope;
}
