import {
  INPUT_HANDOFF_PICTURE_TEXT_ID,
  validateInputHandoffSubmissionForStep,
  type InputHandoffControl,
  type InputHandoffDecision,
  type InputHandoffFailure,
  type InputHandoffHolder,
  type InputHandoffPhase,
  type InputHandoffPicture,
  type InputHandoffQr,
  type InputHandoffSnapshot,
  type InputHandoffSource,
  type InputHandoffSubmission,
} from '@cindy/device-link';
import { HumanDesktopInput } from '../remote-desktop/inputOwnership.js';
import type { HandoffDriver } from './macDriver.js';
import { qrContent } from './qrCode.js';
import { isBrowserBundle } from './originPolicy.js';
import { applyFieldPlan, extractStep, IncompleteFormError, type ExtractedStep } from './stepExtractor.js';
import type {
  ControlBinding,
  FoundQr,
  HandoffTarget,
  HandoffFieldPlan,
  NativeActKind,
  NativeActResult,
  NativeAxSnapshot,
  NativeWindowList,
  WindowCapture,
} from './types.js';

interface PictureStep extends WindowCapture {
  field?: 'text' | 'password';
  qr?: InputHandoffQr;
}

const QR_WATCH_MS = 2000;

interface QrBaseline {
  pid: number;
  windowIndex: number;
  windowTitle: string;
  url?: string;
}

const actionable = (step: ExtractedStep) =>
  !!step.deviceCode || step.shown.some((control) => control.kind === 'text');

const readable = (step: ExtractedStep) => step.controls.some((control) => control.kind !== 'note');

export interface HandoffTargetSpec {
  app?: string;
  pid?: number;
  windowTitle?: string;
}

export interface HandoffCompletionHints {
  windowClosed?: boolean;
  textAppears?: string;
  urlContains?: string;
}

export type HandoffEndReason = 'owner' | 'owner_message' | 'detected' | 'cancelled' | 'timeout' | 'failure' | 'session_closed';

export interface HandoffResult {
  status: 'succeeded' | 'cancelled' | 'failed' | 'expired';
  reason: HandoffEndReason;
  steps: number;
  failure?: InputHandoffFailure;
  finalApp?: string;
  finalWindow?: string;
  finalOrigin?: string;
  answeredOn?: InputHandoffHolder;
  ambiguousTitles?: string[];
  scanned?: true;
  shown?: 'form' | 'picture' | 'qr' | 'code' | 'nothing';
  fieldPlanUnmatched?: true;
  liveViewOpened?: true;
}

export interface LiveHandoffWindow {
  pid: number;
  app: string;
  title?: string;
  windowId: number;
  frame: number[];
}

export interface HandoffSessionOptions {
  requestId: string;
  purpose: string;
  note?: string;
  requester?: string;
  fields?: HandoffFieldPlan[];
  target: HandoffTargetSpec;
  completeWhen?: HandoffCompletionHints;
  timeoutMs: number;
  hostPid: number;
  remoteInput: boolean;
  liveView?: () => boolean;
  driver: HandoffDriver;
  publish(snapshot: InputHandoffSnapshot): void;
  finish(result: HandoffResult): void;
  onSecretEntered?(target: { pid: number; url?: string }): void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  finishingDelayMs?: number;
  settleTimeoutMs?: number;
  windowWatchMs?: number;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function shownOf(snapshot: InputHandoffSnapshot): NonNullable<HandoffResult['shown']> {
  if (snapshot.qr) return 'qr';
  if (snapshot.picture) return 'picture';
  if (snapshot.deviceCode) return 'code';
  return snapshot.controls.some((control) => control.kind === 'text') ? 'form' : 'nothing';
}

let desktopTurn: Promise<unknown> = Promise.resolve();
function withDesktopTurn<T>(work: () => Promise<T>): Promise<T> {
  const owned = async () => {
    const lease = new HumanDesktopInput();
    const turn = lease.begin([]);
    try {
      await turn.ready;
      return await work();
    } finally {
      turn.complete();
      lease.release();
    }
  };
  const run = desktopTurn.then(owned, owned);
  desktopTurn = run.catch(() => undefined);
  return run;
}

function sameHolder(a: InputHandoffHolder, b: InputHandoffHolder): boolean {
  return a.local === true ? b.local === true : b.local !== true && a.deviceId === b.deviceId;
}

const AUTOMATION_FLAGS = /--(remote-debugging-(port|pipe)|enable-automation|headless)\b/;

const bundleTail = (bundleId: string): string => bundleId.slice(bundleId.lastIndexOf('.') + 1).toLowerCase();

const windowRef = (window: NativeWindowList['apps'][number]['windows'][number]): HandoffTarget['window'] => ({
  index: window.index,
  title: window.title,
  ...(window.windowId !== undefined ? { windowId: window.windowId } : {}),
});

const sameWindowIdentity = (a: HandoffTarget['window'], b: HandoffTarget['window']): boolean =>
  a.windowId !== undefined || b.windowId !== undefined
    ? a.windowId !== undefined && a.windowId === b.windowId
    : a.index === b.index && a.title === b.title;

export function resolveHandoffTarget(list: NativeWindowList, spec: HandoffTargetSpec, hostPid: number): HandoffTarget | 'permission' | null {
  const others = list.apps.filter((app) => app.pid !== hostPid && (app.windows.length > 0 || app.controlDenied));
  const showing = (app: NativeWindowList['apps'][number]) => app.windows.some((w) => !w.minimized);
  const candidates = [...others.filter(showing), ...others.filter((app) => !showing(app))];
  let app = spec.pid !== undefined ? candidates.find((entry) => entry.pid === spec.pid) : undefined;
  if (!app && spec.app) {
    const wanted = spec.app.trim().toLowerCase();
    app = candidates.find((entry) => entry.app.toLowerCase() === wanted || entry.bundleId.toLowerCase() === wanted)
      ?? candidates.find((entry) => entry.app.toLowerCase().includes(wanted))
      ?? candidates.find((entry) => bundleTail(entry.bundleId) === wanted)
      ?? (wanted.length >= 3 ? candidates.find((entry) => bundleTail(entry.bundleId).includes(wanted)) : undefined);
  }
  if (!app && spec.pid === undefined && !spec.app) app = candidates.find((entry) => entry.pid === list.frontmost);
  if (!app) return null;
  if (app.controlDenied) return 'permission';
  const title = spec.windowTitle?.toLowerCase();
  const named = (w: { title: string }) => !!title && w.title.toLowerCase().includes(title);
  if (title && spec.pid === undefined && !app.windows.some(named)) {
    const sameApp = candidates.filter((entry) => entry.bundleId === app!.bundleId && entry.windows.some(named));
    app = sameApp.find((entry) => entry.windows.some((w) => named(w) && !w.minimized)) ?? sameApp[0] ?? app;
  }
  if (title && !app.windows.some(named)) return null;
  const visibleWindows = app.windows.filter((window) => !window.minimized);
  const window = visibleWindows.find(named)
    ?? app.windows.find(named)
    ?? visibleWindows.find((w) => w.focused)
    ?? visibleWindows[0]
    ?? app.windows[0];
  if (!window) return null;
  return {
    pid: app.pid, app: app.app, bundleId: app.bundleId, window: windowRef(window),
    ...(window.minimized ? { minimized: true } : {}),
  };
}

const hasSecretField = (step: ExtractedStep): boolean =>
  step.shown.some((control) => control.kind === 'text' && (control.contentType === 'password' || control.contentType === 'one-time-code'));

const RESTORED_PAGE_WAIT_MS = 6000;
const BROWSER_PAGE_WAIT_MS = 3000;
const WINDOW_WATCH_MS = 2000;
const FIELDS_GONE_READS = 3;
const WINDOW_GONE_READS = 2;

const pageOf = (step: ExtractedStep): string => JSON.stringify([step.source.window ?? '', step.url ?? '']);

const settledForm = (step: ExtractedStep, current: ExtractedStep | null): boolean =>
  !!current && formFields(step) !== formFields(current) && !step.signIn && !step.deviceCode && step.shown.length > 0 &&
  step.shown.every((control) => control.kind === 'text' && control.filled && control.contentType !== 'password' &&
    control.contentType !== 'one-time-code');
const formFields = (step: ExtractedStep): string => JSON.stringify(step.shown
  .filter((control) => control.kind === 'text')
  .map((control) => JSON.stringify([control.label, control.contentType]))
  .sort());
const askingNothing = (step: ExtractedStep): ExtractedStep => ({ ...step, shown: [] });

function withNewMessages(step: ExtractedStep, before: ReadonlySet<string>): ExtractedStep {
  const labels = new Set(step.controls.flatMap((control) => (control.kind === 'note' ? [] : [control.label])));
  const shownErrors = new Set(step.shown.flatMap((control) => (control.kind === 'note' ? [control.text] : [])));
  const fresh = [...new Set(step.texts)].filter((text) =>
    !before.has(text) && !labels.has(text) && !shownErrors.has(text) && text.length >= 8).slice(0, 2);
  if (!fresh.length) return step;
  return { ...step, shown: [...fresh.map((text, i) => ({ id: `said${i}`, kind: 'note' as const, tone: 'error' as const, text })), ...step.shown] };
}

const fieldShape = (step: ExtractedStep): string =>
  JSON.stringify(step.shown.map((control) => (control.kind === 'text'
    ? [control.id, control.label, control.contentType]
    : [control.id, control.kind === 'note' ? control.text : ''])));

export function ambiguousWindowTitles(
  list: NativeWindowList,
  spec: HandoffTargetSpec,
  resolved: HandoffTarget,
  hostPid: number,
): string[] | null {
  if (spec.pid === undefined && !spec.app && !spec.windowTitle) return null;
  const sameApp = spec.pid !== undefined
    ? list.apps.filter((app) => app.pid === resolved.pid)
    : list.apps.filter((app) => app.pid !== hostPid && app.bundleId === resolved.bundleId);
  const windows = sameApp.flatMap((app) => app.windows).filter((w) => w.title);
  const title = spec.windowTitle?.toLowerCase();
  const candidates = title ? windows.filter((w) => w.title.toLowerCase().includes(title)) : windows;
  return candidates.length < 2 ? null : candidates.map((w) => w.title);
}

export class InputHandoffSession {
  private revision = 0;
  private unheldClaimFrom: number | null = null;
  private phase: InputHandoffPhase = 'reading';
  private failure: InputHandoffFailure | undefined;
  private target: HandoffTarget | null = null;
  private initial: HandoffTarget | null = null;
  private step: ExtractedStep | null = null;
  private unreadablePage: IncompleteFormError['page'] | null = null;
  private unsureRead: ExtractedStep | null = null;
  private stepNumber = 0;
  private submissions = 0;
  private finishingUntil: number | undefined;
  private finishingTimer: ReturnType<typeof setTimeout> | undefined;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private agentControlled = false;
  private stayedOn: string | undefined;
  private holder: InputHandoffHolder | undefined;
  private answeredOn: InputHandoffHolder | undefined;
  private ended = false;
  private busy = false;
  private picture: PictureStep | null = null;
  private pictureChosen = false;
  private qrState: 'scan' | 'scanned' | null = null;
  private qrBaseline: QrBaseline | null = null;
  private qrTimer: ReturnType<typeof setTimeout> | undefined;
  private qrChecking = false;
  private signInMode = false;
  private fieldPlanSurface: string | undefined;
  private fieldPlanRetired = false;
  private fieldPlanUnmatched = false;
  private readonly formTexts = new Map<string, Set<string>>();
  private shownLast: HandoffResult['shown'];
  private liveViewOpened = false;
  private asked = false;
  private askedStep: ExtractedStep | null = null;
  private awaitingHint = false;
  private doneOutside = false;
  private ambiguousTitles: string[] | undefined;
  private guardedPage: { pid: number; url?: string } | undefined;
  private pageExposedOn: number | undefined;
  private watchTimer: ReturnType<typeof setTimeout> | undefined;
  private watchList: NativeWindowList | null = null;
  private fieldsGoneReads = 0;
  private windowGoneReads = 0;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: HandoffSessionOptions) {
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? realSleep;
    this.options = { ...options, driver: this.watchLock(options.driver) };
  }

