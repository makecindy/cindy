import { createOrcaWorkerIndex } from '../orcaWorkerIndexCore.js';
import { listWorkersByLeads } from '../orcaTeamStore.js';

export const {
  invalidateWorkersByLeadSingleFlight, listWorkersByLeadSingleFlight, listWorkersByLeadsSingleFlight,
  clear: __resetOrcaWorkerListSingleFlightForTest,
} = createOrcaWorkerIndex((ids, view) => listWorkersByLeads(ids, view));
