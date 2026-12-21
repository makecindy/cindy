import type { ActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import type { GhostManager } from '../../../desktop/src/main/cindy-brain/GhostManager.js';
import { isReservedConnectionPluginSlug } from '../../../desktop/src/main/cindy-brain/connectionAudienceResolver.js';
import {
  confirmForgeOidcInstall,
  forgeInstallOriginForMembership,
  forgeOidcInstallConfirmFacts,
  type ForgeOidcInstallConfirmFacts,
} from '../../../desktop/src/main/cindy-brain/forgeOidcInstallConfirmBridge.js';
import { ghostBrokerRedirectPortInstallError } from '../../../desktop/src/main/cindy-brain/ghostBrokerRedirectPort.js';
import { authorizeGhostTokenBroker } from '../../../desktop/src/main/cindy-brain/ghostFirstPartyPrivilege.js';
import {
  createForgeInstallAutoConsentStore,
  FORGE_ALWAYS_ALLOW_RECHECK_ABORT_REASON,
  isApprovedForgeInstallReceiver,
} from '../../../desktop/src/main/cindy-brain/ghostInstallAutoConsent.js';
import {
  GhostInstallConsentRecheckError,
  obtainGhostInstallConsent,
  type GhostInstallConsentDecision,
  type GhostInstallConsentPrompt,
} from '../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import {
  createTaskInstallConsentPromptWithTranslator,
  type GhostInstallConsentTranslate,
  type HostPermissionRequester,
} from '../../../desktop/src/main/cindy-brain/ghostInstallConsentInteractionCore.js';
import {
  ghostInstallTargetContext,
  resolveForgeInstallTarget,
  resolveLegacyForgeUpdateTarget,
} from '../../../desktop/src/main/cindy-brain/ghostInstallTarget.js';
import { installApprovedGhostPackage } from '../../../desktop/src/main/cindy-brain/ghostPackageInstallCore.js';
import { markGhostRecommendationInstalled } from '../../../desktop/src/main/cindy-brain/ghostRecommendationStore.js';
import { isValidPluginNamespace } from '@cindy/plugin-protocol';
import { ghostTokenBrokerInstallError } from '../../../desktop/src/main/cindy-brain/ghostTokenBrokerInstallError.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import {
  ghostInstallApprovalToken,
  isValidNewGhostId,
  type InstalledGhost,
} from '../../../desktop/src/shared/ghost.js';
import {
  findInstalledGhostForDeliveryTarget,
  installedGhostStoragePart,
  LOCAL_PLUGIN_NAMESPACE,
} from '../../../desktop/src/shared/pluginIdentity.js';
import type { createHostPluginIdentity } from './identity.js';
import { throwHostPluginInstallError } from './remote-mutation-errors.js';

export type InspectedForgePackage = Exclude<
  Awaited<ReturnType<GhostManager['inspect']>>,
  { rejection: unknown }
>;

export interface HostForgeInstallExpected {
  ghostId: string;
  packageSha256: string;
  consentPrompt: GhostInstallConsentPrompt;
  mutationOwner: ActiveAppSession;
  canonicalSourceDir?: string;
  isCurrent?: () => boolean;
  targetInstanceId?: string;
  installCopy?: boolean;
  namespace?: string | null;
}

export interface HostForgeUpdateReview {
  readonly sourceChanged: boolean;
  readonly legacyFirstPartyEligible: boolean;
  readonly market: ReturnType<ReturnType<typeof createHostPluginIdentity>['marketInstallation']>;
}