  private watchLock(driver: HandoffDriver): HandoffDriver {
    const locked = () => {
      if (!this.ended) this.end('failed', 'failure', 'screen_locked');
    };
    return new Proxy(driver, {
      get: (target, property, receiver) => {
        const value: unknown = Reflect.get(target, property, receiver);
        if (typeof value !== 'function') return value;
        return async (...args: unknown[]) => {
          try {
            const result: unknown = await value.apply(target, args);
            if (result && typeof result === 'object' && (result as { error?: unknown }).error === 'locked') locked();
            return result;
          } catch (error) {
            if (error instanceof Error && error.message === 'locked') locked();
            throw error;
          }
        };
      },
    });
  }

  get requestId(): string {
    return this.options.requestId;
  }

  snapshot(): InputHandoffSnapshot {
    const step = this.step;
    const picture = this.picture && this.phase === 'ready' ? this.picture : null;
    const controls: InputHandoffControl[] = picture
      ? picture.field && !picture.qr
        ? [{ id: INPUT_HANDOFF_PICTURE_TEXT_ID, kind: 'text', label: '', contentType: picture.field }]
        : []
      : this.qrState === 'scanned'
        ? []
        : this.phase === 'ready' || this.phase === 'finishing'
          ? step?.shown ?? []
          : [];
    const qr = this.phase !== 'ready' ? null : picture?.qr ? 'scan' : this.qrState === 'scanned' ? 'scanned' : null;
    return {
      kind: 'input_handoff',
      requestId: this.options.requestId,
      revision: this.revision,
      phase: this.phase,
      purpose: this.options.purpose,
      ...(this.options.note ? { note: this.options.note } : {}),
      ...(this.holder ? { holder: { ...this.holder } } : {}),
      ...(this.options.requester ? { requester: this.options.requester } : {}),
      source: this.source(),
      stepNumber: Math.max(1, this.stepNumber),
      controls,
      ...(this.finishingUntil !== undefined && this.phase === 'finishing' ? { finishingUntil: this.finishingUntil } : {}),
      ...(this.failure ? { failure: this.failure } : {}),
      ...(this.agentControlled ? { agentControlled: true as const } : {}),
      ...(this.options.remoteInput && !this.ended ? { remoteInput: true as const } : {}),
      ...(this.ended ? { terminal: true as const } : {}),
      ...(picture ? { picture: true as const } : {}),
      ...(this.liveViewOffered() ? { liveView: true as const } : {}),
      ...(this.directSignInOffered() ? { directSignIn: true as const } : {}),
      ...(this.directSignInOffered() ? { preferRemoteForm: true as const } : {}),
      ...(!picture && !qr && this.phase === 'ready' && step?.deviceCode ? { deviceCode: { ...step.deviceCode } } : {}),
      ...(qr ? { qr } : {}),
    };
  }

  private liveViewOffered(): boolean {
    return !this.ended && !!this.target && !!this.options.driver.raise
      && (this.phase === 'ready' || this.phase === 'finishing') && this.options.liveView?.() === true;
  }

  private directSignInOffered(): boolean {
    if (this.ended || this.phase !== 'ready' || this.qrState || this.picture || !this.options.driver.raise) return false;
    return this.signInMode && !!this.step?.signIn && !this.step.deviceCode;
  }

  async bringToFront(): Promise<boolean> {
    const driver = this.options.driver;
    const target = this.target;
    if (!target || !driver.raise || this.ended || this.busy) return false;
    const raised = await withDesktopTurn(() => driver.raise!(target)).catch(() => null);
    return !!raised && !('error' in raised) && raised.activated !== false;
  }

