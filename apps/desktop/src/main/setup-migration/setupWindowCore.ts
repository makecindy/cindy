import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { IpcMainInvokeEvent } from 'electron';
import { parseSetupSnapshot } from '@cindy/device-link';
import { createIpcError } from '../../shared/ipc-errors.js';
import { ownerScopedPath } from '../dataOwnerPath.js';
import { captureProfileDirectory } from '../product-token-usage/revocationCore.js';
import type {
  SetupMigrationApplyRequest, SetupMigrationApplyResponse, SetupMigrationPlan, SetupMigrationProgress,
} from '../../shared/setupMigration.js';
import { errorCode } from './apply.js';
import type { createSetupApplyFence } from './setupApplyWriterCore.js';
import type { SetupCheck } from './setupExecutionCore.js';
import type { SetupMigrationService } from './service.js';
import type { TargetSkillFact } from './setupLocalSkillPortsCore.js';
import type { GhostInstallConsentPrompt } from '../cindy-brain/ghostInstallConsent.js';
import type { SetupActionScope } from './setupMigrationActionsCore.js';
import { createSetupWindowHandoff, SETUP_HOST_EXECUTION_CHANNEL } from './setupWindowHandoffCore.js';

type Window = {
  capture(sender: IpcMainInvokeEvent['sender']): SetupActionScope;
  owner(): string | null;
  service: Pick<SetupMigrationService, 'buildPreview' | 'looksNew' | 'legacyMigrated' | 'reserveHostPlan' | 'refreshChecklist'>;
  canScanHostSkills?: boolean;
  fence?: Pick<ReturnType<typeof createSetupApplyFence>, 'seal' | 'withdraw' | 'settled'>;
  executionRoot?(): string;
  executionOwner?(): string | null;
  profile?(): string;
};
type Request = Record<string, unknown>;
type Document = { id: string; signal: AbortSignal };
export interface SetupHostApplyPort {
  instance: string;
  document(sender: IpcMainInvokeEvent['sender']): Document | null;
  call(document: Document, body: Request): Promise<unknown>;
}
const requests = new Map<string, (op: Request, signal: AbortSignal) => Promise<unknown>>();
const activeCancels = new Map<string, AbortController>();
let windowServices: Window | undefined;
let hostApply: SetupHostApplyPort | undefined;

function cancelKey(senderId: number, planId: string): string {
  return `${senderId}:${planId}`;
}

function registerSetupApplyCancel(planId: string, senderId: number, controller: AbortController): () => void {
  const key = cancelKey(senderId, planId);
  activeCancels.set(key, controller);
  return () => {
    if (activeCancels.get(key) === controller) activeCancels.delete(key);
  };
}

export function cancelSetupApply(planId: string, senderId: number): boolean {
  const controller = activeCancels.get(cancelKey(senderId, planId));
  if (!controller) return false;
  if (!controller.signal.aborted) controller.abort();
  return true;
}

export function installSetupWindow(input: Window) {
  windowServices = input;
}

export function installSetupHostApply(port: SetupHostApplyPort | undefined) {
  hostApply = port;
}

export type SetupApplyContinuation = { request: SetupMigrationApplyRequest; token: object };
type Routed = {
  response: SetupMigrationApplyResponse;
  rest?: SetupMigrationApplyRequest;
  token?: object;
  settled?(): Promise<SetupMigrationApplyResponse>;
};

function readApplyPlanId(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const planId = (raw as { planId?: unknown }).planId;
  return typeof planId === 'string' && planId.length > 0 && planId.length <= 64 ? planId : null;
}

export function dispatchSetupApply(event: IpcMainInvokeEvent, raw: unknown, emit: (progress: SetupMigrationProgress) => void,
  local: (continuation?: SetupApplyContinuation, signal?: AbortSignal) => Promise<SetupMigrationApplyResponse>,
  consent?: GhostInstallConsentPrompt): Promise<SetupMigrationApplyResponse> {
  const runLocal = (continuation?: SetupApplyContinuation) => {
    const planId = continuation?.request.planId ?? readApplyPlanId(raw);
    if (!planId) return local(continuation);
    const controller = new AbortController();
    const release = registerSetupApplyCancel(planId, event.sender.id, controller);
    return local(continuation, controller.signal).finally(release);
  };
  const hosted = routeSetupApply(event, raw, emit, consent);
  return hosted ? hosted.then(routed => routed ? continueSetupApply(routed, runLocal) : runLocal()) : runLocal();
}

async function continueSetupApply(routed: Routed,
  local: (continuation: SetupApplyContinuation) => Promise<SetupMigrationApplyResponse>): Promise<SetupMigrationApplyResponse> {
  const { response, rest, token } = routed;
  if (!rest) return response;
  let tail: SetupMigrationApplyResponse;
  try {
    if (!token) throw createIpcError('SETUP_PLAN_EXPIRED', 'Migration plan expired');
    tail = await local({ request: rest, token });
  } catch (error) {
    const code = errorCode(error);
    const settled = await routed.settled!();
    const keys = rest.keys;
    return { ...settled, results: [...settled.results, ...keys.map(key => ({ key, outcome: 'failed' as const, code }))],
      handledKeys: [...settled.handledKeys, ...keys] };
  }
  return { results: [...response.results, ...tail.results], checklist: tail.checklist,
    handledKeys: [...response.handledKeys, ...tail.handledKeys] };
}

