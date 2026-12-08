import type { BaseIM } from './BaseIM.js';

export interface IM {
  init(): Promise<void>;
  dispose(): Promise<void>;
  registerIpc(): void;
}

export function createIM(channels: BaseIM[]): IM {
  return {
    init: async () => {
      await Promise.allSettled(channels.map((c) => c.init()));
    },
    dispose: async () => {
      await Promise.allSettled(channels.map((c) => c.dispose()));
    },
    registerIpc: () => {
      for (const c of channels) c.registerIpc();
    },
  };
}
