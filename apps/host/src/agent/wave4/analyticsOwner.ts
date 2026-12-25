import { LEGAL_TERMS_VERSION } from '../../../../desktop/src/shared/legalTermsVersion.js';
import type { AnalyticsSettingsSnapshot, createLegalTermsProcess } from '../../../../desktop/src/main/host-window-adapters/localSettingsWindowCore.js';
import { createAnalyticsWriterCore, type AnalyticsWriterLease } from './analyticsWriterCore.js';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { AnalyticsSettingsPayload } from '../../../../desktop/src/shared/analyticsSettings.js';
import { createAnalyticsQueue, type AnalyticsAction, type AnalyticsReporter } from '../../assembly/analytics.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';

type Context = HostIpcHandlerContext;
export interface AnalyticsOwnerPorts {
  nativeInstance: string;
  authority: HostTaskWriteAdmissionDeps;
  admission(): (AdmissionLease & { assertDeliveryCurrent(): void }) | null;
  captureDocument(ctx: Context, lease: { assertCurrent(): void }): RequestDocumentScope | null;
  signedOutDocument(ctx: Context): DocumentRegistration | null;
  peer(registration: DocumentRegistration): string | null;
  analyticsReporter: AnalyticsReporter & AnalyticsWriterLease & {
    readonly terms: ReturnType<typeof createLegalTermsProcess>;
    settings(registration: DocumentRegistration): AnalyticsSettingsSnapshot | null;
  };
}

function changed(): never {
  return throwIpcError('PRECONDITION_FAILED', 'Statistics session or receipt changed');
}

function payload(raw: unknown, ticket: string, action: AnalyticsAction, allowed: boolean): AnalyticsSettingsPayload {
  const receipt = raw as { ticket?: unknown; settings?: Partial<AnalyticsSettingsPayload> } | null;
  if (receipt?.ticket !== ticket || !receipt.settings) changed();
  const { privacyConsentAccepted, analyticsEnabled, analyticsEnabledCustomized, legalTermsUpdateRequired } = receipt.settings;
  if (typeof privacyConsentAccepted !== 'boolean' || typeof analyticsEnabled !== 'boolean' ||
      typeof analyticsEnabledCustomized !== 'boolean' || typeof legalTermsUpdateRequired !== 'boolean' ||
      typeof allowed !== 'boolean' || receipt.settings.allowed !== allowed ||
      allowed && (!privacyConsentAccepted || !analyticsEnabled) ||
      action === 'accept' && (!privacyConsentAccepted || legalTermsUpdateRequired) ||
      action === 'reset' && analyticsEnabledCustomized ||
      (action === 'enable' || action === 'disable') && (analyticsEnabled !== (action === 'enable') || !analyticsEnabledCustomized))
    changed();
  return { privacyConsentAccepted, analyticsEnabled, analyticsEnabledCustomized, allowed, legalTermsUpdateRequired };
}

