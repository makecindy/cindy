import { setupProfileSnapshot } from './setupProfileSettingsCore.js';
import { parseSetupSnapshot } from '@cindy/device-link';
import type { SetupApplyDeps } from '../../../../desktop/src/main/setup-migration/apply.js';
import { claimSetupApplyWriter, type SetupWriterBinding } from '../../../../desktop/src/main/setup-migration/setupApplyWriterCore.js';
import type { SetupMigrationService } from '../../../../desktop/src/main/setup-migration/service.js';
export { SETUP_HOST_EXECUTION_CHANNEL } from '../../../../desktop/src/main/setup-migration/setupWindowHandoffCore.js';
import {
  isSetupHostExecutionKey, isSetupHostSettingsKey, isSetupHostSkill, isSetupHostTransferItemKey, isSetupHostV8SettingsKey,
  SETUP_HOST_EXECUTION_SELECTION, SETUP_HOST_EXECUTION_VERSION,
} from '../../../../desktop/src/main/setup-migration/setupWindowHandoffCore.js';
import type { GhostInstallConsentPrompt } from '../../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import {
  SETUP_MIGRATION_SECRETS_KEY, type SetupMigrationApplyResponse, type SetupMigrationPlan, type SetupMigrationProgress,
} from '../../../../desktop/src/shared/setupMigration.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { consentFingerprint } from '../../../../desktop/src/main/setup-migration/apply.js';

type Reply = Record<string, unknown> | null | undefined;
export type SetupWriterRetire = (admission: () => void, summary: () => string | null) => Promise<void>;

export interface SetupHostExecutionPorts {
  root: string;
  profile: string;
  binding: SetupWriterBinding;
  planId: string;
  senderId: number;
  source?: string;
  maxVersion?: number;
  admission(): void;
  accept?(continues: boolean): void;
  retain?(retire: SetupWriterRetire): void;
  window(op: Record<string, unknown>, signal?: AbortSignal): Promise<Reply>;
  service(writer: () => void): Pick<SetupMigrationService, 'buildPreview' | 'apply'>;
}

function expired(): never {
  return throwIpcError('SETUP_PLAN_EXPIRED', 'Original migration window required');
}

function unsupported(): never {
  return throwIpcError('PRECONDITION_FAILED', 'Original window cannot hand migration to this service');
}

type Approval = { key: string; consent: string };

function approvals(value: unknown, keys: unknown[]): value is Approval[] {
  return Array.isArray(value) && new Set(value.map(entry => (entry as Approval | null)?.key)).size === value.length &&
    value.every(entry => !!entry && typeof entry === 'object' && typeof entry.key === 'string' &&
      entry.key.startsWith('plugin:') && keys.includes(entry.key) && typeof entry.consent === 'string' &&
      entry.consent.length > 0 && entry.consent.length <= 65536);
}

function transferReady(plan: SetupMigrationPlan, key: string, keys: readonly string[]) {
  const ready = (items: readonly { key: string; state: string }[]) => items.some(item => item.key === key && item.state === 'ready');
  if (key === SETUP_MIGRATION_SECRETS_KEY) return plan.secrets?.state === 'ready';
  if (key.startsWith('plugin:')) return ready(plan.plugins);
  if (key.startsWith('ssh:')) return ready(plan.sshHosts);
  return keys.includes(SETUP_MIGRATION_SECRETS_KEY) && ready([...plan.providers, ...plan.mcpServers]);
}

