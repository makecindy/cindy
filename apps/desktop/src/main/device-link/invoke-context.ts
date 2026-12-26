import { isScopedPeer, type ProviderPickerModel } from '@cindy/device-link';
import type { DataOwnerBroadcastScope } from './broadcastTapCore.js';
import { AsyncLocalStorage } from 'node:async_hooks';

import { sanitizeSourceName, type MessageSourceDevice } from '@cindy/maker-shared/message-source';

import { isDesktopPlatform, isMobilePlatform } from './controllerPlatform';
import * as subscriptions from './subscriptions.js';
import type { RemoteInvokeTiming } from './remoteInvokeTiming.js';
import type { SharedTaskPeerCapture } from './sharedTaskDispatch.js';

export interface MobileBoundByokSelection {
  providerId?: unknown;
  model?: unknown;
  effort?: unknown;
  agentDeviceId?: unknown;
  remoteHostId?: unknown;
}

export interface DeviceLinkInvokeContext {
  controllerDeviceId: string;
  channel: string;
  workdirTiming?: RemoteInvokeTiming;
  providerPicker?: 'available' | ProviderPickerModel;
  assertMobileBoundByokSelection?: () => void;
  admitMobileBoundByokSelection?: (target: MobileBoundByokSelection) => 'low' | 'medium' | 'high' | 'xhigh' | 'max' | '' | undefined;
  sharedTask?: SharedTaskPeerCapture;
  sharedTaskSetting?: { admitted: boolean };
  controllerPlatform?: string;
  controllerName?: string;
  historyView?: ReturnType<typeof subscriptions.prepareHistoryView>;
  supportsUnsentInputs?: boolean;
  assertWorkerAssignmentAccess?: () => void;
  assertInputDeliveryAccess?: () => void;
  assertMessageDeleteAccess?: () => void;
  assertSessionDeleteAccess?: () => void;
  assertSessionModelSelectionAccess?: () => void;
  prepareMemberReply?: (prepare: () => Promise<() => void>) => void;
  memberNotification?: { scope: DataOwnerBroadcastScope; current(): boolean };
  assertOrcaMemberAccess?: () => void;
  assertOwnedWorkerAccess?: () => void;
  assertOwnedWorkerProject?: (directory: string) => Promise<void>;
  assertWorkerPreferenceAccess?: () => void;
  assertGithubPluginWriteAccess?: () => void;
}

const storage = new AsyncLocalStorage<DeviceLinkInvokeContext>();

export function runDeviceLinkInvokeContext<T>(
  context: DeviceLinkInvokeContext,
  fn: () => T,
): T {
  return storage.run(context, fn);
}

export function publishMemberChange(publish: (lead: string, scope?: DataOwnerBroadcastScope) => void, lead: string) {
  const owner = getDeviceLinkInvokeContext()?.memberNotification;
  if (!owner) publish(lead);
  else if (owner.current()) publish(lead, owner.scope);
}

export function runOutsideDeviceLinkInvokeContext<T>(fn: () => T): T {
  return storage.exit(fn);
}

export function runOutsideSharedTaskInvokeContext<T>(fn: () => T): T {
  return storage.getStore()?.sharedTask ? storage.exit(fn) : fn();
}

export function getDeviceLinkInvokeContext(): DeviceLinkInvokeContext | null {
  return storage.getStore() ?? null;
}

export function readDeviceLinkModelSelectionOrigin(): 'owner' | 'scoped' | undefined {
  const context = storage.getStore();
  if (!context) return undefined;
  return context.controllerDeviceId && !context.sharedTask && !isScopedPeer(context.controllerDeviceId)
    ? 'owner'
    : 'scoped';
}

export function isDeviceLinkInvoke(): boolean {
  return storage.getStore() !== undefined;
}

export function isMobileControllerInvoke(): boolean {
  return isMobilePlatform(storage.getStore()?.controllerPlatform);
}

export function isDesktopLikeControllerInvoke(): boolean {
  const platform = storage.getStore()?.controllerPlatform;
  return isDesktopPlatform(platform) || platform === 'web';
}

export function readDeviceLinkInvokeSourceDevice(): MessageSourceDevice | undefined {
  const context = storage.getStore();
  if (!context || context.sharedTask) return undefined;
  const platform = isMobilePlatform(context.controllerPlatform)
    ? 'mobile'
    : isDesktopPlatform(context.controllerPlatform)
      ? 'desktop'
      : undefined;
  if (!platform || !context.controllerDeviceId) return undefined;
  const name = sanitizeSourceName(context.controllerName);
  return { deviceId: context.controllerDeviceId, platform, ...(name ? { name } : {}) };
}

export function deviceLinkInvokeControllerSupports(capability: string): boolean {
  const context = storage.getStore();
  return (
    context !== undefined &&
    subscriptions.controllerSupports(context.controllerDeviceId, capability)
  );
}