function routeSetupApply(event: IpcMainInvokeEvent, raw: unknown,
  emit: (progress: SetupMigrationProgress) => void, consent?: GhostInstallConsentPrompt): Promise<Routed | null> | null {
  const native = windowServices;
  const port = hostApply;
  const owner = native?.owner();
  const dataOwner = native?.executionOwner?.();
  if (!native?.fence || !native.executionRoot || !native.profile || !port || !owner || !dataOwner) return null;
  const { sender, senderFrame: frame } = event;
  const document = port.document(sender);
  if (!document || document.signal.aborted) return null;
  const reserved = native.service.reserveHostPlan(raw, sender.id);
  if (!reserved) return null;
  const fence = native.fence;
  const verify = () => {
    if (windowServices !== native || hostApply !== port || owner !== native.owner() ||
        dataOwner !== native.executionOwner?.() || document.signal.aborted ||
        sender.isDestroyed() || !frame || frame.parent || frame.detached || frame.isDestroyed() || sender.mainFrame !== frame) expired();
    reserved.check();
  };
  return (async () => {
    const ticket = randomUUID();
    const { request } = reserved;
    let open = true;
    const inflight = new Set<Promise<unknown>>();
    const cancelController = new AbortController();
    const closeController = new AbortController();
    const releaseCancel = registerSetupApplyCancel(request.planId, sender.id, cancelController);
    const root = native.executionRoot!();
    const handoff = createSetupWindowHandoff({
      fence, request, deferToDesktop: keys => reserved.deferToDesktop(keys),
      binding: { owner: dataOwner, profile: root, instance: port.instance, document: document.id },
      current: () => { if (!open) expired(); verify(); },
      sameRoot(hostRoot, hostProfile) {
        const profile = native.profile!();
        if (hostRoot !== root || native.executionRoot!() !== root || ownerScopedPath(profile, dataOwner) !== root ||
            hostProfile !== captureProfileDirectory(profile).identity) {
          throw createIpcError('PRECONDITION_FAILED', 'Host uses another profile directory');
        }
      },
      progress: item => emit({ ...item, planId: request.planId }),
      cancelSignal: cancelController.signal,
      ...(consent ? { consent } : {}),
    });
    const close = async () => {
      open = false;
      closeController.abort();
      releaseCancel();
      requests.delete(ticket);
      await Promise.allSettled([...inflight]);
    };
    requests.set(ticket, (op, signal) => {
      signal.throwIfAborted();
      if (!open || op.document !== document.id || op.channel !== SETUP_HOST_EXECUTION_CHANNEL ||
          op.deviceId !== request.deviceId) expired();
      const answer = handoff.answer(op, AbortSignal.any([signal, closeController.signal]));
      inflight.add(answer);
      void answer.finally(() => inflight.delete(answer)).catch(() => {});
      return answer;
    });
    try {
      verify();
      const reply = await port.call(document, { ticket, planId: request.planId, deviceId: request.deviceId });
      await close();
      const receipt = reply as SetupMigrationApplyResponse;
      if (!handoff.offer || !handoff.results || !isDeepStrictEqual(receipt?.results, handoff.results)) {
        throw createIpcError('RESULT_UNKNOWN', 'Migration result could not be confirmed');
      }
      fence.settled(handoff.offer);
      const response = handoff.skipped.length ? {
        ...receipt, results: [...receipt.results, ...handoff.skipped.map(key => ({ key, outcome: 'skipped' as const }))],
      } : receipt;
      const settled = async () => {
        if (!Array.isArray(response.checklist)) return response;
        const checklist = await native.service.refreshChecklist(response.checklist).catch(() => response.checklist);
        return owner === native.owner() ? { ...response, checklist } : response;
      };
      const token = reserved.settle(true, true);
      if (reserved.rest) return { response, settled, rest: reserved.rest, token };
      return { response: await settled() };
    } catch (error) {
      await close();
      const offer = handoff.offer;
      if (!offer) {
        reserved.settle(false);
        return null;
      }
      reserved.settle(true);
      await fence.withdraw(offer, () => {}).catch(() => {});
      fence.settled(offer);
      throw error;
    }
  })();
}

function expired(): never {
  throw createIpcError('SETUP_PLAN_EXPIRED', 'Original migration window required');
}

export function answerSetupWindow(op: Request, signal: AbortSignal) {
  signal.throwIfAborted();
  if (typeof op.ticket !== 'string') expired();
  return (requests.get(op.ticket) ?? expired())(op, signal);
}

