import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { createAnalyticsPreferenceStore } from '../../../../desktop/src/main/analyticsPreferenceStoreCore.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { enrollTokenReporting, reportingWindowId } from '../../../../desktop/src/main/product-token-usage/enrollmentCore.js';
import { captureProfileDirectory, clearPinnedTokenGrants, deleteTokenReportingWindow, TOKEN_GRANTS_FILE } from '../../../../desktop/src/main/product-token-usage/revocationCore.js';
import { usageBatches, type Participation } from '../../../../desktop/src/main/product-token-usage/usageBatchesCore.js';
import { reportingAccountKey } from '../../../../desktop/src/main/product-token-usage/reportingAccountCore.js';
import { readLedger } from '../../../../desktop/src/main/product-token-usage/ledger.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../../../../desktop/src/main/utils/atomicWriteFile.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { requireHostWindowDocument } from '../../ipc/document-lifetime.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';
import { internalAnalyticsWrite } from './analyticsWriterCore.js';
import type { Wave4Scope } from './runtimeOwners.js';

type Step = 'drain' | 'apply' | 'finish' | 'batch' | 'ack';
interface Request {
  step: Step;
  ticket: string;
  enabled: boolean;
  reporting: boolean;
}
interface Reporting {
  realm(): 'cn' | 'global' | null;
  dispatch(realm: 'cn' | 'global', body: object, signal: AbortSignal, check: () => void): Promise<void>;
  onCommitted?(state: { enabled: boolean; consent: boolean; reset: boolean }): void;
}
interface Session {
  next: Exclude<Step, 'drain'>;
  document: Wave4Scope['document'] | AbortSignal;
  generation: number;
  ticket: string;
  expires: number;
  revision: string;
  action: string;
  profile: string;
  pending?: { body: object; source: string; acknowledge(grant: Participation): void };
}
const sessions = new WeakMap<CurrentDbClientSnapshot, Session>();
const refuse = (): never => throwIpcError('PERMISSION_DENIED', 'Statistics transfer is not current');

function parse(raw: unknown, reset: boolean) {
  const input = raw as Request;
  if (!input || !['drain', 'apply', 'finish', 'batch', 'ack'].includes(input.step) ||
      typeof input.ticket !== 'string' || typeof input.enabled !== 'boolean' || typeof input.reporting !== 'boolean' ||
      reset && !input.enabled) refuse();
  return input;
}

