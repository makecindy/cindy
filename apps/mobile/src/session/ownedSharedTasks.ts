import { createContext } from 'react';
import type { SharedTaskListItem } from '@cindy/device-link';
import { indexOwnedSharedHomeSessions } from './sharedHomeGroup';

export const OwnedSharedTasksContext = createContext<{
  tasks: readonly SharedTaskListItem[];
  sessions: ReadonlySet<string>;
}>({ tasks: [], sessions: indexOwnedSharedHomeSessions([]) });