  async liveWindow(): Promise<LiveHandoffWindow | null> {
    const driver = this.options.driver;
    const target = this.target;
    if (!target || !driver.raise || !this.liveViewOffered() || this.busy) return null;
    const raised = await withDesktopTurn(() => driver.raise!(target)).catch(() => null);
    if (!raised || 'error' in raised || raised.activated === false || this.ended || this.target !== target) return null;
    this.liveViewOpened = true;
    return {
      pid: target.pid,
      app: target.app,
      ...(target.window.title ? { title: target.window.title } : {}),
      windowId: raised.windowId,
      frame: raised.frame,
    };
  }

  async afterLiveView(): Promise<void> {
    if (this.ended || this.busy || this.phase !== 'ready') return;
    await this.decide({ kind: 'input_handoff', action: 'refresh', expectedRevision: this.revision });
  }

  pictureFor(revision: number): InputHandoffPicture | null {
    const picture = this.picture;
    if (!picture || !this.isActionable(revision)) return null;
    return {
      mime: 'image/jpeg',
      width: picture.width,
      height: picture.height,
      data: picture.jpeg.toString('base64'),
      ...(picture.qr ? { qr: { ...picture.qr } } : {}),
    };
  }

  isActionable(revision: number): boolean {
    return !this.ended && !this.busy && this.phase === 'ready' && this.acceptsRevision(revision);
  }

  private acceptsRevision(revision: number): boolean {
    return revision === this.revision || (this.unheldClaimFrom !== null && revision === this.unheldClaimFrom && this.revision === revision + 1);
  }

  async start(): Promise<void> {
    this.publish('reading');
    this.expiryTimer = setTimeout(() => this.end('expired', 'timeout', 'timeout'), this.options.timeoutMs);
    this.expiryTimer.unref?.();
    this.armWindowWatch();
    try {
      const permission = await this.options.driver.permission();
      if (permission !== 'granted') {
        if (permission === 'missing') await this.options.driver.requestPermission();
        if ((await this.options.driver.permission()) !== 'granted') {
          this.end('failed', 'failure', 'permission');
          return;
        }
      }
      const windows = await this.options.driver.windows({ background: true });
      const target = resolveHandoffTarget(windows, this.options.target, this.options.hostPid);
      if (target === 'permission') {
        this.end('failed', 'failure', 'permission');
        return;
      }
      this.watchList = windows;
      const ambiguous = target ? ambiguousWindowTitles(windows, this.options.target, target, this.options.hostPid) : null;
      if (!target || ambiguous) {
        if (ambiguous) this.ambiguousTitles = [...new Set(ambiguous)].slice(0, 8);
        this.end('failed', 'failure', 'target_gone');
        return;
      }
      await this.useTarget(target);
      this.initial = target;
      if (target.minimized) await this.coverBeforeRestoring();
      const restored = await this.restoreTarget(this.target ?? target);
      const step = await this.readFirstStep(restored);
      if (step && actionable(step)) {
        if (step.signIn && !restored) {
          this.guardSignInPage(step);
          await this.bringToFront();
        }
        this.present(step);
        return;
      }
      this.step = step;
      if (await this.showQr()) {
        this.publish('ready');
        return;
      }
      if (step && readable(step)) {
        this.present(step);
        return;
      }
      if (await this.showPicture()) {
        this.publish('ready');
        return;
      }
      this.end('failed', 'failure', 'unreadable');
    } catch (error) {
      if (error instanceof Error && error.message === 'Incomplete form' && await this.showPicture().catch(() => false)) {
        this.publish('ready');
        return;
      }
      this.end('failed', 'failure', error instanceof Error && error.message === 'locked' ? 'screen_locked' : 'unreadable');
    }
  }

  async submit(submission: InputHandoffSubmission, actor?: InputHandoffHolder): Promise<boolean> {
    if (!this.isActionable(submission.expectedRevision)) return false;
    if (submission.expectedRevision !== this.revision && !(actor && this.holder && sameHolder(actor, this.holder))) return false;
    if (!validateInputHandoffSubmissionForStep({ ...this.snapshot(), revision: submission.expectedRevision }, submission)) return false;
    if (this.picture) return this.submitPicture(this.picture, submission, actor);
    const current = this.step;
    if (!current) return false;
    this.busy = true;
    if (actor) this.holder = actor;
    this.clearFinishing();
    this.failure = undefined;
    this.publish('working');
    const before = { signature: current.signature, windows: await this.options.driver.windows().catch(() => null) };
    let outcome: boolean | 'origin_changed' = false;
    try {
      outcome = await withDesktopTurn(() => this.perform(current, submission));
    } catch {
      outcome = false;
    } finally {
      for (const key of Object.keys(submission.values)) delete submission.values[key];
    }
    if (this.ended) return true;
    const ok = outcome === true;
    if (outcome !== 'origin_changed') this.submissions++;
    if (ok) this.answeredOn = actor ?? this.answeredOn;
    try {
      const settled = await this.awaitSettled(before.signature, before.windows);
      if (this.ended) return true;
      if (settled === 'ended') {
        this.end('succeeded', 'detected');
        return true;
      }
      if (settled === this.unsureRead && this.step) {
        if (!ok) this.failure = outcome === 'origin_changed' ? 'origin_changed' : 'action_failed';
        this.publish('ready');
        return true;
      }
      const next = settledForm(settled, current) ? askingNothing(settled)
        : ok && actionable(settled) && formFields(settled) === formFields(current)
          ? withNewMessages(settled, this.formTexts.get(formFields(current)) ?? new Set(current.texts))
          : settled;
      if (outcome !== 'origin_changed') this.stepNumber++;
      if (!ok) this.failure = outcome === 'origin_changed' ? 'origin_changed' : 'action_failed';
      if (outcome === 'origin_changed' && !actionable(next)) {
        this.end('failed', 'failure', 'origin_changed');
        return true;
      }
      if (ok && !actionable(next) && !this.hintsMet(next)) {
        this.step = next;
        if (await this.showQr()) {
          this.publish('ready');
          return true;
        }
      }
      this.present(next, !ok);
    } catch {
      this.step = null;
      if (!(await this.showPicture().catch(() => false))) this.failure = 'unreadable';
      this.publish('ready');
    } finally {
      this.busy = false;
    }
    return true;
  }

  async decide(decision: InputHandoffDecision, actor?: InputHandoffHolder): Promise<boolean> {
    if (this.ended || decision.expectedRevision !== this.revision) return false;
    if (decision.action === 'cancel') {
      this.end('cancelled', 'cancelled');
      return true;
    }
    if (decision.action === 'claim') {
      if (!actor || this.busy) return false;
      if (this.holder && sameHolder(this.holder, actor)) return true;
      const unheld = this.holder ? null : this.revision;
      this.holder = actor;
      this.publish(this.phase);
      this.unheldClaimFrom = unheld;
      return true;
    }
    if (this.busy) return false;
    if (decision.action === 'done') {
      this.end('succeeded', 'owner');
      return true;
    }
    if (decision.action === 'stay') {
      if (this.phase !== 'finishing') return false;
      this.clearFinishing();
      this.stayedOn = this.step?.signature;
      this.publish('ready');
      return true;
    }
    if (decision.action === 'picture') {
      if (this.phase !== 'ready') return false;
      if (this.picture && !this.picture.qr) return true;
      this.busy = true;
      try {
        this.stopQr();
        this.pictureChosen = true;
        if (await this.showPicture()) this.failure = undefined;
        else {
          this.pictureChosen = false;
          this.failure = 'picture_unavailable';
        }
        this.publish('ready');
      } finally {
        this.busy = false;
      }
      return true;
    }
    this.busy = true;
    this.pictureChosen = false;
    try {
      const windows = await this.options.driver.windows().catch(() => null);
      const follow = windows ? this.followTarget(windows, null) : null;
      if (follow === 'permission') {
        this.end('failed', 'failure', 'permission');
        return true;
      }
      if (follow === 'ended') {
        this.end('succeeded', 'detected');
        return true;
      }
      if (follow) await this.useTarget(follow);
      const step = await this.read().catch(() => null);
      if (step && actionable(step)) {
        this.failure = undefined;
        this.present(step, true);
        return true;
      }
      this.step = step;
      if (await this.showQr()) {
        this.failure = undefined;
        this.publish('ready');
        return true;
      }
      if (step && !step.pageMissing && !this.picture) {
        this.failure = undefined;
        this.present(step, true);
        return true;
      }
      if (await this.showPicture()) this.failure = undefined;
      else {
        this.dropPicture();
        this.failure = 'unreadable';
      }
      this.publish('ready');
    } finally {
      this.busy = false;
    }
    return true;
  }

