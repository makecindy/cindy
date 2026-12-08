import {
  COMPANION_CLOUD_MERGE_LEDGER_CHANNEL, supportsCompanionCloudMergeLedger,
} from '@cindy/device-link';
import {
  flushCompanionMergeSource, mergeCompanionsInto, type CompanionMergeActor,
} from '../../../desktop/src/main/companion-cloud/merge.js';
import type { CompanionWriteFence } from '../../../desktop/src/main/companion-cloud/materialize.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type {
  createIsolatedCompanionMergeStore, MergeCoordinationIntent, MergeCoordinationProgress,
  MergeCoordinationRequest, MergeInstallation,
} from './companion-merge-local.js';

type Ledger = ReturnType<typeof createIsolatedCompanionMergeStore>;
type Copy = CompanionMergeActor & { installationId: string; disabled: boolean };
type MergeInputs = Omit<Parameters<typeof mergeCompanionsInto>[0], 'keep' | 'from' | 'fence' | 'beforeRetire' | 'retireSource'>;
type MergeAnswer = { ok: true; operationId: string; progress: MergeCoordinationProgress }
  | { ok: false; code: 'HOME_OUTDATED' | 'OFFLINE' | 'BUSY' | 'RESULT_UNKNOWN' | 'HOME_CONFLICT'; operationId?: string };
type ReadCopy = (actorId: string) => Promise<Copy | undefined>;
type FlushInputs = Parameters<typeof flushCompanionMergeSource>[0];

interface Execution {
  assertWritable(): void;
  assertCopyCurrent(copy: Copy): void;
  readCopy: ReadCopy;
  sourceSync(copy: Copy, fence: CompanionWriteFence): Pick<FlushInputs, 'flushLocal' | 'remote'>;
  mergeInputs(keep: Copy, sources: readonly Copy[], fence: CompanionWriteFence, admission: object): MergeInputs;
  patch(route: string, body: { disabled: true }, beforeDispatch: () => void): Promise<unknown>;
  confirmDisabled(copy: Copy, fence: CompanionWriteFence): Promise<void>;
}

const sameInstallation = (copy: Copy | undefined, expected: MergeInstallation): copy is Copy =>
  copy?.id === expected.actorId && copy.installationId === expected.installationId;
const recorded = (operationId: string, progress: MergeCoordinationProgress): MergeAnswer => ({ ok: true, operationId, progress });
const unknown = (operationId: string): MergeAnswer => ({ ok: false, code: 'RESULT_UNKNOWN', operationId });

