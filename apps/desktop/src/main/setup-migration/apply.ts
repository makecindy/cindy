import type { SetupSnapshot, SetupSnapshotMarketSource } from '@cindy/device-link';

import { createIpcError } from '../../shared/ipc-errors.js';
import type { GhostManifest } from '../../shared/ghost.js';
import {
  ghostInstallConsentKey,
  type GhostInstallConsentFacts,
} from '../../shared/ghostInstallConsent.js';
import type {
  SetupMigrationChecklistItem,
  SetupMigrationPlan,
  SetupMigrationProgress,
  SetupMigrationResult,
} from '../../shared/setupMigration.js';
import type { GhostInstallConsentPrompt } from '../cindy-brain/ghostInstallConsent.js';
import type { PortableOverrideSettings } from '../maker-host/override-settings-file.js';
import type { SetupExecution, SetupWriter } from './setupExecutionCore.js';
import { canonicalSkillPath, reconcileSetupSelection, skillReceiptFacts } from './setupReconciliationCore.js';
import { splitSettingsValues } from './plan.js';
import {
  finalizeSetupTransferStep,
  prepareSetupTransferStep,
  setupTransferKeys,
  type SetupTransferApplyDeps,
} from './transferApply.js';

export interface InstalledGhostRef {
  instanceKey: string;
  version?: string;
  pluginId?: string;
  enabled: boolean;
  approval: string;
}

export function hostSetupPluginEnable(client: { request(path: string, body: unknown): Promise<unknown> }) {
  return async (ghost: InstalledGhostRef, enabled: boolean) => {
    await client.request('/api/ghosts/set-enabled', {
      id: ghost.instanceKey, enabled, expectedInstalledApproval: ghost.approval,
    });
  };
}

export interface SetupApplyDeps {
  execution?: SetupExecution;
  marketNames(): Promise<Set<string>>;
  addMarketSource(source: SetupSnapshotMarketSource): Promise<void>;
  pluginDetail(pluginId: string): Promise<{ releaseId: string; manifest: GhostManifest }>;
  installPlugin(
    pluginId: string,
    options: { expectedReleaseId: string; expectedManifest?: GhostManifest },
    prompt: GhostInstallConsentPrompt,
    writer?: SetupWriter,
  ): Promise<InstalledGhostRef>;
  findGhost(ghostId: string, namespace: string | null): InstalledGhostRef | null;
  setPluginEnabled(ghost: InstalledGhostRef, enabled: boolean): Promise<void>;
  windowPrompt: GhostInstallConsentPrompt;
  installSkill(
    name: string,
    catalogScope: 'market' | 'team' | null,
    writer?: SetupWriter,
  ): Promise<{ absolutePath: string; version?: string | null; folderHash?: string | null }>;
  setSkillEnabled(absolutePath: string, enabled: boolean, writer?: SetupWriter): Promise<void>;
  findSkill(name: string): Promise<{
    absolutePath: string;
    enabled: boolean;
    version?: string | null;
    catalogScope?: string | null;
    folderHash?: string | null;
  } | null>;
  settingsGroup(id: string): PortableOverrideSettings | null;
  pluginSetupMissing(instanceKey: string): string[] | null;
  assertCurrent(): void;
  transfer?: SetupTransferApplyDeps;
}

export interface SetupApplyInput {
  plan: SetupMigrationPlan;
  snapshot: SetupSnapshot;
  keys: ReadonlySet<string>;
  approvedPluginKeys: ReadonlySet<string>;
  emit(progress: SetupMigrationProgress): void;
}

export function isRendererOwnedKey(key: string): boolean {
  return (
    key === 'renderer-prefs' ||
    key.startsWith('provider:') ||
    key.startsWith('mcp:') ||
    key.startsWith('builtin-tool:') ||
    key.startsWith('access:')
  );
}

export function consentFingerprint(facts: GhostInstallConsentFacts): string {
  return ghostInstallConsentKey(facts, '', null);
}

export function errorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)) return code;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /^\[([A-Z][A-Z0-9_]{1,63})\]/.exec(message)?.[1] ?? 'FAILED';
}

