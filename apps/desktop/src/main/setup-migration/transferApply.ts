import {
  SETUP_TRANSFER_CONFIRM_MS,
  type SetupSecretBundle,
  type SetupSnapshot,
  type SetupSnapshotSshHost,
  type SetupTransferSecretsRequest,
  type SetupTransferSkillResult,
  type SetupTransferSshResult,
} from '@cindy/device-link';

import type { SetupMcpCreateReceipt } from '../maker-ipc/mcpHandlers.js';
import type { CustomMcpConfig } from '../../shared/customMcp.js';
import {
  SETUP_MIGRATION_SECRETS_KEY,
  type SetupMigrationChecklistItem,
  type SetupMigrationPlan,
} from '../../shared/setupMigration.js';
import type { InstalledGhostRef } from './apply.js';
import type { SetupExecution, SetupStep, SetupWriter } from './setupExecutionCore.js';
import { skillReceiptFacts } from './setupReconciliationCore.js';
import {
  isSetupTransferDeclined,
  isSetupTransferNotDispatched,
  type SetupTransferNegotiatedCaps,
  type SetupTransferOutcome,
} from './transfer.js';

export interface SetupTransferApplyDeps {
  negotiateTransfer?(input: {
    hasSecrets: boolean;
    hasSsh: boolean;
    skills?: string[] | null;
  }): Promise<SetupTransferNegotiatedCaps>;
  transfer(input: {
    secrets: SetupTransferSecretsRequest | null;
    ssh: { publicKey: string; hosts: string[] } | null;
    skills?: string[] | null;
    negotiated?: SetupTransferNegotiatedCaps;
    onCode(code: string): void;
  }): Promise<SetupTransferOutcome>;
  createProvider(config: Record<string, unknown>, keys: Record<string, string>): Promise<'done' | 'skipped'>;
  createMcpServer(config: CustomMcpConfig, token: string | null): Promise<SetupMcpCreateReceipt>;
  hasBuiltinKey(id: string): boolean;
  storeBuiltinKey(id: string, value: string): boolean;
  pluginInstanceKey(ghostId: string, namespace: string | null): string | null;
  storePluginSecrets(instanceKey: string, values: Record<string, string>): number;
  generateSshKey(): Promise<{ privateKeyPath: string; publicKey: string }>;
  addSshHost(
    host: SetupSnapshotSshHost,
    identityFile: string,
  ): Promise<{ outcome: 'done' } | { outcome: 'failed'; code: string; addedUnverified?: true }>;
  importLocalSkill?(
    name: string,
    archive: Buffer,
    assertCurrent: () => void,
    writer?: SetupWriter,
  ): Promise<{ absolutePath: string; version?: string | null; folderHash?: string | null }>;
  setSkillEnabled?(absolutePath: string, enabled: boolean, writer?: SetupWriter): Promise<void>;
}

type CurrentSetupTransferApplyDeps = SetupTransferApplyDeps & { assertCurrent(): void; execution?: SetupExecution };

async function guarded<T>(
  deps: CurrentSetupTransferApplyDeps,
  key: string,
  task: (...writer: [] | [SetupWriter]) => T | Promise<T>,
  initialWritten?: readonly string[],
  target?: string,
): Promise<T> {
  if (!deps.execution) return task();
  return deps.execution.effect(key, task, target, initialWritten);
}

async function guardedStep<T>(
  deps: CurrentSetupTransferApplyDeps,
  name: SetupStep,
  items: readonly string[],
  task: () => T | Promise<T>,
  shouldRelease?: (error: unknown) => boolean,
): Promise<T> {
  if (!deps.execution) return task();
  return deps.execution.step(name, items, task, shouldRelease);
}

function pluginSecretsReceiptKey(pluginKey: string): string {
  return 'plugin-secrets:' + pluginKey;
}

type Run = (key: string, task: () => Promise<'done' | 'skipped'>) => Promise<{ outcome: string; code?: string }>;

export interface SetupTransferStepResult {
  handledKeys: string[];
  copiedMcpCredentials: string[];
  copiedProviderConnections: string[];
  checklist: SetupMigrationChecklistItem[];
}

class StepError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

function codeOf(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)) return code;
  const message = error instanceof Error ? error.message : '';
  return /\b(SETUP_[A-Z0-9_]+|SSH_[A-Z0-9_]+|SKILL_[A-Z0-9_]+)\b/.exec(message)?.[1] ?? fallback;
}