  cancel(reason: HandoffEndReason = 'cancelled'): void {
    this.end('cancelled', reason);
  }

  private publish(phase: InputHandoffPhase): void {
    this.phase = phase;
    this.revision++;
    const snapshot = this.snapshot();
    if (phase === 'ready') this.shownLast = shownOf(snapshot);
    this.options.publish(snapshot);
  }

  private guardSignInPage(step: Pick<ExtractedStep, 'signIn' | 'url'>): void {
    if (step.signIn && this.target) {
      this.guardedPage = { pid: this.target.pid, ...(step.url ? { url: step.url } : {}) };
      this.options.onSecretEntered?.(this.guardedPage);
    }
  }

  private present(read: ExtractedStep, suppressAutoFinish = false): void {
    this.stopQr();
    this.dropPicture();
    this.fieldsGoneReads = 0;
    if (read.signIn) this.signInMode = true;
    const step = this.shownStep(read);
    if (this.asked && this.submissions === 0 && this.askedStep && !actionable(step) && !step.pageMissing && this.hintsPending(step)) {
      this.step = this.askedStep;
      this.fieldsGoneReads = 0;
      this.awaitingHint = true;
      this.publish('ready');
      return;
    }
    this.awaitingHint = false;
    this.step = step;
    this.guardSignInPage(step);
    this.doneOutside = this.asked && this.submissions === 0 && !actionable(step) && !step.pageMissing;
    if (this.submissions === 0 && !actionable(step) && !this.doneOutside) {
      this.end('cancelled', 'detected', 'nothing_to_fill');
      return;
    }
    this.asked = true;
    if (actionable(step)) {
      this.askedStep = step;
      if (!this.formTexts.has(formFields(step))) this.formTexts.set(formFields(step), new Set(step.texts));
    }
    if (this.stepNumber === 0) this.stepNumber = 1;
    if ((!suppressAutoFinish || this.doneOutside) && this.shouldFinish(step)) {
      this.finishingUntil = this.now() + (this.options.finishingDelayMs ?? 3000);
      this.publish('finishing');
      this.finishingTimer = setTimeout(() => {
        if (this.phase === 'finishing') this.end('succeeded', 'detected');
      }, this.options.finishingDelayMs ?? 3000);
      this.finishingTimer.unref?.();
      return;
    }
    this.publish('ready');
  }

  private shownStep(read: ExtractedStep): ExtractedStep {
    const signInOver = this.signInMode && !read.signIn && !this.pageUnknown(read) && !read.deviceCode && !hasSecretField(read);
    return signInOver ? { ...read, shown: [] } : read;
  }

  private hintsMet(step: ExtractedStep): boolean {
    const hints = this.options.completeWhen;
    if (hints?.textAppears && step.texts.some((text) => text.includes(hints.textAppears!))) return true;
    return !!hints?.urlContains && !!step.url?.includes(hints.urlContains);
  }

  private hintsPending(step: ExtractedStep): boolean {
    const hints = this.options.completeWhen;
    return !!(hints?.textAppears || hints?.urlContains) && !this.hintsMet(step);
  }

  private shouldFinish(step: ExtractedStep): boolean {
    if (this.stayedOn !== undefined && this.stayedOn === step.signature) return false;
    if (this.hintsMet(step) || this.doneOutside) return true;
    if (step.deviceCode) return false;
    return this.submissions > 0 && !actionable(step);
  }

  private source(): InputHandoffSource {
    if (this.unreadablePage) return this.unreadablePage.source;
    if (this.step) return this.step.source;
    const app = this.target?.app ?? this.options.target.app ?? '';
    return this.target?.window.title ? { app, window: this.target.window.title } : { app };
  }

  private async showPicture(): Promise<boolean> {
    const driver = this.options.driver;
    const target = this.target;
    if (!target || !driver.capture) return false;
    const shot = await withDesktopTurn(() => driver.capture!(target)).catch(() => null);
    if (!shot || 'error' in shot) return false;
    const focus = await driver.focusedField?.(target.pid).catch(() => null);
    this.stopQr();
    this.dropPicture();
    this.picture = { ...shot, ...(focus?.editable ? { field: focus.secure ? 'password' : 'text' } : {}) };
    if (this.stepNumber === 0) this.stepNumber = 1;
    return true;
  }

  private dropPicture(): void {
    this.picture?.jpeg.fill(0);
    this.picture = null;
  }

  private async showQr(frame: number[] | null = null, read: ExtractedStep | null = this.step): Promise<boolean> {
    const driver = this.options.driver;
    const target = this.target;
    if (!target || !driver.qr || this.pictureChosen) return false;
    const look = () => driver.qr!(target, frame);
    const step = this.step;
    const submissions = this.submissions;
    const picture = this.picture;
    const found = await (frame ? look() : withDesktopTurn(look)).catch(() => null);
    if (!found || 'error' in found) return false;
    const qr = qrContent(found.text);
    const moved = this.pictureChosen || this.picture !== picture ||
      (!!frame && (this.step !== step || this.submissions !== submissions || this.busy || this.phase !== 'ready'));
    if (!qr || this.ended || moved) {
      found.capture.jpeg.fill(0);
      return false;
    }
    this.dropPicture();
    this.picture = { ...found.capture, qr };
    this.qrState = 'scan';
    const current = this.target ?? target;
    this.qrBaseline = {
      pid: current.pid,
      windowIndex: current.window.index,
      windowTitle: current.window.title,
      ...(read?.url ? { url: read.url } : {}),
    };
    if (this.stepNumber === 0) this.stepNumber = 1;
    this.watchQr();
    return true;
  }

  private stopQr(): void {
    if (this.qrTimer) clearTimeout(this.qrTimer);
    this.qrTimer = undefined;
    this.qrState = null;
    this.qrBaseline = null;
  }

  private watchQr(): void {
    if (this.qrTimer) clearTimeout(this.qrTimer);
    const tick = async () => {
      this.qrTimer = undefined;
      if (this.ended || !this.qrState) return;
      await this.checkQr().catch(() => undefined);
      if (!this.ended && this.qrState && !this.qrTimer) {
        this.qrTimer = setTimeout(() => void tick(), QR_WATCH_MS);
        this.qrTimer.unref?.();
      }
    };
    this.qrTimer = setTimeout(() => void tick(), QR_WATCH_MS);
    this.qrTimer.unref?.();
  }

