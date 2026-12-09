import { compareCindyVersions } from '@cindy/plugin-protocol';

import { isValidGhostId, type InstalledGhost } from '../../shared/ghost.js';

import {
  findInstalledGhostByInstanceId,
  formatInstalledGhostAmbiguity,
  installedGhostStoragePart,
  installedGhostLogicalIdentity,
  deliveryNamespaceFields,
  resolveInstalledGhost,
  hasDeliveryNamespace,
} from '../../shared/pluginIdentity.js';


export type GhostVisibilityResult =
  | { ok: true; ghost: InstalledGhost }
  | {
      ok: false;
      errorCode: 'GHOST_NOT_FOUND' | 'GHOST_NAMESPACE_MISMATCH' | 'GHOST_ASLEEP' | 'GHOST_DISABLED_IN_WORKDIR' | 'GHOST_RETIRED' | 'GHOST_AMBIGUOUS';
      message: string;
      candidates?: Array<{ ghostId: string; namespace: string | null }>;
    };


export interface GhostVisibilityDeps {
  listGhosts: () => InstalledGhost[];
  findInstalledInstance?: (instanceKey: string) => InstalledGhost | undefined;
  isAvailableForActiveSession: (ghostId: string) => boolean;
  isDisabledForWorkdir: (ghostId: string, workdir: string | null) => boolean;
  isDiscoverable?: (ghost: InstalledGhost) => boolean;
}
export function createGhostVisibility(t: (key: string) => string) {


function preferLatestLocalOrPublicGhosts(
  ghosts: InstalledGhost[],
  isEligible: (ghost: InstalledGhost) => boolean = () => true,
): InstalledGhost[] {
  const pairs = new Map<string, { local: InstalledGhost[]; public: InstalledGhost[] }>();
  for (const ghost of ghosts) {
    if (ghost.namespaceState === 'pending' || ghost.namespaceState === 'unconfirmed' ||
        !hasDeliveryNamespace(ghost) || (ghost.namespace !== null && ghost.namespace !== 'local')) continue;
    const pair = pairs.get(ghost.manifest.id) ?? { local: [], public: [] };
    pair[ghost.namespace === 'local' ? 'local' : 'public'].push(ghost);
    pairs.set(ghost.manifest.id, pair);
  }
  const hidden = new Set<InstalledGhost>();
  for (const pair of pairs.values()) {
    if (pair.local.length !== 1 || pair.public.length !== 1) continue;
    const local = pair.local[0]!;
    const published = pair.public[0]!;
    const localEligible = isEligible(local);
    const publicEligible = isEligible(published);
    if (!localEligible && !publicEligible) continue;
    if (localEligible !== publicEligible) {
      hidden.add(localEligible ? published : local);
      continue;
    }
    const order = compareCindyVersions(local.manifest.version, published.manifest.version);
    if (order !== null) hidden.add(order > 0 ? published : local);
  }
  return ghosts.filter((ghost) => !hidden.has(ghost));
}


function classifyGhostVisibility(
  ghostId: string,
  workdir: string | null,
  deps: GhostVisibilityDeps,
  namespace?: string | null,
): GhostVisibilityResult {
  const listed = deps.listGhosts();
  const byName = namespace !== undefined || isValidGhostId(ghostId);
  const candidates = namespace === undefined && byName
    ? preferLatestLocalOrPublicGhosts(
        listed,
        (ghost) => classifyGhostAvailability(ghost, workdir, deps).ok && (deps.isDiscoverable?.(ghost) ?? true),
      )
    : listed;
  const resolved = byName
    ? resolveInstalledGhost(candidates, ghostId, namespace)
    : (() => {
        const ghost = findInstalledGhostByInstanceId(listed, ghostId);
        return ghost
          ? { status: 'unique' as const, ghost }
          : { status: 'missing' as const };
      })();
  if (resolved.status === 'missing') {
    const sameName = namespace === undefined ? [] : listed.filter((ghost) =>
      ghost.manifest.id === ghostId && deps.isAvailableForActiveSession(installedGhostStoragePart(ghost)),
    );
    if (sameName.length > 0) {
      const targets = sameName.map((ghost) => ({
        ghost_id: ghost.manifest.id,
        ...deliveryNamespaceFields(ghost),
      }));
      return {
        ok: false,
        errorCode: 'GHOST_NAMESPACE_MISMATCH',
        message: `插件已安装，但 namespace=${JSON.stringify(namespace)} 未匹配该插件的安装身份。` +
          'JSON null（不带引号）表示 root；字符串 "null" 表示名为 null 的企业，两者不同。' +
          `已安装身份：${JSON.stringify(targets)}。` +
          '请核对目标后按对应身份原样传参，保留 namespace 的类型；身份未提供 namespace 时省略该字段。' +
          '不要原样重试错误参数，也不要自动改选其他实例。',
      };
    }
    return {
      ok: false,
      errorCode: 'GHOST_NOT_FOUND',
      message: t('newChat.pluginSetup.targetNotFound'),
    };
  }
  if (resolved.status === 'ambiguous') {
    return {
      ok: false,
      errorCode: 'GHOST_AMBIGUOUS',
      message: formatInstalledGhostAmbiguity(ghostId, resolved.candidates),
      candidates: resolved.candidates.map((candidate) => ({
        ghostId: candidate.manifest.id,
        namespace: hasDeliveryNamespace(candidate) ? candidate.namespace ?? null : null,
      })),
    };
  }
  return classifyGhostAvailability(resolved.ghost, workdir, deps);
}


function classifyGhostAvailability(
  ghost: InstalledGhost,
  workdir: string | null,
  deps: GhostVisibilityDeps,
): GhostVisibilityResult {
  const instanceId = installedGhostStoragePart(ghost);
  if (!deps.isAvailableForActiveSession(instanceId)) {
    return {
      ok: false,
      errorCode: 'GHOST_NOT_FOUND',
      message: '该插件需要 Cindy 账号，未登录状态不可用；不要重试，改用本地可用方式。',
    };
  }
  if (ghost.retirement) {
    return { ok: false, errorCode: 'GHOST_RETIRED', message: t('settings.ghosts.retirement.agentNotice') };
  }
  if (deps.isDisabledForWorkdir(instanceId, workdir)) {
    return {
      ok: false,
      errorCode: 'GHOST_DISABLED_IN_WORKDIR',
      message: t('newChat.pluginSetup.targetDisabledInWorkdir'),
    };
  }
  if (!ghost.enabled) {
    return {
      ok: false,
      errorCode: 'GHOST_ASLEEP',
      message: t('newChat.pluginSetup.targetDisabled'),
    };
  }
  return { ok: true, ghost };
}


function classifyInstalledGhostVisibility(
  target: InstalledGhost,
  workdir: string | null,
  deps: GhostVisibilityDeps,
): GhostVisibilityResult {
  const identity = installedGhostLogicalIdentity(target);
  const key = installedGhostStoragePart(target);
  let ghost = deps.findInstalledInstance
    ? deps.findInstalledInstance(key)
    : findInstalledGhostByInstanceId(deps.listGhosts(), key);
  if (!ghost && deps.findInstalledInstance)
    ghost = findInstalledGhostByInstanceId(deps.listGhosts(), key);
  if (!ghost || ghost.manifest.id !== identity.ghostId ||
      installedGhostLogicalIdentity(ghost).namespace !== identity.namespace ||
      ghost.dir !== target.dir ||
      JSON.stringify(ghost.approval) !== JSON.stringify(target.approval) ||
      JSON.stringify(deliveryNamespaceFields(ghost)) !== JSON.stringify(deliveryNamespaceFields(target)) ||
      installedGhostStoragePart(ghost) !== installedGhostStoragePart(target)) {
    return { ok: false, errorCode: 'GHOST_NOT_FOUND', message: t('newChat.pluginSetup.targetNotFound') };
  }
  return classifyGhostAvailability(ghost, workdir, deps);
}


function classifyGhostTargetVisibility(
  ghostId: string,
  instance: InstalledGhost | null | undefined,
  workdir: string | null,
  deps: GhostVisibilityDeps,
): GhostVisibilityResult {
  if (instance && !isValidGhostId(ghostId) && installedGhostStoragePart(instance) === ghostId) {
    return classifyInstalledGhostVisibility(instance, workdir, deps);
  }
  return classifyGhostVisibility(
    instance?.manifest.id ?? ghostId,
    workdir,
    deps,
    instance && hasDeliveryNamespace(instance) ? instance.namespace : undefined,
  );
}
return {
  preferLatestLocalOrPublicGhosts,
  classifyGhostVisibility,
  classifyInstalledGhostVisibility,
  classifyGhostTargetVisibility,
};
}
