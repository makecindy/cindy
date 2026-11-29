import type { DataOwnerPushStamp } from './dataOwnerPush';

/** Device-neutral input actions and capability cards for hardware adapters. */

export const INPUT_DEVICE_COMMAND_IDS = [
  'composer.toggleFastMode',
  'approval.approve',
  'approval.decline',
  'forkTask',
  'composer.submit',
  'feedback',
  'toggleTerminal',
  'copyConversationMarkdown',
  'archiveTask',
  'newTask',
  'openBrowserTab',
  'toggleTaskPin',
  'toggleReviewTab',
  'composer.addPhotos',
  'settings',
  'manageTasks',
  'composer.increaseReasoningEffort',
  'composer.decreaseReasoningEffort',
  'openFolder',
  'composer.addFiles',
  'openSkills',
  'composer.togglePlanMode',
  'navigateForward',
  'toggleSidebar',
  'toggleRightSidebar',
  'navigateBack',
  'toggleFullscreen',
  'composer.focus',
  'conversation.scrollUp',
  'conversation.scrollDown',
  'conversation.scrollBottom',
  'session.selectPrevious',
  'session.selectNext',
] as const;

export type InputDeviceCommandId = (typeof INPUT_DEVICE_COMMAND_IDS)[number];

export type InputDeviceAction =
  | { type: 'command'; commandId: InputDeviceCommandId }
  | { type: 'task'; sessionId: string }
  | { type: 'bot'; botId: string; deviceId?: string }
  | { type: 'skill'; skillId: string; name: string }
  | { type: 'composer-text'; text: string }
  | { type: 'external-url'; url: string };

export type InputDeviceRendererAction =
  | Exclude<InputDeviceAction, { type: 'task' | 'bot' }>
  | (Extract<InputDeviceAction, { type: 'bot' }> & { ownerStamp?: DataOwnerPushStamp })
  | { type: 'voice'; phase: 'press' | 'release' }
  | {
      type: 'scroll';
      direction: 'up' | 'down';
      intensity: number;
    }
  | { type: 'scroll-stop' }
  | { type: 'keyboard'; key: 'ArrowUp' | 'ArrowDown' | 'Enter' };

export type InputDeviceBotAction = Extract<InputDeviceAction, { type: 'bot' }>;

export const INPUT_DEVICE_BOT_ID_MAX_LENGTH = 512;
export const INPUT_DEVICE_BOT_DEVICE_ID_MAX_LENGTH = 256;

export type InputDeviceCapability =
  | { kind: 'task-slots'; count: number }
  | { kind: 'commands' }
  | { kind: 'bot' }
  | { kind: 'voice' }
  | { kind: 'encoder' }
  | { kind: 'stick' }
  | { kind: 'lighting'; model: 'task-slots' | 'global' | 'none' };

export interface InputDeviceDescriptor {
  id: string;
  label: string;
  capabilities: readonly InputDeviceCapability[];
}

export interface InputDevicePublishedTask {
  id: string;
  title: string | null;
  pinnedAt: number | null;
  /** Last time the user sent a message, in unix ms. Null if they never have. */
  userSendAt: number | null;
  /** 0-based order among currently visible sidebar rows. Absent when hidden. */
  sidebarOrder?: number;
  /**
   * False when this row is only a visible projection (for example an archived
   * task in the current sidebar filter) and must not occupy last-sent /
   * priority / custom catalogs.
   */
  catalogEligible?: boolean;
}

export function isInputDeviceCommandId(value: unknown): value is InputDeviceCommandId {
  return typeof value === 'string' && (INPUT_DEVICE_COMMAND_IDS as readonly string[]).includes(value);
}

/**
 * Shared validator for hardware "Open buddy" bindings.
 * Accepts `{ type: 'bot', botId }` (local/cloud buddy) or `{ type: 'bot', botId, deviceId }`
 * (cross-computer buddy), rejecting unknown keys and empty/overlong identifiers.
 */
export function isInputDeviceBotAction(value: unknown): value is InputDeviceBotAction {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'type' && key !== 'botId' && key !== 'deviceId') return false;
  }
  if (record.type !== 'bot') return false;
  if (
    typeof record.botId !== 'string' ||
    record.botId.length === 0 ||
    record.botId.length > INPUT_DEVICE_BOT_ID_MAX_LENGTH
  ) {
    return false;
  }
  if (record.deviceId === undefined) return true;
  return (
    typeof record.deviceId === 'string' &&
    record.deviceId.length > 0 &&
    record.deviceId.length <= INPUT_DEVICE_BOT_DEVICE_ID_MAX_LENGTH
  );
}

/** Returns a clean, cloned `InputDeviceBotAction`, or `null` when malformed. */
export function normalizeInputDeviceBotAction(value: unknown): InputDeviceBotAction | null {
  if (!isInputDeviceBotAction(value)) return null;
  return value.deviceId !== undefined
    ? { type: 'bot', botId: value.botId, deviceId: value.deviceId }
    : { type: 'bot', botId: value.botId };
}

export function inputDeviceHasCapability(
  device: InputDeviceDescriptor,
  kind: InputDeviceCapability['kind'],
): boolean {
  return device.capabilities.some((capability) => capability.kind === kind);
}