export async function runSetupHostExecution(
  ports: SetupHostExecutionPorts & Pick<SetupApplyDeps, 'findSkill'>,
): Promise<SetupMigrationApplyResponse> {
  const { planId } = ports;
  ports.admission();
  const maxVersion = ports.maxVersion ?? SETUP_HOST_EXECUTION_VERSION;
  const capabilities = await ports.window({ action: 'capabilities', maxVersion });
  const version = capabilities?.setupHostExecution;
  const supportsCancel = capabilities?.cancelApproval === true;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1 || version > maxVersion) unsupported();
  ports.admission();
  const offered = await ports.window({ action: 'handoff', planId, version,
    selection: SETUP_HOST_EXECUTION_SELECTION, root: ports.root, profile: ports.profile });
  const { offer, token, deviceId, name, keys, continues = false, approvedPlugins = [] } = offered ?? {};
  if (typeof offer !== 'string' || typeof token !== 'string' || typeof deviceId !== 'string' || !deviceId ||
      typeof name !== 'string' || !Array.isArray(keys) || !keys.length || new Set(keys).size !== keys.length ||
      keys.some(key => !isSetupHostExecutionKey(key) || (version < 7 && isSetupHostTransferItemKey(key)) ||
        (version < 8 && isSetupHostV8SettingsKey(key))) ||
      typeof continues !== 'boolean' || (continues && version === 1) ||
      (ports.source !== undefined && deviceId !== ports.source) || !approvals(approvedPlugins, keys)) expired();
  const snapshot = setupProfileSnapshot(parseSetupSnapshot(offered!.snapshot));
  ports.accept?.(continues);
  const lease = await claimSetupApplyWriter(ports.root, ports.binding, token, ports.admission);
  const current = () => { ports.admission(); lease.assertCurrent(); };
  const window = async (op: Record<string, unknown>, signal?: AbortSignal) => {
    current();
    const reply = await ports.window({ ...op, planId, offer }, signal);
    current();
    if (reply?.planId !== planId) expired();
    return reply!;
  };
  const consent: GhostInstallConsentPrompt = async request => (await window({ action: 'consent', request })).allowed === true;
  let delivery = Promise.resolve();
  let lost: unknown;
  const progress = (item: SetupMigrationProgress) => {
    delivery = delivery.then(async () => { await window({ action: 'progress', progress: item }); }).catch(error => { lost ??= error; });
  };
  let answer: SetupMigrationApplyResponse | undefined;
  let failure: { error: unknown } | undefined;
  try {
    const service = ports.service(lease.assertCurrent);
    const scope = { document: ports.binding, generation: 0, senderId: ports.senderId,
      assertCurrent: current, assertDelivery: current };
    const plan = await service.buildPreview({ deviceId, name }, snapshot, ports.binding.owner, ports.senderId, scope,
      async (id: string) => {
        if (id !== local.planId) expired();
        await window({ action: 'check' });
        return async (finish?: () => void) => {
          await window({ action: 'check' });
          finish?.();
        };
      });
    const local = { planId: plan.planId };
    const planned: string[] = [];
    const satisfied = new Set<string>();
    for (const key of keys as string[]) {
      if (isSetupHostTransferItemKey(key)) {
        if (!transferReady(plan, key, keys as string[])) expired();
        planned.push(key);
        continue;
      }
      if (isSetupHostSettingsKey(key, version)) {
        if (plan.settings.some(item => item.key === key)) planned.push(key);
        continue;
      }
      const skills = plan.skills.filter(item => item.key === key);
      if (skills.length !== 1) expired();
      const skill = skills[0];
      if (isSetupHostSkill(skill, version)) {
        planned.push(key);
        continue;
      }
      const origin = snapshot.skills.find(item => item.name === skill.name)?.origin;
      if (version < 3 || skill.state !== 'present' || !skill.catalogScope || !skill.version ||
          (origin !== 'installed' && origin !== 'published')) expired();
      current();
      const installed = await ports.findSkill(skill.name, snapshot.skills.find(item => item.name === skill.name)).catch(() => null);
      current();
      if (!installed || installed.catalogScope !== skill.catalogScope || installed.version !== skill.version ||
          installed.enabled !== skill.enabledOnSource) expired();
      satisfied.add(key);
    }
    const approvedPluginKeys = approvedPlugins.flatMap(entry => {
      const item = plan.plugins.find(candidate => candidate.key === entry.key);
      return item?.consent && consentFingerprint(item.consent) === entry.consent ? [entry.key] : [];
    });
    const transferCancel = new AbortController();
    const cancelWatchStop = new AbortController();
    const hasTransferItems =
      planned.includes(SETUP_MIGRATION_SECRETS_KEY) ||
      planned.some(key => key.startsWith('ssh:')) ||
      plan.skills.some(item => item.localTransfer === true && planned.includes(item.key));
    if (supportsCancel && hasTransferItems) {
      void window({ action: 'wait-cancel' }, cancelWatchStop.signal).then(
        (reply) => {
          if (reply?.cancelled === true) transferCancel.abort();
        },
        () => {},
      );
    }
    let applied: SetupMigrationApplyResponse;
    try {
      applied = await service.apply({ planId: plan.planId, keys: planned, approvedPluginKeys },
        ports.senderId, consent, progress, undefined, transferCancel.signal);
    } finally {
      cancelWatchStop.abort();
    }
    const idle = (keys as string[]).filter(key => (satisfied.has(key) || isSetupHostSettingsKey(key, version) ||
      key === SETUP_MIGRATION_SECRETS_KEY || key.startsWith('plugin:') || key.startsWith('ssh:')) &&
      !applied.results.some(result => result.key === key));
    answer = { ...applied, results: [...applied.results, ...idle.map(key => ({ key, outcome: 'skipped' as const }))] };
    await delivery;
    if (lost) throw lost;
    await window({ action: 'finished', results: answer.results });
  } catch (error) {
    failure = { error };
  }
  await delivery;
  try {
    await lease.release();
  } catch (error) {
    ports.retain?.((admission, summary) => lease.retire({
      root: ports.root, account: ports.binding, admission, summary,
    }));
    failure ??= { error };
  }
  if (failure) throw failure.error;
  return answer!;
}
