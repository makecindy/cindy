import type { HostFamilyAssembly } from './context.js';
import type { ResultFields } from '../ipc-bindings/index.js';
import type { wireProviderDirectory } from './wiring/provider-directory.js';

type Source = ReturnType<typeof wireProviderDirectory>;
declare module './family-ports.js' {
  interface HostFamilySources extends Source {}
}

export const providerDirectoryFamily = {
  family: 'provider-directory',
  ports: { providerDirectory: 'lazy' },
  resultFields: {
    'maker:provider-share:received-catalogs': { result: {
      ready: 'required', shares: 'required',
    } satisfies ResultFields<Awaited<ReturnType<Source['providerDirectory']>>> },
  },
  bind(ctx: Source) {
    return {
      'maker:provider-share:received-catalogs': (args, caller) => ctx.providerDirectory(args, caller),
    };
  },
} satisfies HostFamilyAssembly;
