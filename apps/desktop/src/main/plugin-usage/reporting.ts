import { PLUGIN_USAGE_BUCKET_FORMAT, PLUGIN_USAGE_BUCKET_FORMAT_V2 } from '@cindy/plugin-protocol';
import { getAccessToken, getActiveAuthRealm, getAuthState, getCurrentUserId, isLocalMode } from '../authManager.js';
import { isAnalyticsAllowed } from '../analytics-settings-store.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { createDesktopPluginMarketApi } from '../plugin-market/api.desktop.js';
import type { PluginUsageIdentity, PluginUsageReportTarget } from '../../shared/pluginUsage.js';
import type { PluginUsageBuckets } from './buckets.js';
import type { PluginUsageOperations } from './operations.js';

export interface PluginUsageReporting {
  scope(): string | null;
  target(identity: PluginUsageIdentity): PluginUsageReportTarget | null;
  resolveEncoding?: ConstructorParameters<typeof PluginUsageBuckets>[0]['resolveEncoding'];
  send: ConstructorParameters<typeof PluginUsageBuckets>[0]['send'];
  operations?: Pick<ConstructorParameters<typeof PluginUsageOperations>[0], 'supports' | 'send'>;
}

/** The installed release's verified origin is frozen into each event, never inferred on retry. */
export function createPluginUsageReporting(ownerId: string): PluginUsageReporting {
  const api = createDesktopPluginMarketApi();
  const root = () => {
    try {
      return getClientEndpoint('pluginApiBaseUrl').replace(/\/+$/, '');
    } catch {
      return '';
    }
  };
  const allowed = () => !isLocalMode() && getCurrentUserId() === ownerId && isAnalyticsAllowed();
  const canSend = (target: PluginUsageReportTarget) =>
    Boolean(
      target &&
      allowed() &&
      target.ownerId === ownerId &&
      target.serverRoot &&
      target.serverRoot === root() &&
      typeof target.pluginId === 'string' &&
      target.pluginId.length > 0 &&
      ((target.scope === 'public' && target.organizationId === null) ||
        (target.scope === 'organization' &&
          Boolean(target.organizationId) &&
          target.organizationId === getAuthState().user?.orgId)),
    );
  const context = (target: PluginUsageReportTarget, signal: AbortSignal, assertCurrent: () => void) => {
    const realm = getActiveAuthRealm();
    const guard = () => {
      assertCurrent();
      if (!canSend(target) || getActiveAuthRealm() !== realm)
        throw new Error('Plugin usage reporting source changed');
    };
    guard();
    const token = getAccessToken();
    if (!token) throw new Error('Plugin usage reporting authentication unavailable');
    return { token, signal, serverRoot: target.serverRoot, ownerScope: JSON.stringify([realm, ownerId]), assertCurrent: guard };
  };
  return {
    scope() {
      if (!allowed()) return null;
      const serverRoot = root();
      return serverRoot ? JSON.stringify([getActiveAuthRealm(), serverRoot]) : null;
    },
    target(identity) {
      if (
        !allowed() ||
        identity.sourceKind !== 'server' ||
        !identity.pluginId ||
        !identity.releaseId ||
        !identity.verifiedServerRoot ||
        identity.verifiedServerRoot !== identity.serverRoot ||
        (identity.reportingScope !== 'public' && identity.reportingScope !== 'organization')
      )
        return null;
      const target = {
        serverRoot: identity.verifiedServerRoot,
        pluginId: identity.pluginId,
        ownerId,
        scope: identity.reportingScope,
        organizationId: identity.organizationId,
      };
      return canSend(target) ? target : null;
    },
    async resolveEncoding(target, signal, assertCurrent) {
      const capabilities = await api.usageCapabilities(context(target, signal, assertCurrent));
      return {
        format: capabilities?.bucketFormat ?? PLUGIN_USAGE_BUCKET_FORMAT,
        failedCount: capabilities?.failedCountSchemaVersion === 1,
      };
    },
    operations: {
      async supports(target, signal, assertCurrent) {
        return (await api.usageCapabilities(context(target, signal, assertCurrent)))?.operationsSchemaVersion === 1;
      },
      async send(target, events, signal, assertCurrent) {
        const request = context(target, signal, assertCurrent);
        try {
          return await api.reportUsageOperations(events, request);
        } catch (error) {
          const status = (error as { statusCode?: unknown } | null)?.statusCode;
          if (status === 400 || status === 404) await api.usageCapabilities(request, true).catch(() => undefined);
          throw error;
        }
      },
    },
    async send(target, buckets, signal, assertCurrent, format = PLUGIN_USAGE_BUCKET_FORMAT) {
      const request = context(target, signal, assertCurrent);
      try {
        return await api.reportUsageBuckets(target.pluginId, buckets, request, format);
      } catch (error) {
        // An old replica may reject v2 before storage. Recheck capabilities for
        // future work, with this sealed batch retaining its format and IDs.
        if (format === PLUGIN_USAGE_BUCKET_FORMAT_V2 && (error as { statusCode?: unknown } | null)?.statusCode === 400)
          await api.usageCapabilities(request, true).catch(() => undefined);
        throw error;
      }
    },
  };
}
