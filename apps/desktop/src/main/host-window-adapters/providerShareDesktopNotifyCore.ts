export type ProviderShareNotificationPhase = 'created' | 'show' | 'click' | 'close' | 'failed';

export interface ProviderShareNotificationHandle {
  on(event: Exclude<ProviderShareNotificationPhase, 'created'>, handler: () => void): void;
}

export interface ProviderShareDesktopNotifyPorts {
  appInForeground(): boolean;
  isSupported(): boolean;
  isNotificationsEnabled(): Promise<boolean> | boolean;
  isPrivacyScreenActive(): Promise<boolean> | boolean;
  createNotification(title: string, body: string): ProviderShareNotificationHandle;
  focusMainWindow(): void;
  showNotification(notification: ProviderShareNotificationHandle): void;
  logPhase?(sequence: number, phase: ProviderShareNotificationPhase): void;
}

export function createProviderShareDesktopNotifier(ports: ProviderShareDesktopNotifyPorts) {
  let notificationSequence = 0;

  return async function notify(title: string, body: string, onClick: () => void): Promise<void> {
    if (ports.appInForeground() || !ports.isSupported()) return;
    try {
      const [enabled, privacy] = await Promise.all([
        ports.isNotificationsEnabled(),
        ports.isPrivacyScreenActive(),
      ]);
      if (!enabled || privacy || ports.appInForeground()) return;
    } catch {
      return;
    }
    const notification = ports.createNotification(title, body);
    const sequence = ++notificationSequence;
    const trace = (phase: ProviderShareNotificationPhase) => ports.logPhase?.(sequence, phase);
    trace('created');
    notification.on('show', () => trace('show'));
    notification.on('click', () => {
      trace('click');
      ports.focusMainWindow();
      onClick();
    });
    notification.on('close', () => trace('close'));
    notification.on('failed', () => trace('failed'));
    ports.showNotification(notification);
  };
}
