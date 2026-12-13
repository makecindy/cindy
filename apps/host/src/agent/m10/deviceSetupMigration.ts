import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { getMemorySettingsStore } from '../../../../desktop/src/main/maker-host/memory-settings-store.js';
import { createOverrideSettingsFile, portableOverrideSettings, type OverrideSettingsFile } from '../../../../desktop/src/main/maker-host/override-settings-file.js';
import { createSetupMigrationService, type PersistedSetupMigrationState, type SetupMigrationServiceDeps } from '../../../../desktop/src/main/setup-migration/service.js';
import { createSetupMigrationActions, type SetupActionScope } from '../../../../desktop/src/main/setup-migration/setupMigrationActionsCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { createAuxiliaryModelSettingsStore } from '../../../../desktop/src/main/utility-model/auxiliaryModelSettingsStoreCore.js';
import type { GhostInstallConsentPrompt } from '../../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import type { SetupMigrationApplyRequest, SetupMigrationDismissRequest, SetupMigrationFirstRunGuideOptions, SetupMigrationProgress } from '../../../../desktop/src/shared/setupMigration.js';
import type { DeviceFileAuthority, DeviceFileCaller } from '../../assembly/device-file-actions-stage5.js';
import { captureDomainAdmission } from '../../assembly/domain-admission.js';

type Caller = DeviceFileCaller & { signal: AbortSignal };
type Authority = DeviceFileAuthority & { authorization: object; boundaryPending: boolean };
type Inputs = Omit<SetupMigrationServiceDeps, 'ownerKey' | 'settingsGroups' | 'hostClient' | 'readState' | 'updateState' | 'writeState'>;

export interface DeviceSetupPorts {
  current(senderId: number): Authority | null;
  pairing(deviceId: string): AbortSignal | null;
  bind(ownerRoot: string, assertWritable: () => void): Inputs;
  auxiliary?: Pick<ReturnType<typeof createAuxiliaryModelSettingsStore>, 'getAuxiliaryModelSettingsStore'>;
  confirm(document: object, request: Parameters<GhostInstallConsentPrompt>[0]): Promise<boolean>;
  progress(document: object, progress: SetupMigrationProgress): void;
}

function stale(): never {
  return throwIpcError('PRECONDITION_FAILED', 'Setup migration request expired');
}

function stateStore(root: string) {
  return createOverrideSettingsFile<PersistedSetupMigrationState>({
    filePath: () => path.join(root, 'setup-migration-state.json'),
    defaults: { lastRun: null, suggestionDismissed: false },
    normalize(raw) {
      const state = raw as PersistedSetupMigrationState;
      const run = state.lastRun;
      if (run != null && (typeof run.sourceName !== 'string' || !Number.isFinite(run.finishedAt)
        || !Array.isArray(run.checklist) || run.checklist.some(item => !item || typeof item.id !== 'string'
          || typeof item.kind !== 'string' || typeof item.label !== 'string'))) stale();
      return {
        lastRun: run ?? null,
        suggestionDismissed: state.suggestionDismissed === true,
        ...(state.pendingMigrationOffer === true ? { pendingMigrationOffer: true } : {}),
      };
    },
    maxBytes: 256 * 1024,
    log: createLogger('setup-migration'),
    label: 'setup-migration',
    logLoadedValue: false,
    logReadErrorDetails: false,
    preserveUnreadableFile: true,
  });
}

interface Selection {
  deviceId: string;
  signal: AbortSignal;
  planId?: string;
}

const context = new AsyncLocalStorage<Operation>();

interface Operation extends SetupActionScope {
  session: object;
  committed(): void;
  previouslyCommitted(): boolean;
  holdChanged(): boolean;
  selection?: Selection;
  before?: PersistedSetupMigrationState;
}