export function setupTransferKeys(
  plan: SetupMigrationPlan,
  keys: ReadonlySet<string>,
  skipLocalSkills?: ReadonlySet<string> | ReadonlyMap<string, unknown>,
): string[] {
  return [
    ...(plan.secrets?.state === 'ready' && keys.has(SETUP_MIGRATION_SECRETS_KEY) ? [SETUP_MIGRATION_SECRETS_KEY] : []),
    ...plan.sshHosts.filter((item) => item.state === 'ready' && keys.has(item.key)).map((item) => item.key),
    ...plan.skills
      .filter((item) => item.state === 'ready' && item.localTransfer === true && keys.has(item.key) && !skipLocalSkills?.has(item.key))
      .map((item) => item.key),
  ];
}

function sshChecklist(
  host: { id: string; displayName: string },
  addedUnverified?: true,
): SetupMigrationChecklistItem {
  return {
    id: `ssh-host:${host.id}`,
    kind: 'ssh-host',
    label: host.displayName,
    ref: host.id,
    ...(addedUnverified ? { sshAddedUnverified: true as const } : {}),
  };
}

function skillChecklist(skill: { name: string }): SetupMigrationChecklistItem {
  return { id: `skill-manual:${skill.name}`, kind: 'skill-manual', label: skill.name, ref: skill.name };
}

export interface PreparedSetupTransferStep {
  wantSecrets: boolean;
  secretsRequest: SetupTransferSecretsRequest | null;
  blockedUnkeyedSecrets: boolean;
  blockedConnectionSecrets: boolean;
  providers: SetupMigrationPlan['providers'];
  mcpServers: SetupMigrationPlan['mcpServers'];
  hosts: SetupMigrationPlan['sshHosts'];
  sshKey: { privateKeyPath: string; publicKey: string } | null;
  sshKeyError: string | null;
  outcome: SetupTransferOutcome | null;
  transferError: string | null;
  checklist: SetupMigrationChecklistItem[];
}

const SSH_CHECK_CONCURRENCY = 3;

async function runLimited<T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let stopped = false;
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (!stopped && next < items.length) {
        try {
          await worker(items[next++]);
        } catch (error) {
          stopped = true;
          throw error;
        }
      }
    }),
  );
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
}

