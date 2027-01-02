import { randomUUID, verify, type KeyObject } from 'node:crypto';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { hostIpcPath, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { LEGAL_TERMS_VERSION } from '../../../../desktop/src/shared/legalTermsVersion.js';
import { consentBytes, type ConsentChannel } from '../../../../desktop/src/main/privacyConsentCore.js';
import { captureProfileDirectory } from '../../../../desktop/src/main/product-token-usage/revocationCore.js';
import { createAnalyticsPreferenceStore } from '../../../../desktop/src/main/analyticsPreferenceStoreCore.js';
import { createTermsStore } from '../../../../desktop/src/main/privacyTermsCore.js';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission } from '../provisional-session-commit.js';
import type { PrivacyConsentServices } from '../../assembly/wiring/privacy-consent.js';
import { internalAnalyticsWrite } from './analyticsWriterCore.js';

interface NativeTransport {
  key: KeyObject;
  instance: string;
  signedOut: boolean;
  active(): boolean;
}

const transports = new WeakMap<AbortSignal, NativeTransport>();
const log = createLogger('privacy-consent');

export function isConsentPath(path: string) {
  return path === hostIpcPath('analytics:consent-accept') || path === hostIpcPath('analytics:legal-terms-accept');
}

export function bindConsentTransport(signal: AbortSignal, transport: NativeTransport) {
  transports.set(signal, transport);
}

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'Original consent window unavailable');
}

function persist(
  root: string,
  channel: ConsentChannel,
  check: () => void,
  onSettingsCommitted?: (analyticsEnabled: boolean) => void,
) {
  const file = join(root, 'analytics-settings.json');
  return withCrossProcessLock(file + '.lock', {
    label: 'analytics-settings', waitMs: 8_000, beforeAttempt: check,
  }, async lock => {
    if (!lock.held) deny();
    check();
    if (channel === 'analytics:consent-accept') {
      const store = createAnalyticsPreferenceStore(() => file, log);
      const settings = store.inspect();
      if (settings.status !== 'ready') throwIpcError('PRECONDITION_FAILED', 'Privacy settings are unreadable');
      if (!settings.value.privacyConsentAccepted) {
        const empty = !settings.isCustomized && existsSync(file);
        const patch = empty ? { privacyConsentAccepted: true, analyticsEnabled: false } : { privacyConsentAccepted: true };
        store.writePatch(patch, { preserveDefaults: true }, check);
        onSettingsCommitted?.(patch.analyticsEnabled ?? settings.value.analyticsEnabled);
      }
    }
    check();
    const terms = createTermsStore(() => join(root, 'legal-terms-consent.json'), log);
    try {
      if (terms.read().acceptedVersion !== LEGAL_TERMS_VERSION) {
        terms.writePatch({ acceptedVersion: LEGAL_TERMS_VERSION }, undefined, check);
      }
    } catch (error) {
      check();
      if (error instanceof Error && error.name === 'AdmissionError') throw error;
      log.warn('Legal terms accepted for the current session only');
    }
  });
}

interface Ticket {
  scope: string;
  expires: number;
  key: KeyObject;
  lease: PrivacyConsentServices['admission'];
  hold: number;
}

export function createConsentWriter(ports: PrivacyConsentServices) {
  const pending = new Map<string, Ticket>();
  return async (ctx: HostIpcHandlerContext, channel: ConsentChannel, raw: unknown) => {
    const { signal, owner, callerDocument } = ctx;
    const transport = transports.get(signal) ?? deny();
    const lease = ports.admission;
    if (ctx.caller !== 'local' || !callerDocument || !ctx.registerReplyCheck || getDeviceLinkInvokeContext() ||
        !transport.active() || !transport.instance || transport.key.asymmetricKeyType !== 'ed25519' ||
        transport.signedOut !== (owner.dataOwnerId === null)) deny();
    const { role, ticket, proof } = raw as Record<string, unknown>;
    if ((role !== 'main' && role !== 'secondary') || (transport.signedOut && role !== 'main') ||
        typeof ticket !== 'string' || typeof proof !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(proof)) deny();
    const authority = ports.taskWriteAdmission;
    const writable = captureHostTaskWriteAdmission(authority, ctx);
    const root = ports.profileDir;
    const profile = captureProfileDirectory(root).identity;
    const bytes = (nonce: string) => consentBytes(channel, transport.instance, callerDocument, role, profile, owner, nonce);
    if (!verify(null, bytes(ticket), transport.key, Buffer.from(proof, 'base64url'))) deny();
    const scope = bytes('').toString();
    const current = () => {
      signal.throwIfAborted();
      assertHostTaskOwner(authority, owner);
      if (!transport.active() || ports.admission !== lease || ports.profileDir !== root ||
          authority !== ports.taskWriteAdmission || captureProfileDirectory(root).identity !== profile ||
          (lease && captureProfileDirectory(lease.profile).identity !== profile)) deny();
    };
    const check = () => {
      current();
      lease?.assertCurrent();
      writable();
    };
    check();
    ctx.registerReplyCheck(() => {
      try {
        current();
        if (lease) {
          if ('assertDeliveryCurrent' in lease && typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
          else lease.assertCurrent();
        }
        return true;
      } catch { return false; }
    });
    const hold = authority.profileHoldGeneration();
    const now = performance.now();
    for (const [id, item] of pending) if (item.expires <= now) pending.delete(id);
    if (!ticket) {
      if (pending.size >= 64) deny();
      const id = randomUUID();
      pending.set(id, { key: transport.key, scope, expires: now + 12_000, hold, lease });
      return { ticket: id, committed: false };
    }
    const grant = pending.get(ticket) ?? deny();
    if (grant.scope !== scope || grant.key !== transport.key || grant.lease !== lease || grant.hold !== hold) deny();
    pending.delete(ticket);
    const beforeCommit = () => {
      check();
      if (performance.now() >= grant.expires) deny();
    };
    await internalAnalyticsWrite(signal, beforeCommit, async () => {
      beforeCommit();
      await persist(root, channel, beforeCommit, analyticsEnabled => {
        ports.onAnalyticsPreferenceChanged?.(analyticsEnabled, undefined);
      });
    });
    return { ticket, committed: true };
  };
}
