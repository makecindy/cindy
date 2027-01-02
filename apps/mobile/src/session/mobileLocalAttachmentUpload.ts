import { beginOutboxUpload } from '@/session/outboxUploadProgress';
import { i18n } from '@/i18n';
import { nextFileTrace } from '@/debug/fileDiagnostics';
import { mobileDebugEnabled, mobileDebugLog } from '@/debug/mobileDebugLog';
import type { UploadFailurePoint } from '@/debug/uploadFailureEvidence';
import type { RemoteSerializedAttachment } from '@/session/types';
import type { MobileImagePreprocessInput, MobileImagePreprocessOutput } from '@/session/mobileImagePreprocess';
import type { AnnotationStroke } from '@/session/imageAnnotationModel';
import { pendingUploadProgressPercent } from '@/session/attachments';
import { registerAdoptedInFlightUpload } from './inFlightUploadAdoption';
import { MobileImageWorkCancelledError } from './mobileImageWorkQueue';

export type MobileLocalAttachmentKind = 'image' | 'file';

export interface AttachmentUploadTiming {
  trace: number;
  startedAt: number;
  transfer?: { route: 'peer' | 'encrypted' | 'oss'; startedAt: number };
}

function startTiming(kind: MobileLocalAttachmentKind, picker?: { pickedAt: number; ms: number }): AttachmentUploadTiming | undefined {
  if (kind !== 'file' || !mobileDebugEnabled()) return;
  const trace = nextFileTrace();
  if (picker) mobileDebugLog('debug', 'files', 'attachment picker', { trace, ms: picker.ms });
  return { trace, startedAt: picker?.pickedAt ?? performance.now() };
}

export interface MobileLocalAttachmentUploadCandidate {
  kind: MobileLocalAttachmentKind;
  uri: string;
  name: string;
  attachmentScopeKey?: string;
  sharedTaskId?: string;
  deviceId?: string;
  attachmentScopeGeneration?: number;
  mimeType?: string;
  size: number;
  width?: number | null;
  height?: number | null;
  resolve?: (signal?: AbortSignal) => Promise<Partial<Pick<
    MobileLocalAttachmentUploadCandidate,
    'uri' | 'name' | 'mimeType' | 'size' | 'width' | 'height' | 'skipPreprocess'
  >>>;
  skipPreprocess?: boolean;
  cleanupLocalUris?: (uris: readonly string[]) => Promise<void>;
  sourceId?: string;
  incomingShareOrder?: { batchId: string; index: number };
  annotation?: {
    strokes: AnnotationStroke[];
    sourceUri: string;
    sourceMimeType: string;
    baseAnnotated?: boolean;
  };
  replacesAttachmentId?: string;
  onAbandoned?: () => void;
  onConsumed?: () => void;
}

export interface PendingLocalAttachmentUpload {
  localId: string;
  kind: MobileLocalAttachmentKind;
  previewUri: string;
  name: string;
  size: number;
  sourceId?: string;
  failed?: boolean;
  retryableFailure?: boolean;
  hashPercent?: number;
  stalled?: boolean;
  progress?: PendingLocalAttachmentUploadProgress;
  uploaded?: boolean;
}

export interface PendingLocalAttachmentUploadProgress {
  loaded: number;
  total: number;
}

export interface MobileLocalAttachmentUploadDeps {
  preprocess(input: MobileImagePreprocessInput, options: { signal?: AbortSignal }): Promise<MobileImagePreprocessOutput>;
  statSize(uri: string): Promise<number>;
  assertSize(size: number, candidate: MobileLocalAttachmentUploadCandidate): void;
  upload(
    candidate: { name: string; size: number; mimeType?: string; sharedTaskId?: string; deviceId?: string },
    fileUri: string,
    opts: {
      token: string;
      signal?: AbortSignal;
      isAdopted?: () => boolean;
      timing?: AttachmentUploadTiming;
      onPreparationProgress?: (hashedBytes?: number) => void;
      onProgress?: (loaded: number, total: number) => void;
      restartProgress?: () => (loaded: number, total: number) => void;
      at?: UploadFailurePoint;
    },
  ): Promise<RemoteSerializedAttachment>;
  discard(attachment: RemoteSerializedAttachment, token?: string | null): void;
  onPendingChange(pending: readonly PendingLocalAttachmentUpload[]): void;
  onUploaded(
    attachment: RemoteSerializedAttachment,
    candidate: MobileLocalAttachmentUploadCandidate,
    uploadedUri: string,
    localId: string,
    localUris: readonly string[],
    isActive: () => boolean,
  ): void | Promise<void>;
  onFailed(error: unknown, localId: string, candidate: MobileLocalAttachmentUploadCandidate, at: UploadFailurePoint): void;
  isRetryableError?(error: unknown): boolean;
}