export async function commitAnalyticsPreference(ctx: HostIpcHandlerContext, reset: boolean, raw: unknown,
  profile: string, authority: HostTaskWriteAdmissionDeps, captureHandover: (() => Wave4Scope | undefined) | undefined, reporter: Reporting) {
  const membershipId = ctx.owner.dataOwnerId ?? refuse();
  if (!membershipId || !ctx.registerReplyCheck || ctx.caller !== 'local' || getDeviceLinkInvokeContext()) refuse();
  const { step, ticket, reporting, enabled } = parse(raw, reset);
  const realm = reporter.realm();
  if (reporting && !realm) refuse();
  const window = requireHostWindowDocument(ctx);
  const handover = captureHandover ? captureHandover() ?? refuse() : undefined;
  const document = handover?.document ?? window.signal;
  const signal = handover?.signal ?? AbortSignal.any([ctx.signal, window.signal]);
  const db = getCurrentDbClientSnapshot() ?? refuse();
  if (db.userId !== membershipId) refuse();
  const dir = captureProfileDirectory(profile);
  const owner = realm && reportingAccountKey(realm, membershipId);
  const action = JSON.stringify([reset, reporting, enabled, owner, window.connectionGeneration]);
  const generation = authority.profileHoldGeneration();
  const writable = captureHostTaskWriteAdmission(authority, ctx);
  const deliver = () => {
    signal.throwIfAborted();
    handover?.assertCurrent();
    if (requireHostWindowDocument(ctx).signal !== window.signal ||
        realm !== reporter.realm() || db !== getCurrentDbClientSnapshot() || db.userId !== ctx.owner.dataOwnerId ||
        captureProfileDirectory(profile).identity !== dir.identity) refuse();
  };
  const check = () => { deliver(); handover?.assertBeforeCommit(); writable(); };
  ctx.registerReplyCheck!(() => {
    try {
      if (step === 'batch') check();
      else deliver();
      return true;
    } catch { return false; }
  });
  const store = createAnalyticsPreferenceStore(() => join(profile, 'analytics-settings.json'), console);
  const file = join(profile, TOKEN_GRANTS_FILE);
  const grants = (): Record<string, Participation> => JSON.parse(readAtomicFileSync(file, { repair: false }) ?? '{}');
  const save = (rows: Record<string, Participation>) =>
    atomicWriteFileSync(file, JSON.stringify(rows), { beforeWrite: check });
  return internalAnalyticsWrite(signal, check, async () => {
    check();
    const before = store.inspect();
    if (before.status !== 'ready') return refuse();
    const previous = sessions.get(db);
    const result = (next: Session['next'] | null, state = before, pending?: Session['pending']) => {
      const nonce = randomUUID();
      if (next) sessions.set(db, {
        next, document, generation, ticket: nonce, action, profile: dir.identity,
        revision: state.revision, expires: next === 'batch' ? Infinity : Date.now() + 30_000, pending,
      });
      return { step, ticket: nonce, enabled: state.value.analyticsEnabled, consent: state.value.privacyConsentAccepted,
        customized: state.customizedKeys.includes('analyticsEnabled'), batch: !!pending };
    };
    if (step === 'drain') {
      if (ticket) refuse();
      return result('apply');
    }
    if (!previous || previous.next !== step || previous.action !== action || previous.ticket !== ticket ||
        previous.document !== document || previous.generation !== generation || previous.expires <= Date.now() ||
        previous.profile !== dir.identity || before.revision !== previous.revision) return refuse();
    sessions.delete(db);
    if (step === 'apply') return result('finish');
    if (step === 'finish') {
      const arm = enabled && reporting && before.value.privacyConsentAccepted;
      const state = await store.commitAtomic(reset ? { clear: ['analyticsEnabled'] } : { set: { analyticsEnabled: enabled } }, {
        expectedRevision: before.revision, assertWritable: check, assertCurrent: deliver,
        async beforePublish() {
          check();
          if (!enabled || !before.value.analyticsEnabled) {
            clearPinnedTokenGrants(dir, check);
            if (Object.keys(grants()).length) refuse();
            await deleteTokenReportingWindow(db.client, check);
            check();
          }
          if (!arm) return;
          if (!owner) return refuse();
          const values = grants();
          const record = values[owner]?.account;
          const window = await db.client.queryOne<{ generation: string }>('SELECT generation FROM token_reporting_window WHERE id=1');
          check();
          if (record?.startsAt && window?.generation === reportingWindowId(record.secret)) return;
          const enrollment = await enrollTokenReporting(db.client, check);
          check();
          values[owner] = { ...enrollment.legacy, account: enrollment.account };
          save(values);
        },
      });
      reporter.onCommitted?.({
        enabled: state.value.analyticsEnabled,
        consent: state.value.privacyConsentAccepted,
        reset,
      });
      deliver();
      return result(arm ? 'batch' : null, state);
    }
    if (!owner || !reporting || !before.value.privacyConsentAccepted || !before.value.analyticsEnabled) return refuse();
    const records = grants(), grant = records[owner];
    if (!grant?.account) return refuse();
    if (step === 'ack') {
      const pending = previous.pending;
      if (!pending || !realm) return refuse();
      const authorize = () => {
        check();
        if (store.inspect().revision !== previous.revision || JSON.stringify(grants()[owner]) !== pending.source) refuse();
      };
      authorize();
      await reporter.dispatch(realm, pending.body, signal, authorize);
      authorize();
      pending.acknowledge(grant);
      save(records);
      return result('batch');
    }
    const today = new Date().toISOString().slice(0, 10);
    const oldest = new Date(Date.now() - 89 * 86400000).toISOString().slice(0, 10);
    const rows = await readLedger(db.client, grant.day > oldest ? grant.day : oldest);
    check();
    for await (const batch of usageBatches(db.client, grant, rows, oldest, today)) {
      check();
      return result('ack', before, { ...batch, source: JSON.stringify(grant) });
    }
    check();
    return result('batch');
  });
}
