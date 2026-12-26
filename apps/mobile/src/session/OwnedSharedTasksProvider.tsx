import { useMemo, type ReactNode } from 'react';
import { useSharedTasks } from '@/device-link/useSharedTasks';
import { OwnedSharedTasksContext } from './ownedSharedTasks';
import { indexOwnedSharedHomeSessions } from './sharedHomeGroup';

export function OwnedSharedTasksProvider({ children }: { children: ReactNode }) {
  const tasks = useSharedTasks();
  const value = useMemo(() => ({ tasks, sessions: indexOwnedSharedHomeSessions(tasks) }), [tasks]);
  return <OwnedSharedTasksContext.Provider value={value}>{children}</OwnedSharedTasksContext.Provider>;
}