export function createCompanionMergeCoordinator(ports: {
  ledger: Ledger;
  selfDeviceId: string;
  isHeld(): boolean;
  assertReadable(request: MergeCoordinationRequest): void;
  captureExecution(request: MergeCoordinationRequest): Execution;
  readCopy: ReadCopy;
}) {
  const { ledger } = ports;

  function readRecorded(operationId: string) {
    const saved = ledger.readCoordination(operationId);
    if (!saved || saved.role !== 'executor') return undefined;
    ports.assertReadable(saved.request);
    return saved;
  }

  return {
    retrySettlements: () => ledger.retrySettlements(),
    async read(operationId: string): Promise<MergeAnswer> {
      ledger.retrySettlements(operationId);
      const saved = readRecorded(operationId);
      if (!saved) return unknown(operationId);
      const observations = new Map<string, 'enabled' | 'disabled'>();
      for (const item of saved.progress.sources) {
        if (item.request !== 'RESULT_UNKNOWN') continue;
        const copy = await ports.readCopy(item.source.actorId).catch(() => undefined);
        if (sameInstallation(copy, item.source)) observations.set(copy.id, copy.disabled ? 'disabled' : 'enabled');
      }
      const latest = readRecorded(operationId);
      if (!latest) return unknown(operationId);
      for (const item of latest.progress.sources) {
        const observed = observations.get(item.source.actorId);
        if (observed && item.request === 'RESULT_UNKNOWN') item.observed = observed;
      }
      return recorded(operationId, latest.progress);
    },
    async start(incoming: MergeCoordinationRequest): Promise<MergeAnswer> {
      if (incoming.homeDeviceId !== ports.selfDeviceId) return { ok: false, code: 'HOME_CONFLICT' };
      ports.assertReadable(incoming);
      ledger.retrySettlements(incoming.operationId);
      const previous = ledger.findCoordination(incoming, 'executor');
      if (previous) return recorded(incoming.operationId, previous.progress);
      const admission = ledger.captureWriteAdmission();
      const execution = ports.captureExecution(incoming);
      let target: Copy | undefined;
      const assertCurrent = () => {
        ledger.assertWriteAdmission(admission);
        execution.assertWritable();
        if (target) execution.assertCopyCurrent(target);
      };
      const fence = { assertCurrent };
      assertCurrent();
      let claim;
      try { claim = ledger.registerCoordination(incoming, 'executor', admission); }
      catch (error) {
        if (error instanceof Error && error.message === 'MERGE_TARGET_BUSY') return { ok: false, code: 'BUSY' };
        throw error;
      }
      const { request, progress } = claim;
      const { operationId } = request;
      if (!claim.created) return recorded(operationId, progress);
      const save = () => ledger.saveCoordination(operationId, progress, admission);
      const authorizeReceipt = () => ports.assertReadable(request);
      let flushUncertain = false;
      let importing = false;
      let importComplete = false;

      async function activeCopy(expected: MergeInstallation, home?: string | null) {
        assertCurrent();
        const copy = await execution.readCopy(expected.actorId);
        assertCurrent();
        if (!sameInstallation(copy, expected) || copy.disabled || (home !== undefined && (copy.homeDeviceId ?? null) !== home)) {
          throw new Error('MERGE_COPY_CHANGED');
        }
        return copy;
      }

      async function flushAll(sources: readonly Copy[], phase: 'initial' | 'recheck') {
        for (let i = 0; i < sources.length; i++) {
          const source = await activeCopy(request.sources[i], sources[i].homeDeviceId ?? null);
          const checkSource = () => { assertCurrent(); execution.assertCopyCurrent(source); };
          const sync = execution.sourceSync(source, fence);
          const remote = sync.remote;
          const markSent = () => { checkSource(); flushUncertain = true; };
          const result = await flushCompanionMergeSource({
            homeDeviceId: source.homeDeviceId, selfDeviceId: ports.selfDeviceId, assertCurrent: checkSource,
            flushLocal: () => { markSent(); return sync.flushLocal(); },
            ...(remote ? { remote: {
              ...remote, flush: (deviceId: string) => { markSent(); return remote.flush(deviceId); },
            } } : {}),
          });
          if (result.ok || (result.code !== 'REMOTE_RESULT_UNKNOWN' && result.code !== 'OFFLINE')) flushUncertain = false;
          if (!result.ok) throw new Error(result.code);
          assertCurrent();
          const item = progress.sources[i];
          item.sync = { ...item.sync, [phase]: result.sync };
          save();
        }
      }

      try {
        const keep = await activeCopy(request.keep, request.homeDeviceId);
        target = keep;
        const sources: Copy[] = [];
        for (const source of request.sources) sources.push(await activeCopy(source));
        await flushAll(sources, 'initial');
        importing = true;
        await mergeCompanionsInto({
          ...execution.mergeInputs(keep, sources, fence, admission), keep, from: sources, fence,
          beforeRetire: async ({ messages, memories, skills, renamed }) => {
            assertCurrent();
            importComplete = true;
            progress.imported = { messages, memories, skills, renamed };
            save();
            await flushAll(sources, 'recheck');
          },
          retireSource: async source => {
            const current = progress.sources.find(item => item.source.actorId === source.id)!;
            const currentKeep = await activeCopy(request.keep, request.homeDeviceId);
            const sourceNow = await activeCopy(current.source, source.homeDeviceId ?? null);
            let dispatched = false;
            try {
              await execution.patch(`/actors/${encodeURIComponent(source.id)}`, { disabled: true }, () => {
                assertCurrent();
                execution.assertCopyCurrent(currentKeep);
                execution.assertCopyCurrent(sourceNow);
                if (dispatched) throw new Error('MERGE_ALREADY_DISPATCHED');
                current.request = 'RESULT_UNKNOWN';
                try { save(); } catch (error) { current.request = 'not-dispatched'; throw error; }
                dispatched = true;
              });
              if (!dispatched) throw new Error('MERGE_NOT_DISPATCHED');
            } catch (error) {
              const status = (error as { status?: number } | null)?.status;
              if (dispatched && (status === 400 || status === 401 || status === 403 || status === 404 || status === 409)) {
                if (await ledger.settleRetirement(operationId, current.source, 'rejected', authorizeReceipt)) current.request = 'rejected';
              }
              throw error;
            }
            if (!(await ledger.settleRetirement(operationId, current.source, 'accepted', authorizeReceipt))) {
              throw new Error('MERGE_SETTLEMENT_DEFERRED');
            }
            current.request = 'accepted';
            assertCurrent();
            const observed = await execution.readCopy(source.id).catch(() => undefined);
            assertCurrent();
            if (sameInstallation(observed, current.source)) {
              current.observed = observed.disabled ? 'disabled' : 'enabled';
              save();
              if (observed.disabled) await execution.confirmDisabled(observed, fence);
            }
          },
        });
        assertCurrent();
        progress.outcome = 'completed';
        save();
      } catch {
        const uncertain = flushUncertain || (importing && !importComplete)
          || progress.sources.some(item => item.request === 'RESULT_UNKNOWN');
        if (!uncertain) await ledger.stopCoordination(operationId, authorizeReceipt, ports.isHeld);
      }
      const saved = readRecorded(operationId);
      return saved ? recorded(operationId, saved.progress) : unknown(operationId);
    },
  };
}

