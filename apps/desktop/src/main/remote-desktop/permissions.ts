import type {
  DesktopPermission,
  RemoteDesktopPermissions,
  DesktopPermissionStatus,
} from '@cindy/device-link';
import { desktopPermissionReady } from '@cindy/device-link';

export class RemoteDesktopPermissionsService {
  private reading: Promise<RemoteDesktopPermissions> | null = null;
  private generation = 0;
  private opening = false;
  private readonly openedSettings = new Map<DesktopPermission, 'standard' | 'separate'>();
  private requestAbort: AbortController | null = null;
  guideOpen = false;
  constructor(
    private readonly deps: {
      required: boolean;
      screen(): DesktopPermissionStatus;
      accessibility(): Promise<DesktopPermissionStatus>;
      request(
        permission: DesktopPermission,
        isCurrent: () => boolean,
        signal: AbortSignal,
      ): Promise<boolean>;
      requestOnly?(): boolean;
      openSettings(permission: DesktopPermission, separateWindow: boolean): Promise<void>;
      settingsOpened?(permission: DesktopPermission): void;
      closeAccessory?(): void;
      showGuide(): void;
      guideChanged?(): void;
    },
  ) {}
  read(): Promise<RemoteDesktopPermissions> {
    if (!this.deps.required)
      return Promise.resolve({ screenRecording: 'notRequired', accessibility: 'notRequired' });
    if (this.reading) return this.reading;
    this.reading = (async () => {
      const accessibility = await this.deps.accessibility().catch(() => 'unknown' as const);
      let screenRecording: DesktopPermissionStatus = 'unknown';
      try {
        screenRecording = this.deps.screen();
      } catch {
      }
      if (desktopPermissionReady(screenRecording)) this.openedSettings.delete('screenRecording');
      if (desktopPermissionReady(accessibility)) this.openedSettings.delete('accessibility');
      return { screenRecording, accessibility };
    })().finally(() => {
      this.reading = null;
    });
    return this.reading;
  }
  show(): void {
    if (!this.deps.required || this.guideOpen) return;
    this.guideOpen = true;
    this.deps.showGuide();
    this.deps.guideChanged?.();
  }
  async showIfNeeded(
    stillEnabled: () => boolean,
    read: () => Promise<RemoteDesktopPermissions> = () => this.read(),
  ): Promise<void> {
    const generation = this.generation;
    const status = await read();
    if (
      generation === this.generation &&
      stillEnabled() &&
      (!desktopPermissionReady(status.screenRecording) ||
        !desktopPermissionReady(status.accessibility))
    )
      this.show();
  }
  dismiss(): void {
    this.generation++;
    this.requestAbort?.abort();
    this.deps.closeAccessory?.();
    this.openedSettings.clear();
    if (!this.guideOpen) return;
    this.guideOpen = false;
    this.deps.guideChanged?.();
  }
  get separateWindowRetries(): DesktopPermission[] {
    return [...this.openedSettings].filter(([, state]) => state === 'standard').map(([permission]) => permission);
  }
  async open(permission: DesktopPermission): Promise<void> {
    if (!this.deps.required || this.opening) return;
    const generation = this.generation;
    const abort = new AbortController();
    this.requestAbort = abort;
    this.opening = true;
    this.deps.closeAccessory?.();
    try {
      if (this.openedSettings.get(permission) === 'standard') {
        this.openedSettings.set(permission, 'separate');
        try {
          await this.deps.openSettings(permission, true);
        } catch {
          if (generation === this.generation && this.openedSettings.has(permission)) {
            await this.deps.openSettings(permission, false);
          }
        }
        if (generation === this.generation) this.deps.settingsOpened?.(permission);
        return;
      }
      const granted = await this.deps
        .request(permission, () => generation === this.generation, abort.signal)
        .catch(() => false);
      if (generation !== this.generation) return;
      if (granted || this.deps.requestOnly?.()) {
        this.openedSettings.delete(permission);
        return;
      }
      if (!this.openedSettings.has(permission)) this.openedSettings.set(permission, 'standard');
      await this.deps.openSettings(permission, false);
      if (generation === this.generation) this.deps.settingsOpened?.(permission);
    } finally {
      if (this.requestAbort === abort) this.requestAbort = null;
      this.opening = false;
    }
  }
}