  private async checkQr(): Promise<void> {
    const driver = this.options.driver;
    const target = this.target;
    if (!target || !driver.qr || this.busy || this.phase !== 'ready' || this.qrChecking) return;
    const revision = this.revision;
    const current = () => !this.ended && !this.busy && this.revision === revision && this.qrState !== null;
    this.qrChecking = true;
    try {
      const windows = await driver.windows().catch(() => null);
      if (!windows || !current()) return;
      const mine = windows.apps.find((entry) => entry.pid === target.pid);
      if (mine?.controlDenied) {
        this.end('failed', 'failure', 'permission');
        return;
      }
      const matches = target.window.windowId !== undefined
        ? mine?.windows.filter((w) => w.windowId === target.window.windowId) ?? []
        : [];
      if (matches.length > 1 || (target.window.windowId !== undefined && matches.length === 0 &&
          mine?.windows.some((w) => w.windowId === undefined))) return;
      if (matches[0] && (!matches[0].focused || matches[0].minimized)) return;
      const window = target.window.windowId !== undefined
        ? (matches.length === 1 && matches[0].title === target.window.title ? matches[0] : undefined)
        : mine?.windows.find((w) => w.index === target.window.index && w.title === target.window.title)
          ?? mine?.windows.find((w) => w.title === target.window.title);
      const otherFocused = !matches.length && windows.frontmost === target.pid &&
        mine?.windows.some((w) => w.focused && !w.minimized && w !== window);
      if (!window || otherFocused) {
        const follow = this.followTarget({ ...windows, frontmost: target.pid }, null);
        if (follow === 'permission') {
          this.end('failed', 'failure', 'permission');
          return;
        }
        if (follow === 'ended') {
          if (!mine) {
            const all = await driver.windows({ background: true, targetPid: target.pid }).catch(() => null);
            if (!all || !current()) return;
            const hidden = all.apps.find((app) => app.pid === target.pid);
            if (hidden?.controlDenied) {
              this.end('failed', 'failure', 'permission');
              return;
            }
            const boundId = target.window.windowId;
            if (hidden?.windows.some((window) =>
              boundId === undefined || window.windowId === undefined || window.windowId === boundId,
            )) return;
          }
          this.submissions++;
          this.end('succeeded', 'detected');
          return;
        }
        if (!follow) return;
        const agentControlled = follow.pid === target.pid
          ? this.agentControlled
          : AUTOMATION_FLAGS.test(await driver.commandLine(follow.pid).catch(() => ''));
        if (!current()) return;
        const nextWindow = windows.apps.find((entry) => entry.pid === follow.pid)?.windows
          .find((w) => sameWindowIdentity(w, follow.window));
        const frame = nextWindow?.frame;
        if (windows.frontmost !== follow.pid || nextWindow?.minimized || !nextWindow?.focused || frame?.length !== 4) return;
        const still = await driver.qr(follow, frame).catch(() => ({ error: 'unavailable' as const }));
        if (!current()) {
          if (still && !('error' in still)) still.capture.jpeg.fill(0);
          return;
        }
        if (still && 'error' in still) return;
        this.target = follow;
        this.agentControlled = agentControlled;
        const stillQr = still ? qrContent(still.text) : null;
        if (still && stillQr) {
          this.showFoundQr(still, stillQr);
          return;
        }
        if (still) still.capture.jpeg.fill(0);
        await this.qrLeft(true, current);
        return;
      }
      if (window.minimized || windows.frontmost !== target.pid || !window.focused) return;
      const found = await driver.qr(target, window.frame).catch(() => ({ error: 'unavailable' as const }));
      if (!current()) {
        if (found && !('error' in found)) found.capture.jpeg.fill(0);
        return;
      }
      if (found && 'error' in found) return;
      const qr = found ? qrContent(found.text) : null;
      if (found && qr) {
        if (this.qrState === 'scan' && this.picture?.qr?.text === qr.text) {
          found.capture.jpeg.fill(0);
          return;
        }
        this.showFoundQr(found, qr);
        return;
      }
      found?.capture.jpeg.fill(0);
      await this.qrLeft(false, current);
    } finally {
      this.qrChecking = false;
    }
  }

  private showFoundQr(found: FoundQr, qr: InputHandoffQr): void {
    this.dropPicture();
    this.picture = { ...found.capture, qr };
    this.qrState = 'scan';
    this.failure = undefined;
    const target = this.target;
    if (target && this.qrBaseline) {
      this.qrBaseline = { ...this.qrBaseline, pid: target.pid, windowIndex: target.window.index, windowTitle: target.window.title };
    }
    this.publish('ready');
  }

  private async qrLeft(moved: boolean, current: () => boolean): Promise<void> {
    const step = await this.read().catch(() => null);
    if (!current()) return;
    const baseline = this.qrBaseline;
    if (step && actionable(step)) {
      this.submissions++;
      this.stepNumber++;
      this.present(step);
      return;
    }
    const navigated = moved || (!!step && !!baseline?.url && !!step.url && step.url !== baseline.url) ||
      (!!step && this.hintsMet(step));
    if (navigated) {
      this.submissions++;
      this.stepNumber++;
      if (step) {
        this.present(step);
        return;
      }
      this.end('succeeded', 'detected');
      return;
    }
    if (this.qrState === 'scanned') return;
    this.dropPicture();
    if (step) this.step = step;
    this.qrState = 'scanned';
    this.publish('ready');
  }

  private async submitPicture(
    picture: PictureStep,
    submission: InputHandoffSubmission,
    actor?: InputHandoffHolder,
  ): Promise<boolean> {
    this.busy = true;
    if (actor) this.holder = actor;
    this.clearFinishing();
    this.failure = undefined;
    this.publish('working');
    const before = await this.options.driver.windows().catch(() => null);
    let outcome: boolean | 'origin_changed' = false;
    try {
      outcome = await withDesktopTurn(() => this.performPicture(picture, submission));
    } catch {
      outcome = false;
    } finally {
      for (const key of Object.keys(submission.values)) delete submission.values[key];
    }
    try {
      if (this.ended) return true;
      if (outcome !== 'origin_changed') this.submissions++;
      if (outcome === true) this.answeredOn = actor ?? this.answeredOn;
      const failure: InputHandoffFailure | undefined = outcome === true ? undefined
        : outcome === 'origin_changed' ? 'origin_changed' : 'action_failed';
      await this.sleep(700);
      const windows = await this.options.driver.windows().catch(() => null);
      if (windows) {
        const follow = this.followTarget(windows, before);
        if (follow === 'permission') {
          this.end('failed', 'failure', 'permission');
          return true;
        }
        if (follow === 'ended') {
          this.end('succeeded', 'detected');
          return true;
        }
        if (follow) await this.useTarget(follow);
      }
      if (this.ended) return true;
      const step = await this.read().catch(() => null);
      if (step && actionable(step) && !this.pictureChosen) {
        this.stepNumber++;
        this.failure = failure;
        this.present(step, failure !== undefined);
        return true;
      }
      this.step = step;
      this.failure = failure;
      if (await this.showQr()) {
        this.publish('ready');
        return true;
      }
      if (step && readable(step) && !this.pictureChosen) {
        this.stepNumber++;
        this.present(step, failure !== undefined);
        return true;
      }
      this.stopQr();
      if (!(await this.showPicture())) {
        this.dropPicture();
        this.failure = 'picture_unavailable';
      }
      this.publish('ready');
    } finally {
      this.busy = false;
    }
    return true;
  }

  private async performPicture(
    picture: PictureStep,
    submission: InputHandoffSubmission,
  ): Promise<boolean | 'origin_changed'> {
    const driver = this.options.driver;
    const target = this.target;
    if (this.ended || !target || !driver.pointer) return false;
    const base = { pid: target.pid, window: target.window, windowFrame: picture.windowFrame };
    const action = submission.action;
    let result: NativeActResult;
    if (action.kind === 'tap') {
      const [x, y, w, h] = picture.area;
      result = await driver.pointer({ kind: 'tap', ...base, area: picture.area, point: [x + action.x * w, y + action.y * h] });
    } else {
      const typed = submission.values[INPUT_HANDOFF_PICTURE_TEXT_ID];
      const value = typeof typed === 'string' ? typed : '';
      if (!picture.field || (action.kind === 'fill' && !value)) return false;
      const secure = picture.field === 'password';
      result = await driver.pointer({ kind: 'type', ...base, value, submit: action.kind === 'submit', secure });
      if ('ok' in result && result.ok && secure && value && this.agentControlled) {
        const url = (this.unreadablePage ?? this.step)?.url;
        this.options.onSecretEntered?.({ pid: target.pid, ...(url ? { url } : {}) });
      }
    }
    if ('error' in result && result.error === 'moved') return 'origin_changed';
    return 'ok' in result && result.ok === true;
  }

