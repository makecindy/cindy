import type { AnalyticsSettingsPayload } from '../../shared/analyticsSettings.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import type { ModelPageConnection } from '../../shared/officialModelPaging.js';
import { throwIpcError } from '../utils/ipcValidate.js';

type Check = () => void;
export type AnalyticsTransport = (body: object) => Promise<unknown>;
type Receipt = { step: string; ticket: string; enabled: boolean; consent: boolean; customized: boolean; batch: boolean };
type Source = {
  scope(): { dataOwnerId: string | null; ownerGeneration: number } | null;
  connection(): ModelPageConnection | undefined;
  refreshOwner?(): Promise<boolean>;
};
type Ports = {
  drain(): Promise<void>;
  resume(check: Check): void;
  account(): string | null;
  eligible(): boolean;
  read(): AnalyticsSettingsPayload;
  publish(enabled?: boolean): void;
  accepting?(): boolean;
  consent?: { epoch(): number; write(check: Check): Promise<void>; terms(): void };
  dispatch(call: () => Promise<void>, check: Check): Promise<void>;
};
const deny = (): never => throwIpcError('PRECONDITION_FAILED', 'Statistics transfer expired');
const RECONCILE_DELAYS_MS = [50, 150, 350, 750, 1_500, 3_000, 6_000] as const;
const sameSettings = (a: AnalyticsSettingsPayload, b: AnalyticsSettingsPayload): boolean =>
  a.analyticsEnabled === b.analyticsEnabled &&
  a.analyticsEnabledCustomized === b.analyticsEnabledCustomized &&
  a.privacyConsentAccepted === b.privacyConsentAccepted &&
  a.allowed === b.allowed;

type PendingReconcile = {
  scope: Source['scope'];
  dataOwnerId: string;
  account: string | null;
  enabled: boolean;
  customized: boolean;
  requireTarget: boolean;
  awaitingGeneration?: number;
  awaitingRevalidation?: boolean;
  revalidating?: boolean;
  refreshOwner?: Source['refreshOwner'];
  previousTarget?: { enabled: boolean; customized: boolean };
  baseline?: AnalyticsSettingsPayload;
  alternateBaseline?: AnalyticsSettingsPayload;
  attempt: number;
};

