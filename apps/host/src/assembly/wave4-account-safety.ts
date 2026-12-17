import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';
import type { wireWave4AccountSafety } from './wiring/wave4-account-safety.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly accountSafetyReads: ReturnType<typeof wireWave4AccountSafety>['accountSafetyReads'];
    readonly accountSafetyOperation: ReturnType<typeof wireWave4AccountSafety>['accountSafetyOperation'];
  }
}

const deletion = 'auth:account-deletion:get-availability';
const contact = 'auth:contact-change:get-availability';
const operations = [
  'auth:account-deletion:request-challenge', 'auth:account-deletion:confirm',
  'auth:account-deletion:get-status', 'auth:account-deletion:clear-receipt',
  'auth:contact-change:cancel', 'auth:contact-change:confirm',
  'auth:contact-change:request-current-code', 'auth:contact-change:request-new-code', 'auth:contact-change:verify-current-code',
  'auth:qr-handoff:create', 'auth:qr-handoff:decide', 'auth:qr-handoff:state',
] as const;
export type AccountSafetyOperation = typeof operations[number];
const code = { success: 'required', code: 'required' } as const;
const retry = { success: 'required', code: 'required', retryAt: 'optional' } as const;
const outcome = { success: 'required', value: 'required' } as const;

const deletionResult = {
  'result|0': outcome,
  'result|0.value': {
    status: 'required', requestedAt: 'required', deleteAfter: 'required',
    processingAt: 'optional', completedAt: 'optional', cancelledAt: 'optional',
  },
  'result|1': code,
} as const;

export const wave4AccountSafetyFamily = {
  family: 'wave4-account-safety',
  ports: { accountSafetyReads: 'lazy', accountSafetyOperation: 'lazy' },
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
    'auth:account-deletion:request-challenge': {
      'result|0': outcome,
      'result|0.value': { challengeId: 'required', channel: 'required', maskedTarget: 'required', expiresAt: 'required' },
      'result|1': code,
    },
    'auth:account-deletion:confirm': deletionResult,
    'auth:account-deletion:get-status': deletionResult,
    'auth:contact-change:confirm': {
      'result|0': outcome, 'result|0.value': { type: 'required', maskedValue: 'required' }, 'result|1': retry,
    },
    'auth:contact-change:request-current-code': {
      'result|0': outcome, 'result|0.value': { channel: 'required', maskedTarget: 'required' }, 'result|1': retry,
    },
    'auth:contact-change:request-new-code': { 'result|0': outcome, 'result|1': retry },
    'auth:contact-change:verify-current-code': { 'result|0': outcome, 'result|0.value': { type: 'required' }, 'result|1': retry },
    'auth:qr-handoff:create': {
      'result|0': { success: 'required', handoffId: 'required', payload: 'required', expiresAt: 'required' }, 'result|1': code,
    },
    'auth:qr-handoff:decide': { 'result|0': { success: 'required' }, 'result|1': code },
    'auth:qr-handoff:state': {
      'result|0': { success: 'required', status: 'required', expiresAt: 'optional', requester: 'optional' },
      'result|0.requester': { clientType: 'required', deviceName: 'optional', platform: 'optional' },
      'result|1': retry,
    },
  },
  bind: ctx => ({
    [deletion]: (_args, request) => ctx.accountSafetyReads.deletion(request),
    [contact]: (_args, request) => ctx.accountSafetyReads.contact(request),
    ...Object.fromEntries(operations.map(name => [name,
      (args: readonly unknown[], request: Parameters<typeof ctx.accountSafetyOperation>[0]) =>
        ctx.accountSafetyOperation(request, name)(args)])),
  }),
} satisfies HostFamilyAssembly;
