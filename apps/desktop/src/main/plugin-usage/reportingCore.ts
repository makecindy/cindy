import { PLUGIN_USAGE_BUCKET_FORMAT, PLUGIN_USAGE_BUCKET_FORMAT_V2 } from '@cindy/plugin-protocol';
import type { PluginUsageIdentity, PluginUsageReportTarget } from '../../shared/pluginUsage.js';
import type { PluginMarketApi } from '../plugin-market/api.js';
import type { PluginUsageBuckets } from './buckets.js';
import type { PluginInstallationPermission, PluginUsageOperations } from './operations.js';
import type { PluginUsageSendScheduler, UsageGuard } from './sendScheduler.js';

export const PLUGIN_USAGE_REPORTING_CORE_NOTES = {
  shared: '桌面和 Host 共用的上报判定：属主、realm、组织、服务器根地址与目标解析都在这里，两端只提供各自读取账号、同意状态和服务器地址的方式，不各写一份。',
  operations: '只有提供 installationPermission 的一端才有 operations（安装与启用事件）；不提供就只有十分钟用量桶。',
} as const;

export interface PluginUsageReporting {
  scope(): string | null;
  scheduler?: PluginUsageSendScheduler;
  fixedBucketWindow?: boolean;
  sendBatch?: ConstructorParameters<typeof PluginUsageBuckets>[0]['sendBatch'];
  target(identity: PluginUsageIdentity): PluginUsageReportTarget | null;
  resolveEncoding?: ConstructorParameters<typeof PluginUsageBuckets>[0]['resolveEncoding'];
  send: ConstructorParameters<typeof PluginUsageBuckets>[0]['send'];
  operations?: Omit<ConstructorParameters<typeof PluginUsageOperations>[0], 'now' | 'dayMarks' | 'scheduler'>;
}

export interface PluginUsageReportingSource {
  ownerId: string;
  api: Pick<PluginMarketApi, 'usageCapabilities' | 'reportUsageBuckets' | 'reportUsageOperations'> &
    Partial<Pick<PluginMarketApi, 'reportUsageBatch' | 'invalidateUsageCapabilities'>>;
  scheduler?: PluginUsageSendScheduler;
  batchAllowed?(): boolean;
  serverRoot(): string;
  isOwner(): boolean;
  analyticsAllowed(): boolean;
  realm(): string | null;
  organizationId(): string | null;
  accessToken(): string | null;
  installationPermission?(): PluginInstallationPermission | null;
}

