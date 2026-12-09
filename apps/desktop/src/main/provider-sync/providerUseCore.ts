import type { ProviderSync } from './providerSyncCore.js';
import type { ProviderSyncSwitch } from './providerSyncSwitchCore.js';
import type { ProviderUseRecorder } from './providerUseRecorderCore.js';

export interface ProviderUse {
  start(): void;
  stop(): void;
  resumed(missed: boolean): void;
  running(): boolean;
  onRunningChange(listener: (running: boolean) => void): () => void;
}

export interface ProviderUsePorts {
  sync: Pick<ProviderSync, 'start' | 'stop' | 'resumed'>;
  recorder: ProviderUseRecorder;
  switch: Pick<ProviderSyncSwitch, 'start' | 'stop' | 'state' | 'subscribe' | 'check'>;
  onLocalChange(listener: () => void): () => void;
}

export function createProviderUse(ports: ProviderUsePorts): ProviderUse {
  let started = false;
  let on = false;
  let offSwitch: (() => void) | null = null;
  let offLocalChange: (() => void) | null = null;
  const listeners = new Set<(running: boolean) => void>();

  function turn(next: boolean): void {
    if (next === on) return;
    on = next;
    if (on) {
      ports.sync.start();
      ports.recorder.start();
      offLocalChange = ports.onLocalChange(() => ports.recorder.schedule());
    } else {
      offLocalChange?.();
      offLocalChange = null;
      ports.recorder.stop();
      ports.sync.stop();
    }
    for (const listener of [...listeners]) listener(on);
  }

  function follow(): void {
    turn(started && ports.switch.state().on);
  }

  return {
    start() {
      if (started) return;
      started = true;
      ports.switch.start();
      offSwitch = ports.switch.subscribe(follow);
      follow();
    },
    stop() {
      started = false;
      offSwitch?.();
      offSwitch = null;
      turn(false);
      ports.switch.stop();
    },
    resumed(missed) {
      if (!started) return;
      ports.switch.check();
      follow();
      if (!on) return;
      ports.sync.resumed(missed);
      ports.recorder.schedule();
    },
    running: () => on,
    onRunningChange(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
