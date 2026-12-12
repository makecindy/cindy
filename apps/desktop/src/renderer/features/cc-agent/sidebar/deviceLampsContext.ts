import { createContext } from 'react';

import type { SessionLampAggregate } from '../lib/sessionLampAggregation';

export const DeviceLampsContext = createContext<ReadonlyMap<string, SessionLampAggregate> | null>(
  null,
);
