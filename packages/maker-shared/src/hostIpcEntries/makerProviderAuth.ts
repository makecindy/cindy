/**
 * Registry entries for native provider sign-in state:
 * - `maker:claude-oauth:status`
 */

import type { HostIpcEntry } from '../hostIpcRegistry.js';

/** `maker:claude-oauth:status`: whether this account may use the Claude subscription login. */
export const MAKER_PROVIDER_AUTH_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:claude-oauth:status',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: { type: 'object', properties: { authorized: { type: 'boolean' } } },
  },
];
