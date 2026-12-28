import type { MakerDeps } from '@cindy/maker-core';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isProviderShareAgentDeviceId } from '../../../desktop/src/shared/providerShare.js';
import { createShareTaskLease, type ShareTaskRoute, type ShareTaskTurnScope } from '../agent/shareTaskLeaseCore.js';
import { createHostShareGuestExecution, type HostShareGuestExecutionDeps } from './provider-share-guest-execution.js';
import type { HostSharedModelSource } from './shared-model-source.js';

export interface HostSharedModelScope {
  readonly source: Pick<HostSharedModelSource, 'session' | 'deviceLink' | 'location' | 'recheckAccess' | 'onChanged'>;
  realm(): 'cn' | 'global' | null;
  writable(): boolean;
  held(): boolean;
  holdGeneration(): number;
  credentialConsentSkipped?: (shareId: string) => boolean;
  canInheritProjectMemory?: (sessionId: string) => Promise<boolean>;
}

export type HostSharedModelTaskDeps = Pick<HostShareGuestExecutionDeps,
  | 'deviceStarter' | 'readProviderGroupBinding' | 'rgPath' | 'codexPath' | 'mcpProviders' | 'prepareMcpBridge'
  | 'makerMemory' | 'canInheritProjectMemory' | 'skipCredentialConsent'
  | 'managedSkills' | 'disabledSkillPaths' | 'ghostRoster' | 'webFetch'>;

export const SHARED_MODEL_TASK_NOTES = {
  returning: '分享名额只有在账号仍有效、设备链路仍在线时才还得回去，所以先后顺序收在 withPlacesReturned：账号交接（handoff）和取走设备链路（close）都作为 next 传进来，等归还结束才执行。没有占用名额时不等待，next 立即执行。',
  bounded: '归还最多等 returnLimitMs，失败或超时只记日志，不向外抛，不能拖住退出；没还成的名额由分享方到期回收。',
  taking: '对方已经给了名额、本机还没记下时退出，直接 dispose 会丢掉这份回执。先让在途的领取自己收尾：它一拿到回执就发现已经关闭，随即归还并失败；等它结束再 dispose。',
  reopening: 'returnPlaces 之后账号交接可能作罢，下一次使用分享会重新打开，所以它不是终态；dispose 才是。归还期间不再占新名额。',
} as const;

const RETURN_LIMIT_MS = 3_000;
const log = createLogger('shared-model-tasks');

function refuseClosing(): never {
  throwIpcError('PRECONDITION_FAILED', 'The account is being closed on this Host');
}

export function createHostSharedModelTasks(scope: HostSharedModelScope, deps: HostSharedModelTaskDeps, returnLimitMs = RETURN_LIMIT_MS) {
  const { source } = scope;
  const skipCredentialConsent = deps.skipCredentialConsent ?? scope.credentialConsentSkipped;
  const canInheritProjectMemory = deps.canInheritProjectMemory ?? scope.canInheritProjectMemory;
  function openGuest() {
    const guest = createHostShareGuestExecution({
      ...deps,
      ...(skipCredentialConsent ? { skipCredentialConsent } : {}),
      ...(canInheritProjectMemory ? { canInheritProjectMemory } : {}),
      writable: scope.writable, held: scope.held, holdGeneration: scope.holdGeneration, realm: scope.realm,
      session: () => source.session,
      deviceLink: source.deviceLink,
      changes: [source.onChanged],
    });
    const taking = new Set<Promise<unknown>>();
    const place = {
      guest, taking,
      lease: createShareTaskLease({
        prepareAccess: source.location.prepareAccess,
        handoff: {
          admit: guest.handoff.admit,
          leave: guest.handoff.leave,
          handoff(sessionId, admission, check, signal) {
            const run = guest.handoff.handoff(sessionId, admission, () => {
              if (opened !== place) refuseClosing();
              check();
            }, signal);
            taking.add(run);
            void run.catch(() => undefined).finally(() => taking.delete(run));
            return run;
          },
        },
      }),
    };
    return place;
  }
  let opened: ReturnType<typeof openGuest> | null = null;
  let returning: Promise<void> | null = null;
  let closed = false;
  function current() {
    if (closed || returning) refuseClosing();
    return opened ??= openGuest();
  }
  function returnPlaces(): Promise<void> | null {
    if (returning || !opened) return returning;
    const { guest, taking } = opened;
    opened = null;
    const limit = Promise.withResolvers<void>();
    const timer = setTimeout(() => {
      log.warn('returning shared places took too long; the owner will expire them');
      limit.resolve();
    }, returnLimitMs);
    const returned = Promise.allSettled(taking).then(guest.dispose).catch(error => {
      log.warn('returning shared places failed; the owner will expire them', { error: String(error) });
    });
    returning = Promise.race([returned, limit.promise]).finally(() => {
      clearTimeout(timer);
      returning = null;
    });
    return returning;
  }
  async function explained<T>(agentDeviceId: string, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
    try { return await run(); } catch (error) {
      if (isProviderShareAgentDeviceId(agentDeviceId) && !signal?.aborted) await source.recheckAccess(agentDeviceId);
      throw error;
    }
  }
  const startDeviceAgentSession: NonNullable<MakerDeps['startDeviceAgentSession']> = input => explained(input.deviceId, input.options.startupSignal, async () => {
    const { sessionId, providerId, model, startupSignal: signal } = input.options;
    if (!isProviderShareAgentDeviceId(input.deviceId)) return deps.deviceStarter(input);
    const { guest, lease } = current();
    const open = () => guest.starter.startDeviceAgentSession(input);
    if (!sessionId) return open();
    return lease.start({ sessionId, agentDeviceId: input.deviceId, providerId, agentKind: input.agentKind, model }, { signal, check() {} }, open);
  });
  return {
    startDeviceAgentSession,
    renew: (route: ShareTaskRoute, turn: ShareTaskTurnScope) =>
      explained(route.agentDeviceId, turn.signal, async () => current().lease.acquire(route, turn)),
    release: (sessionId: string) => { opened?.lease.release(sessionId); },
    returnPlaces,
    async dispose() {
      closed = true;
      await returnPlaces();
    },
  };
}

export type HostSharedModelTasks = ReturnType<typeof createHostSharedModelTasks>;

export async function withPlacesReturned<T>(
  tasks: HostSharedModelTasks | null | undefined, step: 'handoff' | 'close', next: () => T | Promise<T>,
): Promise<T> {
  const returning = step === 'close' ? tasks?.dispose() : tasks?.returnPlaces();
  if (returning) await returning;
  return next();
}
