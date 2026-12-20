import type { HostFamilyAssembly } from './context.js';
import type { ResultFields } from '../ipc-bindings/index.js';
import type { wireSafeStorage } from './wiring/safe-storage.js';

type Source = ReturnType<typeof wireSafeStorage>;
declare module './family-ports.js' {
  interface HostFamilySources extends Source {}
}

const fields = { result: {
  ticket: 'required', granted: 'required',
} satisfies ResultFields<Awaited<ReturnType<Source['safeStorage']>>> };

export const safeStorageFamily = {
  family: 'safe-storage',
  ports: { safeStorage: 'lazy' },
  resultFields: {
    'safe-storage-remove': fields,
    'safe-storage-store': fields,
  },
  bind(ctx: Source) {
    return {
      'safe-storage-remove': ([input], caller) => ctx.safeStorage(caller, 'remove', input),
      'safe-storage-store': ([input], caller) => ctx.safeStorage(caller, 'store', input),
    };
  },
} satisfies HostFamilyAssembly;