function readTargetSkills(skills: readonly { name: string }[], op: Request, canScanHostSkills: boolean) {
  const hasV2 = Object.hasOwn(op, 'targetSkillsV2');
  if (canScanHostSkills && skills.length > 0 && !hasV2 && !Object.hasOwn(op, 'targetSkillsV1')) return undefined;
  const states = hasV2 ? op.targetSkillsV2 : op.targetSkillsV1;
  const result = new Map<string, TargetSkillFact>();
  if (!Array.isArray(states) || states.length !== skills.length) return null;
  for (const [index, skill] of skills.entries()) {
    const state = states[index];
    if (state === null) continue;
    if (hasV2 && state === 'conflict') {
      result.set(skill.name, { conflict: true });
      continue;
    }
    if (typeof state !== 'boolean') return null;
    result.set(skill.name, { enabled: state });
  }
  return result;
}

export async function invokeSetupWindow(event: IpcMainInvokeEvent, document: { id: string; signal: AbortSignal },
  channel: string, args: readonly unknown[], call: (intent: unknown) => Promise<unknown>) {
  const native = windowServices ?? expired();
  const owner = native.owner() ?? expired();
  const { sender, senderFrame: frame } = event;
  const caller = native.capture(sender);
  const verify = () => {
    if (windowServices !== native || owner !== native.owner() || document.signal.aborted || sender.isDestroyed() ||
        !frame || frame.parent || frame.detached || frame.isDestroyed() || sender.mainFrame !== frame) expired();
  };
  const scope = { ...caller, assertCurrent() { verify(); caller.assertCurrent(); },
    assertDelivery() { verify(); caller.assertCurrent(); } };
  scope.assertCurrent();
  const guide = channel === 'setup-migration:first-run-guide';
  const deviceId = args[0];
  if (guide ? args.length > 1 : channel !== 'setup-migration:preview' || args.length > 2 ||
      typeof deviceId !== 'string' || !deviceId.trim() || deviceId.length > 200)
    throw createIpcError('INVALID_PARAMS', 'Invalid migration request');
  const options = args[guide ? 0 : 1] as Request | undefined;
  const ticket = randomUUID();
  let opened = false;
  let used = false;
  const proof = randomUUID();
  let delivered = false;
  let plan: SetupMigrationPlan | undefined;
  const authorize = async (planId: string): Promise<SetupCheck> => {
    scope.assertCurrent();
    if (!delivered || !plan || plan.planId !== planId) expired();
    delivered = false;
    const receipt = await call({ consume: planId, deviceId });
    scope.assertCurrent();
    if ((receipt as Request)?.planId !== planId) expired();
    return async (finish, phase) => {
      scope.assertCurrent();
      const challenge = randomUUID();
      let verified = false;
      let committed = false;
      requests.set(challenge, async (op, signal) => {
        signal.throwIfAborted();
        scope.assertCurrent();
        if (op.document !== document.id || op.channel !== channel || op.deviceId !== deviceId) expired();
        if (op.action === 'open' && !verified) {
          verified = true;
          return { verifyPlan: planId, proof, finish: phase === 'item' ? 'item' : !!finish };
        }
        if (!verified || !finish || committed || op.action !== 'settle' || op.proof !== proof ||
            op.planId !== planId) expired();
        finish();
        committed = true;
        return { planId };
      });
      try {
        const answer = await call({ ticket: challenge, deviceId });
        scope.assertCurrent();
        if (!verified || committed !== !!finish || (answer as Request)?.planId !== planId) expired();
      } finally {
        requests.delete(challenge);
      }
    };
  };
  requests.set(ticket, async (op, signal) => {
    scope.assertCurrent();
    if (op.document !== document.id || op.channel !== channel || op.deviceId !== (guide ? undefined : deviceId)) expired();
    if (op.action === 'open' && !opened) {
      opened = true;
      return guide
        ? { legacyMigrated: native.service.legacyMigrated() }
        : { legacyMigrated: false, targetSkillsVersion: 1, targetSkillsMaxVersion: 2 };
    }
    if (!opened || used) expired();
    used = true;
    if (guide && op.action === 'inspect') {
      const looksNew = await native.service.looksNew();
      signal.throwIfAborted();
      scope.assertCurrent();
      return { looksNew };
    }
    if (guide || op.action !== 'plan' || typeof deviceId !== 'string' || typeof op.name !== 'string') expired();
    const snapshot = parseSetupSnapshot(op.snapshot);
    const targetSkills = readTargetSkills(snapshot.skills, op, native.canScanHostSkills === true);
    plan = await native.service.buildPreview({ deviceId, name: op.name }, snapshot,
      owner, sender.id, scope, authorize, targetSkills);
    signal.throwIfAborted();
    scope.assertCurrent();
    return { planId: plan.planId, proof };
  });
  try {
    const reply = await call(guide
      ? { ticket, recheck: options?.recheck === true, pendingOnly: options?.pendingOnly === true }
      : { ticket, deviceId });
    if (!opened) expired();
    if (guide) {
      scope.assertDelivery();
      return reply;
    }
    scope.assertCurrent();
    if (!plan || (reply as Request)?.planId !== plan.planId) expired();
    delivered = true;
    return plan;
  } finally {
    requests.delete(ticket);
  }
}
