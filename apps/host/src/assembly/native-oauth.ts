import { createNativeOAuthGrants } from '../agent/wave4/nativeOAuthGrantCore.js';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';
import type { HostAssemblyCore } from './context.js';

export const nativeOAuthChannels = [
  'maker:claude-oauth:login', 'maker:claude-oauth:cancel', 'maker:claude-oauth:logout',
  'maker:xai-oauth:login', 'maker:xai-oauth:cancel', 'maker:xai-oauth:logout',
] as const;

type Grant = ReturnType<typeof createNativeOAuthGrants>;
const result = { request: 'required', accepted: 'required' } satisfies ResultFields<ReturnType<Grant>>;
export const nativeOAuthResultFields = Object.fromEntries(nativeOAuthChannels.map(channel => [channel, { result }]));

export function nativeOAuthBindings(ctx: HostAssemblyCore): Record<string, HostIpcBinding> {
  const grant = createNativeOAuthGrants(ctx);
  return Object.fromEntries(nativeOAuthChannels.map(channel => {
    const handler: HostIpcBinding = ([command], caller) => grant(channel, caller, command as Parameters<Grant>[2]);
    return [channel, handler];
  }));
}
