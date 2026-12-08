import { billingIpcBindings } from '../ipc-bindings/billing.js';
import type { HostFamilyAssembly } from './context.js';

export const billingFamily: HostFamilyAssembly = {
  family: 'billing',
  resultFields: {},
  bind: ctx => billingIpcBindings(ctx.billing),
};
