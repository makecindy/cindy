import { createContext, useContext, useEffect } from 'react';

export type McpAppGraceScopeActivator = (scope: object) => () => void;

export const McpAppGraceScopeContext = createContext<McpAppGraceScopeActivator | null>(null);

export function useMcpAppGraceScope(scope: object | null | undefined, active = true): void {
  const activateGraceScope = useContext(McpAppGraceScopeContext);
  useEffect(() => {
    if (!activateGraceScope || !scope || !active) return;
    return activateGraceScope(scope);
  }, [activateGraceScope, scope, active]);
}
