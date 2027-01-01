import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { registerUnsentWork } from '@/lib/unsentWork';

export interface BotGroupEditConflict {
  latestRevision?: number;
  latestText?: string;
}

interface BotGroupEditSession {
  scopeKey: string;
  token: number;
  messageId: string;
  expectedRevision: number;
  baselineText: string;
  hasAttachments: boolean;
  saving: boolean;
  attempt: { text: string; expectedRevision: number; clientId: string; rerunIfActive?: boolean } | null;
  conflict: BotGroupEditConflict | null;
  error: string | null;
  loadNonce: number;
  loadText: string;
}

function useEditState() {
  const [session, setSession] = useState<BotGroupEditSession | null>(null);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const nextTokenRef = useRef(0);
  const nextNonceRef = useRef(0);
  const draftTextRef = useRef('');
  const onSavedRef = useRef<(() => void) | undefined>(undefined);
  useEffect(() => registerUnsentWork('message-edit', () => sessionRef.current !== null
    && draftTextRef.current.trim() !== sessionRef.current.baselineText.trim()), []);
  return useMemo(() => ({
    session, setSession, sessionRef, nextTokenRef, nextNonceRef, draftTextRef, onSavedRef,
  }), [session]);
}

const ThreadEditContext = createContext<ReturnType<typeof useEditState> | null>(null);

export function GroupThreadEditProvider({ children }: { children: ReactNode }) {
  const state = useEditState();
  return <ThreadEditContext.Provider value={state}>{children}</ThreadEditContext.Provider>;
}

export function useBotGroupMessageEditState() {
  const localState = useEditState();
  return useContext(ThreadEditContext) ?? localState;
}
