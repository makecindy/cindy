import type { HostIpcHandlerContext, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { enrollTokenReporting } from '../../../desktop/src/main/product-token-usage/enrollmentCore.js';
import {
  captureProfileDirectory, clearPinnedTokenGrants, deleteTokenReportingWindow,
} from '../../../desktop/src/main/product-token-usage/revocationCore.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import type { HostAssemblyContext } from './context.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';

export interface AnalyticsReporter {
  version(): string;
  allowed(): boolean;
  call(peer: string, operation: Record<string, unknown>, signal: AbortSignal, check: () => void): Promise<unknown>;
}
export type AnalyticsAction = 'accept' | 'reset' | 'enable' | 'disable';
type AnalyticsRequest = { peer: string; ticket: string; enabled?: unknown };

interface Update {
  action: AnalyticsAction;
  peer: string;
  ticket: string;
  request: { owner: HostIpcOwnerStamp; signal: AbortSignal };
  db: ReturnType<typeof getCurrentDbClientSnapshot>;
  verify(): void;
}

export function createAnalyticsQueue(ctx: { analyticsReporter: AnalyticsReporter }) {
  let tail = Promise.resolve();
  return function enqueue({ action, peer, ticket, request, db, verify }: Update) {
    verify();
    const profile = action === 'disable' ? captureProfileDirectory(getUserDataDir()) : null;
    const next = tail.then(async () => {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]);
      const check = () => { signal.throwIfAborted(); verify(); };
      check();
      const version = ctx.analyticsReporter.version();
      const call = async (step: string, extra = {}, guard = check) => {
        guard();
        let active = true;
        const beforeEffect = () => {
          if (!active) throwIpcError('PRECONDITION_FAILED', 'Statistics step expired');
          guard();
        };
        const aborted = Promise.withResolvers<never>();
        const stop = () => aborted.reject(signal.reason);
        signal.addEventListener('abort', stop, { once: true });
        try {
          const result = await Promise.race([aborted.promise, ctx.analyticsReporter.call(peer, {
            method: 'analytics.apply', action, step, ticket, version, owner: request.owner, ...extra,
          }, signal, beforeEffect)]);
          signal.throwIfAborted();
          return result;
        } finally { active = false; signal.removeEventListener('abort', stop); }
      };
      if (await call('drain') !== ticket) throwIpcError('PRECONDITION_FAILED', 'Statistics reporter did not drain');
      check();
      const prepared = await call('apply') as { ticket?: unknown; baseline?: unknown } | null;
      if (!prepared || prepared.ticket !== ticket) throwIpcError('PRECONDITION_FAILED', 'Statistics writer did not confirm');
      check();
      const baseline = prepared.baseline;
      if (!db && (action !== 'accept' || baseline !== null))
        throwIpcError('PRECONDITION_FAILED', 'Statistics account unavailable');
      const checkPermission = (allowed: boolean) => () => {
        check();
        if (ctx.analyticsReporter.allowed() !== allowed) throwIpcError('PRECONDITION_FAILED', 'Statistics permission changed');
      };
      const checkAllowed = checkPermission(true);
      let enrollment;
      if (action === 'disable') {
        if (baseline !== null) throwIpcError('PRECONDITION_FAILED', 'Statistics reporter is still enrolled');
        const checkRevoked = checkPermission(false);
        clearPinnedTokenGrants(profile!, checkRevoked);
        await deleteTokenReportingWindow(db!.client, checkRevoked);
        checkRevoked();
      } else if (baseline === 'new') {
        enrollment = await enrollTokenReporting(db!.client, checkAllowed);
        checkAllowed();
      } else if (typeof baseline === 'string' && /^[a-f0-9]{64}$/.test(baseline)) {
        checkAllowed();
        const active = await db!.client.queryOne<{ generation: string }>('SELECT generation FROM token_reporting_window WHERE id=1');
        if (active?.generation !== baseline) throwIpcError('PRECONDITION_FAILED', 'Statistics baseline changed');
        checkAllowed();
      } else if (baseline !== null) {
        throwIpcError('PRECONDITION_FAILED', 'Unknown statistics baseline');
      }
      const finish = action === 'disable' ? checkPermission(false) : baseline === null ? check : checkAllowed;
      const allowed = ctx.analyticsReporter.allowed();
      const receipt = await call('finish', { enrollment }, finish);
      return { receipt, allowed };
    });
    tail = next.then(() => {}, () => {});
    return next;
  };
}

interface AnalyticsOwner {
  consentAccept(ctx: HostIpcHandlerContext): Promise<unknown>;
  resetEnabled(ctx: HostIpcHandlerContext): Promise<unknown>;
  setEnabled(ctx: HostIpcHandlerContext, enabled: boolean): Promise<unknown>;
}

function bindAnalytics(ctx: Pick<HostAssemblyContext, 'localDbAdmission'> & {
  analyticsReporter: AnalyticsReporter; analyticsOwner?: AnalyticsOwner;
}) {
  const enqueue = createAnalyticsQueue(ctx);
  const bind = (method: keyof AnalyticsOwner, resolve: (raw: AnalyticsRequest | undefined) => AnalyticsAction): HostIpcBinding => async (args, request) => {
    if (ctx.analyticsOwner) return Reflect.apply(ctx.analyticsOwner[method], ctx.analyticsOwner, [request, ...args]);
    if (request.caller !== undefined) throwIpcError('PERMISSION_DENIED', 'Statistics requires a registered owner');
    const [raw] = args;
    const action = resolve(raw as AnalyticsRequest | undefined);
    const { peer, ticket } = raw as AnalyticsRequest;
    const admit = captureHostTaskWriteAdmission(ctx.localDbAdmission, request);
    const db = getCurrentDbClientSnapshot();
    const check = () => {
      admit();
      if (!request.owner.dataOwnerId || !db || db.userId !== request.owner.dataOwnerId || db !== getCurrentDbClientSnapshot())
        throwIpcError('PRECONDITION_FAILED', 'Statistics account unavailable');
    };
    const { receipt } = await enqueue({ action, peer, ticket, request, db, verify: check });
    if (receipt !== ticket) throwIpcError('PRECONDITION_FAILED', 'Statistics reporter did not apply the setting');
  };
  return {
    'analytics:consent-accept': bind('consentAccept', () => 'accept'),
    'analytics:settings-reset-enabled': bind('resetEnabled', () => 'reset'),
    'analytics:settings-set-enabled': bind('setEnabled', raw => {
      if (typeof raw?.enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
      return raw.enabled ? 'enable' : 'disable';
    }),
  };
}

export const analyticsFamily = { bind: bindAnalytics };
