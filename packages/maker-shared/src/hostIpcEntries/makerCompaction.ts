import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const OWNER_STAMP_PARAM: HostIpcSchema = {
  type: 'object',
  properties: {
    dataOwnerId: { type: 'string', nullable: true },
    ownerGeneration: { type: 'number', integer: true },
  },
};

const COMPACTION_STATE_RESULT: HostIpcSchema = {
  type: 'object',
  properties: {
    defaultPct: { type: 'number' },
    isCustomized: { type: 'boolean' },
    pct: { type: 'number' },
  },
};

const CODEX_COMPACTION_RESULT: HostIpcSchema = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean' },
    isCustomized: { type: 'boolean' },
  },
};

/** Owner-scoped Claude Code, Pi, and Codex auto-compaction settings. Sorted by channel. */
export const MAKER_COMPACTION_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:codex-compaction:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: CODEX_COMPACTION_RESULT,
  },
  {
    channel: 'maker:codex-compaction:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'boolean', nullable: true }, OWNER_STAMP_PARAM],
    result: CODEX_COMPACTION_RESULT,
  },
  {
    channel: 'maker:compaction:get-pct',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: { type: 'number' },
  },
  {
    channel: 'maker:compaction:get-state',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: COMPACTION_STATE_RESULT,
  },
  {
    channel: 'maker:compaction:reset-pct',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [OWNER_STAMP_PARAM],
    result: COMPACTION_STATE_RESULT,
  },
  {
    channel: 'maker:compaction:set-pct',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'number' }, OWNER_STAMP_PARAM],
    result: COMPACTION_STATE_RESULT,
  },
  {
    channel: 'maker:pi-compaction:get-pct',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: { type: 'number' },
  },
  {
    channel: 'maker:pi-compaction:get-state',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: COMPACTION_STATE_RESULT,
  },
  {
    channel: 'maker:pi-compaction:reset-pct',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [OWNER_STAMP_PARAM],
    result: COMPACTION_STATE_RESULT,
  },
  {
    channel: 'maker:pi-compaction:set-pct',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'number' }, OWNER_STAMP_PARAM],
    result: COMPACTION_STATE_RESULT,
  },
];
