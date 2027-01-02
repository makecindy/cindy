import { PLUGIN_UI_ACTIONS, PLUGIN_UI_VIEWS, PLUGIN_UI_NATIVE_INTEREST } from '../../../../packages/maker-shared/src/hostIpcEntries/pluginUi.js';
import type { HostFamilyAssembly } from './context.js';
import type { createPluginUiAppInvoker, createPluginUiSubscriber } from './wiring/plugins.js';

type Source = { subscribePluginUi: ReturnType<typeof createPluginUiSubscriber>; invokePluginUiApp: ReturnType<typeof createPluginUiAppInvoker> };
declare module './family-ports.js' {
  interface HostFamilySources extends Source {}
}

export const pluginUiFamily = {
  family: 'plugin-ui',
  ports: { subscribePluginUi: 'lazy', invokePluginUiApp: 'lazy' },
  resultFields: {
    [PLUGIN_UI_NATIVE_INTEREST]: {
      result: { updates: 'required' },
      'result.updates[]': { key: 'required', revision: 'required', state: 'required' },
      'result.updates[].state': { disabled: 'optional', items: 'optional', title: 'optional', value: 'optional', visible: 'optional' },
      'result.updates[].state.items[]': { disabled: 'optional', icon: 'optional', id: 'required', title: 'required', visible: 'optional' },
    },
  },
  bind: ctx => ({
    [PLUGIN_UI_NATIVE_INTEREST]: (args, request) => ctx.subscribePluginUi(args, request),
    [PLUGIN_UI_VIEWS]: (args, request) => ctx.invokePluginUiApp(args, request),
    [PLUGIN_UI_ACTIONS]: (args, request) => ctx.invokePluginUiApp(args, request),
  }),
} satisfies HostFamilyAssembly;