export async function prepareSetupTransferStep(
  input: {
    plan: SetupMigrationPlan;
    snapshot: SetupSnapshot;
    keys: ReadonlySet<string>;
    skipLocalSkills?: ReadonlySet<string> | ReadonlyMap<string, unknown>;
    blockedKeys?: ReadonlySet<string>;
    onCode(key: string, code: string, deadlineAt: number): void;
    onCodeCleared?(key: string): void;
    now?(): number;
  },
  deps: CurrentSetupTransferApplyDeps,
  run: Run,
): Promise<PreparedSetupTransferStep | null> {
  const { plan, keys, skipLocalSkills, blockedKeys } = input;
  const wantSecrets = plan.secrets?.state === 'ready' && keys.has(SETUP_MIGRATION_SECRETS_KEY);
  const hosts = plan.sshHosts.filter((item) => item.state === 'ready' && keys.has(item.key));
  const localSkills = plan.skills.filter(
    (item) => item.state === 'ready' && item.localTransfer === true && keys.has(item.key) && !skipLocalSkills?.has(item.key),
  );
  if (!wantSecrets && hosts.length === 0 && localSkills.length === 0) {
    return null;
  }

  const providers = plan.providers.filter(
    (item) => item.state === 'ready' && keys.has(item.key) && item.provider.auth !== 'oauth' && item.provider.auth !== 'native',
  );
  const mcpServers = plan.mcpServers.filter((item) => item.state === 'ready' && keys.has(item.key));
  let blockedUnkeyedSecrets = false;
  const requestedBuiltinKeys: string[] = [];
  const requestedPluginItems: Array<SetupMigrationPlan['plugins'][number]> = [];
  if (wantSecrets) {
    const seenBuiltins = new Set<string>();
    const seenPlugins = new Set<string>();
    for (const item of plan.secrets!.items) {
      if (item.kind === 'builtin') {
        if (seenBuiltins.has(item.ref)) continue;
        seenBuiltins.add(item.ref);
        if (deps.execution?.pending('builtin:' + item.ref)) {
          blockedUnkeyedSecrets = true;
          continue;
        }
        requestedBuiltinKeys.push(item.ref);
      } else if (item.kind === 'plugin') {
        if (seenPlugins.has(item.ref)) continue;
        seenPlugins.add(item.ref);
        const plugin = plan.plugins.find((candidate) => candidate.key === item.ref);
        if (!plugin) continue;
        if (blockedKeys?.has(plugin.key)) {
          blockedUnkeyedSecrets = true;
          continue;
        }
        if (plugin.state !== 'present' && !keys.has(plugin.key)) continue;
        const instanceKey = deps.execution ? deps.pluginInstanceKey(plugin.ghostId, plugin.namespace) : null;
        if (
          deps.execution?.pending(pluginSecretsReceiptKey(plugin.key)) ||
          (instanceKey !== null && deps.execution?.pending('plugin:' + instanceKey))
        ) {
          blockedUnkeyedSecrets = true;
          continue;
        }
        requestedPluginItems.push(plugin);
      }
    }
  }
  const blockedConnectionSecrets = Boolean(
    wantSecrets &&
      blockedKeys &&
      (plan.providers.some(
        (item) =>
          blockedKeys.has(item.key) &&
          item.provider.auth !== 'oauth' &&
          item.provider.auth !== 'native' &&
          (item.provider.auth === 'apiKey' || item.provider.urlSecretsRemoved),
      ) ||
        plan.mcpServers.some((item) => blockedKeys.has(item.key) && item.server.hasToken)),
  );
  const candidateSecrets: SetupTransferSecretsRequest | null = wantSecrets
    ? {
        providers: providers.map((item) => item.provider.id),
        mcpServers: mcpServers.map((item) => item.server.id),
        builtinKeys: requestedBuiltinKeys,
        plugins: requestedPluginItems.map((plugin) => ({ ghostId: plugin.ghostId, namespace: plugin.namespace })),
      }
    : null;
  const secretsRequest =
    candidateSecrets &&
    (candidateSecrets.providers.length > 0 ||
      candidateSecrets.mcpServers.length > 0 ||
      candidateSecrets.builtinKeys.length > 0 ||
      candidateSecrets.plugins.length > 0)
      ? candidateSecrets
      : null;

  let negotiated: SetupTransferNegotiatedCaps | undefined;
  let transferError: string | null = null;
  if (deps.negotiateTransfer && (secretsRequest || hosts.length > 0 || localSkills.length > 0)) {
    try {
      deps.assertCurrent();
      negotiated = await deps.negotiateTransfer({
        hasSecrets: Boolean(secretsRequest),
        hasSsh: hosts.length > 0,
        ...(localSkills.length > 0 ? { skills: localSkills.map((item) => item.name) } : {}),
      });
    } catch (error) {
      transferError = codeOf(error, 'SETUP_SOURCE_UNAVAILABLE');
    }
  }

  let sshKey: { privateKeyPath: string; publicKey: string } | null = null;
  let sshKeyError: string | null = null;
  if (hosts.length > 0 && !transferError) {
    try {
      deps.assertCurrent();
      sshKey = await guardedStep(deps, 'ssh-key', hosts.map(item => item.key), () => deps.generateSshKey());
    } catch (error) {
      sshKeyError = codeOf(error, 'SSH_KEYGEN_FAILED');
    }
  }

  const codeKey = localSkills[0]?.key ?? (secretsRequest ? SETUP_MIGRATION_SECRETS_KEY : hosts[0]?.key);
  const resource: { value: SetupTransferOutcome | null } = { value: null };
  const willDispatchSkills = negotiated ? Boolean(negotiated.sendSkills?.length) : localSkills.length > 0;
  if (!transferError && (secretsRequest || sshKey || localSkills.length > 0)) {
    if (negotiated && !secretsRequest && !sshKey && !willDispatchSkills) {
      transferError = 'SETUP_SOURCE_OUTDATED';
    } else {
      try {
        deps.assertCurrent();
        const transfer = () => deps.transfer({
          secrets: secretsRequest,
          ssh: sshKey ? { publicKey: sshKey.publicKey, hosts: hosts.map((item) => item.id) } : null,
          ...(localSkills.length > 0 ? { skills: localSkills.map((item) => item.name) } : {}),
          ...(negotiated ? { negotiated } : {}),
          onCode: (code) => {
            if (codeKey) input.onCode(codeKey, code, (input.now?.() ?? Date.now()) + SETUP_TRANSFER_CONFIRM_MS);
          },
        });
        const requested = [...new Set([
          ...(willDispatchSkills ? localSkills.map(item => item.key) : []),
          ...(sshKey ? hosts.map(item => item.key) : []),
          ...(secretsRequest
            ? [
                ...providers.map(item => item.key),
                ...mcpServers.map(item => item.key),
                ...secretsRequest.builtinKeys.map(id => 'builtin:' + id),
                ...requestedPluginItems.map(plugin => pluginSecretsReceiptKey(plugin.key)),
              ]
            : []),
        ])];
        let declined: Error | null = null;
        await guardedStep(
          deps,
          'transfer',
          requested,
          async () => {
            try {
              resource.value = await transfer();
            } catch (error) {
              if (!isSetupTransferDeclined(error)) throw error;
              declined = error as Error;
            }
          },
          isSetupTransferNotDispatched,
        );
        if (declined) throw declined;
      } catch (error) {
        transferError = codeOf(error, 'SETUP_SOURCE_UNAVAILABLE');
      }
    }
  }

  const outcome = resource.value;
  const checklist: SetupMigrationChecklistItem[] = [];
  try {
    await deps.execution?.check();
    if (codeKey && (secretsRequest || sshKey || localSkills.length)) input.onCodeCleared?.(codeKey);
    for (const item of localSkills) {
      const result = await run(item.key, async () => {
        if (transferError) throw new StepError(transferError);
        const answer: SetupTransferSkillResult | undefined = outcome?.skills?.find((entry) => entry.name === item.name);
        if (!answer || answer.outcome === 'failed') {
          throw new StepError(answer?.code ?? 'SKILL_TRANSFER_FAILED');
        }
        if (!outcome?.fetchSkillArchive || !deps.importLocalSkill) {
          throw new StepError('SKILL_TRANSFER_FAILED');
        }
        try {
          const archive = await outcome.fetchSkillArchive(item.name);
          deps.assertCurrent();
          const skillTarget = JSON.stringify([item.catalogScope, item.version, item.enabledOnSource]);
          const imported = await guarded(deps, item.key, async (...writer) => {
            const res = await deps.importLocalSkill!(item.name, archive, () => deps.assertCurrent(), ...writer);
            writer[0]?.recordWritten(skillReceiptFacts(res.absolutePath, res.version ?? item.version, res.folderHash));
            return res;
          }, undefined, skillTarget);
          if (!item.enabledOnSource && deps.setSkillEnabled) {
            deps.assertCurrent();
            await guarded(
              deps,
              'disable:' + item.key,
              (...writer) => deps.setSkillEnabled!(imported.absolutePath, false, ...writer),
              skillReceiptFacts(imported.absolutePath, imported.version ?? item.version, imported.folderHash),
              skillTarget,
            );
          }
          return 'done';
        } catch (error) {
          throw new StepError(codeOf(error, 'SKILL_TRANSFER_FAILED'));
        }
      });
      if (result.outcome === 'failed') checklist.push(skillChecklist(item));
    }
  } finally {
    await outcome?.finishSkills?.();
  }

  return {
    wantSecrets,
    secretsRequest,
    blockedUnkeyedSecrets,
    blockedConnectionSecrets,
    providers,
    mcpServers,
    hosts,
    sshKey,
    sshKeyError,
    outcome,
    transferError,
    checklist,
  };
}

