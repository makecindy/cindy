import type { BaseIM } from './BaseIM.js';

export interface IM {
  init(): Promise<void>;
  dispose(requireClosed?: boolean): Promise<void>;
  registerIpc(): void;
}

export function createIM(channels: readonly Pick<BaseIM, 'init' | 'registerIpc' | 'dispose'>[]): IM {
  let previousCloseFailed = false;
  return {
    init: async () => {
      await Promise.allSettled(channels.map((c) => c.init()));
    },
    dispose: async (requireClosed = false) => {
      const results = await Promise.allSettled(channels.map(async c => c.dispose()));
      if (results.some(result => result.status === 'rejected')) previousCloseFailed = true;
      if (requireClosed && previousCloseFailed)
        throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
    },
    registerIpc: () => {
      for (const c of channels) c.registerIpc();
    },
  };
}
