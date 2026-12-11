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

interface AnalyticsReporter {
  version(): string;
  allowed(): boolean;
  call(peer: string, operation: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}
type AnalyticsAction = 'accept' | 'reset' | 'enable' | 'disable';
type AnalyticsRequest = { peer: string; ticket: string; enabled?: unknown };

function bindAnalytics(ctx: Pick<HostAssemblyContext, 'localDbAdmission'> & { analyticsReporter: AnalyticsReporter }) {
  let tail = Promise.resolve();
  const bind = (resolve: (raw: AnalyticsRequest | undefined) => AnalyticsAction): HostIpcBinding => async ([raw], request) => {
    const action = resolve(raw as AnalyticsRequest | undefined);
    const { peer, ticket } = raw as AnalyticsRequest;
    const admit = captureHostTaskWriteAdmission(ctx.localDbAdmission, request);
    const db = getCurrentDbClientSnapshot();
    const profile = action === 'disable' ? captureProfileDirectory(getUserDataDir()) : null;
    const check = () => {
      admit();
      if (!request.owner.dataOwnerId || !db || db.userId !== request.owner.dataOwnerId || db !== getCurrentDbClientSnapshot())
        throwIpcError('PRECONDITION_FAILED', 'Statistics account unavailable');
    };
    check();
    const next = tail.then(async () => {
      check();
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]);
      const call = (step: string, extra = {}) => ctx.analyticsReporter.call(peer, {
        method: 'analytics.apply', action, step, ticket, version: ctx.analyticsReporter.version(), owner: request.owner, ...extra,
      }, signal);
      if (await call('drain') !== ticket) throwIpcError('PRECONDITION_FAILED', 'Statistics reporter did not drain');
      check();
      const prepared = await call('apply') as { ticket?: unknown; baseline?: unknown } | null;
      if (!prepared || prepared.ticket !== ticket) throwIpcError('PRECONDITION_FAILED', 'Statistics writer did not confirm');
      const baseline = prepared.baseline;
      const checkPermission = (allowed: boolean) => () => {
        check();
        signal.throwIfAborted();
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
      check();
      const receipt = await call('finish', { enrollment });
      if (receipt !== ticket) throwIpcError('PRECONDITION_FAILED', 'Statistics reporter did not apply the setting');
    });
    tail = next.catch(() => {});
    return next;
  };
  return {
    'analytics:consent-accept': bind(() => 'accept'),
    'analytics:settings-reset-enabled': bind(() => 'reset'),
    'analytics:settings-set-enabled': bind(raw => {
      if (typeof raw?.enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
      return raw.enabled ? 'enable' : 'disable';
    }),
  };
}

export const analyticsFamily = { bind: bindAnalytics };
