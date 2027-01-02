import { i18n } from '@/i18n';
import { toast } from '@/lib/toast';
import { readInstalledGhostsSnapshot } from '@/cindy-brain/useInstalledGhosts';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import type { PluginMarketItem } from '../../../../shared/pluginMarket';
import { ghostInstallApprovalToken } from '../../../../shared/ghost';
import type { GithubPluginReleaseResult } from '../../../../shared/githubPluginRelease';
import { extractIpcError } from '@/utils/ipcError';
import { deliveryNamespaceFields, findInstalledGhostByInstanceId } from '../../../../shared/pluginIdentity';
import { githubReleaseTarget, runGithubReleaseUpdate } from './githubReleaseUpdates';
import { pluginMarketErrorKey } from './pluginMarketErrorKey';
import { findInstalledGhostForMarketItem } from './pluginMarketPresentation';
import {
  beginPluginInstallProgress,
  endPluginInstallProgress,
  failPluginInstallProgress,
  succeedPluginInstallProgress,
} from './pluginInstallProgress';
import {
  batchSummary,
  buildUpdateAllRows,
  isBatchFinished,
  isUpdateWaiting,
  updateRow,
  type NamedGithubReleaseUpdate,
  type UpdateAllRow,
} from './updateAllModel';

export interface UpdateAllBatchState {
  rows: UpdateAllRow[] | null;
  running: boolean;
}

interface UpdateAllBatchHooks {
  refreshMarket?: () => Promise<void>;
}

let state: UpdateAllBatchState = { rows: null, running: false };
let finishToastShown = false;
let hooks: UpdateAllBatchHooks = {};
let batchOwner: DataOwnerGeneration | null = null;
let batchGeneration = 0;
const listeners = new Set<() => void>();

function emit(next: UpdateAllBatchState): void {
  state = next.rows?.length === 0 ? { ...next, rows: null } : next;
  listeners.forEach((listener) => listener());
}

function beginGeneration(): number {
  batchGeneration += 1;
  return batchGeneration;
}

function batchOwnerCurrent(): boolean {
  return batchOwner !== null && isDataOwnerGenerationCurrent(batchOwner);
}

function isGenerationCurrent(generation: number): boolean {
  return generation === batchGeneration && batchOwnerCurrent();
}

function patchRow(generation: number, pluginId: string, patch: Partial<UpdateAllRow> | null): void {
  if (!isGenerationCurrent(generation) || state.rows === null) return;
  const rows = patch ? updateRow(state.rows, pluginId, patch) : state.rows.filter(row => row.pluginId !== pluginId);
  emit({ ...state, rows });
}

function voidStaleBatch(): void {
  batchOwner = null;
  beginGeneration();
  finishToastShown = true;
  emit({ rows: null, running: false });
}

