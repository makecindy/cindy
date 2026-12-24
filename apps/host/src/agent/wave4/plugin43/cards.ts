import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isGhostCardPendingLocking, GHOST_CARD_ACTION_ACK_TYPE } from '@cindy/maker-shared/ghost-card-action';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../../desktop/src/main/appSessionState.js';
import { GhostCardActionDispatcher, type CardActionDispatchDeps } from '../../../../../desktop/src/main/cindy-brain/cardActionDispatch.js';
import { CardActionPendingTracker, type CardActionPendingTrackerDeps } from '../../../../../desktop/src/main/cindy-brain/cardActionPending.js';
import type { GhostCardService } from '../../../../../desktop/src/main/cindy-brain/cardService.js';
import { getGhostCard } from '../../../../../desktop/src/main/cindy-brain/cardStoreDb.js';
import { prepareMailAttachmentSelection, prepareMailAttachmentUpload, type MailAttachmentUpload } from '../../../../../desktop/src/main/cindy-brain/mailAttachmentUpload.js';
import { currentPendingSnapshot, localCardActionReply } from '../../../../../desktop/src/main/cindy-brain/pluginInteractionCommandsCore.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import type { PluginInvocations } from '../../../../../desktop/src/main/plugin-usage/invocations.js';
import { getUserDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import type { InstalledGhost, GhostPipeEventPush } from '../../../../../desktop/src/shared/ghost.js';
import { installedGhostMutationTargetToken, installedGhostStoragePart } from '../../../../../desktop/src/shared/pluginIdentity.js';
import { getHostDocumentLifetime } from '../../../ipc/document-lifetime.js';
import type { SessionRequestPorts, SessionRequestScope } from '../helpAskRuntime.js';
import {
  MailAttachmentConfirmations,
  type MailAttachmentConfirmation,
  type MailAttachmentConfirmationMeta,
} from './mailAttachmentConfirmation.js';

type Check = () => void;
type Registration = SessionRequestScope['registration'];
type Selection = { registration: Registration; check: Check } & ({ path: string } | { upload: MailAttachmentUpload });
type Clock = Pick<CardActionPendingTrackerDeps, 'now' | 'setTimer' | 'clearTimer'>;
export interface CardMailPickTarget {
  readonly callId: string;
  readonly actionId: string;
  readonly ghostId: string;
  readonly approvalToken: string;
}

export interface PluginCardPorts extends SessionRequestPorts {
  cards: GhostCardService;
  current(): boolean;
  getGhostReadOnly(id: string): InstalledGhost | null;
  generation(id: string): object | null;
  wake(ghost: InstalledGhost, check: Check): Promise<void>;
  issueUserActionToken: NonNullable<CardActionDispatchDeps['issueUserActionToken']>;
  send(id: string, generation: object, payload: GhostPipeEventPush): boolean;
  activity(key: string, session: string, id: string): () => void;
  usage: Pick<PluginInvocations, 'recordAccepted'>;
  publish: CardActionPendingTrackerDeps['onChange'];
  available: NonNullable<CardActionDispatchDeps['isModelRouteAvailable']>;
  pick(
    registration: Registration,
    inline: boolean,
    session: string,
    signal: AbortSignal,
    target?: CardMailPickTarget,
  ): Promise<Selection | null>;
  stage: NonNullable<Parameters<typeof prepareMailAttachmentSelection>[3]>;
  materialize: NonNullable<Parameters<typeof prepareMailAttachmentUpload>[2]>;
  clock?: Clock;
}
type Flight = {
  id: string; generation: object; click: string; spawn: string; session: string | null;
  verify: Check; write: Check; resolve(value: boolean): void; accepted: boolean; stop?: Check;
  attachment?: MailAttachmentConfirmation;
};

function requireCard(value: unknown): asserts value {
  if (!value) throwIpcError('PRECONDITION_FAILED', 'Plugin card expired');
}

function valid(check: Check) {
  try { check(); return true; } catch { return false; }
}

export function createPluginCards(ports: PluginCardPorts) {
  const owner = getActiveDataOwnerPushStamp(), scope = activeOwnerScopeKey();
  const db = getCurrentDbClientSnapshot(), lease = ports.admission();
  requireCard(db && db.userId === owner.dataOwnerId && lease && scope);
  const { client } = db, admit = () => lease.assertCurrent();
  const { cards, usage } = ports;
  let closed = false;
  const current = () => {
    requireCard(!closed && ports.current() && !isAppSessionBoundaryPending() && ports.cards === cards &&
      ports.usage === usage && getCurrentDbClientSnapshot() === db && activeOwnerScopeKey() === scope &&
      matchesHostIpcOwnerStamp(getActiveDataOwnerPushStamp(), owner) && lease === ports.admission() &&
      realpathSync.native(getUserDataDir()) === lease.profile);
    if (lease.assertDeliveryCurrent) lease.assertDeliveryCurrent();
    else lease.assertCurrent();
  };
  current();
  const flights = new Map<string, Flight>();
  const attachmentConfirmations = new WeakMap<object, MailAttachmentConfirmations>();
  const notices = new Map<string, Pick<Flight, 'id' | 'generation' | 'click' | 'spawn' | 'verify'>>();
  function finish(call: string, flight: Flight) {
    flights.delete(call);
    if (!flight.accepted) flight.attachment?.unconfirmed();
    flight.resolve(false);
    if (flight.stop) valid(flight.stop);
  }
  const tracker = new CardActionPendingTracker({
    ...ports.clock ?? {
      now: Date.now, setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
    newClickId: () => randomUUID().replaceAll('-', ''),
    onChange(change) {
      const { callId, pending } = change;
      const flight = flights.get(callId);
      notices.delete(callId);
      if (flight && (pending?.clickId !== flight.click || !isGhostCardPendingLocking(pending))) {
        finish(callId, flight);
        if (pending?.clickId === flight.click) {
          const { id, generation, click, spawn, verify } = flight;
          notices.set(callId, { id, generation, click, spawn, verify });
        }
      }
      if (valid(current)) valid(() => ports.publish(change));
    },
  });

  function capture(ctx: HostIpcHandlerContext, document: SessionRequestScope) {
    const { registration } = document;
    const signal = AbortSignal.any([getHostDocumentLifetime(ctx), ctx.signal, document.signal, registration.signal]);
    const generation = ports.holdGeneration();
    let target: Check | undefined;
    const deliver = () => {
      current();
      signal.throwIfAborted();
      requireCard(!getDeviceLinkInvokeContext() && ctx.caller === 'local' && ctx.assertCallerAuthorized &&
        ctx.callerDocument && ctx.callerDocument === registration.document && registration === document.registration &&
        registration.connection && matchesHostIpcOwnerStamp(owner, ctx.owner) && matchesHostIpcOwnerStamp(owner, registration.owner));
      ctx.assertCallerAuthorized();
      document.assertCurrent();
      target?.();
    };
    const write = () => {
      deliver();
      document.assertBeforeCommit();
      admit();
      requireCard(ports.holdGeneration() === generation);
    };
    deliver();
    requireCard(ctx.registerReplyCheck);
    ctx.registerReplyCheck(() => valid(deliver));
    return { deliver, write, signal, bind(check: Check) { target = check; } };
  }

  function matches(f: Pick<Flight, 'id' | 'generation' | 'verify'>, id: string, generation: object) {
    return f.id === id && f.generation === generation && ports.generation(id) === generation && valid(f.verify);
  }
  function acknowledge(id: string, generation: object, payload: unknown) {
    if (!payload || typeof payload !== 'object') return false;
    const { type, clickId, callId, status } = payload as Record<string, unknown>;
    if (type !== GHOST_CARD_ACTION_ACK_TYPE || (status !== 'accepted' && status !== 'done' && status !== 'rejected')) return false;
    for (const [call, f] of flights) {
      if (f.click !== clickId) continue;
      if ((callId !== undefined && callId !== call) || !matches(f, id, generation) || tracker.view(call)?.clickId !== clickId) return false;
      if (!f.accepted && status !== 'rejected') {
        if (!valid(f.write)) return false;
        f.accepted = true;
        f.attachment?.discard();
        f.resolve(true);
        valid(() => usage.recordAccepted(id, 'card-action', { origin: 'user', id: f.click, sessionId: f.session ?? undefined }));
      }
      if (status === 'rejected') {
        f.attachment?.discard();
        f.attachment = undefined;
      }
      return tracker.acknowledge(id, payload);
    }
    if (status === 'rejected' && typeof clickId === 'string' && ports.generation(id) === generation && valid(current)) {
      attachmentConfirmations.get(generation)?.rejectClick(
        clickId,
        typeof callId === 'string' ? callId : undefined,
        meta => !meta || (meta.ghostId === id && meta.verify()),
      );
    }
    return false;
  }

  function updated(id: string, generation: object, call: string, html: string, state: 'working' | 'done' | null = null) {
    const affected = [...flights, ...notices].filter(([key, f]) => key === call || f.spawn === call);
    if (!affected.length) {
      if (ports.generation(id) === generation && valid(current)) {
        tracker.commitCardUpdate(tracker.captureCardUpdate(id, call, html, generation, state));
      }
      return;
    }
    if (affected.some(([key]) => flights.get(key)?.attachment) || !affected.every(([, f]) => matches(f, id, generation))) return;
    for (const [key] of affected) {
      const flight = flights.get(key);
      if (!flight || key === call || flight.spawn !== call) continue;
      const pending = tracker.view(key);
      if (pending?.clickId === flight.click && !pending.label && valid(flight.write)) flight.resolve(true);
    }
    const captured = tracker.captureCardUpdate(id, call, html, generation, state);
    tracker.commitCardUpdate(captured);
  }

  function captureMailUpdate(id: string, generation: object, call: string) {
    const flight = flights.get(call);
    const confirmations = attachmentConfirmations.get(generation);
    const allowMeta = (sessionId: string | null) => (meta: MailAttachmentConfirmationMeta | undefined) =>
      !meta || (meta.ghostId === id && meta.sessionId === sessionId && meta.verify());
    const observeRow = (row: { ghostId: string; sessionId: string | null; html: string }, clearExcludedOnTerminal: boolean) => {
      if (row.ghostId !== id || ports.generation(id) !== generation || !valid(current)) return;
      const active = flights.get(call)?.attachment;
      confirmations?.observeIdle(
        call,
        row.html,
        allowMeta(row.sessionId),
        active ? { key: active.key, group: active.group, clearExcludedOnTerminal } : undefined,
      );
    };
    if (flight?.attachment) {
      if (!matches(flight, id, generation)) return;
      const { attachment } = flight;
      return async () => {
        if (flights.get(call) === flight) {
          if (!matches(flight, id, generation)) return;
          const row = await getGhostCard(call, client.drizzle);
          if (!row || row.ghostId !== id || row.sessionId !== flight.session) return;
          if (flights.get(call) === flight && matches(flight, id, generation)) {
            const confirmed = attachment.observe(row.html);
            confirmations?.observeIdle(call, row.html, allowMeta(row.sessionId), {
              key: attachment.key,
              group: attachment.group,
              clearExcludedOnTerminal: false,
            });
            if (!confirmed) return;
            flight.resolve(valid(flight.write));
            tracker.cancel(call, flight.click);
            return;
          }
          observeRow(row, true);
          return;
        }
        if (ports.generation(id) !== generation || !valid(current) || !confirmations?.hasUnresolved(call, id)) return;
        const row = await getGhostCard(call, client.drizzle);
        if (row) observeRow(row, true);
      };
    }
    if (!confirmations?.hasUnresolved(call, id) || ports.generation(id) !== generation || !valid(current)) return;
    return async () => {
      if (ports.generation(id) !== generation || !valid(current) || !confirmations.hasUnresolved(call, id)) return;
      const row = await getGhostCard(call, client.drizzle);
      if (row) observeRow(row, true);
    };
  }

  function retire(id: string, generation: object) {
    for (const [key, f] of [...flights, ...notices]) if (f.id === id && f.generation === generation) tracker.cancel(key, f.click);
    tracker.clearWorkingForGhost(id, generation);
    attachmentConfirmations.delete(generation);
  }
  function close() {
    closed = true;
    tracker.clear();
  }

  function snapshot(ctx: HostIpcHandlerContext, document: SessionRequestScope) {
    capture(ctx, document);
    return currentPendingSnapshot(true, tracker);
  }

  async function action(
    ctx: HostIpcHandlerContext,
    document: SessionRequestScope,
    args: readonly unknown[],
    pickOverride?: PluginCardPorts['pick'],
  ) {
    const request = capture(ctx, document);
    const { write, deliver, signal } = request;
    write();
    const [call, actionId, prompt, fields, change, model] = args;
    if (typeof call !== 'string' || !call || call.length > 128 || call === '__proto__' || args.length > 6) return { ok: false };
    const result = Promise.withResolvers<boolean>();
    let sent = false, click: string | undefined;
    let identity: Check | undefined, running: object | null = null;
    let resolvedGhostId: string | undefined;
    let resolvedApprovalToken: string | undefined;
    let persistedHtml: string | undefined;
    const dispatcher = new GhostCardActionDispatcher({
      ownerScope: { capture: () => scope, isCurrent: key => key === scope, isStable: () => valid(write) },
      resolveLiveInfo: key => cards.callInfoOf(key),
      async resolvePersistedCard(key) {
        const row = await getGhostCard(key, client.drizzle);
        persistedHtml = row?.html;
        return row;
      },
      reopenForAction(key, info) {
        write();
        const live = cards.callInfoOf(key);
        requireCard(!live || (live.ghostId === info.ghostId && live.sessionId === info.sessionId));
        cards.reopenForAction(key, info);
      },
      getGhost(id) {
        const ghost = ports.getGhostReadOnly(id);
        if (!ghost?.enabled || installedGhostStoragePart(ghost) !== id) return null;
        requireCard(ghost.approval.state === 'approved' && ghost.approval.revision);
        const stamp = installedGhostMutationTargetToken(ghost, scope);
        requireCard(stamp);
        running = ports.generation(id);
        resolvedGhostId = id;
        resolvedApprovalToken = stamp;
        identity = () => {
          current();
          const active = ports.getGhostReadOnly(id);
          requireCard(active?.enabled && installedGhostMutationTargetToken(active, scope) === stamp);
        };
        request.bind(identity);
        return ghost;
      },
      isRunning: () => !!running,
      wake: ghost => { write(); return ports.wake(ghost, write); },
      isModelRouteAvailable: route => { write(); return ports.available(route); },
      async pickMailAttachment(inline, session) {
        write();
        requireCard(resolvedGhostId && resolvedApprovalToken && typeof actionId === 'string');
        const target: CardMailPickTarget = {
          callId: call,
          actionId,
          ghostId: resolvedGhostId,
          approvalToken: resolvedApprovalToken,
        };
        const selected = await (pickOverride ?? ports.pick)(document.registration, inline, session, signal, target);
        write();
        if (!selected) return null;
        requireCard(selected.registration === document.registration);
        const check = () => { write(); selected.check(); };
        check();
        const staged = 'path' in selected
          ? await prepareMailAttachmentSelection(selected.path, session, inline, (...args) => { check(); return ports.stage(...args); })
          : await prepareMailAttachmentUpload(selected.upload, session, (...args) => { check(); return ports.materialize(...args); });
        try { check(); return staged; } catch (error) { await staged.discard(); throw error; }
      },
      pending: {
        isLocked: key => tracker.isLocked(key),
        isDeliverable: (key, token) => tracker.isDeliverable(key, token),
        markDelivered: (key, token) => tracker.markDelivered(key, token),
        begin(input) {
          write();
          click = tracker.begin(input);
          for (const key of notices.keys()) if (!tracker.view(key)) notices.delete(key);
          return click;
        },
        cancel: (key, token) => tracker.cancel(key, token),
      },
      issueUserActionToken(id, session) {
        write();
        const token = ports.issueUserActionToken(id, session);
        requireCard(token);
        return token;
      },
      sendToGhost(id, event) {
        write();
        const generation = ports.generation(id);
        requireCard(generation && (!running || running === generation) && identity && 'callId' in event && event.callId === call && 'spawnCallId' in event);
        const { spawnCallId, sessionId } = event;
        const view = tracker.view(call);
        requireCard(typeof spawnCallId === 'string' && (!click || (view?.clickId === click && isGhostCardPendingLocking(view))));
        requireCard(ports.send(id, generation, event));
        sent = true;
        let attachment: MailAttachmentConfirmation | undefined;
        if (click && event.name === 'card-action' && event.mailAttachment && event.formValues && persistedHtml) {
          const confirmations = attachmentConfirmations.get(generation) ?? new MailAttachmentConfirmations();
          attachmentConfirmations.set(generation, confirmations);
          const verifyIdentity = identity;
          attachment = confirmations.begin(persistedHtml, call, event.formValues, event.mailAttachment, {
            clickId: click,
            ghostId: id,
            sessionId: sessionId ?? null,
            verify: () => valid(verifyIdentity),
          });
        }
        if (click) {
          tracker.bindGeneration(call, click, generation);
          flights.set(call, { id, generation, click, spawn: spawnCallId, session: sessionId ?? null,
            verify: identity, write, accepted: false, resolve: result.resolve, attachment });
        }
      },
      onActivityStart(key, session, id) {
        const f = flights.get(call);
        if (f && f.click === click) f.stop = ports.activity(key, session, id);
      },
    });
    const dispatched = await dispatcher.dispatch(call, actionId, prompt, undefined, fields, change === true, undefined, model);
    if (sent && click) {
      const abort = () => result.resolve(false);
      signal.addEventListener('abort', abort, { once: true });
      try {
        if (signal.aborted) abort();
        const ok = await result.promise;
        deliver();
        return { ok };
      } finally { signal.removeEventListener('abort', abort); }
    }
    if (sent) deliver();
    else write();
    return dispatched.ok ? { ok: sent } : localCardActionReply(dispatched);
  }

  return { action, snapshot, isPendingLocked: (callId: string) => tracker.isLocked(callId), acknowledge, updated, captureMailUpdate, retire, close };
}
