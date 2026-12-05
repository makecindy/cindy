/**
 * Shared IPC validation helpers for desktop input-device settings (Work Louder,
 * gamepads, and future hardware adapters).
 */

import {
  INPUT_DEVICE_BOT_DEVICE_ID_MAX_LENGTH,
  INPUT_DEVICE_BOT_ID_MAX_LENGTH,
  type InputDeviceBotAction,
} from '../../shared/inputDevices.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export function requireInputDeviceRecord(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throwIpcError('INVALID_PARAMS', message);
  }
  return value as Record<string, unknown>;
}

export function rejectUnknownInputDeviceKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown) throwIpcError('INVALID_PARAMS', `unknown ${label}: ${unknown}`);
}

export function requireBoundedInputDeviceString(
  value: unknown,
  max: number,
  label: string,
): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throwIpcError('INVALID_PARAMS', `${label} is invalid`);
  }
  return value;
}

export function parseInputDeviceBotAction(record: Record<string, unknown>): InputDeviceBotAction {
  rejectUnknownInputDeviceKeys(record, ['type', 'botId', 'deviceId'], 'bot action field');
  const botId = requireBoundedInputDeviceString(
    record.botId,
    INPUT_DEVICE_BOT_ID_MAX_LENGTH,
    'botId',
  );
  if (record.deviceId === undefined) return { type: 'bot', botId };
  return {
    type: 'bot',
    botId,
    deviceId: requireBoundedInputDeviceString(
      record.deviceId,
      INPUT_DEVICE_BOT_DEVICE_ID_MAX_LENGTH,
      'deviceId',
    ),
  };
}
