import { createContext, useContext, type ReactNode } from 'react';

const SidebarHostSessionContext = createContext<string | null>(null);

export function SidebarHostSessionProvider({
  sessionId,
  children,
}: {
  sessionId: string;
  children: ReactNode;
}) {
  return (
    <SidebarHostSessionContext.Provider value={sessionId}>
      {children}
    </SidebarHostSessionContext.Provider>
  );
}

export function useSidebarHostSessionId(): string | null {
  return useContext(SidebarHostSessionContext);
}
