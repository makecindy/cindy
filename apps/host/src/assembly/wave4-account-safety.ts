import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';
import type { wireWave4AccountSafety } from './wiring/wave4-account-safety.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly accountSafetyReads: ReturnType<typeof wireWave4AccountSafety>['accountSafetyReads'];
  }
}

const deletion = 'auth:account-deletion:get-availability';
const contact = 'auth:contact-change:get-availability';

export const wave4AccountSafetyFamily = {
  family: 'wave4-account-safety',
  ports: { accountSafetyReads: 'lazy' },
  replyChannels: [deletion, contact],
  replyScope: ctx => captureReplyIdentity(ctx.ownerId, ctx.profileHoldGeneration),
  resultFields: {
    [deletion]: {
      'result|0': { success: 'required', value: 'required' },
      'result|0.value': { available: 'required', verification: 'optional', manualAppleRevocationRequired: 'required' },
      'result|0.value.verification': { channel: 'required', maskedTarget: 'required' },
      'result|1': { success: 'required', code: 'required' },
    },
    [contact]: { result: { available: 'required', type: 'required' } },
  },
  bind: ctx => ({
    [deletion]: (_args, request) => ctx.accountSafetyReads.deletion(request),
    [contact]: (_args, request) => ctx.accountSafetyReads.contact(request),
  }),
} satisfies HostFamilyAssembly;