  private clearFinishing(): void {
    if (this.finishingTimer) clearTimeout(this.finishingTimer);
    this.finishingTimer = undefined;
    this.finishingUntil = undefined;
  }

  private armWindowWatch(): void {
    if (this.ended) return;
    this.watchTimer = setTimeout(() => {
      void this.checkWindow().catch(() => undefined).finally(() => this.armWindowWatch());
    }, this.options.windowWatchMs ?? WINDOW_WATCH_MS);
    this.watchTimer.unref?.();
  }

  private watching(): boolean {
    if (this.ended || this.busy || this.phase !== 'ready' || this.qrState || !this.target) return false;
    if (this.holder && !this.directSignInOffered() && !this.awaitingHint) return false;
    if (this.picture) return !this.pictureChosen;
    return !!this.step && actionable(this.step) && !this.step.deviceCode;
  }

  private async checkWindow(): Promise<void> {
    if (!this.watching()) {
      this.watchList = null;
      this.fieldsGoneReads = 0;
      this.windowGoneReads = 0;
      return;
    }
    const driver = this.options.driver;
    const target = this.target!;
    if (this.guardedPage) this.options.onSecretEntered?.(this.guardedPage);
    const list = await driver.windows().catch(() => null);
    if (!list || !this.watching() || this.target !== target) return;
    const mine = list.apps.find((app) => app.pid === target.pid);
    if (mine?.controlDenied) {
      this.end('failed', 'failure', 'permission');
      return;
    }
    const previous = this.watchList;
    this.watchList = list;
    if (!previous) return;
    if (!mine) {
      const all = await driver.windows({ background: true }).catch(() => null);
      if (!this.watching() || this.target !== target) return;
      const entry = all?.apps.find((app) => app.pid === target.pid);
      if (entry?.controlDenied) this.end('failed', 'failure', 'permission');
      else if (all ? !entry || entry.windows.length === 0 : !(await driver.commandLine(target.pid).catch(() => 'unknown'))) this.noteWindowGone();
      return;
    }
    const identity = target.window.windowId;
    const matches = identity !== undefined ? mine.windows.filter((w) => w.windowId === identity) : [];
    const known = identity !== undefined ? (matches.length === 1 ? matches[0] : undefined)
      : mine.windows.find((w) => w.index === target.window.index && w.title === target.window.title)
        ?? mine.windows.find((w) => w.title === target.window.title);
    const window = known ?? (identity === undefined
      ? this.renamedWindow(mine.windows, previous.apps.find((app) => app.pid === target.pid)?.windows)
      : undefined);
    if (!window) {
      if (identity !== undefined && (matches.length > 1 || mine.windows.some((w) => w.windowId === undefined))) {
        this.windowGoneReads = 0;
      } else if (list.frontmost === target.pid) {
        this.noteWindowGone();
      }
      return;
    }
    this.windowGoneReads = 0;
    if (window.minimized) return;
    this.target = { ...target, window: windowRef(window) };
    const read = await this.read().catch(() => null);
    if (!read || read.pageMissing || !this.watching()) return;
    if (read === this.unsureRead) return;
    const step = settledForm(read, this.step) ? askingNothing(read) : read;
    if (this.picture) {
      if (actionable(step)) this.present(step, true);
      return;
    }
    if (!this.step) return;
    if (this.signInMode && this.pageUnknown(step) && !hasSecretField(step)) return;
    if (this.signInMode ? step.signIn || hasSecretField(step) : actionable(step)) {
      this.fieldsGoneReads = 0;
      this.awaitingHint = false;
      this.guardSignInPage(step);
      if (fieldShape(step) === fieldShape(this.step)) {
        this.step = step;
      } else if (!this.holder || !step.signIn) {
        this.present(step, true);
      }
      return;
    }
    if (++this.fieldsGoneReads < FIELDS_GONE_READS) return;
    if (!this.hintsMet(step)) {
      const waiting = this.hintsPending(step) && !actionable(this.shownStep(step));
      if (!waiting) this.step = step;
      const shown = this.step;
      const submissions = this.submissions;
      const scanning = !waiting
        ? await this.showQr()
        : list.frontmost === target.pid && window.focused && window.frame?.length === 4
          ? await this.showQr(window.frame, step)
          : false;
      if (this.ended || this.busy || this.phase !== 'ready') return;
      if (this.step !== shown || this.submissions !== submissions) {
        if (scanning) { this.stopQr(); this.dropPicture(); }
        return;
      }
      if (scanning) {
        this.step = step;
        this.publish('ready');
        return;
      }
      if (waiting) {
        this.fieldsGoneReads = 0;
        this.awaitingHint = true;
        return;
      }
    }
    this.present(step, true);
  }

  private renamedWindow<W extends { title: string }>(windows: W[], before: Array<{ title: string }> | undefined): W | undefined {
    if (before?.length !== windows.length || !before.some((w) => w.title === this.target?.window.title)) return undefined;
    const fresh = windows.filter((w) => !before.some((old) => old.title === w.title));
    return fresh.length === 1 ? fresh[0] : undefined;
  }

  private noteWindowGone(): void {
    if (++this.windowGoneReads < WINDOW_GONE_READS) return;
    if (this.options.completeWhen?.windowClosed) this.end('succeeded', 'detected');
    else this.end('failed', 'failure', 'target_gone');
  }

  private end(status: HandoffResult['status'], reason: HandoffEndReason, failure?: InputHandoffFailure): void {
    if (this.ended) return;
    this.ended = true;
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.releasePage();
    this.clearFinishing();
    this.stopQr();
    this.dropPicture();
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.failure = failure;
    const phase: InputHandoffPhase = status === 'succeeded' ? 'succeeded' : status === 'expired' ? 'expired'
      : status === 'cancelled' ? 'cancelled' : 'failed';
    this.publish(phase);
    this.options.finish({
      status,
      reason,
      steps: this.submissions,
      ...(failure ? { failure } : {}),
      ...(this.target ? { finalApp: this.target.app } : {}),
      ...(this.target?.window.title ? { finalWindow: this.target.window.title.slice(0, 200) } : {}),
      ...(this.step?.source.origin ? { finalOrigin: this.step.source.origin } : {}),
      ...(this.answeredOn ? { answeredOn: { ...this.answeredOn } } : {}),
      ...(this.ambiguousTitles ? { ambiguousTitles: this.ambiguousTitles } : {}),
      ...(this.shownLast ? { shown: this.shownLast } : {}),
      ...(this.fieldPlanUnmatched ? { fieldPlanUnmatched: true as const } : {}),
      ...(this.liveViewOpened ? { liveViewOpened: true as const } : {}),
    });
  }

  private async useTarget(target: HandoffTarget): Promise<void> {
    this.unreadablePage = null;
    if (this.target?.pid !== target.pid) {
      this.agentControlled = AUTOMATION_FLAGS.test(await this.options.driver.commandLine(target.pid));
    }
    this.target = target;
  }

  private async coverBeforeRestoring(): Promise<void> {
    const before = await this.readFirstStep(false);
    if (before && !before.pageMissing) this.guardSignInPage(before);
  }

  private async restoreTarget(target: HandoffTarget): Promise<boolean> {
    const driver = this.options.driver;
    if (!target.minimized || !driver.raise) return false;
    const raised = await withDesktopTurn(() => driver.raise!(target)).catch(() => null);
    return !!raised && !('error' in raised) && raised.activated !== false;
  }