export function createPluginUsageReportingCore(source: PluginUsageReportingSource): PluginUsageReporting {
  const { ownerId, api } = source;
  const root = () => {
    try {
      return source.serverRoot().replace(/\/+$/, '');
    } catch {
      return '';
    }
  };
  const isOwner = () => source.isOwner();
  const allowed = () => isOwner() && source.analyticsAllowed();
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
          target.organizationId === source.organizationId())),
    );
  const context = (target: PluginUsageReportTarget, signal: AbortSignal, assertCurrent: UsageGuard) => {
    const realm = source.realm();
    const guard = () => {
      assertCurrent();
      if (!matchesTarget(target) || source.realm() !== realm)
        throw new Error('Plugin usage reporting source changed');
    };
    guard();
    const token = source.accessToken();
    if (!token) throw Object.assign(new Error('Plugin usage reporting authentication unavailable'), { statusCode: 401 });
    return { token, signal, serverRoot: target.serverRoot, ownerScope: JSON.stringify([realm, ownerId, source.organizationId()]),
      timeoutMs: assertCurrent.remainingMs ? Math.max(1, Math.min(5000, Math.floor(assertCurrent.remainingMs()) + 1)) : undefined,
      assertCurrent: guard };
  };
  const bucketContext = (target: PluginUsageReportTarget, signal: AbortSignal, assertCurrent: UsageGuard) =>
    context(target, signal, Object.assign(() => {
      assertCurrent();
      if (!allowed()) throw Object.assign(new Error('Plugin usage reporting source changed'), { statusCode: 403 });
    }, { remainingMs: assertCurrent.remainingMs }));
  const reportBatch = api.reportUsageBatch?.bind(api);
  const sendBatch: PluginUsageReporting['sendBatch'] = reportBatch && source.batchAllowed && (async (target, batch, signal, assertCurrent) => {
    const extended = Object.assign(() => {
      assertCurrent();
      if (!allowed() || !source.batchAllowed?.())
        throw Object.assign(new Error('Plugin statistics permission changed'), { statusCode: 403 });
    }, { remainingMs: assertCurrent.remainingMs });
    const request = context(target, signal, extended);
    try {
      return await reportBatch(batch, request);
    } catch (error) {
      if ((error as { statusCode?: number } | null)?.statusCode === 404) api.invalidateUsageCapabilities?.(request);
      throw error;
    }
  });
  const scopeKey = () => {
    const serverRoot = root();
    if (!serverRoot) return null;
    return JSON.stringify(source.batchAllowed ? [source.realm(), serverRoot, source.organizationId()] : [source.realm(), serverRoot]);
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
  const permission = source.installationPermission;
  return {
    scheduler: source.scheduler,
    fixedBucketWindow: !source.batchAllowed,
    sendBatch,
    scope: () => allowed() ? scopeKey() : null,
    target: identity => allowed() ? resolveTarget(identity) : null,
    async resolveEncoding(target, signal, assertCurrent) {
      const capabilities = await api.usageCapabilities(bucketContext(target, signal, assertCurrent));
      return {
        format: capabilities?.callBucketFormat ?? capabilities?.bucketFormat ?? PLUGIN_USAGE_BUCKET_FORMAT,
        failedCount: capabilities?.failedCountSchemaVersion === 1,
        ...(capabilities?.batchUsageVersion === 1 && sendBatch && source.batchAllowed?.() ? { batch: true } : {}),
      };
    },
    ...(permission ? {
      operations: {
        scope() {
          const key = isOwner() ? scopeKey() : null;
          return key ? { key, organizationId: source.organizationId() } : null;
        },
        target: resolveTarget,
        allowed,
        installationPermission: () => {
          try { return permission(); } catch { return null; }
        },
        async supports(target, signal, assertCurrent) {
          const capabilities = await api.usageCapabilities(context(target, signal, assertCurrent));
          if (capabilities?.operationsSchemaVersion !== 1) return false;
          const attribution = capabilities.installAttributionSchemaVersion === 1;
          if (capabilities.batchUsageVersion === 1 && sendBatch && source.batchAllowed?.()) return { batch: true, attribution };
          return attribution ? 'attributed' : 'legacy';
        },
        sendBatch,
        async send(target, events, signal, assertCurrent) {
          const request = context(target, signal, assertCurrent);
          try {
            return await api.reportUsageOperations(events, request);
          } catch (error) {
            const status = (error as { statusCode?: unknown } | null)?.statusCode;
            if (status === 400 || status === 404) api.invalidateUsageCapabilities?.(request);
            throw error;
          }
        },
      } satisfies NonNullable<PluginUsageReporting['operations']>,
    } : {}),
    async send(target, buckets, signal, assertCurrent, format = PLUGIN_USAGE_BUCKET_FORMAT) {
      const request = bucketContext(target, signal, assertCurrent);
      try {
        const rows = format === PLUGIN_USAGE_BUCKET_FORMAT_V2 ? buckets.map(row =>
          'kind' in row && row.kind === 'tool' ? { ...row, source: 'unspecified' as const } : row) : buckets;
        return await api.reportUsageBuckets(target.pluginId, rows, request, format);
      } catch (error) {
        if (format !== PLUGIN_USAGE_BUCKET_FORMAT && (error as { statusCode?: unknown } | null)?.statusCode === 400)
          api.invalidateUsageCapabilities?.(request);
        throw error;
      }
    },
  };
}