export interface PreparedOutboxAttachment {
  localId: string;
  source: MobileLocalAttachmentUploadCandidate;
}
export interface MobileAttachmentHandoffReleaseOptions {
  adopt?: (localId: string) => { key: string; prefix: string } | null;
}

export interface MobileAttachmentHandoff {
  prepare(): Promise<PreparedOutboxAttachment[]>;
  finishPickerUploads(onSettled: (localId: string, outcome: TaskOutcome) => void): Promise<void>;
  release(commit: boolean, options?: MobileAttachmentHandoffReleaseOptions): void;
}

export interface MobileLocalAttachmentUploadController {
  beginHandoff(): MobileAttachmentHandoff;
  isRetainingUri(uri: string): boolean;
  waitForDelivering(): Promise<void>;
  enqueue(
    candidates: readonly MobileLocalAttachmentUploadCandidate[],
    opts: { token: string | Promise<string | null>; picker?: { pickedAt: number; ms: number } },
  ): void;
  remove(localId: string): void;
  retry(localId: string, opts: { token: string | Promise<string | null> }): void;
  removeAll(): void;
  waitForIdle(): Promise<{ failedCount: number }>;
  hasPending(): boolean;
  pendingCount(): number;
  claim(localIds: readonly string[]): void;
  unclaim(localIds: readonly string[]): void;
  claimableTasks(): Array<{ localId: string; failed: boolean; retryableFailure?: boolean; kind: MobileLocalAttachmentKind; previewUri: string; name: string; incomingShareOrder?: MobileLocalAttachmentUploadCandidate['incomingShareOrder'] }>;
  dispose(): void;
}

const MAX_CONCURRENT_UPLOADS = 3;
const FILE_PROGRESS_NOTICE_MS = 30_000;

export function isCameraUnavailableOnSimulator(
  platformOs: string,
  documentDirectory: string | null | undefined,
): boolean {
  if (platformOs !== 'ios') return false;
  return (documentDirectory ?? '').includes('/CoreSimulator/');
}

type TaskOutcome = 'uploaded' | 'failed' | 'discarded';

interface UploadTask {
  localId: string;
  timing?: AttachmentUploadTiming;
  candidate: MobileLocalAttachmentUploadCandidate;
  token: string | Promise<string | null>;
  state: 'queued' | 'running' | 'failed';
  retryableFailure?: boolean;
  hashPercent?: number;
  stalled?: boolean;
  progress?: PendingLocalAttachmentUploadProgress;
  uploaded?: boolean;
  discarded: boolean;
  claimed: boolean;
  abort: AbortController;
  localUris: Set<string>;
  prepared?: Promise<MobileLocalAttachmentUploadCandidate>;
  preparePhase?: 'source' | 'preprocess';
  handoff?: { promise: Promise<void>; resolve(): void };
  uploadPromise?: Promise<RemoteSerializedAttachment>;
  uploadToken?: string | null;
  adopted?: boolean;
  outboxProgress?: ReturnType<typeof beginOutboxUpload>;
  delivering?: boolean;
  abandonNotified?: boolean;
  resolvedSource?: MobileLocalAttachmentUploadCandidate;
  outcome: Promise<TaskOutcome>;
  resolveOutcome: (outcome: TaskOutcome) => void;
}

function createOutcome(): { outcome: Promise<TaskOutcome>; resolveOutcome: (outcome: TaskOutcome) => void } {
  let resolveOutcome!: (outcome: TaskOutcome) => void;
  const outcome = new Promise<TaskOutcome>((resolve) => {
    resolveOutcome = resolve;
  });
  return { outcome, resolveOutcome };
}