  private async readFirstStep(restored: boolean): Promise<ExtractedStep | null> {
    const deadline = this.now() + (restored ? RESTORED_PAGE_WAIT_MS : BROWSER_PAGE_WAIT_MS);
    let shown: ExtractedStep | null = null;
    let previous: ExtractedStep | null = null;
    for (;;) {
      const step = await this.read().catch(() => null);
      if (restored && shown && step && !step.pageMissing && pageOf(step) !== pageOf(shown)) return shown;
      if (restored && step && !step.pageMissing && readable(step) && step.signature === previous?.signature) shown = step;
      previous = step;
      const waiting = restored ? !step || !actionable(step) : !!step?.pageMissing;
      if (!waiting || this.ended || this.now() >= deadline) return step;
      await this.sleep(350);
      if (restored && !step && this.target) {
        const pid = this.target.pid;
        const list = await this.options.driver.windows().catch(() => null);
        const identity = this.target.window.windowId;
        const windows = list?.apps.find((app) => app.pid === pid)?.windows ?? [];
        const matches = identity !== undefined ? windows.filter((w) => w.windowId === identity) : [];
        const window = identity !== undefined ? (matches.length === 1 ? matches[0] : undefined)
          : windows.find((w) => w.focused && !w.minimized);
        if (window) this.target = { ...this.target, window: windowRef(window) };
      }
    }
  }

  private async read(): Promise<ExtractedStep | null> {
    if (!this.target) return null;
    const raw = await this.options.driver.snapshot(this.target.pid, this.target.window);
    if ('error' in raw) return null;
    this.target = { ...this.target, window: { ...this.target.window, index: raw.window.index, title: raw.window.title } };
    this.unreadablePage = null;
    let step: ExtractedStep;
    this.unsureRead = null;
    try {
      step = extractStep(raw as NativeAxSnapshot);
      const kept = this.keptHidden(raw as NativeAxSnapshot);
      if (!kept && this.lostHiddenOnly(step)) this.unsureRead = step;
      step = kept ?? step;
    } catch (error) {
      if (error instanceof IncompleteFormError) {
        this.unreadablePage = error.page;
        this.guardSignInPage(error.page);
      }
      throw error;
    }
    if (this.options.fields && !this.fieldPlanRetired && step.shown.length) {
      const surface = JSON.stringify([raw.pid, raw.window.title, step.url]);
      this.fieldPlanSurface ??= surface;
      if (surface === this.fieldPlanSurface && applyFieldPlan(step, this.options.fields)) {
        this.fieldPlanUnmatched = false;
      } else {
        if (this.submissions === 0) this.fieldPlanUnmatched = true;
        if (this.asked || this.submissions > 0) this.fieldPlanRetired = true;
      }
    }
    if (step.pageMissing && !this.ended) {
      const pid = this.target.pid;
      if (await this.options.driver.exposePage?.(pid, true).catch(() => false)) {
        if (this.pageExposedOn !== pid) this.releasePage();
        this.pageExposedOn = pid;
      }
      if (this.ended) this.releasePage();
    }
    return step;
  }

  private keptHidden(raw: NativeAxSnapshot): ExtractedStep | undefined {
    const current = this.step;
    if (!current?.hiddenFields?.length) return undefined;
    const fresh = extractStep(raw, new Set(current.hiddenFields));
    const page = (url: string | undefined) => url?.split('#')[0];
    if (page(fresh.url) !== page(current.url)) return undefined;
    const unnamed = (identity: string) => {
      const [domId, fp, , place, frameOrigin] = JSON.parse(identity) as unknown[];
      return JSON.stringify([domId, fp, place, frameOrigin]);
    };
    const fields = (step: ExtractedStep) => [...step.bindings.values()]
      .flatMap<{ identity: string }>((binding) => binding.kind !== 'text' ? [] : (binding.segments ?? [binding]))
      .map((field) => unnamed(field.identity))
      .sort();
    return JSON.stringify(fields(fresh)) === JSON.stringify(fields(current)) ? fresh : undefined;
  }

  private lostHiddenOnly(fresh: ExtractedStep): boolean {
    const current = this.step;
    const hidden = current?.hiddenTaken ?? 0;
    if (!current || !hidden || !fresh.hiddenCandidates || fresh.url?.split('#')[0] !== current.url?.split('#')[0]) return false;
    if (this.hintsMet(fresh)) return false;
    const plain = (step: ExtractedStep) => [...step.bindings.values()]
      .flatMap<{ identity: string }>((binding) => binding.kind !== 'text' ? [] : (binding.segments ?? [binding]))
      .map((field) => JSON.parse(field.identity) as unknown[]);
    const key = ([domId, fp, , , frameOrigin]: unknown[]) => JSON.stringify([domId, fp, frameOrigin]);
    const left = plain(current);
    for (const field of plain(fresh)) {
      const at = left.findIndex((candidate) => key(candidate) === key(field));
      if (at < 0) return false;
      left.splice(at, 1);
    }
    if (left.length !== hidden) return false;
    const candidates = [...fresh.hiddenCandidates];
    return left.every(([domId, fp]) => {
      const at = candidates.indexOf(JSON.stringify([domId ?? null, fp]));
      if (at < 0) return false;
      candidates.splice(at, 1);
      return true;
    });
  }

  private pageUnknown(step: ExtractedStep): boolean {
    return !!step.pageMissing || (!step.url && isBrowserBundle(this.target?.bundleId ?? ''));
  }

  private releasePage(): void {
    if (this.pageExposedOn === undefined) return;
    const pid = this.pageExposedOn;
    this.pageExposedOn = undefined;
    void this.options.driver.exposePage?.(pid, false).catch(() => false);
  }

  private async act(binding: ControlBinding, kind: NativeActKind, value?: string, allowFocusAdvance = false): Promise<boolean> {
    if (this.ended || !this.target) return false;
    const request = { pid: this.target.pid, window: this.target.window, ref: binding.ref, fp: binding.fp, kind, ...(value !== undefined ? { value } : {}), ...(allowFocusAdvance ? { allowFocusAdvance: true } : {}) };
    let result: NativeActResult = await this.options.driver.act(request);
    if (!('ok' in result && result.ok) && 'error' in result && result.error === 'stale') {
      const fresh = await this.options.driver.snapshot(this.target.pid, this.target.window);
      if ('error' in fresh) return false;
      const again = binding.kind === 'text' ? extractStep(fresh, new Set(this.step?.hiddenFields ?? [])) : null;
      const matches = binding.kind === 'text' && again
        ? [...again.bindings.values()].filter(candidate => candidate.kind === 'text' &&
          candidate.identity === binding.identity && candidate.secure === (binding.nativeSecure ?? binding.secure))
        : fresh.nodes.filter((node) => node.fp === binding.fp);
      if (matches.length !== 1 || this.ended) return false;
      if (again && this.step) {
        const valid = new Set(again.hiddenFields ?? []);
        const kept = (this.step.hiddenFields ?? []).filter((key) => valid.has(key));
        this.step.hiddenFields = kept.length ? kept : undefined;
      }
      result = await this.options.driver.act({ ...request, ref: matches[0].ref, window: { ...request.window, index: fresh.window.index, title: fresh.window.title } });
    }
    return 'ok' in result && result.ok === true;
  }

