import { COMPANION_CLOUD_RESULT_FIELDS, companionCloudBindings } from '../ipc-bindings/companion-cloud.js';
import type { HostFamilyAssembly } from './context.js';

export const companionCloudAssembly = {
  family: 'companion-cloud',
  bind: ctx => companionCloudBindings(ctx.companionCloudReads),
  resultFields: COMPANION_CLOUD_RESULT_FIELDS,
} satisfies HostFamilyAssembly;