export function createMobileLocalAttachmentUploadController(
  deps: MobileLocalAttachmentUploadDeps,
): MobileLocalAttachmentUploadController {
  const tasks = new Map<string, UploadTask>();
  let seq = 0;
  let runningCount = 0;
  let disposed = false;

  function notifyPending(): void {
    const pending: PendingLocalAttachmentUpload[] = [];
    for (const task of tasks.values()) {
      if (task.discarded || task.claimed) continue;
      pending.push({
        localId: task.localId,
        kind: task.candidate.kind,
        previewUri: task.resolvedSource?.uri || task.candidate.uri,
        name: task.candidate.name,
        size: task.candidate.size,
        sourceId: task.candidate.sourceId,
        failed: task.state === 'failed' || undefined,
        retryableFailure: task.state === 'failed' && task.retryableFailure ? true : undefined,
        hashPercent: task.hashPercent,
        stalled: task.stalled,
        progress: task.state === 'running' && task.progress ? { ...task.progress } : undefined,
        uploaded: task.state === 'running' && task.uploaded ? true : undefined,
      });
    }
    deps.onPendingChange(pending);
  }

  function pump(): void {
    if (runningCount >= MAX_CONCURRENT_UPLOADS) return;
    for (const task of tasks.values()) {
      if (task.state !== 'queued') continue;
      task.state = 'running';
      runningCount += 1;
      void runTask(task);
      if (runningCount >= MAX_CONCURRENT_UPLOADS) return;
    }
  }

  function notifyAbandoned(task: UploadTask): void {
    if (task.abandonNotified) return;
    task.abandonNotified = true;
    try {
      task.candidate.onAbandoned?.();
    } catch {
    }
  }

  function cleanupTaskLocalUris(task: UploadTask, keepOriginal: boolean): void {
    if (task.handoff) {
      void task.handoff.promise.then(() => cleanupTaskLocalUris(task, keepOriginal));
      return;
    }
    if (!keepOriginal) notifyAbandoned(task);
    if (keepOriginal) task.prepared = undefined;
    const cleanup = task.candidate.cleanupLocalUris;
    if (!cleanup) return;
    task.resolvedSource = undefined;
    const originalUri = task.candidate.uri;
    const uris = [...task.localUris].filter((uri) => !keepOriginal || uri !== originalUri);
    task.localUris = keepOriginal ? new Set([originalUri]) : new Set();
    if (uris.length > 0) void cleanup(uris).catch(() => undefined);
  }

  function discardTask(task: UploadTask) {
    task.discarded = true;
    if (task.state === 'queued' || task.state === 'failed') {
      tasks.delete(task.localId);
      cleanupTaskLocalUris(task, false);
    }
    if (!task.handoff || task.state === 'running') task.abort.abort();
    task.resolveOutcome('discarded');
  }

  function prepareTaskSource(task: UploadTask): Promise<MobileLocalAttachmentUploadCandidate> {
    if (task.prepared) return task.prepared;
    const taskSignal = task.abort.signal;
    const preparationAbort = process.env.EXPO_OS === 'android' ? new AbortController() : undefined;
    const cancelPreparation = () => preparationAbort?.abort();
    if (preparationAbort) {
      if (taskSignal.aborted) cancelPreparation();
      else taskSignal.addEventListener('abort', cancelPreparation, { once: true });
    }
    const signal = preparationAbort?.signal ?? taskSignal;
    let expired = false;
    let preparation!: Promise<MobileLocalAttachmentUploadCandidate>;
    let rejectTimeout!: (error: Error) => void;
    const timeout = new Promise<never>((_resolve, reject) => { rejectTimeout = reject; });
    const timer = setTimeout(() => {
      expired = true;
      rejectTimeout(new Error(i18n.t('composer.upload.timeout')));
      cancelPreparation();
    }, 180_000);
    const step = <T>(value: Promise<T>): Promise<T> => Promise.race([
      value.then((result) => {
        if (expired || task.prepared !== preparation || (task.discarded && !task.handoff)) {
          const uri = (result as { uri?: string })?.uri;
          if (uri && uri !== task.candidate.uri) void task.candidate.cleanupLocalUris?.([uri]).catch(() => undefined);
          throw new Error(i18n.t('composer.upload.cancelled'));
        }
        return result;
      }), timeout,
    ]);
    preparation = (async () => {
    try {
    task.preparePhase = 'source';
    let source = task.candidate;
    if (source.resolve) {
      source = { ...source, ...(await step(source.resolve(signal))) };
    }
    task.resolvedSource = source;
    task.localUris.add(source.uri);
    if (!disposed && !task.discarded && source.uri !== task.candidate.uri) notifyPending();
    const sourceSize = source.size > 0
      ? source.size
      : await step(deps.statSize(source.uri));
    task.preparePhase = 'preprocess';
    const prepared = source.kind === 'image' && !source.skipPreprocess
      ? await step(deps.preprocess({
        uri: source.uri,
        name: source.name,
        mimeType: source.mimeType,
        size: sourceSize,
        width: source.width,
        height: source.height,
      }, { signal }))
      : {
        uri: source.uri,
        name: source.name,
        mimeType: source.mimeType,
        size: sourceSize,
      };
    task.localUris.add(prepared.uri);
    const size = prepared.size > 0
      ? prepared.size
      : prepared.uri === source.uri
        ? sourceSize
        : await step(deps.statSize(prepared.uri));
    deps.assertSize(size, task.candidate);
    return { ...source, ...prepared, size, resolve: undefined, skipPreprocess: true };
    } catch (error) {
      if (error instanceof MobileImageWorkCancelledError) {
        throw new Error(i18n.t('composer.upload.cancelled'));
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (preparationAbort) taskSignal.removeEventListener('abort', cancelPreparation);
    }
    })();
    task.prepared = preparation;
    return preparation;
  }

  async function runTask(task: UploadTask): Promise<void> {
    await Promise.resolve();
    let outcome: TaskOutcome = 'failed';
    const signal = task.abort.signal;
    let rejectWait!: (error: Error) => void;
    let timedOut = false;
    const interrupted = new Promise<never>((_resolve, reject) => { rejectWait = reject; });
    const onAbort = () => rejectWait(new Error(i18n.t(timedOut ? 'composer.upload.timeout' : 'composer.upload.cancelled')));
    signal.addEventListener('abort', onAbort);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const armTimeout = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        task.abort.abort();
      }, 180_000);
    };
    armTimeout();
    const step = <T>(value: T | Promise<T>, late?: (result: T) => void): Promise<T> => Promise.race([
      Promise.resolve(value).then((result) => {
        if (signal.aborted) late?.(result);
        return result;
      }),
      interrupted,
    ]);
    let uploadedAttachment: RemoteSerializedAttachment | undefined;
    let uploadToken: string | null = null;
    let reportingProgress = false;
    let noticeTimer: ReturnType<typeof setTimeout> | undefined;
    let lastActivity = performance.now();
    const checkActivity = () => {
      if (disposed || task.discarded || signal.aborted) return;
      const remaining = FILE_PROGRESS_NOTICE_MS - (performance.now() - lastActivity);
      if (remaining > 0) {
        noticeTimer = setTimeout(checkActivity, remaining);
        return;
      }
      task.stalled = true;
      if (!task.claimed) notifyPending();
    };
    const markActivity = () => {
      if (task.candidate.kind !== 'file' || disposed || task.discarded || signal.aborted) return false;
      lastActivity = performance.now();
      const resumed = task.stalled === true;
      if (noticeTimer === undefined || resumed) noticeTimer = setTimeout(checkActivity, FILE_PROGRESS_NOTICE_MS);
      task.stalled = undefined;
      return resumed;
    };
    markActivity();
    let progressSegment = 0;
    let highestLoaded = -1;
    const progressReporter = (segment: number) => (loaded: number, total: number) => {
      if (task.outboxProgress && segment === progressSegment) return task.outboxProgress.onProgress(loaded, total);
      if (segment !== progressSegment || !reportingProgress || disposed || task.discarded || signal.aborted) return;
      const next = { loaded: Math.min(loaded, total), total };
      const percent = pendingUploadProgressPercent(next);
      const advanced = percent !== null && next.loaded > highestLoaded;
      if (advanced) highestLoaded = next.loaded;
      const resumed = advanced && markActivity();
      if (!resumed && percent === pendingUploadProgressPercent(task.progress)) return;
      task.progress = percent === null ? undefined : next;
      if (!task.claimed) notifyPending();
    };
    const restartProgress = () => {
      progressSegment += 1;
      highestLoaded = -1;
      if (reportingProgress && (markActivity() || task.progress)) {
        task.progress = undefined;
        if (!disposed && !task.discarded && !task.claimed) notifyPending();
      }
      if (task.outboxProgress) task.outboxProgress.onProgress = task.outboxProgress.restartProgress();
      return progressReporter(progressSegment);
    };
    task.progress = undefined;
    task.uploaded = false;
    let at: UploadFailurePoint | undefined = { phase: 'token' };
    try {
      if (signal.aborted) onAbort();
      const token = uploadToken = await step(task.token);
      if (token) at = undefined;
      if (!token) {
        throw new Error(task.candidate.kind === 'image'
          ? i18n.t('composer.upload.sessionExpiredImage')
          : i18n.t('composer.upload.sessionExpiredFile'));
      }
      if (task.discarded) {
        outcome = 'discarded';
        return;
      }
      const prepared = await step(prepareTaskSource(task));
      const source = task.resolvedSource ?? prepared;
      const size = prepared.size;
      if (task.discarded) {
        outcome = 'discarded';
        return;
      }
      clearTimeout(timer);
      reportingProgress = true;
      if (markActivity() && !task.claimed) notifyPending();
      const onPreparationProgress = (hashedBytes?: number) => {
        if (!reportingProgress || disposed || task.discarded || signal.aborted) return;
        const percent = hashedBytes === undefined ? undefined : Math.floor(hashedBytes / size * 100);
        if (!markActivity() && task.hashPercent === percent) return;
        task.hashPercent = percent;
        if (!task.claimed) notifyPending();
      };
      at = { phase: 'upload' };
      const uploadPromise = deps.upload(
        { name: prepared.name, size, mimeType: prepared.mimeType || undefined, ...(source.sharedTaskId ? { sharedTaskId: source.sharedTaskId } : {}), ...(source.deviceId ? { deviceId: source.deviceId } : {}) },
        prepared.uri,
        {
          token, signal, timing: task.timing, isAdopted: () => task.adopted === true,
          onProgress: progressReporter(progressSegment), restartProgress,
          onPreparationProgress: source.kind === 'file' ? onPreparationProgress : undefined,
          at,
        },
      );
      task.uploadPromise = uploadPromise;
      task.uploadToken = token;
      const attachment = uploadedAttachment = await step(uploadPromise, (late) => {
        if (!task.adopted) deps.discard(late, token);
      });
      reportingProgress = false;
      if (task.adopted) {
        uploadedAttachment = undefined;
        outcome = 'discarded';
        return;
      }
      armTimeout();
      task.uploaded = true;
      at = { phase: 'retain' };
      const resumed = markActivity();
      if (!disposed && !task.discarded && !task.claimed && (resumed || pendingUploadProgressPercent(task.progress) !== 100)) notifyPending();
      if (task.handoff) await task.handoff.promise;
      if (task.adopted) {
        uploadedAttachment = undefined;
        outcome = 'discarded';
        return;
      }
      task.delivering = true;
      if (task.discarded) {
        deps.discard(attachment, token);
        outcome = 'discarded';
      } else {
        await step(Promise.resolve(deps.onUploaded(
          attachment,
          source,
          prepared.uri,
          task.localId,
          [...task.localUris],
          () => !disposed && !task.discarded && !signal.aborted,
        )), () => deps.discard(attachment, token));
        if (disposed || task.discarded) {
          deps.discard(attachment, token);
          outcome = 'discarded';
        } else {
          outcome = 'uploaded';
          try { task.candidate.onConsumed?.(); } catch { }
        }
      }
    } catch (err) {
      const failedAt: UploadFailurePoint = at ? { ...at } : { phase: task.preparePhase ?? 'source' };
      clearTimeout(noticeTimer);
      reportingProgress = false;
      task.progress = undefined;
      if (!task.adopted && uploadedAttachment) deps.discard(uploadedAttachment, uploadToken);
      if (task.handoff) await task.handoff.promise;
      if (task.discarded || task.adopted) {
        outcome = 'discarded';
      } else {
        task.retryableFailure = deps.isRetryableError?.(err) === true;
        deps.onFailed(err, task.localId, task.candidate, failedAt);
        outcome = 'failed';
      }
    } finally {
      reportingProgress = false;
      task.progress = undefined;
      task.uploaded = false;
      task.hashPercent = undefined;
      task.stalled = undefined;
      clearTimeout(noticeTimer);
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (task.handoff) await task.handoff.promise;
      task.delivering = false;
      if (outcome === 'failed' && !disposed) {
        task.uploadPromise = undefined;
        task.uploadToken = undefined;
        cleanupTaskLocalUris(task, true);
        task.state = 'failed';
      } else {
        if (outcome !== 'uploaded' && !task.adopted) cleanupTaskLocalUris(task, false);
        tasks.delete(task.localId);
      }
      runningCount -= 1;
      if (task.timing) {
        const { trace, startedAt, transfer } = task.timing;
        const now = performance.now();
        mobileDebugLog('debug', 'files', outcome === 'uploaded' ? 'attachment ready' : `attachment ${outcome}`, {
          trace, totalMs: Math.round(now - startedAt), route: transfer?.route,
          transferToReadyMs: transfer && outcome === 'uploaded' ? Math.round(now - transfer.startedAt) : undefined,
        });
      }
      task.resolveOutcome(outcome);
      if (!disposed && !task.discarded) notifyPending();
      pump();
    }
  }

  return {
    async waitForDelivering() {
      await Promise.all([...tasks.values()].filter((task) => task.delivering).map((task) => task.outcome));
    },
    isRetainingUri(uri) {
      return [...tasks.values()].some((task) => (task.handoff || task.adopted) && task.localUris.has(uri));
    },
    beginHandoff() {
      if ([...tasks.values()].some((task) => task.delivering)) throw new Error('ATTACHMENT_DELIVERING');
      const captured = [...tasks.values()].filter((task) => !task.discarded && !task.claimed && !task.delivering);
      for (const task of captured) {
        if (task.handoff) throw new Error('ATTACHMENT_HANDOFF_BUSY');
        let resolve!: () => void;
        const promise = new Promise<void>((done) => { resolve = done; });
        task.handoff = { promise, resolve };
      }
      let released = false;
      const release = (commit: boolean, options?: MobileAttachmentHandoffReleaseOptions) => {
        if (released) return;
        released = true;
        for (const task of captured) {
          const handoff = task.handoff;
          let adoptedUpload = false;
          if (commit) {
            const target = task.uploadPromise && !task.discarded && task.state === 'running'
              ? options?.adopt?.(task.localId) ?? null
              : null;
            if (target && task.uploadPromise) {
              adoptedUpload = true;
              task.adopted = true;
              task.discarded = true;
              const uploadPromise = task.uploadPromise;
              const token = task.uploadToken;
              const progress = task.outboxProgress = beginOutboxUpload(target.key, task.abort.signal);
              if (task.progress) progress.onProgress(task.progress.loaded, task.progress.total);
              void uploadPromise.then(progress.finish, progress.finish);
              registerAdoptedInFlightUpload(target.key, target.prefix, {
                promise: uploadPromise,
                abort: () => task.abort.abort(),
                discard: (attachment) => deps.discard(attachment, token),
              });
              void uploadPromise.then(
                () => {
                  task.abandonNotified = true;
                  try { task.candidate.onConsumed?.(); } catch { }
                  cleanupTaskLocalUris(task, false);
                },
                () => {
                  cleanupTaskLocalUris(task, false);
                },
              );
            } else {
              task.discarded = true;
              task.abort.abort();
              if (task.state !== 'running') {
                tasks.delete(task.localId);
                task.resolveOutcome('discarded');
              }
            }
          } else if (process.env.EXPO_OS === 'android' && task.discarded && task.state !== 'running') {
            task.abort.abort();
          }
          task.handoff = undefined;
          handoff?.resolve();
          if (commit && !adoptedUpload) cleanupTaskLocalUris(task, false);
        }
        notifyPending();
      };
      return {
        release,
        async prepare() {
          let next = 0;
          let failed = false;
          const result: PreparedOutboxAttachment[] = [];
          const prepareNext = async () => {
            while (!failed && next < captured.length) {
              if (released) throw new Error(i18n.t('composer.upload.cancelled'));
              const index = next++;
              const task = captured[index]!;
              try {
                result[index] = { localId: task.localId, source: await prepareTaskSource(task) };
              } catch (error) {
                failed = true;
                throw error;
              }
            }
          };
          await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_UPLOADS, captured.length) }, prepareNext));
          return result;
        },
        async finishPickerUploads(onSettled) {
          release(false);
          await Promise.all(captured.map(async (task) => onSettled(task.localId, await task.outcome)));
        },
      };
    },
    enqueue(candidates, opts) {
      if (disposed) {
        for (const candidate of candidates) {
          try { candidate.onAbandoned?.(); } catch { }
        }
        return;
      }
      if (candidates.length === 0) return;
      for (const candidate of candidates) {
        seq += 1;
        const localId = `local-attachment-upload-${seq}`;
        tasks.set(localId, {
          localId,
          timing: startTiming(candidate.kind, opts.picker),
          candidate,
          token: opts.token,
          state: 'queued',
          discarded: false,
          claimed: false,
          abort: new AbortController(),
          localUris: new Set([candidate.uri]),
          ...createOutcome(),
        });
      }
      notifyPending();
      pump();
    },

    remove(localId) {
      const task = tasks.get(localId);
      if (!task || task.discarded) return;
      discardTask(task);
      notifyPending();
    },

    retry(localId, opts) {
      const task = tasks.get(localId);
      if (!task || task.discarded || task.state !== 'failed') return;
      const renewed = createOutcome();
      task.state = 'queued';
      task.retryableFailure = false;
      task.delivering = false;
      task.token = opts.token;
      task.timing = startTiming(task.candidate.kind);
      task.abort = new AbortController();
      task.outcome = renewed.outcome;
      task.resolveOutcome = renewed.resolveOutcome;
      notifyPending();
      pump();
    },

    removeAll() {
      for (const task of tasks.values()) {
        if (task.claimed || task.adopted) continue;
        discardTask(task);
      }
      notifyPending();
    },

    async waitForIdle() {
      for (;;) {
        const snapshot = [...tasks.values()]
          .filter((task) => !task.discarded && !task.claimed && task.state !== 'failed')
          .map((task) => task.outcome);
        if (snapshot.length === 0) {
          let failedCount = 0;
          for (const task of tasks.values()) {
            if (!task.discarded && !task.claimed && task.state === 'failed') failedCount += 1;
          }
          return { failedCount };
        }
        await Promise.all(snapshot);
      }
    },

    hasPending() {
      for (const task of tasks.values()) {
        if (!task.discarded && !task.claimed) return true;
      }
      return false;
    },

    pendingCount() {
      let count = 0;
      for (const task of tasks.values()) {
        if (!task.discarded && !task.claimed) count += 1;
      }
      return count;
    },

    claim(localIds) {
      let changed = false;
      for (const localId of localIds) {
        const task = tasks.get(localId);
        if (!task || task.discarded || task.claimed) continue;
        task.claimed = true;
        changed = true;
      }
      if (changed) notifyPending();
    },

    unclaim(localIds) {
      let changed = false;
      for (const localId of localIds) {
        const task = tasks.get(localId);
        if (!task || task.discarded || !task.claimed) continue;
        task.claimed = false;
        changed = true;
      }
      if (changed) notifyPending();
    },

    claimableTasks() {
      const out: Array<{
        localId: string;
        failed: boolean;
        retryableFailure?: boolean;
        kind: MobileLocalAttachmentKind;
        previewUri: string;
        name: string;
        incomingShareOrder?: MobileLocalAttachmentUploadCandidate['incomingShareOrder'];
      }> = [];
      for (const task of tasks.values()) {
        if (task.discarded || task.claimed) continue;
        out.push({
          localId: task.localId,
          failed: task.state === 'failed',
          ...(task.state === 'failed' && task.retryableFailure ? { retryableFailure: true } : {}),
          kind: task.candidate.kind,
          previewUri: task.candidate.uri,
          name: task.candidate.name,
          ...(task.candidate.incomingShareOrder ? { incomingShareOrder: task.candidate.incomingShareOrder } : {}),
        });
      }
      return out;
    },

    dispose() {
      disposed = true;
      for (const task of tasks.values()) {
        if (task.adopted) continue;
        discardTask(task);
      }
    },
  };
}

export function incomingShareSlotOrder(orders: readonly (MobileLocalAttachmentUploadCandidate['incomingShareOrder'] | undefined)[]): number[] {
  const result = orders.map((_, index) => index);
  const groups = new Map<string, number[]>();
  orders.forEach((order, index) => {
    if (!order) return;
    const group = groups.get(order.batchId) ?? [];
    group.push(index); groups.set(order.batchId, group);
  });
  for (const positions of groups.values()) {
    const sorted = [...positions].sort((a, b) => orders[a]!.index - orders[b]!.index);
    positions.forEach((position, i) => { result[position] = sorted[i]; });
  }
  return result;
}
