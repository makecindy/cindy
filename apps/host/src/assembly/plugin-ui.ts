import { PLUGIN_UI_ACTIONS, PLUGIN_UI_NATIVE_INTEREST, PLUGIN_UI_NATIVE_INTEREST_V2, PLUGIN_UI_VIEWS } from '../../../../packages/maker-shared/src/hostIpcEntries/pluginUi.js';
import type { HostIpcResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { createPluginUiAppInvoker, createPluginUiSubscriber } from './wiring/plugins.js';

type Source = { subscribePluginUi: ReturnType<typeof createPluginUiSubscriber>; invokePluginUiApp: ReturnType<typeof createPluginUiAppInvoker> };
declare module './family-ports.js' {
  interface HostFamilySources extends Source {}
}

const nativeInterestFields = (badge: boolean): HostIpcResultFields[string] => ({
  result: { updates: 'required' },
  'result.updates[]': { key: 'required', revision: 'required', state: 'required' },
  'result.updates[].state': {
    disabled: 'optional', items: 'optional', title: 'optional', value: 'optional', visible: 'optional',
    ...(badge ? { expiresAt: 'optional', tone: 'optional' } : {}),
  },
  'result.updates[].state.items[]': { disabled: 'optional', icon: 'optional', id: 'required', title: 'required', visible: 'optional' },
} as const);

function withoutBadgeState(reply: ReturnType<ReturnType<typeof createPluginUiSubscriber>>) {
  return {
    updates: reply.updates.map(update => {
      const { expiresAt: _expiresAt, tone: _tone, ...state } = update.state;
      return { ...update, state };
    }),
  };
}

export const pluginUiFamily = {
  family: 'plugin-ui',
  ports: { subscribePluginUi: 'lazy', invokePluginUiApp: 'lazy' },
  resultFields: {
    [PLUGIN_UI_NATIVE_INTEREST]: nativeInterestFields(false),
    [PLUGIN_UI_NATIVE_INTEREST_V2]: nativeInterestFields(true),
  },
  bind: ctx => ({
    [PLUGIN_UI_NATIVE_INTEREST]: (args, request) => withoutBadgeState(ctx.subscribePluginUi(args, request)),
    [PLUGIN_UI_NATIVE_INTEREST_V2]: (args, request) => ctx.subscribePluginUi(args, request),
    [PLUGIN_UI_VIEWS]: (args, request) => ctx.invokePluginUiApp(args, request),
    [PLUGIN_UI_ACTIONS]: (args, request) => ctx.invokePluginUiApp(args, request),
  }),
} satisfies HostFamilyAssembly;