type MergeCommand = { action: 'start'; request: MergeCoordinationRequest } | { action: 'read'; operationId: string };
type Coordinator = ReturnType<typeof createCompanionMergeCoordinator>;

export function registerCompanionMergeLedgerControl(registry: {
  handle(channel: string, handler: (event: unknown, command: unknown) => unknown): void;
}, authorizedCoordinator: (event: unknown) => Coordinator) {
  registry.handle(COMPANION_CLOUD_MERGE_LEDGER_CHANNEL, (event, raw) => {
    const coordinator = authorizedCoordinator(event);
    const command = raw as Partial<MergeCommand> | undefined;
    if (command?.action === 'read' && typeof command.operationId === 'string') return coordinator.read(command.operationId);
    if (command?.action === 'start' && typeof command.request?.operationId === 'string'
      && typeof command.request.intentId === 'string' && typeof command.request.homeDeviceId === 'string'
      && command.request.keep && Array.isArray(command.request.sources)) return coordinator.start(command.request);
    throwIpcError('INVALID_PARAMS', 'Invalid companion merge command');
  });
}

export function createCompanionMergePeer(ports: {
  ledger: Ledger;
  captureAccess(selection: MergeCoordinationIntent): { read(): void; write(): void };
  caps(peer: string, check: () => void): Promise<{ online: true; value: unknown } | { online: false }>;
  invoke(peer: string, channel: typeof COMPANION_CLOUD_MERGE_LEDGER_CHANNEL, command: MergeCommand, check: () => void): Promise<MergeAnswer>;
}) {
  const { ledger } = ports;
  async function read(request: MergeCoordinationRequest): Promise<MergeAnswer> {
    const access = ports.captureAccess(request);
    access.read();
    ledger.retrySettlements(request.operationId);
    if (ledger.readCoordination(request.operationId)?.progress.refusal === 'BUSY') return { ok: false, code: 'BUSY' };
    let reply: MergeAnswer;
    try {
      const caps = await ports.caps(request.homeDeviceId, access.read);
      reply = caps.online && supportsCompanionCloudMergeLedger(caps.value)
        ? await ports.invoke(request.homeDeviceId, COMPANION_CLOUD_MERGE_LEDGER_CHANNEL, { action: 'read', operationId: request.operationId }, access.read)
        : unknown(request.operationId);
    } catch { reply = unknown(request.operationId); }
    access.read();
    ledger.readCoordination(request.operationId);
    return reply;
  }

  return {
    retrySettlements: () => ledger.retrySettlements(),
    async start(intent: MergeCoordinationIntent): Promise<MergeAnswer> {
      const found = ledger.findCoordination(intent, 'caller');
      if (found) return read(found.request);
      const access = ports.captureAccess(intent);
      const admission = ledger.captureWriteAdmission();
      const check = () => { ledger.assertWriteAdmission(admission); access.write(); };
      check();
      const caps = await ports.caps(intent.homeDeviceId, access.read).catch(() => undefined);
      check();
      if (caps?.online === false) return { ok: false, code: 'OFFLINE' };
      if (!caps?.online || !supportsCompanionCloudMergeLedger(caps.value)) return { ok: false, code: 'HOME_OUTDATED' };
      const staged = ledger.registerCoordination(intent, 'caller', admission);
      if (!staged.created) return read(staged.request);
      const { request } = staged;
      let reply: MergeAnswer;
      try {
        reply = await ports.invoke(request.homeDeviceId, COMPANION_CLOUD_MERGE_LEDGER_CHANNEL, { action: 'start', request }, check);
      } catch { reply = unknown(request.operationId); }
      access.read();
      ledger.readCoordination(request.operationId);
      if (!reply.ok && reply.code === 'BUSY' && (reply.operationId === undefined || reply.operationId === request.operationId)) {
        await ledger.rememberBusy(request.operationId, access.read);
        access.read();
        ledger.readCoordination(request.operationId);
      }
      return reply;
    },
    read(operationId: string): Promise<MergeAnswer> {
      const saved = ledger.readCoordination(operationId);
      return saved?.role === 'caller' ? read(saved.request) : Promise.resolve(unknown(operationId));
    },
  };
}
