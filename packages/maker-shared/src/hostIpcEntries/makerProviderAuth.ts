import type { HostIpcEntry } from '../hostIpcRegistry.js';

import { CLAUDE_OAUTH_ACTIONS, XAI_OAUTH_ACTIONS } from './nativeOAuth.js';

export const MAKER_PROVIDER_AUTH_IPC: readonly HostIpcEntry[] = [
  ...CLAUDE_OAUTH_ACTIONS,
  {
    channel: 'maker:claude-oauth:status',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: { type: 'object', properties: { authorized: { type: 'boolean' } } },
  },
  ...XAI_OAUTH_ACTIONS,
];