function createSession(ports: DeviceSetupPorts, initial: Authority, senderId: number) {
  const { owner, ownerGeneration, profile, device, document, authorization, lease, profileHoldGeneration: generation } = initial;
  const root = ownerScopedPath(profile, owner);
  const checkLease = captureDomainAdmission(profile, lease);
  const state = stateStore(root);
  const session = {};
  const operation = () => {
    const op = context.getStore();
    if (!op || op.session !== session) stale();
    return op;
  };
  const write = () => operation().assertCurrent();
  const inputs = ports.bind(root, write);
  const memory = getMemorySettingsStore(root);
  function group<T>(id: string, store: OverrideSettingsFile<T>) {
    return { id, store, portable: portableOverrideSettings(store) };
  }
  const groups = [
    group('memory', memory),
    ...(ports.auxiliary ? [group('auxiliaryModels', ports.auxiliary.getAuxiliaryModelSettingsStore())] : []),
  ];
  let latest: Selection | undefined;
  let applying = false;
  const same = (next: Authority) => next.owner === owner && next.ownerGeneration === ownerGeneration &&
    next.profile === profile && next.device === device && next.document === document &&
    next.authorization === authorization && next.lease === lease && !next.boundaryPending;

  function guarded<A extends unknown[], R>(effect: (...args: A) => R) {
    return (...args: A) => {
      write();
      return effect(...args);
    };
  }

  function committing<A extends unknown[], R>(effect: (...args: A) => Promise<R>) {
    return async (...args: A) => {
      write();
      const result = await effect(...args);
      operation().committed();
      return result;
    };
  }

  const service = createSetupMigrationService({
    ...inputs,
    apply: {
      ...inputs.apply,
      installPlugin: committing(inputs.apply.installPlugin),
      setPluginEnabled: committing(inputs.apply.setPluginEnabled),
      addMarketSource: committing(inputs.apply.addMarketSource),
      setSkillEnabled: committing(inputs.apply.setSkillEnabled),
      installSkill: committing(inputs.apply.installSkill),
    },
    transfer(id) {
      write();
      if (id !== operation().selection?.deviceId) stale();
      const transfer = inputs.transfer(id);
      return {
        ...transfer,
        transfer: guarded(transfer.transfer),
        createProvider: guarded(transfer.createProvider),
        createMcpServer: guarded(transfer.createMcpServer),
        storeBuiltinKey: guarded(transfer.storeBuiltinKey),
        storePluginSecrets: guarded(transfer.storePluginSecrets),
        generateSshKey: guarded(transfer.generateSshKey),
        addSshHost: guarded(transfer.addSshHost),
        importLocalSkill: transfer.importLocalSkill && guarded(transfer.importLocalSkill),
        setSkillEnabled: transfer.setSkillEnabled && guarded(transfer.setSkillEnabled),
      };
    },
    ownerKey() {
      operation().assertDelivery();
      return owner;
    },
    async invokeRemote(id, request) {
      write();
      const pairing = ports.pairing(id);
      if (!pairing || pairing.aborted) stale();
      const reply = await inputs.invokeRemote(id, request);
      write();
      if (pairing.aborted || ports.pairing(id) !== pairing) stale();
      return reply;
    },
    settingsGroups: groups.map(({ id, store, portable }) => {
      return {
        id,
        settings: {
          readCustomized() {
            write();
            store.readStrict();
            return portable.readCustomized();
          },
          async applyPatch(select) {
            const op = operation();
            op.assertCurrent();
            const changed = await portable.applyPatch(select, op.assertCurrent);
            if (changed) op.committed();
            op.assertDelivery();
            return changed;
          },
        },
      };
    }),
    readState() {
      const op = operation();
      op.assertDelivery();
      const before = state.readStrict();
      op.before = before;
      return before;
    },
    updateState: (edit, check) => state.updateAtomic(({ value }) => edit(value), { preserveDefaults: true, assertWritable: check }),
    async writeState(next) {
      const op = operation();
      if (op.previouslyCommitted() && op.holdChanged()) return;
      await state.updateAtomic(({ value }) => {
        if (JSON.stringify(op.before) !== JSON.stringify(value)) stale();
        return next;
      }, { preserveDefaults: true, assertWritable: op.assertCurrent });
      op.committed();
    },
  });
  const actions = createSetupMigrationActions(service);

  function execute<T>(caller: Caller, action: (op: Operation) => Promise<T>) {
    const { signal } = caller;
    let committed = false;
    let settled = false;
    const recipient = () => {
      signal.throwIfAborted();
      const next = ports.current(senderId);
      if (caller.document !== document || caller.senderId !== senderId || !next || !same(next)) stale();
      checkLease();
      const target = op.selection;
      if (target && (latest !== target || target.signal.aborted || ports.pairing(target.deviceId) !== target.signal)) stale();
      return next;
    };
    const op: Operation = {
      session, senderId, document, generation,
      assertDelivery: () => { recipient(); },
      assertCurrent: () => { if (settled || recipient().profileHoldGeneration !== generation) stale(); },
      holdChanged: () => recipient().profileHoldGeneration !== generation,
      committed: () => { committed = true; },
      previouslyCommitted: () => committed,
    };
    op.assertCurrent();
    caller.registerReplyCheck(() => {
      try { op.assertDelivery(); return true; } catch { return false; }
    });
    return context.run(op, async () => {
      try {
        const reply = await action(op);
        op.assertDelivery();
        return reply;
      } finally { settled = true; }
    });
  }

  return {
    matches(next: Authority, sender: number) {
      return same(next) && senderId === sender && generation === next.profileHoldGeneration;
    },
    sources: (caller: Caller) => execute(caller, op => actions.sources(op)),
    firstRunGuide: (caller: Caller, options?: SetupMigrationFirstRunGuideOptions) =>
      execute(caller, op => actions.guide(op, options)),
    dismiss(caller: Caller, request: SetupMigrationDismissRequest) {
      if (!request || (request.kind !== 'pending-offer' && request.kind !== 'checklist' &&
        !(request.kind === 'checklist-item' && typeof request.id === 'string' && request.id.length <= 600))) {
        throwIpcError('INVALID_PARAMS', 'Invalid setup dismissal');
      }
      return execute(caller, op => actions.dismiss(op, structuredClone(request)));
    },
    preview(caller: Caller, id: string) {
      return execute(caller, async op => {
        if (applying || typeof id !== 'string' || !id || id.length > 200 || id === device) stale();
        const signal = ports.pairing(id);
        if (!signal || signal.aborted) stale();
        const selection: Selection = { deviceId: id, signal };
        latest = op.selection = selection;
        const plan = await actions.preview({
          ...op,
          assertCurrent() {
            op.assertDelivery();
            const active = operation();
            if (active.previouslyCommitted()) active.assertDelivery();
            else active.assertCurrent();
          },
        }, id, { forceRefresh: true });
        op.assertCurrent();
        selection.planId = plan.planId;
        return structuredClone(plan);
      });
    },
    apply(caller: Caller, request: SetupMigrationApplyRequest) {
      return execute(caller, async op => {
        if (applying || !latest?.planId || latest.planId !== request?.planId) stale();
        op.selection = latest;
        op.assertCurrent();
        latest.planId = undefined;
        applying = true;
        const finished: SetupMigrationProgress[] = [];
        try {
          const result = await service.applyWindowRequest(request, senderId, async prompt => {
            op.assertCurrent();
            const approved = await ports.confirm(document, prompt);
            op.assertCurrent();
            return approved;
          }, progress => {
            if (progress.phase === 'running') {
              if (op.previouslyCommitted() && op.holdChanged()) return;
              op.assertCurrent();
              ports.progress(document, progress);
            } else {
              if (progress.phase === 'done') op.committed();
              finished.push(progress);
            }
          });
          for (const item of finished) {
            op.assertDelivery();
            ports.progress(document, item);
          }
          return result;
        } finally { applying = false; }
      });
    },
  };
}

export function createDeviceSetupMigration(ports: DeviceSetupPorts) {
  const sessions = new WeakMap<object, ReturnType<typeof createSession>>();
  function session(caller: Caller) {
    const { senderId, document } = caller;
    const next = ports.current(senderId);
    if (!next || !next.owner || !next.device || !next.authorization || next.boundaryPending || next.document !== document) stale();
    let selected = sessions.get(document);
    if (!selected?.matches(next, senderId)) {
      selected = createSession(ports, next, senderId);
      sessions.set(document, selected);
    }
    return selected;
  }
  return {
    async sources(caller: Caller) { return session(caller).sources(caller); },
    async firstRunGuide(caller: Caller, options?: SetupMigrationFirstRunGuideOptions) {
      return session(caller).firstRunGuide(caller, options);
    },
    async dismiss(caller: Caller, request: SetupMigrationDismissRequest) { return session(caller).dismiss(caller, request); },
    async preview(caller: Caller, deviceId: string) { return session(caller).preview(caller, deviceId); },
    async apply(caller: Caller, request: SetupMigrationApplyRequest) { return session(caller).apply(caller, request); },
  };
}
