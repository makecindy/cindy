import type { InstalledGhost } from '../../shared/ghost.js';
import { hasDeliveryNamespace, installedGhostStoragePart, LOCAL_PLUGIN_NAMESPACE } from '../../shared/pluginIdentity.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface GhostInstallTargetOption {
  instanceId: string;
  name: string;
  namespace: string | null;
  version: string;
  enabled: boolean;
}
export class GhostInstallTargetRequiredError extends Error {
  constructor(
    readonly targets: GhostInstallTargetOption[],
    readonly copyNamespace: string | null,
  ) {
    super(
      '已安装同名插件。请让用户选择更新哪一份，或明确另装一份。换源更新会隔离旧账号与数据；另装一份需要单独连接账号，不会覆盖或停用已有插件。',
    );
  }
}
export function ghostInstallTargetContext(
  ghosts: InstalledGhost[],
  ghostId: string,
  namespace: string | null,
  installed: InstalledGhost | undefined,
  sourceChanged: boolean,
) {
  const receiver = installed ? installedGhostStoragePart(installed) : undefined;
  return {
    namespace,
    sourceChanged,
    otherCopies: ghosts.filter(
      (g) => g.manifest.id === ghostId && installedGhostStoragePart(g) !== receiver,
    ).length,
  };
}

export function resolveForgeInstallTarget(
  ghosts: InstalledGhost[],
  ghostId: string,
  currentNamespace: string | null,
  options: { targetInstanceId?: string; installCopy?: boolean; namespace?: string | null },
): { namespace: string | null; installed?: InstalledGhost } {
  if (
    (options.targetInstanceId !== undefined &&
      (typeof options.targetInstanceId !== 'string' ||
        !options.targetInstanceId ||
        options.targetInstanceId.length > 256)) ||
    (options.installCopy !== undefined && typeof options.installCopy !== 'boolean') ||
    (options.targetInstanceId !== undefined &&
      (options.installCopy === true || options.namespace !== undefined)) ||
    (options.namespace !== undefined &&
      options.namespace !== null &&
      options.namespace !== LOCAL_PLUGIN_NAMESPACE &&
      options.namespace !== currentNamespace)
  ) {
    throwIpcError('INVALID_PARAMS', 'Choose either an existing Plugin instance or a separate copy');
  }
  const sameId = ghosts.filter((g) => g.manifest.id === ghostId);
  const permitted = sameId.filter(
    (g) => hasDeliveryNamespace(g) && (g.namespace === null || g.namespace === LOCAL_PLUGIN_NAMESPACE || g.namespace === currentNamespace),
  );
  if (options.targetInstanceId !== undefined) {
    const installed = permitted.find(
      (g) => installedGhostStoragePart(g) === options.targetInstanceId,
    );
    if (!installed)
      throwIpcError('PRECONDITION_FAILED', '目标插件已变化或不属于当前身份，请重新选择');
    return { namespace: installed.namespace!, installed };
  }
  const namespace = options.namespace === undefined ? LOCAL_PLUGIN_NAMESPACE : options.namespace;
  const installed = permitted.find((g) => g.namespace === namespace);
  if (options.installCopy === true) {
    if (installed) throwIpcError('ALREADY_EXISTS', '当前身份已安装此插件，请选择更新已有插件');
    return { namespace };
  }
  return { namespace, ...(installed ? { installed } : {}) };
}

export function resolveLegacyForgeUpdateTarget(
  manager: { pendingLegacyForgeUpdateTarget(ghostId: string): { ghost: InstalledGhost; packageSha256: string } | null },
  ghostId: string,
  options: { targetInstanceId?: string; installCopy?: boolean; namespace?: string | null },
  readSource: (ghost: InstalledGhost) => { marketRecord: unknown; sourceChanged: boolean },
): { ghost: InstalledGhost; packageSha256: string } | null {
  if (options.installCopy === true || options.namespace !== undefined) return null;
  const legacy = manager.pendingLegacyForgeUpdateTarget(ghostId);
  if (!legacy) return null;
  if (options.targetInstanceId !== undefined &&
      options.targetInstanceId !== installedGhostStoragePart(legacy.ghost)) return null;
  const source = readSource(legacy.ghost);
  if (source.marketRecord !== null || source.sourceChanged) {
    throwIpcError('PRECONDITION_FAILED', '旧 Forge 插件来源不一致，不能保留原状态更新');
  }
  return legacy;
}
