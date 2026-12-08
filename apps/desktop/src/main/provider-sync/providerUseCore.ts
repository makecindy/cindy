import type { ProviderSync } from './providerSyncCore.js';
import type { ProviderUseRecorder } from './providerUseRecorderCore.js';

export interface ProviderUse {
  start(): void;
  stop(): void;
  resumed(missed: boolean): void;
}

export interface ProviderUsePorts {
  sync: Pick<ProviderSync, 'start' | 'stop' | 'resumed'>;
  recorder: ProviderUseRecorder;
  onLocalChange(listener: () => void): () => void;
}

export function createProviderUse(ports: ProviderUsePorts): ProviderUse {
  let offLocalChange: (() => void) | null = null;
  return {
    start() {
      if (offLocalChange || process.env.CINDY_PROVIDER_SYNC !== '1') return;
      ports.sync.start();
      ports.recorder.start();
      offLocalChange = ports.onLocalChange(() => ports.recorder.schedule());
    },
    stop() {
      offLocalChange?.();
      offLocalChange = null;
      ports.recorder.stop();
      ports.sync.stop();
    },
    resumed(missed) {
      ports.sync.resumed(missed);
      ports.recorder.schedule();
    },
  };
}
