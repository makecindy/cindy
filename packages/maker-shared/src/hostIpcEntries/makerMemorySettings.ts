import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const bool = { type: 'boolean' } as const;
const str = { type: 'string' } as const;
const choice = (...values: string[]): HostIpcSchema => ({ type: 'string', enum: values });
const object = (properties: Record<string, HostIpcSchema>): HostIpcSchema => ({ type: 'object', properties });
const values = { maker: bool, claudeCode: bool, codex: bool, pi: bool };
const state = { isCustomized: bool, customizedKeys: { type: 'array', items: str } as const, defaults: object(values) };
const read = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', access: 'read' } as const;
const write = { ...read, access: 'write' } as const;

export const MAKER_MEMORY_SETTINGS_IPC: readonly HostIpcEntry[] = [
  { ...write, channel: 'maker:maker-memory:set-enabled', params: [bool],
    result: object({ ...state, effective: choice('next-session'), codexRestartDeferred: bool }) },
  { ...read, channel: 'maker:memory:get-settings', params: [],
    result: object({ ...values, legacyMigrationPending: bool }) },
  { ...read, channel: 'maker:memory:get-settings-state', params: [], result: object({ ...values, ...state, legacyMigrationPending: bool }) },
  { ...write, channel: 'maker:memory:preserve-legacy-maker-disabled',
    params: [{ ...bool, nullable: true }, { type: 'string', nonBlank: true, maxLength: 512 }],
    result: object(values) },
  { ...write, channel: 'maker:memory:reset-settings', params: [],
    result: object({ ...values, ...state, codexRestartDeferred: bool }) },
  { ...write, channel: 'maker:memory:set', params: [choice('claude-code', 'codex', 'pi'), bool],
    result: object({ ...state, effective: choice('immediate', 'next-session') }) },
];