export async function applySetupPlan(
  input: SetupApplyInput,
  deps: SetupApplyDeps,
): Promise<{ results: SetupMigrationResult[]; checklist: SetupMigrationChecklistItem[]; handledKeys: string[] }> {
  const { plan, snapshot } = input;
  const { keys, results, targets, resumedSkills, resumedPlugins, blockedKeys } = await reconcileSetupSelection(input, deps);
  const handled = results.filter(item => isRendererOwnedKey(item.key)).map(item => item.key);
  const plugins = plan.plugins.filter((item) => keys.has(item.key) && item.state === 'ready');
  const skills = plan.skills.filter(
    (item) => keys.has(item.key) && item.state === 'ready' && (item.localTransfer !== true || resumedSkills.has(item.key)),
  );
  const settings = plan.settings.filter((item) => keys.has(item.key) && item.state === 'ready');
  const total =
    plugins.length + skills.length + settings.length + (deps.transfer ? setupTransferKeys(plan, keys, resumedSkills).length : 0);
  const { execution } = deps;
  const effect = <T>(
    key: string,
    work: (...writer: [] | [SetupWriter]) => Promise<T>,
    targetOverride?: string,
    initialWritten?: readonly string[],
  ) =>
    execution ? execution.effect(key, work, targetOverride ?? targets.get(key), initialWritten) : work();
  let completed = 0;
  const run = async (key: string, task: () => Promise<'done' | 'skipped'>, recordResult = true) => {
    await execution?.check();
    input.emit({ planId: plan.planId, key, phase: 'running', completed, total });
    let result: SetupMigrationResult;
    try {
      deps.assertCurrent();
      result = { key, outcome: await task() };
    } catch (error) {
      result = { key, outcome: 'failed', code: errorCode(error) };
    }
    await execution?.check();
    completed += 1;
    if (recordResult) results.push(result);
    input.emit({ planId: plan.planId, key, phase: result.outcome, completed, total });
    return result;
  };

  const SKILL_INSTALL_CONCURRENCY = 3;
  const transferDeps = deps.transfer && { ...deps.transfer, execution, assertCurrent: () => deps.assertCurrent() };
  const preparedTransfer = transferDeps
    ? await prepareSetupTransferStep(
        {
          plan,
          snapshot,
          keys,
          skipLocalSkills: resumedSkills,
          blockedKeys,
          onCode: (key, confirmCode, confirmDeadlineAt) =>
            input.emit({ planId: plan.planId, key, phase: 'running', completed, total, confirmCode, confirmDeadlineAt }),
          onCodeCleared: (key) =>
            input.emit({ planId: plan.planId, key, phase: 'running', completed, total }),
        },
        transferDeps,
        (key, task) => run(key, task),
      )
    : null;

  const neededMarkets = new Set(
    plugins
      .filter((item) => item.source === 'custom-market' && item.marketName && !resumedPlugins.has(item.key))
      .map((item) => item.marketName!),
  );
  const marketErrors = new Map<string, string>();
  if (neededMarkets.size > 0) {
    const existing = await deps.marketNames().catch(() => new Set<string>());
    for (const name of neededMarkets) {
      if (existing.has(name)) continue;
      const source = snapshot.marketSources.find((candidate) => candidate.name === name);
      if (!source) {
        marketErrors.set(name, 'SOURCE_NOT_ADDED');
        continue;
      }
      try {
        deps.assertCurrent();
        await effect('market:' + name, () => deps.addMarketSource(source));
      } catch (error) {
        marketErrors.set(name, errorCode(error));
      }
    }
  }

  const approved = new Map<string, string>();
  for (const item of plugins) {
    if (item.consent && input.approvedPluginKeys.has(item.key)) {
      approved.set(item.key, consentFingerprint(item.consent));
    }
  }

  const failedPlugins = new Set<string>();
  const verifiedPlugins = new Map<string, InstalledGhostRef>();
  for (const item of plugins) {
    const pluginRef = `${item.namespace ?? ''}:${item.ghostId}`;
    const pluginResult = await run(item.key, async () => {
      const resumedPlugin = resumedPlugins.get(item.key);
      if (resumedPlugin) {
        const existing = deps.findGhost(item.ghostId, item.namespace);
        if (
          !existing ||
          existing.instanceKey !== resumedPlugin.instanceKey ||
          existing.pluginId !== resumedPlugin.pluginId ||
          existing.version !== resumedPlugin.version ||
          existing.approval !== resumedPlugin.approval
        ) {
          throw createIpcError('PRECONDITION_FAILED', 'Check the previous migration result before retrying');
        }
        verifiedPlugins.set(pluginRef, existing);
        if (existing.enabled === false) {
          await execution?.commitDeferred?.(item.key);
          return 'skipped';
        }
        const disableTarget = JSON.stringify([item.namespace, item.pluginId, existing.version ?? item.version, false]);
        await effect(
          'disable:' + item.key,
          () => deps.setPluginEnabled(existing, false),
          disableTarget,
          ['plugin-install:' + existing.instanceKey + ':' + existing.approval],
        );
        return 'done';
      }
      const existing = deps.findGhost(item.ghostId, item.namespace);
      if (existing) {
        verifiedPlugins.set(pluginRef, existing);
        if (existing.enabled === item.enabledOnSource) return 'skipped';
        const toggleTarget = JSON.stringify([item.namespace, item.pluginId, existing.version ?? item.version, item.enabledOnSource]);
        await effect(
          item.enabledOnSource ? item.key : 'disable:' + item.key,
          () => deps.setPluginEnabled(existing, item.enabledOnSource),
          toggleTarget,
          ['plugin-install:' + existing.instanceKey + ':' + existing.approval],
        );
        return 'done';
      }
      if (!item.pluginId) return 'skipped';
      const marketError = item.marketName ? marketErrors.get(item.marketName) : undefined;
      if (marketError) throw Object.assign(new Error(marketError), { code: marketError });
      const pluginId = item.pluginId;
      const detail = await deps.pluginDetail(pluginId);
      await execution?.check();
      const expected = approved.get(item.key);
      const prompt: GhostInstallConsentPrompt = async (request) => {
        await execution?.check();
        if (expected && request.purpose === undefined && !request.runningEngineTurnCount && consentFingerprint(request.facts) === expected) {
          return true;
        }
        const allowed = await deps.windowPrompt(request);
        await execution?.check();
        return allowed;
      };
      deps.assertCurrent();
      const installTarget = JSON.stringify([item.namespace, item.pluginId, detail.manifest.version, item.enabledOnSource]);
      const installed = await effect(item.key, async (...writer) => {
        const ref = await deps.installPlugin(
          pluginId,
          {
            expectedReleaseId: detail.releaseId,
            ...(item.source === 'custom-market' ? { expectedManifest: detail.manifest } : {}),
          },
          prompt, ...writer,
        );
        writer[0]?.recordWritten(['plugin-install:' + ref.instanceKey + ':' + ref.approval]);
        return ref;
      }, installTarget);
      verifiedPlugins.set(pluginRef, installed);
      if (!item.enabledOnSource && installed.enabled) {
        deps.assertCurrent();
        const disableTarget = JSON.stringify([item.namespace, item.pluginId, installed.version ?? detail.manifest.version, item.enabledOnSource]);
        await effect(
          'disable:' + item.key,
          () => deps.setPluginEnabled(installed, false),
          disableTarget,
          ['plugin-install:' + installed.instanceKey + ':' + installed.approval],
        );
      }
      return 'done';
    });
    if (pluginResult.outcome === 'failed') {
      failedPlugins.add(pluginRef);
      verifiedPlugins.delete(pluginRef);
    }
  }

  let nextSkill = 0;
  const skillResults = new Array<SetupMigrationResult>(skills.length);
  const workers = await Promise.allSettled(
    Array.from({ length: Math.min(execution ? 1 : SKILL_INSTALL_CONCURRENCY, skills.length) }, async () => {
      while (nextSkill < skills.length) {
        const idx = nextSkill++;
        const item = skills[idx];
        skillResults[idx] = await run(
          item.key,
          async () => {
            const resumedSkill = resumedSkills.get(item.key);
            const local = await deps.findSkill(item.name);
            await execution?.check();
            deps.assertCurrent();
            if (resumedSkill) {
              if (
                !local ||
                canonicalSkillPath(local.absolutePath) !== resumedSkill.absolutePath ||
                (local.version ?? null) !== resumedSkill.version ||
                (local.catalogScope ?? null) !== resumedSkill.catalogScope ||
                (local.folderHash ?? null) !== resumedSkill.folderHash
              ) {
                throw createIpcError('PRECONDITION_FAILED', 'Check the previous migration result before retrying');
              }
              if (local.enabled === false) {
                await execution?.commitDeferred?.(item.key);
                return 'skipped';
              }
              await effect(
                'disable:' + item.key,
                (...writer) => deps.setSkillEnabled(local.absolutePath, false, ...writer),
                undefined,
                skillReceiptFacts(local.absolutePath, local.version, local.folderHash),
              );
              return 'done';
            }
            if (local) {
              if (local.enabled === item.enabledOnSource) return 'skipped';
              await effect(
                item.enabledOnSource ? item.key : 'disable:' + item.key,
                (...writer) => deps.setSkillEnabled(local.absolutePath, item.enabledOnSource, ...writer),
                undefined,
                skillReceiptFacts(local.absolutePath, local.version, local.folderHash),
              );
              return 'done';
            }
            const installed = await effect(item.key, async (...writer) => {
              const res = await deps.installSkill(item.name, item.catalogScope, ...writer);
              writer[0]?.recordWritten(skillReceiptFacts(res.absolutePath, res.version ?? item.version, res.folderHash));
              return res;
            });
            deps.assertCurrent();
            if (!item.enabledOnSource) {
              await effect(
                'disable:' + item.key,
                (...writer) => deps.setSkillEnabled(installed.absolutePath, false, ...writer),
                undefined,
                skillReceiptFacts(installed.absolutePath, installed.version ?? item.version, installed.folderHash),
              );
            }
            return 'done';
          },
          false,
        );
      }
    }),
  );
  for (const worker of workers) {
    if (worker.status === 'rejected') throw worker.reason;
  }
  results.push(...skillResults);

  for (const item of settings) {
    await run(item.key, async () => {
      const group = deps.settingsGroup(item.id);
      const values = snapshot.settings.find((candidate) => candidate.id === item.id)?.values;
      if (!group || !values) return 'skipped';
      const written = await effect(item.key, (...writer) => group.applyPatch(
        customizedHere => {
          const { apply } = splitSettingsValues(values, customizedHere);
          writer[0]?.recordWritten(Object.keys(apply));
          return apply;
        }, deps.assertCurrent, writer[0]?.publishLocked,
      ));
      return written ? 'done' : 'skipped';
    });
  }

  const transfer = transferDeps
    ? await finalizeSetupTransferStep(
        preparedTransfer,
        { snapshot, failedPlugins, verifiedPlugins, findGhost: execution ? deps.findGhost : undefined },
        transferDeps,
        (key, task) => run(key, task),
      )
    : {
        handledKeys: [],
        checklist: [],
        copiedMcpCredentials: [] as string[],
        copiedProviderConnections: [] as string[],
      };

  const mergedChecklist: SetupMigrationChecklistItem[] = [];
  for (const rawItem of [...buildApplyChecklist(input, deps), ...transfer.checklist]) {
    if (mergedChecklist.some((existing) => existing.id === rawItem.id)) continue;
    let item = rawItem;
    if (item.kind === 'mcp-token' && item.ref && transfer.copiedMcpCredentials.includes(item.ref)) {
      item = { ...item, mcpCredentialsCopied: true as const };
    }
    if (
      item.kind === 'provider-connection' &&
      item.ref &&
      transfer.copiedProviderConnections.includes(item.ref)
    ) {
      item = { ...item, providerConnectionCopied: true as const };
    }
    mergedChecklist.push(item);
  }

  return {
    results,
    checklist: mergedChecklist,
    handledKeys: [...handled, ...transfer.handledKeys],
  };
}

