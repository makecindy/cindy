import { PLUGIN_UI_NATIVE_INTEREST } from '../../../../packages/maker-shared/src/hostIpcEntries/pluginUi.js';
import type { HostFamilyAssembly } from './context.js';
import type { createPluginUiSubscriber } from './wiring/plugins.js';

type Source = { subscribePluginUi: ReturnType<typeof createPluginUiSubscriber> };
declare module './family-ports.js' {
  interface HostFamilySources extends Source {}
}

export const pluginUiFamily = {
  family: 'plugin-ui',
  ports: { subscribePluginUi: 'lazy' },
  resultFields: {
    [PLUGIN_UI_NATIVE_INTEREST]: { result: { updates: 'required' } },
  },
  bind: ctx => ({
    [PLUGIN_UI_NATIVE_INTEREST]: (args, request) => ctx.subscribePluginUi(args, request),
  }),
} satisfies HostFamilyAssembly;
