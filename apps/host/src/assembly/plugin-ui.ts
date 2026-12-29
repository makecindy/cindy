import { PLUGIN_UI_DRAFT_CHECK, PLUGIN_UI_NATIVE_INTEREST_V2, PLUGIN_UI_ACTIONS, PLUGIN_UI_VIEWS, PLUGIN_UI_NATIVE_INTEREST } from '../../../../packages/maker-shared/src/hostIpcEntries/pluginUi.js';
import type { HostFamilyAssembly } from './context.js';
import type { createPluginDraftCheck, createPluginUiAppInvoker, createPluginUiSubscriber } from './wiring/plugins.js';

type Source = {
  checkPluginDraft: ReturnType<typeof createPluginDraftCheck>;
  subscribePluginUi: ReturnType<typeof createPluginUiSubscriber>;
  invokePluginUiApp: ReturnType<typeof createPluginUiAppInvoker>;
};
declare module './family-ports.js' {
  interface HostFamilySources extends Source {}
}

const subscriptionFields = (draft: boolean) => ({
  result: { updates: 'required' },
  'result.updates[]': { key: 'required', revision: 'required', state: 'required' },
  'result.updates[].state': { disabled: 'optional', items: 'optional', title: 'optional', value: 'optional', visible: 'optional' },
  'result.updates[].state.items[]': { disabled: 'optional', icon: 'optional', id: 'required', title: 'required', visible: 'optional',
    ...(draft ? { appendText: 'optional' as const } : {}) },
} as const);

export const pluginUiFamily = {
  family: 'plugin-ui',
  ports: { checkPluginDraft: 'lazy', subscribePluginUi: 'lazy', invokePluginUiApp: 'lazy' },
  resultFields: {
    [PLUGIN_UI_NATIVE_INTEREST]: subscriptionFields(false),
    [PLUGIN_UI_NATIVE_INTEREST_V2]: subscriptionFields(true),
    [PLUGIN_UI_DRAFT_CHECK]: { result: { op: 'required', ok: 'required', text: 'optional', reason: 'optional' } },
  },
  bind: ctx => ({
    [PLUGIN_UI_NATIVE_INTEREST]: (args, request) => ctx.subscribePluginUi(args, request, false),
    [PLUGIN_UI_NATIVE_INTEREST_V2]: (args, request) => ctx.subscribePluginUi(args, request, true),
    [PLUGIN_UI_DRAFT_CHECK]: (args, request) => ctx.checkPluginDraft(args, request),
    [PLUGIN_UI_VIEWS]: (args, request) => ctx.invokePluginUiApp(args, request),
    [PLUGIN_UI_ACTIONS]: (args, request) => ctx.invokePluginUiApp(args, request),
  }),
} satisfies HostFamilyAssembly;