export function createAnalyticsTransfer(ports: Ports) {
  let busy = false;
  let accepting = false;
  let closed = false;
  let current: AbortController | undefined;
  let run: (() => Promise<void>) | undefined;
  let reporting: Promise<void> | undefined;
  let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingReconcile: PendingReconcile | undefined;
  const isBusy = () => busy || accepting || ports.accepting?.() === true;
  const readSafe = (): AnalyticsSettingsPayload | undefined => {
    try {
      return ports.read();
    } catch {
      return undefined;
    }
  };
  function reconcileTask(task: PendingReconcile): 'done' | 'retry' | 'unchanged' | 'stop' {
    const active = task.scope();
    const sameOwner = !!active && active.dataOwnerId === task.dataOwnerId && task.account === ports.account();
    if (closed || !sameOwner) return 'stop';
    if (task.awaitingRevalidation) return 'unchanged';
    if (task.awaitingGeneration !== undefined) {
      if (active.ownerGeneration === task.awaitingGeneration) return 'unchanged';
      task.awaitingGeneration = undefined;
    }
    const after = readSafe();
    if (!after) return 'unchanged';
    const matchesTarget = after.analyticsEnabled === task.enabled && after.analyticsEnabledCustomized === task.customized;
    const matchesPrevious =
      !!task.previousTarget &&
      after.analyticsEnabled === task.previousTarget.enabled &&
      after.analyticsEnabledCustomized === task.previousTarget.customized;
    const changedFromBaseline = task.baseline ? !sameSettings(task.baseline, after) : (matchesTarget || matchesPrevious);
    const changedFromAlternate = !!task.alternateBaseline && !sameSettings(task.alternateBaseline, after);
    if (changedFromBaseline || changedFromAlternate) {
      try {
        ports.publish();
      } catch {
        return 'retry';
      }
      task.baseline = after;
      task.alternateBaseline = undefined;
      task.previousTarget = undefined;
      if (matchesTarget || !task.requireTarget) return 'done';
      return 'retry';
    }
    return 'unchanged';
  }
  function triggerRevalidation(task: PendingReconcile) {
    const revalidate = task.refreshOwner;
    if (!task.awaitingRevalidation || task.revalidating || !revalidate || closed) return;
    task.revalidating = true;
    void revalidate().then((ok) => {
      task.revalidating = false;
      if (pendingReconcile !== task || closed) return;
      if (!ok) {
        scheduleReconcile();
        return;
      }
      task.awaitingRevalidation = false;
      if (isBusy()) return;
      const outcome = reconcileTask(task);
      if (outcome === 'done' || outcome === 'stop') {
        if (pendingReconcile === task) clearReconcile();
      } else {
        scheduleReconcile();
      }
    }).catch(() => {
      task.revalidating = false;
      if (pendingReconcile === task && !closed) scheduleReconcile();
    });
  }
  function pauseReconcileTimer() {
    if (reconcileTimer !== undefined) {
      clearTimeout(reconcileTimer);
      reconcileTimer = undefined;
    }
  }
  function clearReconcile() {
    pauseReconcileTimer();
    pendingReconcile = undefined;
  }
  function scheduleReconcile() {
    const task = pendingReconcile;
    if (!task || task.revalidating || closed || isBusy() || reconcileTimer !== undefined) return;
    if (task.attempt >= RECONCILE_DELAYS_MS.length) return;
    const delayMs = RECONCILE_DELAYS_MS[task.attempt];
    reconcileTimer = setTimeout(() => {
      reconcileTimer = undefined;
      if (pendingReconcile !== task || closed || isBusy()) return;
      task.attempt += 1;
      if (task.awaitingRevalidation) {
        triggerRevalidation(task);
        return;
      }
      const outcome = reconcileTask(task);
      if (outcome === 'unchanged' || outcome === 'retry') scheduleReconcile();
      else if (pendingReconcile === task) pendingReconcile = undefined;
    }, delayMs);
    reconcileTimer.unref?.();
  }
  function retireCurrent() {
    run = undefined;
    current?.abort();
    current = undefined;
  }
  function retire() {
    clearReconcile();
    retireCurrent();
  }
  function tick() {
    if (pendingReconcile && !isBusy() && !closed) {
      const task = pendingReconcile;
      if (task.awaitingRevalidation) {
        triggerRevalidation(task);
      } else {
        const outcome = reconcileTask(task);
        if ((outcome === 'done' || outcome === 'stop') && pendingReconcile === task) clearReconcile();
      }
    }
    if (!run || busy || reporting) return;
    const work = run;
    reporting = work().catch(() => {
      if (work === run) retireCurrent();
    }).finally(() => { reporting = undefined; });
    return reporting;
  }
  async function write(source: Source, document: AbortSignal, channel: string, args: readonly unknown[], invoke: AnalyticsTransport) {
    const reset = channel === 'analytics:settings-reset-enabled';
    if (reset ? args.length : channel !== 'analytics:settings-set-enabled' || args.length !== 1 || typeof args[0] !== 'boolean')
      throwIpcError('INVALID_PARAMS', 'Invalid statistics change');
    const enabled = reset || args[0] === true;
    const stream = source.connection() ?? deny();
    const stamp = source.scope() ?? deny();
    const dataOwnerId = stamp.dataOwnerId || deny();
    if (stream.owner.dataOwnerId !== dataOwnerId ||
        stream.owner.ownerGeneration !== stamp.ownerGeneration || stream.signal.aborted || document.aborted || isBusy() || closed) deny();
    const account = ports.account();
    const eligible = !!account && ports.eligible();
    if (account && account !== stamp.dataOwnerId) deny();
    busy = true;
    pauseReconcileTimer();
    retireCurrent();
    const generation = current = new AbortController();
    const lifetime = AbortSignal.any([generation.signal, document, stream.signal]);
    const check = () => {
      const active = source.scope();
      if (generation !== current || lifetime.aborted || stream !== source.connection() || !active ||
          active.dataOwnerId !== stamp.dataOwnerId || active.ownerGeneration !== stamp.ownerGeneration ||
          account !== ports.account() || eligible !== (!!account && ports.eligible())) deny();
    };
    let ticket = '';
    let before: AnalyticsSettingsPayload | undefined;
    let currentBefore: AnalyticsSettingsPayload | undefined;
    let finishing = false;
    let finished = false;
    let published = false;
    const request = async (step: string) => {
      check();
      if (step === 'finish') {
        currentBefore = readSafe();
        before = pendingReconcile ? pendingReconcile.baseline : currentBefore;
        finishing = true;
      }
      const value = await invoke({ step, ticket, enabled, reporting: eligible }) as Receipt;
      check();
      if (!value || value.step !== step || typeof value.ticket !== 'string' || !value.ticket || value.ticket === ticket ||
          typeof value.batch !== 'boolean' || step !== 'batch' && value.batch) deny();
      ticket = value.ticket;
      return value;
    };
    try {
      await Promise.all([ports.drain(), reporting]);
      await request('drain');
      await request('apply');
      const result = await request('finish');
      finished = true;
      const settings = ports.read();
      if (result.enabled !== enabled || settings.analyticsEnabled !== enabled || result.customized !== !reset ||
          settings.analyticsEnabledCustomized !== !reset || result.consent !== settings.privacyConsentAccepted) deny();
      check();
      ports.publish(reset ? undefined : enabled);
      published = true;
      clearReconcile();
      check();
      if (eligible && settings.allowed && enabled && result.consent) {
        const authorize = () => { check(); if (!ports.read().allowed) deny(); };
        ports.resume(authorize);
        run = async () => {
          for (;;) {
            authorize();
            const { batch } = await request('batch');
            if (!batch) return;
            authorize();
            await ports.dispatch(async () => { authorize(); await request('ack'); }, authorize);
          }
        };
        lifetime.addEventListener('abort', () => { if (generation === current) retireCurrent(); }, { once: true });
      }
      return settings;
    } catch (error) {
      const abortedBeforeRetire = lifetime.aborted;
      if (current === generation) retireCurrent();
      if (finishing && !published && !closed) {
        const ownerChanged = isIpcError(error) && error.code === 'OWNER_CHANGED';
        const uncertain = finished || abortedBeforeRetire || ownerChanged || (isIpcError(error) && error.code === 'RESULT_UNKNOWN');
        const needsRevalidation = ownerChanged && !!source.refreshOwner;
        let previousTarget: PendingReconcile['previousTarget'];
        if (pendingReconcile && !pendingReconcile.baseline && !before) {
          if (needsRevalidation || (ownerChanged && source.scope()?.ownerGeneration === stamp.ownerGeneration)) {
            previousTarget = { enabled: pendingReconcile.enabled, customized: pendingReconcile.customized };
          } else {
            const prevOutcome = reconcileTask(pendingReconcile);
            if (prevOutcome === 'stop') {
              clearReconcile();
            } else if (prevOutcome === 'done' && pendingReconcile.baseline) {
              before = pendingReconcile.baseline;
              clearReconcile();
            } else if (prevOutcome === 'retry' || prevOutcome === 'unchanged') {
              previousTarget = { enabled: pendingReconcile.enabled, customized: pendingReconcile.customized };
            }
          }
        }
        const alternateBaseline =
          currentBefore && (!before || !sameSettings(before, currentBefore)) ? currentBefore : undefined;
        const task: PendingReconcile = {
          scope: source.scope,
          dataOwnerId,
          account,
          enabled,
          customized: !reset,
          requireTarget: uncertain,
          awaitingGeneration: ownerChanged && !needsRevalidation ? stamp.ownerGeneration : undefined,
          awaitingRevalidation: needsRevalidation,
          refreshOwner: needsRevalidation ? source.refreshOwner : undefined,
          previousTarget,
          baseline: before,
          alternateBaseline,
          attempt: 0,
        };
        const outcome = reconcileTask(task);
        if (outcome === 'stop') {
          clearReconcile();
        } else if (outcome === 'done') {
          if (pendingReconcile) {
            const satisfiesPending =
              !!task.baseline &&
              task.baseline.analyticsEnabled === pendingReconcile.enabled &&
              task.baseline.analyticsEnabledCustomized === pendingReconcile.customized;
            if (uncertain || satisfiesPending) clearReconcile();
            else pendingReconcile.baseline = task.baseline;
          }
        } else if (uncertain || (outcome === 'retry' && !pendingReconcile)) {
          pendingReconcile = task;
          if (task.awaitingRevalidation) triggerRevalidation(task);
        }
      }
      throw error;
    } finally {
      busy = false;
      scheduleReconcile();
    }
  }
  async function accept(validate: Check) {
    const consent = ports.consent ?? deny();
    if (isBusy() || closed) deny();
    accepting = true;
    pauseReconcileTimer();
    const epoch = consent.epoch();
    const check = () => {
      validate();
      if (epoch !== consent.epoch()) deny();
    };
    try {
      await consent.write(check);
      check();
      consent.terms();
      ports.publish();
      clearReconcile();
      return ports.read();
    } finally {
      accepting = false;
      scheduleReconcile();
    }
  }
  return { write, accept, retire, tick, busy: () => busy, pauseReconcile: pauseReconcileTimer, resumeReconcile: scheduleReconcile, async close() {
    closed = true;
    clearReconcile();
    retire();
    await Promise.all([ports.drain(), reporting]);
  } };
}
