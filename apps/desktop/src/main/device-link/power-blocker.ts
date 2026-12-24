import { powerSaveBlocker } from 'electron';

import { createLogger } from '../logger';

const log = createLogger('power-blocker');

export interface PowerSaveBlockerBackend {
  start(type: 'prevent-app-suspension' | 'prevent-display-sleep'): number;
  stop(id: number): void;
  isStarted(id: number): boolean;
}

export class KeepAwakeController {
  private blockerId: number | null = null;
  private acEnabled = false;
  private batteryEnabled = false;
  private onBattery = false;
  private privacyScreen = false;

  constructor(private readonly backend: PowerSaveBlockerBackend = {
    start: (type) => powerSaveBlocker.start(type),
    stop: (id) => powerSaveBlocker.stop(id),
    isStarted: (id) => powerSaveBlocker.isStarted(id),
  }) {}

  get active(): boolean {
    return this.blockerId !== null && this.backend.isStarted(this.blockerId);
  }

  apply(enabled: boolean, batteryEnabled = enabled): void {
    this.acEnabled = enabled;
    this.batteryEnabled = batteryEnabled;
    this.sync();
  }

  setOnBattery(onBattery: boolean): void {
    this.onBattery = onBattery;
    this.sync();
  }

  setPrivacyScreen(enabled: boolean): void {
    this.privacyScreen = enabled;
    this.sync();
  }

  private sync(): void {
    const enabled = this.privacyScreen || (this.onBattery ? this.batteryEnabled : this.acEnabled);
    if (enabled) {
      if (this.active) return;
      this.blockerId = this.backend.start('prevent-app-suspension');
      log.info('keep-awake started', { id: this.blockerId });
    } else {
      if (this.blockerId === null) return;
      const id = this.blockerId;
      this.blockerId = null;
      if (this.backend.isStarted(id)) {
        this.backend.stop(id);
        log.info('keep-awake stopped', { id });
      } else {
        log.info('keep-awake released (already stopped)', { id });
      }
    }
  }
}

export const keepAwakeController = new KeepAwakeController();
