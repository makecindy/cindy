import { captureImAccountGeneration } from '../accountBoundary';

interface DirectPicker {
  chatId: string;
  messageId: string;
  generation: number;
  finishing: boolean;
}

const inProgress = new Map<string, true | string | DirectPicker>();

function key(botAppId: string, openId: string): string {
  return `${botAppId}:${openId}`;
}

export function enterControl(botAppId: string, openId: string, scope?: string): void {
  inProgress.set(key(botAppId, openId), scope ?? true);
}

export function exitControl(botAppId: string, openId: string): void {
  inProgress.delete(key(botAppId, openId));
}

export function isInControl(botAppId: string, openId: string): boolean {
  const value = inProgress.get(key(botAppId, openId));
  return typeof value === 'object' ? value.generation === captureImAccountGeneration() : value !== undefined;
}

export function getControlScope(botAppId: string, openId: string): string | null {
  const v = inProgress.get(key(botAppId, openId));
  return typeof v === 'string' ? v : null;
}

export function enterDirectPicker(botId: string, userId: string, picker: DirectPicker): void {
  inProgress.set(key(botId, userId), picker);
}

export function getDirectPicker(botId: string, userId: string): DirectPicker | undefined {
  const value = inProgress.get(key(botId, userId));
  return typeof value === 'object' && value.generation === captureImAccountGeneration() ? value : undefined;
}
