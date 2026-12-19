import { AsyncLocalStorage } from 'node:async_hooks';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { isBuiltinApiKeyProviderId } from '../../shared/providerSecrets.js';
import type { HostIpcProxy } from '../host-ipc-proxy.js';
import type { IpcHandler, IpcHandlerRegistry } from '../maker-ipc/ipcHandlerRegistry.js';
import type { ManagementExecution } from './management.js';
import { CLOUD_IM_SETTINGS_CALLS } from '../../shared/cloudImSettings.js';
import { CLOUD_STORAGE_USAGE_CALLS } from '../../shared/cloudStorageUsage.js';

const channels = new Set([
  'telegramBot:get-status',
  'telegramBot:set-config',
  'telegramBot:set-online',
  'telegramBot:disconnect',
  'discordBot:get-status',
  'discordBot:set-config',
  'discordBot:disconnect',
  'discordBot:set-lifecycle-announcement',
  'wecomBot:get-status',
  'wecomBot:set-config',
  'wecomBot:reconnect',
  'wecomBot:disconnect',
  'wecomGroupNotification:get-state',
  'wecomGroupNotification:save-and-test',
  'wecomGroupNotification:test',
  'wecomGroupNotification:clear',
  'feishuBot:get-state',
  'feishuBot:save',
  'feishuBot:clear',
  'feishuBot:reconnect',
  'feishuBot:set-lifecycle-announcement',
  'dingtalkBot:get-state',
  'dingtalkBot:save',
  'dingtalkBot:clear',
  'dingtalkBot:reconnect',
  'maker:mcp:custom:list',
  'maker:mcp:custom:create',
  'maker:mcp:custom:update',
  'maker:mcp:custom:delete',
  'maker:mcp:custom:refresh',
  'maker:auth:logout',
  'maker:claude-oauth:login',
  'maker:claude-oauth:logout',
  'maker:xai-oauth:logout',
  'builtin-api-key-has',
  'builtin-api-key-store',
  'builtin-api-key-remove',
  'maker:provider:list',
  'maker:provider:presets',
  'maker:provider:custom:create',
  'maker:provider:custom:update',
  'maker:provider:custom:delete',
  'maker:provider:custom:disconnect',
  'maker:provider:oauth:login',
  'maker:provider:oauth:logout',
  'cloud:provider:key-replace',
  'maker:model-disable:set',
  'maker:provider:order:set',
  'maker:provider:presentation:set',
  'maker:provider:remote-access:set',
  'maker:provider:models-refresh',
  'maker:provider:models-rediscover',
  'maker:model-context-limit:get',
  'maker:model-context-limit:set',
  'maker:model-context-limit:reset',
  'maker:model-compaction:set',
  'maker:model-price-override:get',
  'maker:model-price-override:set',
  'maker:model-price-override:reset',
  'maker:model-image-input:get',
  'maker:model-image-input:set',
  'maker:model-catalog-thinking:get',
  'maker:model-catalog-thinking:set',
  'maker:model-reasoning:set',
  'maker:provider:local-cli-scan',
  'maker:provider:models-fetch',
  'maker:provider:test-connection',
  'maker:provider:detect',
  'maker:provider:account-usage',
  'maker:usage:codex-rate-limits',
  'maker:usage:codex-rate-limit-reset',
  'maker:auth:trigger-login',
  'maker:xai-oauth:login',
  'safe-storage-remove',
  ...CLOUD_IM_SETTINGS_CALLS,
  ...CLOUD_STORAGE_USAGE_CALLS,
]);
const registered = new Map<string, IpcHandler>();
function capture(channel: string, handler: IpcHandler): void {
  if (channels.has(channel)) registered.set(channel, handler);
}
const events = new WeakMap<object, ManagementExecution>();
const context = new AsyncLocalStorage<ManagementExecution>();

export function cloudManagementProviderRegistry(native: IpcHandlerRegistry): IpcHandlerRegistry {
  return {
    handle(channel, handler) {
      native.handle(channel, handler);
      capture(channel, handler);
    },
  };
}
export function registerBuiltinApiKeyCall(
  native: IpcHandlerRegistry,
  channel: 'builtin-api-key-has' | 'builtin-api-key-store' | 'builtin-api-key-remove',
  local: IpcHandler,
  proxy?: Pick<HostIpcProxy, 'invoke'>,
): void {
  if (!proxy) {
    cloudManagementProviderRegistry(native).handle(channel, local);
    return;
  }
  const entry = findHostIpcEntry(channel);
  if (!entry) throw new Error('Missing builtin API key presence contract');
  registerPrivateCloudManagementCall(channel, async (event, ...args) => {
    const execution = cloudManagementExecution();
    if (!execution || !isCloudManagementInvocation(event)) throw new Error('MANAGEMENT_UNAVAILABLE');
    execution.signal.throwIfAborted();
    if (channel === 'builtin-api-key-has' && !isBuiltinApiKeyProviderId(args[0])) return false;
    try {
      const result = await proxy.invoke(entry, args, { signal: execution.signal });
      return channel === 'builtin-api-key-has' ? result === true : undefined;
    } finally {
      execution.assertCurrent();
      execution.signal.throwIfAborted();
    }
  });
}

export function registerCloudImCall(channel: string, handler: (payload: unknown) => unknown): void {
  capture(channel, (_event, payload) => handler(payload));
}
export function hasCloudManagementCall(channel: string): boolean {
  return registered.has(channel);
}

export function isCloudManagementInvocation(event: unknown): boolean {
  if (!event || typeof event !== 'object') return false;
  const execution = events.get(event);
  if (!execution || context.getStore() !== execution) return false;
  execution.assertCurrent();
  return true;
}
export function cloudManagementExecution(): ManagementExecution | undefined {
  return context.getStore();
}

let senders = 0;
export async function callCloudManagement(
  channel: string,
  args: unknown[],
  execution: ManagementExecution,
  { sender = false }: { sender?: boolean } = {},
): Promise<unknown> {
  execution.assertCurrent();
  const handler = registered.get(channel);
  if (!channels.has(channel) || !handler) throw new Error('MANAGEMENT_UNAVAILABLE');
  const origin = Object.freeze(
    sender
      ? {
          sender: Object.freeze({
            id: 1_000_000_000 + (++senders % 1_000_000_000),
            once: () => undefined,
            removeListener: () => undefined,
          }),
        }
      : {},
  );
  events.set(origin, execution);
  try {
    return await context.run(execution, async () => {
      execution.assertCurrent();
      return handler(origin, ...args);
    });
  } finally {
    events.delete(origin);
  }
}

export function registerPrivateCloudManagementCall(channel: string, handler: IpcHandler): void {
  if (!channels.has(channel)) throw new Error('MANAGEMENT_CHANNEL_INVALID');
  capture(channel, handler);
}

export function runCloudManagementExecution<T>(
  execution: ManagementExecution,
  run: () => Promise<T>,
): Promise<T> {
  execution.assertCurrent();
  return context.run(execution, run);
}

export function registerCloudDomainCall(
  channel: string,
  handler: (...args: unknown[]) => unknown,
): void {
  capture(channel, (_event, ...args) => handler(...args));
}
