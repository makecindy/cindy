import { hostname } from 'node:os';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { readInstalledGhostManifestSnapshot } from '../../../desktop/src/main/installedGhostManifest.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { installedMarketManifestIdentity } from '../../../desktop/src/main/plugin-market/installedManifestIdentity.js';
import { pluginUsageIdentity } from '../../../desktop/src/main/plugin-usage/identity.js';
import { GHOST_INSTALL_MANIFEST_MAX_BYTES, type InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import type { HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import {
  createHostPluginInvocationLedger, type HostPluginInvocationRuntimeCarrier, type HostPluginInvocationTarget,
} from '../plugins/pluginInvocationLedgerCore.js';
import { createHostPluginInvocationUsage } from '../plugins/pluginInvocationUsageCore.js';
import type { createHostPluginRuntime } from '../plugins/runtime.js';
import { resolveHostRegion } from '../profile-path.mjs';

const log = createLogger('plugin-invocations');

export const HOST_PLUGIN_INVOCATIONS_ASSEMBLY_NOTES = {
  production: '生产装配：wave4 启动接线在 bindPluginTaskCreation 之后调用 bindPluginInvocations，给当时的插件运行时绑定一次本装配；main.ts 不引用本装配。写权准入就是交给 bindPluginTaskCreation 的那个共享 taskWriteAdmission，运行时按同一个惰性入口取当前实例。运行时关闭时由运行时一并关闭本装配，不进 hostIpcEntries、不加通道和定时器。绑定被拒（运行时已关、不是当前、已绑过）就关掉这份装配。',
  baseUrl: '用量身份的服务地址按插件市场 API 的同一规则取：账号地区是 cn 或 global 就用它，否则用 Host 地区；读默认的端点目录，读不到记为空串。每次计算身份时现读当前账号。',
  startup: '运行时建好到绑定之前，运行时自带的承载槽按没有承载处理（见 HOST_PLUGIN_INVOCATION_LEDGER_NOTES.slot）：这段启动空档里任务和投递端口也还没绑定，只有工具调用不计量。',
  runtime: '一个装配只服务它第一次见到的那个运行时：运行时赋值之前不签发、不计量；换了运行时（属主切换要先关掉旧的），旧装配一律无效。',
  stamp: 'scope 的属主、属主代次与写权保持代次都取自任务写权准入；库纪元取当前库客户端，且库属主必须是插件运行时的属主。用量服务按同一份戳绑定，属主或写权交接后旧服务不再写。',
  target: '目标插件必须在当前运行时里启用（暂停的插件在运行时视图里就是未启用）、已批准、对当前会话可用；用量身份按已安装清单快照和市场安装记录计算。',
} as const;

type Plugins = Awaited<ReturnType<typeof createHostPluginRuntime>>;
type InvocationRuntime = Pick<Plugins, 'current' | 'getGhost' | 'isAvailableForSession' | 'identity' | 'ownerId'>;

export interface HostPluginInvocationAssemblyDeps {
  plugins(): InvocationRuntime | null;
  writeAdmission: HostTaskWriteAdmissionDeps;
  pluginBaseUrl(): string;
  now?(): number;
}

export type HostPluginInvocationAssembly = HostPluginInvocationRuntimeCarrier;

export function createHostPluginInvocationAssembly(deps: HostPluginInvocationAssemblyDeps): HostPluginInvocationAssembly {
  let served: InvocationRuntime | null = null;
  const runtime = () => {
    const plugins = deps.plugins();
    if (!plugins || served && plugins !== served) return null;
    served ??= plugins;
    return plugins.current() ? plugins : null;
  };
  const database = (plugins: NonNullable<ReturnType<typeof runtime>>) => {
    const db = getCurrentDbClientSnapshot();
    return db && db.userId === plugins.ownerId ? db : null;
  };
  const stamp = (): readonly unknown[] | null => {
    const plugins = runtime();
    if (!plugins || isAppSessionBoundaryPending() || deps.writeAdmission.isOwnerBoundaryPending()) return null;
    const db = database(plugins);
    if (!db) return null;
    try { deps.writeAdmission.assertWritable(); } catch { return null; }
    const owner = deps.writeAdmission.readOwnerStamp();
    if (owner.dataOwnerId !== plugins.ownerId) return null;
    return [activeOwnerScopeKey(), owner.dataOwnerId, owner.ownerGeneration, db.clientEpoch, deps.writeAdmission.profileHoldGeneration()];
  };
  const target = (pluginId: string): HostPluginInvocationTarget | null => {
    const plugins = runtime();
    const ghost = plugins?.getGhost(pluginId);
    if (!plugins || !ghost?.enabled || ghost.approval.state !== 'approved' || installedGhostStoragePart(ghost) !== pluginId
      || !plugins.isAvailableForSession(pluginId)) return null;
    return { revision: ghost.approval.revision, ghost };
  };
  const identity = (ghost: InstalledGhost) => {
    const plugins = runtime();
    if (!plugins) return null;
    try {
      const snapshot = readInstalledGhostManifestSnapshot(ghost.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
      return pluginUsageIdentity(ghost, plugins.identity.marketInstallation(ghost),
        snapshot.ok ? installedMarketManifestIdentity(snapshot.snapshot) : null, deps.pluginBaseUrl().replace(/\/+$/, ''));
    } catch {
      return null;
    }
  };
  const usage = createHostPluginInvocationUsage({
    binding() {
      const plugins = runtime();
      const db = plugins ? database(plugins) : null;
      const current = db ? stamp() : null;
      return db && current ? { key: JSON.stringify(current), client: db.client } : null;
    },
    writable: () => stamp() !== null,
    identity,
    stillTarget: (pluginId, revision) => target(pluginId)?.revision === revision,
    deviceName: hostname(),
    warn: () => log.warn('plugin invocation usage could not be written'),
  });
  const ledger = createHostPluginInvocationLedger({
    stamp, target, observe: usage.observe, ...(deps.now ? { now: deps.now } : {}),
  });
  return {
    ...ledger,
    async close() {
      ledger.dispose();
      await usage.close();
    },
  };
}

export function hostPluginMarketBaseUrl(account: { readonly realm: string | null }): string {
  try {
    return readAuthEndpoints(account.realm === 'cn' || account.realm === 'global' ? account.realm : resolveHostRegion())
      .pluginApiBaseUrl ?? '';
  } catch {
    return '';
  }
}

export function bindPluginInvocations(
  services: { readonly taskWriteAdmission: HostTaskWriteAdmissionDeps; readonly account: { readonly realm: string | null } },
  input: { plugins(): (InvocationRuntime & Partial<Pick<Plugins, 'bindInvocations'>>) | null; now?(): number },
): HostPluginInvocationAssembly | null {
  const runtime = input.plugins();
  if (!runtime?.bindInvocations) return null;
  const assembly = createHostPluginInvocationAssembly({
    plugins: () => input.plugins(), writeAdmission: services.taskWriteAdmission,
    pluginBaseUrl: () => hostPluginMarketBaseUrl(services.account), ...(input.now ? { now: input.now } : {}),
  });
  if (runtime.bindInvocations(assembly)) return assembly;
  void assembly.close().catch(() => log.warn('refused plugin invocation assembly did not close cleanly'));
  return null;
}