export async function finalizeSetupTransferStep(
  prepared: PreparedSetupTransferStep | null,
  input: {
    snapshot: SetupSnapshot;
    failedPlugins?: ReadonlySet<string>;
    verifiedPlugins?: ReadonlyMap<string, InstalledGhostRef>;
    findGhost?: (ghostId: string, namespace: string | null) => InstalledGhostRef | null;
  },
  deps: CurrentSetupTransferApplyDeps,
  run: Run,
): Promise<SetupTransferStepResult> {
  const handledKeys: string[] = [];
  const copiedMcpCredentials: string[] = [];
  const copiedProviderConnections: string[] = [];
  if (!prepared) {
    return { handledKeys, checklist: [], copiedMcpCredentials, copiedProviderConnections };
  }
  const checklist: SetupMigrationChecklistItem[] = [...prepared.checklist];
  const {
    wantSecrets,
    secretsRequest,
    blockedUnkeyedSecrets,
    blockedConnectionSecrets,
    providers,
    mcpServers,
    hosts,
    sshKey,
    sshKeyError,
    outcome,
    transferError,
  } = prepared;
  const { snapshot, failedPlugins, verifiedPlugins, findGhost } = input;

  if (wantSecrets) {
    const connectionFailures = new Map<string, string>();
    if (transferError) {
      for (const item of providers) {
        if (item.provider.auth !== 'apiKey' && !item.provider.urlSecretsRemoved) continue;
        handledKeys.push(item.key);
        connectionFailures.set(item.key, transferError);
      }
      for (const item of mcpServers) {
        if (!item.server.hasToken) continue;
        handledKeys.push(item.key);
        connectionFailures.set(item.key, transferError);
      }
    }
    const secretWrites = { failed: false };
    await run(SETUP_MIGRATION_SECRETS_KEY, async () => {
      if (!secretsRequest) {
        if (blockedUnkeyedSecrets || blockedConnectionSecrets) throw new StepError('PRECONDITION_FAILED');
        return 'skipped';
      }
      if (transferError) throw new StepError(transferError);
      const bundle = outcome?.secrets;
      if (!bundle) {
        if (blockedUnkeyedSecrets || blockedConnectionSecrets) throw new StepError('PRECONDITION_FAILED');
        return 'skipped';
      }
      const wrote = await writeSecrets(
        bundle,
        {
          providers,
          mcpServers,
          builtinKeys: new Set(secretsRequest.builtinKeys),
          plugins: new Set(secretsRequest.plugins.map((entry) => `${entry.namespace ?? ''}:${entry.ghostId}`)),
          failedPlugins,
          verifiedPlugins,
          findGhost,
        },
        deps,
        handledKeys,
        connectionFailures,
        secretWrites,
        copiedMcpCredentials,
        copiedProviderConnections,
      );
      if (secretWrites.failed) throw new StepError('CREDENTIAL_STORAGE_FAILED');
      if (blockedUnkeyedSecrets || blockedConnectionSecrets) throw new StepError('PRECONDITION_FAILED');
      return wrote ? 'done' : 'skipped';
    });
    for (const key of handledKeys) await run(key, async () => {
      const failure = connectionFailures.get(key);
      if (failure) throw new StepError(failure);
      return 'done';
    });
  }

  await runLimited(hosts, deps.execution ? 1 : SSH_CHECK_CONCURRENCY, async (item) => {
    let sshAddedUnverified: true | undefined;
    const result = await run(item.key, async () => {
      const failure = sshKeyError ?? transferError;
      if (failure || !sshKey) throw new StepError(failure ?? 'SSH_KEYGEN_FAILED');
      const answer: SetupTransferSshResult | undefined = outcome?.ssh?.find((entry) => entry.host === item.id);
      if (!answer || answer.outcome === 'failed') throw new StepError(answer?.code ?? 'SSH_AUTHORIZE_FAILED');
      const source = snapshot.sshHosts.find((host) => host.id === item.id);
      if (!source) throw new StepError('SSH_HOST_NOT_FOUND');
      deps.assertCurrent();
      const added = await guarded(deps, item.key, () => deps.addSshHost(source, sshKey.privateKeyPath));
      if (added.outcome === 'failed') {
        sshAddedUnverified = added.addedUnverified;
        throw new StepError(added.code);
      }
      return 'done';
    });
    if (result.outcome === 'failed') checklist.push(sshChecklist(item, sshAddedUnverified));
  });
  return { handledKeys, checklist, copiedMcpCredentials, copiedProviderConnections };
}

