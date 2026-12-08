import path from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import { app } from 'electron';

import {
  CINDY_MAKE_REMOTE_ACTIONS,
  type CindyMakePersonalRemoteAction,
  type CindyMakePersonalRemoteState,
} from '../../shared/cindyMakePersonalRemote.js';
import { getSharedGhCliTokenSource } from '../git-context/ghCliTokenSource.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { readGhostSecret } from '../secrets/providerSecretStore.js';
import { readAtomicFileSync, atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { createLogger } from '../logger.js';
import { hasUnbuiltPersonalChanges as unbuiltPersonalChanges } from './buildRollback.js';
import { recordPendingBuild, rewritePendingBuilds } from './pendingBuild.js';
import type { PersonalSyncRemote } from './personalSync.js';
import type { MakeRemotePersonalSnapshot } from './remoteProjection.js';
import { captureMakeHistoryStore } from './historyOwner.js';
import { broadcastMakeRemoteChanged } from './remoteBroadcast.js';
import { cindyMakeManager } from './manager.js';
import {
  PersonalRemoteController,
  PersonalRemoteError,
  adoptedRewrite,
  ensureOfficialFork,
  findPersonalFork,
  inspectPersonalFork,
  parsePersonalRemoteRecord,
  parsePersonalRemoteTrust,
  personalGitEnv,
  readGithubIdentity,
  writePersonalRemoteRecord,
  type PersonalRemoteGitOptions,
} from './personalRemote.js';
import { runSourceGit } from './sourceGit.js';
import { readCurrentCindySourceStatus } from './sourcePreparation.js';
import { makeSourceCheckoutPath, makeSourceRoot } from './sourcePaths.js';
import {
  createMakeToolchainEnvironment,
  resolveMakeToolEnvironment,
} from './toolchainEnvironment.js';
import { hasPublishedPersonalVersionCommit } from './versionStore.js';
import {
  ContributionError,
  PersonalContribution,
  parseContributionStore,
} from './personalContribution.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import {
  CONTRIBUTION_LIMITS,
  type CindyMakeContributionDraft,
  type CindyMakeContributionView,
} from '../../shared/cindyMakeContribution.js';

const log = createLogger('cindy-make');
let controller: PersonalRemoteController | undefined;
let contribution: PersonalContribution | undefined;

