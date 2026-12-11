import type { HostIpcEntry } from '../hostIpcRegistry.js';
import {
  ORCA_SAVED_TEAMS_APPLY_SCHEMA, ORCA_SAVED_TEAMS_MUTATION_SCHEMA,
  ORCA_SAVED_TEAMS_OWNER_SCHEMA, ORCA_SAVED_TEAMS_READ_SCHEMA,
} from '../orcaSavedTeamsSchemas.js';

const contract = { contractVersion: 1, audience: ['local'], sender: 'trusted-main-window-main-frame' } as const;

export const ORCA_SAVED_TEAMS_IPC: readonly HostIpcEntry[] = [
  {
    ...contract, channel: 'maker:orca-saved-teams:apply', access: 'write',
    params: [ORCA_SAVED_TEAMS_OWNER_SCHEMA, ORCA_SAVED_TEAMS_MUTATION_SCHEMA], result: ORCA_SAVED_TEAMS_APPLY_SCHEMA,
  },
  {
    ...contract, channel: 'maker:orca-saved-teams:get', access: 'read',
    params: [ORCA_SAVED_TEAMS_OWNER_SCHEMA], result: ORCA_SAVED_TEAMS_READ_SCHEMA,
  },
];

export const ORCA_SAVED_TEAMS_CHANGED = 'maker:orca-saved-teams:changed';
