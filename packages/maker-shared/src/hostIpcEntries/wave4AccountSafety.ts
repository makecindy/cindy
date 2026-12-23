import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const success = { type: 'boolean', literal: true } as const;
const failure = { type: 'boolean', literal: false } as const;
const retryAt = { type: 'number', optional: true } as const;
const contactType = { type: 'string', enum: ['email', 'phone'] } as const;
const sendChannel = { type: 'string', enum: ['sms', 'email'] } as const;
const verificationFields = { 'channel': sendChannel, maskedTarget: text } as const;
const object = <T extends Record<string, HostIpcSchema>>(properties: T) => ({ type: 'object', properties }) as const;
const outcome = <T extends HostIpcSchema>(value: T) => ({ type: 'oneOf', variants: [
  object({ success, value }), object({ success: failure, code: text }),
] }) as const;
const contactOutcome = <T extends HostIpcSchema>(value: T) => ({ type: 'oneOf', variants: [
  object({ success, value }), object({ success: failure, code: text, retryAt }),
] }) as const;

const optionalTime = { ...text, optional: true } as const;
const deletionStatus = object({
  status: { ...text, enum: ['pending', 'processing', 'completed', 'cancelled'] },
  requestedAt: text, deleteAfter: text, processingAt: optionalTime, completedAt: optionalTime, cancelledAt: optionalTime,
});

const localRead = {
  contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer',
  nativeOnly: true, documentScope: 'connection', params: [],
} as const;
const localWrite = { ...localRead, access: 'write' } as const;
const handoffId = { type: 'string', maxLength: 64 } as const;

export const WAVE4_ACCOUNT_SAFETY_IPC = [
  { ...localWrite, channel: 'auth:account-deletion:clear-receipt', result: { type: 'void' } },
  { ...localWrite, channel: 'auth:account-deletion:confirm', timeoutMs: 180_000,
    params: [object({ challengeId: { ...text, nonBlank: true, maxLength: 256 }, code: { ...text, nonBlank: true, maxLength: 6 } })],
    result: outcome(deletionStatus) },
  { ...localRead, channel: 'auth:account-deletion:get-availability', result: { type: 'oneOf', variants: [
    { type: 'object', properties: { success: { type: 'boolean', literal: true }, value: { type: 'object', properties: {
      available: { type: 'boolean' }, manualAppleRevocationRequired: { type: 'boolean' },
      verification: { optional: true, type: 'object', properties: verificationFields },
    } } } },
    { type: 'object', properties: { success: { type: 'boolean', literal: false }, code: { type: 'string' } } },
  ] } },
  { ...localRead, channel: 'auth:account-deletion:get-status', result: outcome({ ...deletionStatus, nullable: true }) },
  { ...localWrite, channel: 'auth:account-deletion:request-challenge',
    result: outcome(object({ challengeId: text, 'channel': sendChannel, maskedTarget: text, expiresAt: text })) },
  { ...localWrite, channel: 'auth:contact-change:cancel', result: { type: 'void' } },
  { ...localWrite, channel: 'auth:contact-change:confirm',
    params: [object({ value: { type: 'string', maxLength: 320 }, code: { type: 'string', maxLength: 32 } })],
    result: contactOutcome(object({ type: contactType, maskedValue: text })) },
  { ...localRead, channel: 'auth:contact-change:get-availability', result: { type: 'object', properties: {
    available: { type: 'boolean' }, type: { type: 'string', enum: ['email', 'phone'], nullable: true },
  } } },
  { ...localWrite, channel: 'auth:contact-change:request-current-code', result: contactOutcome(object(verificationFields)) },
  { ...localWrite, channel: 'auth:contact-change:request-new-code', params: [{ type: 'string', maxLength: 320 }],
    result: contactOutcome({ type: 'void', nullable: true }) },
  { ...localWrite, channel: 'auth:contact-change:verify-current-code', params: [{ type: 'string', maxLength: 32 }],
    result: contactOutcome(object({ type: contactType })) },
  { ...localWrite, channel: 'auth:qr-handoff:create', result: { type: 'oneOf', variants: [
    object({ success, handoffId: text, payload: text, expiresAt: text }), object({ success: failure, code: text }),
  ] } },
  { ...localWrite, channel: 'auth:qr-handoff:decide', params: [handoffId, { type: 'boolean' }], result: { type: 'oneOf', variants: [
    object({ success }), object({ success: failure, code: text }),
  ] } },
  { ...localWrite, channel: 'auth:qr-handoff:state', params: [handoffId], result: { type: 'oneOf', variants: [
    object({
      success, status: { type: 'string', enum: ['pending', 'claimed', 'approved', 'denied', 'expired'] },
      expiresAt: { ...text, optional: true },
      requester: { optional: true, type: 'object', properties: {
        clientType: { type: 'string', enum: ['desktop', 'mobile', 'web'] },
        deviceName: { ...text, optional: true }, platform: { ...text, optional: true },
      } },
    }),
    object({ success: failure, code: text, retryAt }),
  ] } },
] as const satisfies readonly HostIpcEntry[];