export function createAnalyticsOwner(ports: AnalyticsOwnerPorts) {
  const { analyticsReporter, nativeInstance, authority } = ports;
  const ownerStamp = Object.freeze({ ...authority.readOwnerStamp() });
  const snapshot = getCurrentDbClientSnapshot(), originalLease = ports.admission() ?? changed();
  const terms = analyticsReporter.terms;
  if (!nativeInstance || !terms || realpathSync.native(terms.profile) !== originalLease.profile ||
      terms.ports.owner() !== ownerStamp.dataOwnerId || terms.ports.generation() !== ownerStamp.ownerGeneration) changed();
  const writer = createAnalyticsWriterCore(analyticsReporter);
  const enqueue = createAnalyticsQueue({ analyticsReporter }, writer);
  async function run(ctx: Context, action: AnalyticsAction | 'terms') {
    if (getDeviceLinkInvokeContext() || ctx.caller !== 'local' || !ctx.callerDocument ||
        !ctx.assertCallerAuthorized || !ctx.registerReplyCheck || !ctx.onReplyFinished) changed();
    const owner = Object.freeze({ ...ctx.owner });
    const anonymous = owner.dataOwnerId === null;
    const db = getCurrentDbClientSnapshot();
    if (ctx.nativeHostInstance !== nativeInstance || !matchesHostIpcOwnerStamp(ownerStamp, owner) || db !== snapshot ||
        (anonymous ? (action !== 'accept' && action !== 'terms') || db !== null
          : !owner.dataOwnerId || db?.userId !== owner.dataOwnerId)) changed();
    const lease = ports.admission() ?? changed();
    const admit = captureHostTaskWriteAdmission(authority, { owner, signal: ctx.signal });
    const current = () => {
      writer.current();
      if (analyticsReporter.terms !== terms || terms.ports.owner() !== owner.dataOwnerId ||
          terms.ports.generation() !== owner.ownerGeneration || ctx.nativeHostInstance !== nativeInstance ||
          originalLease !== lease || ctx.signal.aborted || ports.admission() !== lease || lease.profile !== realpathSync.native(getUserDataDir()) ||
          ports.analyticsReporter !== analyticsReporter || ports.authority !== authority || ports.nativeInstance !== nativeInstance ||
          getCurrentDbClientSnapshot() !== db || isAppSessionBoundaryPending() || authority.isOwnerBoundaryPending() ||
          !matchesHostIpcOwnerStamp(ctx.owner, owner) || !matchesHostIpcOwnerStamp(getActiveDataOwnerPushStamp(), owner) ||
          !matchesHostIpcOwnerStamp(authority.readOwnerStamp(), owner)) changed();
      lease.assertDeliveryCurrent();
    };
    current();
    const scope = anonymous ? null : ports.captureDocument(ctx, { assertCurrent: current }) ?? changed();
    const registration = (scope ? scope.registration : ports.signedOutDocument(ctx)) ?? changed();
    const { connection } = registration;
    const peer = ports.peer(registration);
    if (!connection || typeof peer !== 'string' || !peer.trim()) changed();
    const lifetime = scope ? getHostDocumentLifetime(ctx) : registration.signal;
    const signal = AbortSignal.any([writer.signal, lifetime, registration.signal, ctx.signal, ...(scope ? [scope.signal] : [])]);
    const deliver = () => {
      current();
      ctx.assertCallerAuthorized!();
      if (signal.aborted || registration.signal.aborted || connection !== registration.connection ||
          registration.document !== ctx.callerDocument || !matchesHostIpcOwnerStamp(registration.owner, owner) ||
          ports.peer(registration) !== peer) changed();
      if (scope) {
        if (scope.registration !== registration || getHostDocumentLifetime(ctx) !== lifetime) changed();
        scope.assertCurrent();
      } else if (ports.signedOutDocument(ctx) !== registration || ctx.nativeHostInstance !== nativeInstance) changed();
    };
    ctx.registerReplyCheck(() => { try { deliver(); return true; } catch { return false; } });
    const verify = () => { deliver(); admit(); lease.assertCurrent(); };
    if (action === 'terms') {
      const bridge = analyticsReporter.settings(registration) ?? changed();
      const delivery = () => {
        deliver();
        if (analyticsReporter.settings(registration) !== bridge || bridge.document !== registration ||
            realpathSync.native(bridge.profile) !== lease.profile || !bridge.ownsTerms(terms)) changed();
        bridge.current();
      };
      ctx.registerReplyCheck(() => { try { delivery(); return true; } catch { return false; } });
      const write = () => { delivery(); verify(); };
      return writer.schedule(signal, write, async () => {
        let active = true, invoked = false;
        try {
          let completed: AnalyticsSettingsPayload | undefined;
          const result = await bridge.withWriter(write, () => {
            if (!active || invoked) changed();
            invoked = true;
            write();
            const receipt = bridge.accept(write);
            delivery();
            if (!receipt || receipt.owner !== owner.dataOwnerId || receipt.version !== LEGAL_TERMS_VERSION ||
                typeof receipt.persisted !== 'boolean' || terms.acceptedThisSession !== LEGAL_TERMS_VERSION) changed();
            const settings = bridge.settings();
            if (settings.legalTermsUpdateRequired) changed();
            bridge.notify(settings, delivery);
            completed = settings;
            return settings;
          });
          if (!completed || result !== completed) changed();
          delivery();
          return result;
        } finally { active = false; }
      });
    }
    const ticket = randomUUID();
    const { receipt, allowed } = await enqueue({ action, ticket, peer, db, request: { owner, signal }, verify });
    deliver();
    if (action === 'accept' && terms.acceptedThisSession !== LEGAL_TERMS_VERSION) changed();
    return payload(receipt, ticket, action, allowed);
  }

  return {
    retire: writer.retire,
    async legalTermsAccept(ctx: Context) {
      if (arguments.length !== 1) throwIpcError('INVALID_PARAMS', 'Legal terms take no arguments');
      return run(ctx, 'terms');
    },
    async consentAccept(ctx: Context) {
      if (arguments.length !== 1) throwIpcError('INVALID_PARAMS', 'Consent takes no arguments');
      return run(ctx, 'accept');
    },
    async resetEnabled(ctx: Context) {
      if (arguments.length !== 1) throwIpcError('INVALID_PARAMS', 'Reset takes no arguments');
      return run(ctx, 'reset');
    },
    async setEnabled(ctx: Context, enabled: boolean) {
      if (arguments.length !== 2 || typeof enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
      return run(ctx, enabled ? 'enable' : 'disable');
    },
  };
}
