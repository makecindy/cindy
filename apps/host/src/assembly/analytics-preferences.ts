import type { HostFamilyAssembly } from './context.js';
import type { ResultFields } from '../ipc-bindings/index.js';
import type { wireAnalytics } from './wiring/analytics.js';

type Source = ReturnType<typeof wireAnalytics>;
declare module './family-ports.js' {
  interface HostFamilySources extends Source {}
}

const fields = { result: {
  step: 'required', ticket: 'required', enabled: 'required', customized: 'required', consent: 'required', batch: 'required',
} satisfies ResultFields<Awaited<ReturnType<Source['analyticsPreference']>>> };

export const analyticsPreferencesFamily = {
  family: 'analytics-preferences',
  ports: { analyticsPreference: 'lazy' },
  resultFields: {
    'analytics:settings-set-enabled': fields,
    'analytics:settings-reset-enabled': fields,
  },
  bind(ctx: Source) {
    return {
      'analytics:settings-set-enabled': ([input], caller) => ctx.analyticsPreference(caller, false, input),
      'analytics:settings-reset-enabled': ([input], caller) => ctx.analyticsPreference(caller, true, input),
    };
  },
} satisfies HostFamilyAssembly;