  private async pressSettled(binding: ControlBinding & { kind: 'press' }): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await this.act(binding, 'press')) return true;
      await this.sleep(300);
    }
    return false;
  }

  private async sameSurface(step: ExtractedStep): Promise<boolean> {
    if (!this.target) return false;
    const raw = await this.options.driver.snapshot(this.target.pid, this.target.window);
    if ('error' in raw || raw.window.title !== this.target.window.title) return false;
    return extractStep(raw).source.origin === step.source.origin;
  }

  private async sameFields(step: ExtractedStep): Promise<boolean | 'origin_changed'> {
    if (!this.target) return false;
    const raw = await this.options.driver.snapshot(this.target.pid, this.target.window);
    if ('error' in raw) return false;
    type FieldTarget = { ref: string; identity: string; secure: boolean; nativeSecure?: boolean };
    const fields = (candidate: ExtractedStep) => [...candidate.bindings.values()].flatMap<FieldTarget>(binding =>
      binding.kind !== 'text' ? [] : (binding.segments ?? [binding]),
    );
    const identity = (field: FieldTarget) =>
      JSON.stringify([field.identity, field.nativeSecure ?? field.secure]);
    const expected = fields(step);
    const current = extractStep(raw, new Set(step.hiddenFields ?? []));
    if (raw.window.title !== this.target.window.title || current.source.origin !== step.source.origin || current.url !== step.url) return 'origin_changed';
    const actual = fields(current);
    const byIdentity = new Map(actual.map(field => [identity(field), field]));
    if (expected.length !== actual.length || byIdentity.size !== actual.length ||
      new Set(expected.map(identity)).size !== expected.length || expected.some(field => !byIdentity.has(identity(field)))) return false;
    for (const field of expected) field.ref = byIdentity.get(identity(field))!.ref;
    step.hiddenFields = current.hiddenFields;
    step.hiddenTaken = current.hiddenTaken;
    return true;
  }

  private async perform(step: ExtractedStep, submission: InputHandoffSubmission): Promise<boolean | 'origin_changed'> {
    if (this.ended) return false;
    let lastText: (ControlBinding & { kind: 'text' }) | undefined;
    let lastTextWasSplitCode = false;
    let secretEntered = false;
    const initialCheck = await this.sameFields(step);
    if (initialCheck !== true) return initialCheck;
    for (const [id, binding] of step.bindings) {
      if (binding.kind !== 'text' || !binding.segments || !Object.hasOwn(submission.values, id)) continue;
      const value = submission.values[id];
      if (typeof value !== 'string' || Array.from(value).length !== binding.segments.reduce((sum, segment) => sum + segment.length, 0)) return false;
    }
    for (const control of step.shown) {
      if (!Object.hasOwn(submission.values, control.id)) continue;
      const value = submission.values[control.id];
      const binding = step.bindings.get(control.id);
      if (binding?.kind !== 'text' || typeof value !== 'string') return false;
      const check = await this.sameFields(step);
      if (check !== true) return check;
      if (binding.segments) {
        const characters = Array.from(value);
        let offset = 0;
        for (const segment of binding.segments) {
          const check = await this.sameFields(step);
          if (check !== true) return check;
          if (!(await this.act({ ...segment, kind: 'text' }, 'text', characters.slice(offset, offset + segment.length).join(''), segment.length === 1))) return false;
          offset += segment.length;
        }
      } else if (!(await this.act(binding, 'text', value))) return false;
      if (binding.secure && !secretEntered) {
        secretEntered = true;
        if (this.agentControlled && this.target) {
          this.options.onSecretEntered?.({ pid: this.target.pid, ...(step.url ? { url: step.url } : {}) });
        }
      }
      lastText = binding.segments?.length ? { ...binding.segments[binding.segments.length - 1], kind: 'text' } : binding;
      lastTextWasSplitCode = !!binding.segments?.length;
      await this.sleep(60);
    }
    if (this.options.fields && !(await this.sameSurface(step))) return true;
    if (await this.sameFields(step) !== true) {
      if (lastTextWasSplitCode) return true;
      const next = await this.read();
      return !!next && !actionable(next) && !this.pageUnknown(next);
    }
    const primary = step.controls.find((control) => control.kind === 'button' && control.primary);
    const button = primary && step.bindings.get(primary.id);
    if (button?.kind === 'press') return this.pressSettled(button);
    const firstShown = step.shown.find((control) => control.kind === 'text');
    const field = lastText ?? (firstShown && step.bindings.get(firstShown.id));
    return !!field && field.kind === 'text' && this.act(field, 'key', 'return');
  }

  private async awaitSettled(previous: string, before: NativeWindowList | null): Promise<ExtractedStep | 'ended'> {
    const deadline = this.now() + (this.options.settleTimeoutMs ?? 15_000);
    const start = this.now();
    let last: ExtractedStep | null = null;
    let stableReads = 0;
    await this.sleep(400);
    while (!this.ended) {
      const windows = await this.options.driver.windows().catch(() => null);
      if (windows) {
        const asks = last ? actionable(last) : !!this.step && actionable(this.step);
        const follow = this.followTarget(windows, before, asks);
        if (follow === 'permission') {
          this.end('failed', 'failure', 'permission');
          return 'ended';
        }
        if (follow === 'ended') return 'ended';
        if (follow && (follow.pid !== this.target?.pid || follow.window.index !== this.target?.window.index ||
            follow.window.title !== this.target?.window.title || follow.window.windowId !== this.target?.window.windowId)) {
          await this.useTarget(follow);
          last = null;
          stableReads = 0;
        }
      }
      const step = await this.read().catch(() => null);
      if (step) {
        if (last && last.signature === step.signature) stableReads++;
        else stableReads = 0;
        last = step;
        const changed = step.signature !== previous;
        if (stableReads >= 1 && !step.pageMissing && (changed || this.now() - start >= 4000)) return step;
      }
      if (this.now() >= deadline) {
        if (last) return last;
        throw new Error('INPUT_HANDOFF_UNREADABLE');
      }
      await this.sleep(350);
    }
    return last ?? 'ended';
  }

  private followTarget(list: NativeWindowList, before: NativeWindowList | null, currentAsks = false): HandoffTarget | 'ended' | 'permission' | null {
    const current = this.target;
    if (!current) return null;
    const hints = this.options.completeWhen;
    const app = (pid: number) => list.apps.find((entry) => entry.pid === pid);
    const mine = app(current.pid);
    if (mine?.controlDenied) return 'permission';
    const toTarget = (entry: NativeWindowList['apps'][number], window: NativeWindowList['apps'][number]['windows'][number]): HandoffTarget | null => {
      if (current.window.windowId !== undefined && window.windowId === undefined) return null;
      return { pid: entry.pid, app: entry.app, bundleId: entry.bundleId, window: windowRef(window) };
    };
    if (list.frontmost !== current.pid && list.frontmost !== this.options.hostPid) {
      const front = app(list.frontmost);
      const window = front?.windows.find((w) => w.focused && !w.minimized) ?? front?.windows.find((w) => !w.minimized);
      const unchanged = !!window && !!before?.apps.find((entry) => entry.pid === list.frontmost)?.windows
        .some((w) => w.index === window.index && w.title === window.title);
      if (front && window && !(currentAsks && unchanged)) return toTarget(front, window);
    }
    const matches = mine?.windows.filter((w) => sameWindowIdentity(w, current.window)) ?? [];
    if (current.window.windowId !== undefined && (matches.length > 1 ||
        (!matches.length && mine?.windows.some((w) => w.windowId === undefined)))) return null;
    const sameWindow = current.window.windowId !== undefined ? (matches.length === 1 ? matches[0] : undefined)
      : matches[0] ?? mine?.windows.find((w) => w.title === current.window.title);
    const focused = mine?.windows.find((w) => w.focused && !w.minimized);
    if (focused && focused !== sameWindow) {
      const existedBefore = before?.apps.find((entry) => entry.pid === current.pid)?.windows
        .some((w) => w.title === focused.title && w.index === focused.index);
      if (!existedBefore || !sameWindow) return toTarget(mine!, focused);
    }
    if (sameWindow) return sameWindow.title !== current.window.title || sameWindow.index !== current.window.index
      ? toTarget(mine!, sameWindow) : null;
    if (hints?.windowClosed && this.initial && current.pid === this.initial.pid &&
        current.window.title === this.initial.window.title) return 'ended';
    if (mine) {
      const next = mine.windows.find((w) => w.focused && !w.minimized) ?? mine.windows.find((w) => !w.minimized);
      if (next) return toTarget(mine, next);
    }
    const origin = this.initial && app(this.initial.pid);
    if (origin && origin.pid !== current.pid) {
      const next = origin.windows.find((w) => w.focused && !w.minimized) ?? origin.windows.find((w) => !w.minimized);
      if (next) return toTarget(origin, next);
    }
    return 'ended';
  }
}
