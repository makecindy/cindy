import { createContext } from 'react';
import type { SharedTaskOwnedItem } from '@cindy/device-link';

export const OwnedSharedTasksContext = createContext<readonly SharedTaskOwnedItem[]>([]);
