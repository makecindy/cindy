import type { HostIpcEntry } from '../hostIpcRegistry.js';

const id = { type: 'string', nonBlank: true, maxLength: 36 } as const;
const action = {
  contractVersion: 1, audience: ['local'], nativeOnly: true, documentScope: 'connection',
  access: 'write', sender: 'trusted-app-renderer',
  params: [{
    type: 'object', properties: {
      request: id, expires: { type: 'number', integer: true },
      step: { type: 'string', enum: ['start', 'commit', 'cancel', 'release', 'idle'] },
      proof: { type: 'string', nonBlank: true, maxLength: 86 },
    },
  }],
  result: { type: 'object', properties: { request: id, accepted: { type: 'boolean' } } },
} as const;

export const CLAUDE_OAUTH_ACTIONS: readonly HostIpcEntry[] = [
  { ...action, channel: 'maker:claude-oauth:cancel' },
  { ...action, channel: 'maker:claude-oauth:login' },
  { ...action, channel: 'maker:claude-oauth:logout' },
];

export const XAI_OAUTH_ACTIONS: readonly HostIpcEntry[] = [
  { ...action, channel: 'maker:xai-oauth:cancel' },
  { ...action, channel: 'maker:xai-oauth:login' },
  { ...action, channel: 'maker:xai-oauth:logout' },
];