export async function applySetupTransferStep(
  input: {
    plan: SetupMigrationPlan;
    snapshot: SetupSnapshot;
    keys: ReadonlySet<string>;
    onCode(key: string, code: string, deadlineAt: number): void;
    onCodeCleared?(key: string): void;
  },
  deps: CurrentSetupTransferApplyDeps,
  run: Run,
): Promise<SetupTransferStepResult> {
  const prepared = await prepareSetupTransferStep(input, deps, run);
  return finalizeSetupTransferStep(prepared, input, deps, run);
}

function mcpCredentialsCopied(
  source: SetupSnapshot['mcpServers'][number],
  copied: SetupSecretBundle['mcpServers'][number],
  receipt: SetupMcpCreateReceipt,
): boolean {
  const kinds = source.credentialKinds;
  if (!kinds || kinds.url || (!kinds.bearer && !kinds.headers) || receipt.token === 'failed') return false;
  if (kinds.bearer && receipt.token !== 'saved') return false;
  if (kinds.headers && Object.keys(copied.headers).length === 0) return false;
  try {
    const url = new URL(copied.url);
    return !(url.username || url.password || url.search || url.hash);
  } catch {
    return false;
  }
}

async function writeSecrets(
  bundle: SetupSecretBundle,
  selected: {
    providers: SetupMigrationPlan['providers'];
    mcpServers: SetupMigrationPlan['mcpServers'];
    builtinKeys: ReadonlySet<string>;
    plugins: ReadonlySet<string>;
    failedPlugins?: ReadonlySet<string>;
    verifiedPlugins?: ReadonlyMap<string, InstalledGhostRef>;
    findGhost?: (ghostId: string, namespace: string | null) => InstalledGhostRef | null;
  },
  deps: CurrentSetupTransferApplyDeps,
  handledKeys: string[],
  connectionFailures: Map<string, string>,
  secretWrites: { failed: boolean },
  copiedMcpCredentials: string[],
  copiedProviderConnections: string[],
): Promise<boolean> {
  let wrote = false;
  for (const item of selected.providers) {
    const copied = bundle.providers.find((entry) => entry.id === item.provider.id);
    if (!copied) continue;
    deps.assertCurrent();
    try {
      if ((await guarded(deps, item.key, () => deps.createProvider(copied.config, copied.keys))) === 'done') {
        handledKeys.push(item.key);
        if (item.provider.urlSecretsRemoved) copiedProviderConnections.push(item.provider.id);
        wrote = true;
      }
    } catch {
      if (deps.execution) {
        handledKeys.push(item.key);
        connectionFailures.set(item.key, 'PRECONDITION_FAILED');
      }
    }
  }
  for (const item of selected.mcpServers) {
    const copied = bundle.mcpServers.find((entry) => entry.id === item.server.id);
    if (!copied) continue;
    deps.assertCurrent();
    try {
      const receipt = await guarded(deps, item.key, () => deps.createMcpServer(
        { id: item.server.id, name: item.server.name, transport: item.server.transport, url: copied.url, headers: copied.headers },
        copied.token,
      ));
      handledKeys.push(item.key);
      if (mcpCredentialsCopied(item.server, copied, receipt)) copiedMcpCredentials.push(item.server.id);
      if (receipt.token === 'failed') secretWrites.failed = true;
      const failure = receipt.refreshError ?? (receipt.token === 'failed' ? 'CREDENTIAL_STORAGE_FAILED' : null);
      if (failure) connectionFailures.set(item.key, failure);
      if (receipt.token !== 'failed') wrote = true;
    } catch {
      if (deps.execution) {
        handledKeys.push(item.key);
        connectionFailures.set(item.key, 'PRECONDITION_FAILED');
      }
    }
  }
  for (const entry of bundle.builtinKeys) {
    if (!selected.builtinKeys.has(entry.id) || deps.hasBuiltinKey(entry.id)) continue;
    deps.assertCurrent();
    if (await guarded(deps, 'builtin:' + entry.id, () => deps.storeBuiltinKey(entry.id, entry.value))) wrote = true;
  }
  for (const entry of bundle.plugins) {
    const pluginRef = `${entry.namespace ?? ''}:${entry.ghostId}`;
    if (!selected.plugins.has(pluginRef)) continue;
    if (selected.failedPlugins?.has(pluginRef)) {
      secretWrites.failed = true;
      continue;
    }
    const expected = selected.verifiedPlugins?.get(pluginRef);
    if (expected && selected.findGhost) {
      const live = selected.findGhost(entry.ghostId, entry.namespace);
      if (
        !live ||
        live.instanceKey !== expected.instanceKey ||
        live.pluginId !== expected.pluginId ||
        live.version !== expected.version ||
        live.approval !== expected.approval
      ) {
        secretWrites.failed = true;
        continue;
      }
    }
    const instanceKey = deps.pluginInstanceKey(entry.ghostId, entry.namespace);
    if (!instanceKey) {
      secretWrites.failed = true;
      continue;
    }
    deps.assertCurrent();
    const count = await guarded(deps, 'plugin:' + instanceKey, () => deps.storePluginSecrets(instanceKey, entry.secrets));
    if (count > 0) wrote = true;
  }
  return wrote;
}
