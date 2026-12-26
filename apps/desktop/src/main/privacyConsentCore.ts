import { sign, type KeyObject } from 'node:crypto';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { LEGAL_TERMS_VERSION } from '../shared/legalTermsVersion.js';
import { captureProfileDirectory } from './product-token-usage/revocationCore.js';
import { throwIpcError } from './utils/ipcValidate.js';

export type ConsentChannel = 'analytics:consent-accept' | 'analytics:legal-terms-accept';

export function isConsentChannel(channel: string): channel is ConsentChannel {
  return channel === 'analytics:consent-accept' || channel === 'analytics:legal-terms-accept';
}

export function consentBytes(channel: ConsentChannel, instance: string, document: string, role: string,
  profile: string, owner: HostIpcOwnerStamp, ticket: string) {
  return Buffer.from(JSON.stringify(['cindy-native-consent', 1, LEGAL_TERMS_VERSION, instance, document,
    role, profile, owner.dataOwnerId, owner.ownerGeneration, channel, ticket]));
}

type Owner = HostIpcOwnerStamp & { canEnterApp: boolean };
type ConsentSource = {
  instance?: string;
  owner(): Owner | null;
  profile(): string;
  assertCurrent(): void;
};
type Document = { id: string; signal: AbortSignal };
export type ConsentInvoke = (body: { role: string; ticket: string; proof: string }) => Promise<unknown>;

export function captureConsent(source: ConsentSource, document: Document, role: 'main' | 'secondary',
  channel: ConsentChannel, key: KeyObject) {
  const instance = source.instance;
  const owner = source.owner();
  const denied = (): never => throwIpcError('PERMISSION_DENIED', 'Consent window unavailable');
  if (!owner || !instance || !document.id || !isConsentChannel(channel) ||
      (owner.dataOwnerId === null ? role !== 'main' || owner.canEnterApp : !owner.canEnterApp)) return denied();
  const stamp = { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration, canEnterApp: owner.canEnterApp };
  const profile = captureProfileDirectory(source.profile()).identity;
  function check() {
    document.signal.throwIfAborted();
    source.assertCurrent();
    const active = source.owner();
    if (!active || !matchesHostIpcOwnerStamp(stamp, active) || stamp.canEnterApp !== active.canEnterApp ||
        source.instance !== instance || captureProfileDirectory(source.profile()).identity !== profile) denied();
  }
  check();
  let used = false;
  return async (invoke: ConsentInvoke) => {
    if (used) return denied();
    used = true;
    const request = async (ticket: string) => {
      check();
      const bytes = consentBytes(channel, instance, document.id, role, profile, stamp, ticket);
      const proof = sign(null, bytes, key).toString('base64url');
      const result = await invoke({ role, ticket, proof }) as { ticket?: unknown; committed?: unknown };
      check();
      if (!result || typeof result.ticket !== 'string' || !/^[a-f0-9-]{36}$/.test(result.ticket) ||
          result.committed !== Boolean(ticket) || ticket && result.ticket !== ticket) return denied();
      return result.ticket;
    };
    const ticket = await request('');
    await request(ticket);
    check();
    return check;
  };
}

export function createPrivacyDispatch() {
  let accepting = false;
  let preferences = 0;
  return (channel: string, args: readonly unknown[], invoke: () => Promise<unknown>) => {
    const consent = isConsentChannel(channel);
    if (!consent && channel !== 'analytics:settings-set-enabled' && channel !== 'analytics:settings-reset-enabled') {
      return invoke();
    }
    if (consent && args.length) throwIpcError('INVALID_PARAMS', 'Consent does not accept renderer arguments');
    if (accepting || consent && preferences > 0) throwIpcError('PRECONDITION_FAILED', 'Privacy change already in progress');
    return run();
    async function run() {
      if (consent) accepting = true;
      else preferences++;
      try { return await invoke(); }
      finally {
        if (consent) accepting = false;
        else preferences--;
      }
    }
  };
}
