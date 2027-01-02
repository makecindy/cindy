let focused: { deviceId: string; sessionId: string } | undefined;

const focusListeners = new Set<(deviceId: string, sessionId: string) => void>();

export function subscribeRecoveryFocus(listener: (deviceId: string, sessionId: string) => void): () => void {
  focusListeners.add(listener);
  return () => { focusListeners.delete(listener); };
}

export function focusRecoverySession(deviceId: string, sessionId: string): () => void {
  const next = { deviceId, sessionId };
  focused = next;
  if (deviceId && sessionId) for (const listener of focusListeners) listener(deviceId, sessionId);
  return () => { if (focused === next) focused = undefined; };
}

function firstIfPresent<T extends string>(values: T[], key: string | undefined): T[] {
  if (!key) return values;
  const index = values.findIndex(value => value === key);
  if (index <= 0) return values;
  return [values[index]!, ...values.slice(0, index), ...values.slice(index + 1)];
}

export function recoveryDeviceOrder(ids: string[]): string[] {
  return firstIfPresent(ids, focused?.deviceId);
}

export function recoveryTopicOrder<T extends string>(deviceId: string, topics: T[]): T[] {
  return focused?.deviceId === deviceId ? firstIfPresent(topics, 'session:' + focused.sessionId) : topics;
}

export function isFocusedRecoverySession(sessionId: string, deviceId?: string): boolean {
  return focused?.sessionId === sessionId && (deviceId === undefined || focused.deviceId === deviceId);
}

export function recoveryFocusToken(): object | undefined {
  return focused;
}

export function isFocusedRecoveryDevice(deviceId: string): boolean {
  return focused?.deviceId === deviceId && !!focused.sessionId;
}

export function isRecoveringTaskScreen(): boolean {
  return !!focused?.deviceId && !!focused.sessionId;
}