export interface HostForgeInstallServicePorts {
  readonly manager: GhostManager;
  readonly identity: ReturnType<typeof createHostPluginIdentity>;
  readonly trustedSeedRoots: readonly string[];
  readonly root: (...parts: string[]) => string;
  readonly translate: GhostInstallConsentTranslate;
  readonly assertWritable: () => void;
  readonly acquireMutationLease: (owner: ActiveAppSession) => () => void;
  readonly requestForgeOidcConfirm?: (
    facts: ForgeOidcInstallConfirmFacts,
    guard?: { isCurrent?: () => boolean; signal?: AbortSignal },
  ) => Promise<boolean>;
  readonly readLocalUpdateSource: (
    ghost: InstalledGhost,
    inspected: InspectedForgePackage,
    origin: 'agent-forge',
  ) => HostForgeUpdateReview;
  readonly runInstallLocked: <T>(ghostId: string, run: () => Promise<T>) => Promise<T>;
  readonly updateLocalPackageLocked: (
    file: string,
    existing: InstalledGhost,
    inspected: InspectedForgePackage,
    consent: GhostInstallConsentDecision,
    check: () => void,
    options: {
      assertMutationCurrent(): void;
      reviewed: HostForgeUpdateReview;
      forge: {
        installOrigin: 'agent-forge';
        expectedLegacyForgePackageSha256?: string;
        beforeStart(ghost: InstalledGhost): void;
      };
    },
  ) => Promise<InstalledGhost>;
  readonly onNewInstallCommitted: (ghost: InstalledGhost) => Promise<void>;
  readonly log?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export function createHostForgeInstallService(ports: HostForgeInstallServicePorts) {
  const autoConsentStore = createForgeInstallAutoConsentStore(
    () => ports.root('plugin-forge-auto-consent.json'),
  );

  function assertForgeOwner(owner: ActiveAppSession, isCurrent?: () => boolean): void {
    ports.assertWritable();
    const release = ports.acquireMutationLease(owner);
    release();
    if (isCurrent?.() === false) {
      throwIpcError('PRECONDITION_FAILED', 'Plugin operation is no longer current');
    }
  }

  function isForgeOwnerCurrent(owner: ActiveAppSession, isCurrent?: () => boolean): boolean {
    try {
      assertForgeOwner(owner, isCurrent);
      return true;
    } catch {
      return false;
    }
  }

  async function installOrUpdateLocalGhostPackageFromForge(
    cindyFilePath: string,
    expected: HostForgeInstallExpected,
  ): Promise<{ ghost: InstalledGhost; action: 'installed' | 'updated'; sourceChanged?: boolean }> {
    const { manager } = ports;
    const inspected = await manager.inspect(cindyFilePath);
    if ('rejection' in inspected) throwHostPluginInstallError(inspected.rejection);
    if (
      inspected.manifest.id !== expected.ghostId
      || inspected.packageSha256 !== expected.packageSha256
    ) {
      throwIpcError('GHOST_FILE_INVALID', '插件文件在打包后发生了变化，请重新安装');
    }
    if (isReservedConnectionPluginSlug(inspected.manifest.id)) {
      throwIpcError('GHOST_ID_RESERVED', 'This plugin ID is reserved');
    }
    const redirectError = ghostBrokerRedirectPortInstallError(inspected.manifest);
    if (redirectError) throwIpcError(redirectError.code, redirectError.reason);

    assertForgeOwner(expected.mutationOwner, expected.isCurrent);
    const membership = ports.identity.membership();
    const membershipKind: 'personal' | 'org' = membership.membershipKind === 'org' ? 'org' : 'personal';
    const installOrigin = forgeInstallOriginForMembership(membershipKind);
    const currentNamespace = membershipKind === 'org' && membership.orgSlug && isValidPluginNamespace(membership.orgSlug)
      ? membership.orgSlug
      : null;
    const canonicalSourceDir =
      typeof expected.canonicalSourceDir === 'string'
      && expected.canonicalSourceDir.trim().length > 0
      && !expected.canonicalSourceDir.includes('\0')
        ? expected.canonicalSourceDir
        : undefined;

    const readLegacySource = (ghost: InstalledGhost) => {
      const reviewed = ports.readLocalUpdateSource(ghost, inspected, 'agent-forge');
      return { marketRecord: reviewed.market, sourceChanged: reviewed.sourceChanged };
    };

    const resolveForgeConsentStep = async (allowRecheck: boolean) => {
      const legacyForge = resolveLegacyForgeUpdateTarget(manager, inspected.manifest.id, expected, readLegacySource);
      const target = legacyForge
        ? { namespace: LOCAL_PLUGIN_NAMESPACE, installed: legacyForge.ghost }
        : resolveForgeInstallTarget(manager.list(), inspected.manifest.id, currentNamespace, expected);
      const forgeNamespace = target.namespace;
      const existingForForge = target.installed;
      const receiverApproval = existingForForge ? ghostInstallApprovalToken(existingForForge.approval) : null;
      const updateSource = existingForForge
        ? ports.readLocalUpdateSource(existingForForge, inspected, installOrigin)
        : null;
      const targetContext = ghostInstallTargetContext(
        manager.list(),
        inspected.manifest.id,
        forgeNamespace,
        existingForForge,
        updateSource?.sourceChanged === true,
      );
      if (!existingForForge && !isValidNewGhostId(inspected.manifest.id)) {
        throwIpcError('GHOST_FILE_INVALID', '新建插件 id 必须以小写字母开头，只能包含小写字母、数字和连字符，最长 32 个字符');
      }
      const brokerSlugs = (inspected.canonicalManifest.network?.secrets ?? [])
        .map(secret => secret.oauth?.tokenBroker)
        .filter((slug): slug is string => slug !== undefined);
      if (brokerSlugs.length > 0) {
        const facts = ports.identity.loadFirstPartyFacts(
          inspected.manifest.id,
          'install',
          updateSource
            ? {
              namespace: existingForForge?.namespace ?? null,
              installOrigin,
              marketRecord: null,
              trustedSource: null,
              legacyFirstPartyEligible: updateSource.legacyFirstPartyEligible,
            }
            : { installOrigin, namespace: forgeNamespace ?? null },
        );
        if (brokerSlugs.some(slug => !authorizeGhostTokenBroker(inspected.manifest.id, facts, slug))) {
          const error = ghostTokenBrokerInstallError();
          throwIpcError(error.code, error.reason);
        }
      }
      const targetStoragePart = existingForForge
        ? installedGhostStoragePart(existingForForge)
        : canonicalSourceDir && allowRecheck
          ? manager.plannedForgeInstanceKey(inspected.manifest.id, forgeNamespace)
          : null;
      const autoApproveForge = Boolean(
        canonicalSourceDir
        && !targetContext.sourceChanged
        && targetStoragePart
        && isApprovedForgeInstallReceiver(manager.readApprovedInstallReceipt.bind(manager), existingForForge)
        && autoConsentStore.has(targetStoragePart, canonicalSourceDir),
      );
      const allowAlwaysForForge = Boolean(canonicalSourceDir && !targetContext.sourceChanged && !autoApproveForge);
      const recheckController = allowRecheck && allowAlwaysForForge ? new AbortController() : null;
      const unsubscribeRecheck = recheckController && targetStoragePart && canonicalSourceDir
        ? autoConsentStore.subscribeGrant(targetStoragePart, canonicalSourceDir, () => {
          recheckController.abort(FORGE_ALWAYS_ALLOW_RECHECK_ABORT_REASON);
        })
        : null;
      try {
        const consent = await obtainGhostInstallConsent(
          {
            mode: 'prompt',
            prompt: expected.consentPrompt,
            initiator: 'agent',
            origin: 'forge',
            trust: inspected.trust.level,
            pluginScope: forgeNamespace === LOCAL_PLUGIN_NAMESPACE && membershipKind === 'personal'
              ? 'public'
              : 'organization',
            force: targetContext.sourceChanged,
            autoApproveForge,
            allowAlwaysForForge,
            ...(recheckController ? { recheckSignal: recheckController.signal } : {}),
            target: targetContext,
          },
          existingForForge,
          inspected.manifest,
          inspected.packageSha256,
        );
        return { legacyForge, forgeNamespace, existingForForge, receiverApproval, updateSource, consent };
      } finally {
        unsubscribeRecheck?.();
      }
    };

    const { legacyForge, forgeNamespace, existingForForge, receiverApproval, updateSource, consent } =
      await resolveForgeConsentStep(true).catch(error => {
        if (error instanceof GhostInstallConsentRecheckError) {
          assertForgeOwner(expected.mutationOwner, expected.isCurrent);
          return resolveForgeConsentStep(false);
        }
        throw error;
      });

    assertForgeOwner(expected.mutationOwner, expected.isCurrent);

    const confirmFacts = legacyForge
      ? forgeOidcInstallConfirmFacts(inspected.manifest, membershipKind, 'other')
      : forgeOidcInstallConfirmFacts(
        inspected.manifest,
        forgeNamespace === null ? 'personal' : membershipKind,
        forgeNamespace === LOCAL_PLUGIN_NAMESPACE ? 'local' : 'other',
      );
    const oidcConfirm = await confirmForgeOidcInstall(
      confirmFacts,
      facts => {
        if (!ports.requestForgeOidcConfirm) {
          return Promise.reject(new Error('没有可挂靠的宿主窗口'));
        }
        return ports.requestForgeOidcConfirm(facts, {
          isCurrent: () => {
            if (!isForgeOwnerCurrent(expected.mutationOwner, expected.isCurrent)) return false;
            try {
              ports.assertWritable();
              return true;
            } catch {
              return false;
            }
          },
        });
      },
    );
    if (oidcConfirm === 'unavailable') {
      throwIpcError('PRECONDITION_FAILED', '当前无法显示企业身份使用确认，请稍后重试');
    }
    if (oidcConfirm === 'cancelled') {
      throwIpcError('MUTATION_CANCELLED', '用户取消了企业身份插件安装');
    }
    if (oidcConfirm === 'debug-declined') {
      ports.log?.info('forge debug identity not confirmed; installing without it', { ghostId: inspected.manifest.id });
    }

    assertForgeOwner(expected.mutationOwner, expected.isCurrent);

    return ports.runInstallLocked(inspected.manifest.id, async () => {
      assertForgeOwner(expected.mutationOwner, expected.isCurrent);
      const releaseMutation = ports.acquireMutationLease(expected.mutationOwner);
      const assertWriteCurrent = () => {
        ports.assertWritable();
        if (expected.isCurrent?.() === false) {
          throwIpcError('PRECONDITION_FAILED', '任务权限已变化，这次插件安装授权已失效。请用当前任务权限重试。');
        }
      };
      try {
        assertWriteCurrent();
        const currentLegacy = legacyForge
          ? resolveLegacyForgeUpdateTarget(manager, inspected.manifest.id, expected, readLegacySource)
          : null;
        if (legacyForge && currentLegacy?.packageSha256 !== legacyForge.packageSha256) {
          throwIpcError('PRECONDITION_FAILED', '旧 Forge 插件实例已变化，请重新检查');
        }
        const installed = currentLegacy
          ? currentLegacy.ghost
          : findInstalledGhostForDeliveryTarget(manager.list(), {
            ghostId: inspected.manifest.id,
            namespace: forgeNamespace,
          });
        if (
          (installed ? ghostInstallApprovalToken(installed.approval) : null) !== receiverApproval
          || (installed && existingForForge && installedGhostStoragePart(installed) !== installedGhostStoragePart(existingForForge))
        ) {
          throwIpcError('PRECONDITION_FAILED', '目标插件在确认后已变化，请重新选择');
        }
        const debugConfirmed = oidcConfirm === 'debug-confirmed';
        const recordDebugConfirmation = (ghost: InstalledGhost) => {
          try {
            ports.identity.syncDebugIdentityConfirmation(ghost, legacyForge ? null : forgeNamespace, debugConfirmed);
          } catch {
            ports.log?.warn('plugin debug identity confirmation unavailable', { ghostId: installedGhostStoragePart(ghost) });
          }
        };
        const syncForgeAutoConsentInLock = async (ghost: InstalledGhost, sourceChanged: boolean) => {
          if (sourceChanged || !canonicalSourceDir) return;
          const storagePart = installedGhostStoragePart(ghost);
          if (consent.mode === 'confirmed' && consent.grantForgeAlwaysAllow === true) {
            try {
              await autoConsentStore.grant(
                storagePart,
                {
                  ghostId: ghost.manifest.id,
                  namespace: ghost.namespace ?? null,
                  sourceDir: canonicalSourceDir,
                },
                assertWriteCurrent,
              );
            } catch {
              ports.log?.warn('plugin forge auto consent persistence unavailable');
            }
            return;
          }
          try {
            await autoConsentStore.revokeIfDifferentSourceDir(
              storagePart,
              canonicalSourceDir,
              assertWriteCurrent,
            );
          } catch {
            ports.log?.warn('plugin forge auto consent cleanup unavailable');
          }
        };
        if (!installed) {
          const ghost = await installApprovedGhostPackage(
            manager,
            cindyFilePath,
            {
              ghostId: inspected.manifest.id,
              enable: true,
              expectedPackageSha256: expected.packageSha256,
              consent: { decision: consent, manifest: inspected.manifest },
              installOrigin,
              namespace: forgeNamespace,
              beforePackagePlacement: assertWriteCurrent,
              assertMutationCurrent: assertWriteCurrent,
            },
            {
              reject: throwHostPluginInstallError,
              committed: async installedGhost => {
                recordDebugConfirmation(installedGhost);
                try {
                  markGhostRecommendationInstalled(installedGhostStoragePart(installedGhost));
                } catch {
                  ports.log?.warn('ghost recommendation install history unavailable');
                }
                await ports.onNewInstallCommitted(installedGhost);
              },
            },
          );
          await syncForgeAutoConsentInLock(ghost, false);
          return { ghost, action: 'installed' as const };
        }
        const ghost = await ports.updateLocalPackageLocked(
          cindyFilePath,
          installed,
          inspected,
          consent,
          assertWriteCurrent,
          {
            assertMutationCurrent: assertWriteCurrent,
            reviewed: updateSource ?? ports.readLocalUpdateSource(installed, inspected, installOrigin),
            forge: {
              installOrigin,
              ...(legacyForge?.packageSha256 !== undefined
                ? { expectedLegacyForgePackageSha256: legacyForge.packageSha256 }
                : {}),
              beforeStart: recordDebugConfirmation,
            },
          },
        );
        await syncForgeAutoConsentInLock(ghost, updateSource?.sourceChanged === true);
        return {
          ghost,
          action: 'updated' as const,
          sourceChanged: updateSource?.sourceChanged === true,
        };
      } finally {
        releaseMutation();
      }
    });
  }

  return {
    installOrUpdateLocalGhostPackageFromForge,
    createTaskInstallConsentPrompt(
      task: { sessionId: string; sessionInstanceId: string } | null,
      requestHostPermission: HostPermissionRequester | undefined,
      publisher?: string | null,
      targetDevice?: string,
      signal?: AbortSignal,
    ): GhostInstallConsentPrompt {
      return createTaskInstallConsentPromptWithTranslator(
        ports.translate,
        task,
        requestHostPermission,
        publisher,
        targetDevice,
        signal,
      );
    },
    ghostForgeForbiddenRootDirs(): string[] {
      return [...ports.manager.managedRootDirs(), ...ports.trustedSeedRoots];
    },
    revokeAutoConsent(instanceId: string, assertCurrent?: () => void): Promise<void> {
      return autoConsentStore.revoke(instanceId, assertCurrent);
    },
  };
}