export function configurePersonalRemote(): void {
  const userData = app.getPath('userData');
  const root = makeSourceRoot(userData);
  const file = path.join(root, 'personal-remote.json');
  const source = makeSourceCheckoutPath(userData);
  const readRaw = () => readAtomicFileSync(file);
  const read = () => parsePersonalRemoteRecord(readRaw());
  const identity = () =>
    readGithubIdentity({
      readToken: async () =>
        (await getSharedGhCliTokenSource().readToken()) ??
        readGhostSecret('cindy-github', 'github_pat'),
      fetch: outboundFetch,
    });
  const git = async (args: string[], cwd: string, options?: PersonalRemoteGitOptions) => {
    const signal = AbortSignal.timeout(3 * 60_000);
    const tools = await createMakeToolchainEnvironment(userData);
    const env = await resolveMakeToolEnvironment(tools, ['git'], signal);
    return runSourceGit(personalGitEnv(env, options), args, cwd, signal);
  };
  controller = new PersonalRemoteController({
    source,
    read,
    assertTrust: () => {
      parsePersonalRemoteTrust(readRaw());
    },
    write: (record) => writePersonalRemoteRecord(file, record),
    identity,
    ensureFork: (identity) => ensureOfficialFork(outboundFetch, identity),
    findPersonalFork: (identity) => findPersonalFork(outboundFetch, identity),
    inspectFork: (identity, repository) => inspectPersonalFork(outboundFetch, identity, repository),
    git,
    sourceExists: () => existsSync(path.join(source, '.git')),
    withProject: (run) =>
      cindyMakeManager.withProjectUse(root, () => cindyMakeManager.withProject(root, run)),
    withSourceUse: (run) => cindyMakeManager.withSourceReader(root, run),
    hasUnbuiltChanges: (commit, tree) => hasUnbuiltPersonalChanges(commit, tree),
    recordUnbuilt: (snapshot) => recordPendingBuild(root, snapshot),
    isBuilt: (commit) => hasPublishedPersonalVersionCommit(userData, commit),
    sourceSettled: (withinSync) => cindyMakeManager.isSourceSettled(root, withinSync),
    officialBase: async () => {
      const tools = await createMakeToolchainEnvironment(userData);
      return (await readCurrentCindySourceStatus(root, tools)).baseCommit;
    },
    sourceChanged: () => {
      void (async () => {
        const tools = await createMakeToolchainEnvironment(userData);
        await cindyMakeManager.refreshSourceStatus(() => readCurrentCindySourceStatus(root, tools));
      })().catch(() => undefined);
    },
    publish: (state) => cindyMakeManager.setPersonalRemote(state),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: Date.now,
    log,
  });
  const contributions = () => ownerScopedUserDataPath('cindy-make-contributions.json');
  contribution = new PersonalContribution({
    source,
    ownerScope: () => activeOwnerScopeKey(),
    binding: read,
    identity,
    inspectFork: (identity, repository) => inspectPersonalFork(outboundFetch, identity, repository),
    git,
    change: (runId) => {
      const record = captureMakeHistoryStore().read(runId);
      const completion = record?.completions.findLast((entry) => entry.tree && entry.baseTree);
      return record && completion?.tree && completion.baseTree
        ? {
            title: record.title,
            request: record.request,
            baseTree: completion.baseTree,
            tree: completion.tree,
          }
        : undefined;
    },
    ledgerPath: contributions,
    readStore: (file) => parseContributionStore(readAtomicFileSync(file)),
    writeStore: (file, store) => {
      mkdirSync(path.dirname(file), { recursive: true });
      atomicWriteFileSync(file, JSON.stringify(store));
    },
    fetch: outboundFetch,
    gitIdentity: async () => {
      const value = async (key: string) =>
        (await git(['config', '--get', key], source).catch(() => '')).trim() || undefined;
      return { name: await value('user.name'), email: await value('user.email') };
    },
    withSourceUse: (run) => cindyMakeManager.withSourceReader(root, run),
    onChanged: (runId) => {
      try {
        const sessionId = captureMakeHistoryStore().read(runId)?.sessionId;
        if (sessionId) broadcastMakeRemoteChanged(sessionId);
      } catch {
      }
    },
    now: Date.now,
  });
  let building = cindyMakeManager.isPersonalBuildRunning();
  let merge = cindyMakeManager.getState().upstreamMerge;
  let recorded = '';
  cindyMakeManager.subscribe((state) => {
    let changed = false;
    const running = cindyMakeManager.isPersonalBuildRunning();
    if (building && !running) changed = true;
    building = running;
    const next = state.upstreamMerge;
    const rewrite = next && adoptedRewrite(next);
    const lineage = rewrite ? `${next!.id}:${rewrite.to}` : '';
    if (rewrite && lineage !== recorded) {
      recorded = lineage;
      try {
        journalMergeProvenance(next!);
      } catch (error) {
        log.warn('cindy-make personal remote: lineage not recorded', {
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
    if (
      next?.status === 'merged' &&
      !next.feature &&
      merge?.id === next.id &&
      merge.status !== 'merged'
    )
      changed = true;
    merge = next;
    if (changed) controller?.autoSync();
  });
}

export async function hasUnbuiltPersonalChanges(commit: string, tree: string): Promise<boolean> {
  const userData = app.getPath('userData');
  return unbuiltPersonalChanges(
    captureMakeHistoryStore(),
    makeSourceRoot(userData),
    { commit, tree },
    (candidate) => hasPublishedPersonalVersionCommit(userData, candidate),
  );
}

export function journalMergeProvenance(state: {
  status: string;
  feature?: unknown;
  baselineCommit?: string;
  commit?: string;
  tree?: string;
  remote?: { commit?: string };
}): void {
  const rewrite = adoptedRewrite(state);
  if (!rewrite) return;
  if (!controller) throw new Error('personal remote not configured');
  if (state.remote?.commit) controller.recordUnverifiedRemote(state.remote.commit);
  controller.recordRewrite(rewrite.from, rewrite.to);
  if (state.commit && state.tree) {
    const root = makeSourceRoot(app.getPath('userData'));
    rewritePendingBuilds(root, rewrite.from, { commit: state.commit, tree: state.tree });
    if (state.remote?.commit) recordPendingBuild(root, { commit: state.commit, tree: state.tree });
  }
}

export function personalRemoteForSync(): PersonalSyncRemote | undefined {
  const remote = controller;
  const state = remote?.state();
  if (!remote || !state?.repository || state.choice !== 'github') return undefined;
  return {
    sync: () => remote.syncNow(),
    tips: () => remote.fetchedTips(),
    keep: (side) => remote.keepSide(side),
  };
}

export async function readPersonalRemoteProjection(): Promise<
  MakeRemotePersonalSnapshot | undefined
> {
  let remote: MakeRemotePersonalSnapshot['remote'];
  let personalSync: MakeRemotePersonalSnapshot['personalSync'];
  try {
    const state = controller?.state();
    if (state?.sync || state?.error)
      remote = {
        ...(state.sync ? { sync: state.sync } : {}),
        ...(state.error ? { error: state.error } : {}),
      };
  } catch {
  }
  personalSync = cindyMakeManager.getState().personalSync;
  let contributions: MakeRemotePersonalSnapshot['contributions'];
  try {
    contributions = await Promise.race([
      contribution?.statuses() ?? Promise.resolve([]),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 1_000)),
    ]);
  } catch {
    contributions = undefined;
  }
  if (!remote && !personalSync && !contributions?.length) return undefined;
  return {
    ...(remote ? { remote } : {}),
    ...(personalSync ? { personalSync } : {}),
    ...(contributions?.length
      ? {
          contributions: contributions.slice(-8).map(({ number, state }) => ({ number, state })),
        }
      : {}),
  };
}

export async function syncPersonalRemoteBeforeTask(): Promise<void> {
  try {
    await controller?.syncBeforeTask();
  } catch {
  }
}

export async function actPersonalRemote(raw: unknown): Promise<CindyMakePersonalRemoteState> {
  if (typeof raw !== 'string' || !(CINDY_MAKE_REMOTE_ACTIONS as readonly string[]).includes(raw))
    throwIpcError('INVALID_PARAMS', 'Invalid personal remote action');
  if (!controller) throwIpcError('PRECONDITION_FAILED', 'Personal remote is unavailable');
  const action = raw as CindyMakePersonalRemoteAction;
  try {
    switch (action) {
      case 'status':
        return await controller.status();
      case 'refresh':
        return await controller.refresh();
      case 'save':
        return controller.save();
      case 'sync':
        return controller.sync();
      case 'keep-local':
        return controller.keepLocal();
      case 'disconnect':
        return await controller.disconnect();
    }
  } catch (error) {
    if (error instanceof PersonalRemoteError) throwIpcError('PRECONDITION_FAILED', error.code);
    if ((error as { code?: unknown })?.code === 'busy')
      throwIpcError('PRECONDITION_FAILED', 'busy');
    throwIpcError('PRECONDITION_FAILED', 'Personal remote is unavailable');
  }
}

const textField = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max;

export async function actCindyMakeContribution(
  raw: unknown,
): Promise<CindyMakeContributionView[] | CindyMakeContributionDraft | CindyMakeContributionView> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throwIpcError('INVALID_PARAMS', 'Invalid contribution request');
  const input = raw as Record<string, unknown>;
  const service = contribution;
  if (!service) throwIpcError('PRECONDITION_FAILED', 'unavailable');
  if (input.action === 'status') return service.statuses();
  if (typeof input.runId !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(input.runId))
    throwIpcError('INVALID_PARAMS', 'Invalid contribution change');
  const runId = input.runId;
  if (input.action === 'submit' && !textField(input.snapshotId, 128))
    throwIpcError('PRECONDITION_FAILED', 'changed');
  const submit =
    input.action === 'submit' &&
    textField(input.title, CONTRIBUTION_LIMITS.title) &&
    textField(input.body, CONTRIBUTION_LIMITS.body) &&
    textField(input.name, CONTRIBUTION_LIMITS.name) &&
    textField(input.email, CONTRIBUTION_LIMITS.email);
  if (input.action !== 'draft' && !submit)
    throwIpcError('INVALID_PARAMS', 'Invalid contribution request');
  try {
    return input.action === 'draft'
      ? await service.draft(runId)
      : await service.submit({
          runId,
          snapshotId: input.snapshotId as string,
          title: input.title as string,
          body: input.body as string,
          name: input.name as string,
          email: input.email as string,
        });
  } catch (error) {
    if (error instanceof ContributionError) throwIpcError('PRECONDITION_FAILED', error.code);
    throwIpcError('PRECONDITION_FAILED', 'failed');
  }
}