export function subscribeUpdateAllBatch(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getUpdateAllBatchState(): UpdateAllBatchState {
  return state;
}

export function setUpdateAllBatchHooks(next: UpdateAllBatchHooks): () => void {
  hooks = next;
  return () => {
    if (hooks === next) hooks = {};
  };
}

async function refreshMarketIfMounted(): Promise<void> {
  try {
    await hooks.refreshMarket?.();
  } catch {
  }
}

function maybeFinishToast(): void {
  const rows = state.rows;
  if (!rows || rows.length === 0 || !isBatchFinished(rows) || finishToastShown) return;
  finishToastShown = true;
  const summary = batchSummary(rows);
  toast.success(
    i18n.t('settings.ghosts.updateAll.doneToast', {
      done: summary.done,
      rest: summary.skipped + summary.failed,
    }),
  );
}

export function startUpdateAllBatch(
  marketUpdates: readonly PluginMarketItem[],
  githubUpdates: readonly NamedGithubReleaseUpdate[] = [],
): void {
  if (state.running) return;
  const installed = readInstalledGhostsSnapshot();
  const installedVersionByPluginId = new Map(
    marketUpdates.map((item) => [
      item.pluginId,
      findInstalledGhostForMarketItem(installed, item)?.manifest.version ?? '',
    ]),
  );
  finishToastShown = false;
  batchOwner = getDataOwnerGeneration();
  const generation = beginGeneration();
  emit({
    rows: buildUpdateAllRows(marketUpdates, installedVersionByPluginId, githubUpdates),
    running: false,
  });
  if (state.rows) void runQueue(generation);
}

export function githubRowOutcome(
  reply: GithubPluginReleaseResult,
): { status: 'done'; updated: boolean; version?: string } | { status: 'failed'; errorText: string } {
  if (reply.status === 'updated') return { status: 'done', updated: true, version: reply.version };
  if (reply.status === 'current') return { status: 'done', updated: false };
  const copy = reply.status === 'available' ? 'unavailable' : reply.status;
  return { status: 'failed', errorText: i18n.t(`settings.ghosts.detail.githubRelease.${copy}`) };
}

async function installGithubRow(row: UpdateAllRow): Promise<GithubPluginReleaseResult | 'gone'> {
  const installed = row.instanceId
    ? findInstalledGhostByInstanceId(readInstalledGhostsSnapshot(), row.instanceId)
    : undefined;
  const target = installed ? githubReleaseTarget(installed) : null;
  if (!target || row.assetId === undefined) return 'gone';
  return runGithubReleaseUpdate({ target, assetId: row.assetId, progressKey: row.pluginId });
}

async function runQueue(generation: number): Promise<void> {
  if (state.running || !isGenerationCurrent(generation)) return;
  emit({ ...state, running: true });
  try {
    for (;;) {
      if (generation !== batchGeneration) return;
      if (!batchOwnerCurrent()) {
        voidStaleBatch();
        return;
      }
      const next = state.rows?.find((row) => row.status === 'pending');
      if (!next) break;
      patchRow(generation, next.pluginId, { status: 'installing' });
      beginPluginInstallProgress(next.pluginId);
      try {
        if (next.source === 'github') {
          const reply = await installGithubRow(next);
          if (generation !== batchGeneration) return;
          if (!batchOwnerCurrent()) {
            voidStaleBatch();
            return;
          }
          if (reply === 'gone') {
            patchRow(generation, next.pluginId, { status: 'skipped' });
            continue;
          }
          const outcome = githubRowOutcome(reply);
          if (outcome.status === 'failed') {
            failPluginInstallProgress(next.pluginId, outcome.errorText);
            patchRow(generation, next.pluginId, outcome);
            continue;
          }
          patchRow(generation, next.pluginId, {
            status: 'done',
            ...(outcome.version ? { toVersion: outcome.version } : {}),
          });
          if (outcome.updated) succeedPluginInstallProgress(next.pluginId);
          continue;
        }
        const detail = await window.electronAPI.pluginMarket.detail(next.pluginId);
        if (generation !== batchGeneration) return;
        if (!batchOwnerCurrent()) {
          voidStaleBatch();
          return;
        }
        if (!state.rows?.some(row => row.pluginId === next.pluginId)) continue;
        if (isUpdateWaiting(detail)) {
          patchRow(generation, next.pluginId, null);
          continue;
        }
        if (detail.installState === 'installed') {
          patchRow(generation, next.pluginId, { status: 'done' });
          continue;
        }
        if (detail.installState !== 'update-available') {
          patchRow(generation, next.pluginId, { status: 'skipped' });
          continue;
        }
        const installed = findInstalledGhostForMarketItem(
          readInstalledGhostsSnapshot(),
          detail,
        );
        if (!installed) {
          patchRow(generation, next.pluginId, { status: 'skipped' });
          continue;
        }
        patchRow(generation, next.pluginId, {
          fromVersion: installed.manifest.version,
          toVersion: detail.version,
        });
        const installResult = await window.electronAPI.pluginMarket.install(next.pluginId, {
          expectedReleaseId: detail.releaseId,
          expectedManifest: detail.manifest,
          expectedInstalledApproval: ghostInstallApprovalToken(installed.approval),
          allowSourceReplacement: false,
        });
        if (generation !== batchGeneration) return;
        if (!batchOwnerCurrent()) {
          voidStaleBatch();
          return;
        }
        patchRow(generation, next.pluginId, installResult?.deferred ? null : { status: 'done' });
        if (!installResult?.deferred) succeedPluginInstallProgress(next.pluginId);
      } catch (error) {
        if (generation !== batchGeneration) return;
        if (!batchOwnerCurrent()) {
          voidStaleBatch();
          return;
        }
        if (extractIpcError(error)?.code === 'MUTATION_CANCELLED') {
          patchRow(generation, next.pluginId, { status: 'skipped' });
          continue;
        }
        const errorText = i18n.t(pluginMarketErrorKey(error));
        failPluginInstallProgress(next.pluginId, errorText);
        patchRow(generation, next.pluginId, { status: 'failed', errorText });
      } finally {
        endPluginInstallProgress(next.pluginId);
      }
    }
  } finally {
    await settleBatchTail(generation);
  }
}

async function settleBatchTail(generation: number): Promise<void> {
  if (generation !== batchGeneration) return;
  await refreshMarketIfMounted();
  if (generation !== batchGeneration) return;
  if (!batchOwnerCurrent()) {
    voidStaleBatch();
    return;
  }
  if (state.running) emit({ ...state, running: false });
  maybeFinishToast();
}

export function reconcileUpdateAllBatch(marketItems: readonly PluginMarketItem[] = []): void {
  if (state.rows === null) return;
  if (!batchOwnerCurrent()) {
    voidStaleBatch();
    return;
  }
  const marketByPluginId = new Map(marketItems.map((item) => [item.pluginId, item]));
  const installedGhosts = readInstalledGhostsSnapshot();
  let rows = state.rows.filter(row => row.source === 'github' || !isUpdateWaiting(marketByPluginId.get(row.pluginId)));
  let changed = rows.length !== state.rows.length;
  for (const row of rows) {
    if (row.status !== 'pending') continue;
    if (row.source === 'github') {
      const ghost = row.instanceId
        ? findInstalledGhostByInstanceId(installedGhosts, row.instanceId)
        : undefined;
      const target = ghost ? githubReleaseTarget(ghost) : null;
      if (!target) {
        rows = updateRow(rows, row.pluginId, { status: 'skipped' });
        changed = true;
      } else if (target.installedVersion === row.toVersion) {
        rows = updateRow(rows, row.pluginId, { status: 'done' });
        changed = true;
      } else if (target.installedVersion !== row.fromVersion) {
        rows = updateRow(rows, row.pluginId, { fromVersion: target.installedVersion });
        changed = true;
      }
      continue;
    }
    const market = marketByPluginId.get(row.pluginId);
    const installed = findInstalledGhostForMarketItem(
      installedGhosts,
      market ?? {
        ghostId: row.ghostId,
        ...deliveryNamespaceFields(row),
        ...(row.sourceType ? { sourceType: row.sourceType } : {}),
        ...(row.scope ? { scope: row.scope } : {}),
      },
    );
    if (!installed) {
      rows = updateRow(rows, row.pluginId, { status: 'skipped' });
      changed = true;
    } else if (market?.installState === 'installed') {
      rows = updateRow(rows, row.pluginId, { status: 'done' });
      changed = true;
    } else if (market && market.installState !== 'update-available') {
      rows = updateRow(rows, row.pluginId, { status: 'skipped' });
      changed = true;
    } else if (installed.manifest.version !== row.fromVersion) {
      rows = updateRow(rows, row.pluginId, { fromVersion: installed.manifest.version });
      changed = true;
    }
  }
  if (changed) emit({ ...state, rows });
}

export function __resetUpdateAllBatchForTest(): void {
  state = { rows: null, running: false };
  finishToastShown = false;
  hooks = {};
  batchOwner = null;
  beginGeneration();
  listeners.clear();
}