export function buildApplyChecklist(
  input: Pick<SetupApplyInput, 'plan' | 'snapshot' | 'keys'>,
  deps: Pick<SetupApplyDeps, 'findGhost' | 'pluginSetupMissing'>,
): SetupMigrationChecklistItem[] {
  const { plan, snapshot, keys } = input;
  const planProviderIds = new Set(plan.providers.map((item) => item.provider.id));
  const planMcpIds = new Set(plan.mcpServers.map((item) => item.server.id));
  const checklist = plan.checklist.filter((item) => {
    if (item.kind === 'provider-key' || item.kind === 'provider-connection' || item.kind === 'provider-sign-in') {
      return !item.ref || !planProviderIds.has(item.ref) || keys.has(`provider:${item.ref}`);
    }
    if (item.kind === 'mcp-token') {
      return !item.ref || !planMcpIds.has(item.ref) || keys.has(`mcp:${item.ref}`);
    }
    return true;
  });
  for (const source of snapshot.plugins) {
    if (source.setupReady !== true) continue;
    const ghost = deps.findGhost(source.ghostId, source.namespace);
    if (!ghost) continue;
    let missing: string[] | null = null;
    try {
      missing = deps.pluginSetupMissing(ghost.instanceKey);
    } catch {
      missing = null;
    }
    if (!missing) continue;
    checklist.unshift({
      id: `plugin-setup:${ghost.instanceKey}`,
      kind: 'plugin-setup',
      label: source.name,
      ref: ghost.instanceKey,
      details: missing.slice(0, 8),
    });
  }
  return checklist;
}
