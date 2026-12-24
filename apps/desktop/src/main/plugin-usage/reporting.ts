import { PLUGIN_USAGE_BUCKET_FORMAT, PLUGIN_USAGE_BUCKET_FORMAT_V2 } from '@cindy/plugin-protocol';
import { getAccessToken, getActiveAuthRealm, getCurrentOrganizationId, getCurrentUserId, isLocalMode } from '../authManager.js';
import { isAnalyticsAllowed, isAnalyticsAllowedInMemory } from '../analytics-settings-store.js';
import { isAnalyticsPreferenceWritePending } from '../analyticsSettingsService.js';
import { hasCurrentLegalTermsInMemory } from '../legal-terms-store.js';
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
  operations?: Omit<ConstructorParameters<typeof PluginUsageOperations>[0], 'now' | 'dayMarks'>;
}

export function createPluginUsageReporting(ownerId: string): PluginUsageReporting {
  const api = createDesktopPluginMarketApi();
  const root = () => {
    try {
      return getClientEndpoint('pluginApiBaseUrl').replace(/\/+$/, '');
    } catch {
      return '';
    }
  };
  const isOwner = () => !isLocalMode() && getCurrentUserId() === ownerId;
  const allowed = () => isOwner() && isAnalyticsAllowed();
  const matchesTarget = (target: PluginUsageReportTarget) =>
    Boolean(
      target &&
      isOwner() &&
      target.ownerId === ownerId &&
      target.serverRoot &&
      target.serverRoot === root() &&
      typeof target.pluginId === 'string' &&
      target.pluginId.length > 0 &&
      ((target.scope === 'public' && target.organizationId === null) ||
        (target.scope === 'organization' &&
          Boolean(target.organizationId) &&
          target.organizationId === getCurrentOrganizationId())),
    );
  const context = (target: PluginUsageReportTarget, signal: AbortSignal, assertCurrent: () => void) => {
    const realm = getActiveAuthRealm();
    const guard = () => {
      assertCurrent();
      if (!matchesTarget(target) || getActiveAuthRealm() !== realm)
        throw new Error('Plugin usage reporting source changed');
    };
    guard();
    const token = getAccessToken();
    if (!token) throw new Error('Plugin usage reporting authentication unavailable');
    return { token, signal, serverRoot: target.serverRoot, ownerScope: JSON.stringify([realm, ownerId]), assertCurrent: guard };
  };
  const bucketContext = (target: PluginUsageReportTarget, signal: AbortSignal, assertCurrent: () => void) =>
    context(target, signal, () => {
      assertCurrent();
      if (!allowed()) throw new Error('Plugin usage reporting source changed');
    });
  const scopeKey = () => {
    const serverRoot = root();
    return serverRoot ? JSON.stringify([getActiveAuthRealm(), serverRoot]) : null;
  };
  const resolveTarget = (identity: PluginUsageIdentity): PluginUsageReportTarget | null => {
    if (
      identity.sourceKind !== 'server' ||
      !identity.pluginId ||
      !identity.releaseId ||
      !identity.verifiedServerRoot ||
      identity.verifiedServerRoot !== identity.serverRoot ||
      (identity.reportingScope !== 'public' && identity.reportingScope !== 'organization')
    ) return null;
    const target = {
      serverRoot: identity.verifiedServerRoot,
      pluginId: identity.pluginId,
      ownerId,
      scope: identity.reportingScope,
      organizationId: identity.organizationId,
    };
    return matchesTarget(target) ? target : null;
  };
  return {
    scope: () => allowed() ? scopeKey() : null,
    target: identity => allowed() ? resolveTarget(identity) : null,
    async resolveEncoding(target, signal, assertCurrent) {
      const capabilities = await api.usageCapabilities(bucketContext(target, signal, assertCurrent));
      return {
        format: capabilities?.bucketFormat ?? PLUGIN_USAGE_BUCKET_FORMAT,
        failedCount: capabilities?.failedCountSchemaVersion === 1,
      };
    },
    operations: {
      scope() {
        const key = isOwner() ? scopeKey() : null;
        return key ? { key, organizationId: getCurrentOrganizationId() } : null;
      },
      target: resolveTarget,
      allowed,
      installationPermission: () => {
        try {
          if (!getAccessToken() || isAnalyticsPreferenceWritePending() || !isAnalyticsAllowedInMemory()) return null;
          return hasCurrentLegalTermsInMemory() ? 'attributed' : 'legacy';
        } catch { return null; }
      },
      async supports(target, signal, assertCurrent) {
        const capabilities = await api.usageCapabilities(context(target, signal, assertCurrent));
        if (capabilities?.operationsSchemaVersion !== 1) return false;
        return capabilities.installAttributionSchemaVersion === 1 ? 'attributed' : 'legacy';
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
      const request = bucketContext(target, signal, assertCurrent);
      try {
        return await api.reportUsageBuckets(target.pluginId, buckets, request, format);
      } catch (error) {
        if (format === PLUGIN_USAGE_BUCKET_FORMAT_V2 && (error as { statusCode?: unknown } | null)?.statusCode === 400)
          await api.usageCapabilities(request, true).catch(() => undefined);
        throw error;
      }
    },
  };
}
