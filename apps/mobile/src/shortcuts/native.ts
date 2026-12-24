import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';

export interface ShortcutComputerCatalogItem {
  id: string;
  name: string;
  online: boolean;
  platform?: string;
}

export interface ShortcutCompanionCatalogItem {
  id: string;
  botId: string;
  name: string;
  deviceId?: string;
  hostName?: string;
  hostOnline?: boolean;
  isDefault?: boolean;
}

export interface ShortcutTaskStatusSnapshot {
  waitingCount: number;
  unreadCount: number;
  runningCount: number;
  updatedAtMs: number;
  topTaskTitle?: string;
  topTaskDeviceName?: string;
  topTaskLink?: string;
  topTaskKind?: 'waiting' | 'unread' | 'running';
}

export interface ShortcutCatalogSnapshot {
  version: 1;
  accountId: string | null;
  updatedAtMs: number;
  defaultDeviceId: string | null;
  computers: ShortcutComputerCatalogItem[];
  companions: ShortcutCompanionCatalogItem[];
  taskStatus: ShortcutTaskStatusSnapshot | null;
}

export type ShortcutDestination =
  | 'pending-tasks'
  | 'new-task'
  | 'remote-desktop'
  | 'usage'
  | 'automations'
  | 'home';

export type ShortcutForegroundAction =
  | {
      id: string;
      kind: 'voice_new_task';
      deviceId?: string;
      deviceName?: string;
      initialText?: string;
      createdAtMs?: number;
    }
  | {
      id: string;
      kind: 'voice_call';
      companionId?: string;
      botId?: string;
      companionName?: string;
      createdAtMs?: number;
    }
  | {
      id: string;
      kind: 'new_task';
      deviceId?: string;
      deviceName?: string;
      initialText?: string;
      createdAtMs?: number;
    }
  | {
      id: string;
      kind: 'open_destination';
      destination: ShortcutDestination;
      deviceId?: string;
      deviceName?: string;
      createdAtMs?: number;
    }
  | {
      id: string;
      kind: 'open_session';
      sessionId: string;
      deviceId: string;
      deviceName?: string;
      createdAtMs?: number;
    };

export interface ShortcutStagedAttachment {
  uri: string;
  name: string;
  mimeType: string;
  size: number;
  kind: 'image' | 'file';
}

export type ShortcutBackgroundRequest =
  | {
      id: string;
      kind: 'send_task';
      prompt: string;
      deviceId?: string;
      attachments?: ShortcutStagedAttachment[];
      createdAtMs?: number;
    }
  | {
      id: string;
      kind: 'message_companion';
      message: string;
      companionId?: string;
      botId?: string;
      attachments?: ShortcutStagedAttachment[];
      createdAtMs?: number;
    }
  | {
      id: string;
      kind: 'get_task_status';
      refreshLive?: boolean;
      createdAtMs?: number;
    }
  | {
      id: string;
      kind: 'get_quota_summary';
      deviceId?: string;
      refreshLive?: boolean;
      createdAtMs?: number;
    };

export interface ShortcutBackgroundResponse {
  ok: boolean;
  errorCode?:
    | 'device_locked'
    | 'not_signed_in'
    | 'empty_input'
    | 'computer_offline'
    | 'no_online_computer'
    | 'companion_unavailable'
    | 'timed_out'
    | 'failed';
  errorMessage?: string;
  sessionId?: string;
  deviceId?: string;
  deviceName?: string;
  companionName?: string;
  deepLink?: string;
  summary?: string;
  waitingCount?: number;
  unreadCount?: number;
  runningCount?: number;
  topTaskTitle?: string;
  topTaskDeviceName?: string;
  topTaskLink?: string;
  computerName?: string;
  lowestRemainingPercent?: number;
  todayTokens?: string;
}

export interface CindyShortcutsNativeModule {
  writeCatalog(json: string): boolean;
  readCatalog(): string | null;
  clearCatalog(): void;
  consumePendingForegroundActions(): Record<string, unknown>[];
  consumePendingRequests(): Record<string, unknown>[];
  isRequestPending?(id: string): boolean;
  resolveRequest(id: string, resultJson: string): Promise<void>;
  cleanupAttachments(requestId: string): void;
  reloadControls?(): void;
  isProtectedDataAvailable?(): Promise<boolean>;
  addListener?(
    event: 'onForegroundAction' | 'onShortcutRequest' | 'onShortcutRequestCancelled',
    listener: (payload: Record<string, unknown>) => void,
  ): { remove(): void };
}

export const shortcutsNative: CindyShortcutsNativeModule | null =
  Platform.OS === 'ios' || Platform.OS === 'android'
    ? requireOptionalNativeModule<CindyShortcutsNativeModule>('CindyShortcuts')
    : null;

export const shortcutsNativeSupported = shortcutsNative !== null;

export function republishShortcutCatalog(): void {
  try {
    const catalog = shortcutsNative?.readCatalog();
    if (catalog) shortcutsNative?.writeCatalog(catalog);
  } catch {
    return;
  }
}
