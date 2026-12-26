import { i18n } from '@/i18n';
import type { RemoteSerializedAttachment } from '@/session/types';
import type { MobileImagePreprocessInput, MobileImagePreprocessOutput } from '@/session/mobileImagePreprocess';
import type { AnnotationStroke } from '@/session/imageAnnotationModel';
import { pendingUploadProgressPercent } from '@/session/attachments';
import { registerAdoptedInFlightUpload } from './inFlightUploadAdoption';
import { MobileImageWorkCancelledError } from './mobileImageWorkQueue';

export type MobileLocalAttachmentKind = 'image' | 'file';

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
    'uri' | 'name' | 'mimeType' | 'size' | 'width' | 'height' | 'skipPreprocess' | 'alreadySnapshotted'
  >>>;
  skipPreprocess?: boolean;
  alreadySnapshotted?: boolean;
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
      alreadySnapshotted?: boolean;
      isAdopted?: () => boolean;
      onProgress?: (loaded: number, total: number) => void;
      restartProgress?: () => (loaded: number, total: number) => void;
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
  onFailed(error: unknown, localId: string, candidate: MobileLocalAttachmentUploadCandidate): void;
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
    opts: { token: string | Promise<string | null> },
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

const MAX_CONCURRENT_PREPARES = 2;
const MAX_CONCURRENT_DIRECT_PREPARES = 2;
const MAX_CONCURRENT_SMALL_UPLOADS = 4;
const MAX_CONCURRENT_LARGE_UPLOADS = 2;
export const MOBILE_LARGE_ATTACHMENT_UPLOAD_THRESHOLD_BYTES = 10 * 1024 * 1024;

export function isCameraUnavailableOnSimulator(
  platformOs: string,
  documentDirectory: string | null | undefined,
): boolean {
  if (platformOs !== 'ios') return false;
  return (documentDirectory ?? '').includes('/CoreSimulator/');
}

type TaskOutcome = 'uploaded' | 'failed' | 'discarded';

interface ReadyUploadPayload {
  token: string;
  prepared: MobileLocalAttachmentUploadCandidate;
  source: MobileLocalAttachmentUploadCandidate;
  size: number;
}

interface UploadTask {
  localId: string;
  candidate: MobileLocalAttachmentUploadCandidate;
  token: string | Promise<string | null>;
  state: 'queued' | 'preparing' | 'prepared' | 'uploading' | 'failed';
  retryableFailure?: boolean;
  progress?: PendingLocalAttachmentUploadProgress;
  uploaded?: boolean;
  discarded: boolean;
  claimed: boolean;
  abort: AbortController;
  localUris: Set<string>;
  prepared?: Promise<MobileLocalAttachmentUploadCandidate>;
  readyToUpload?: ReadyUploadPayload;
  handoff?: { promise: Promise<void>; resolve(): void };
  uploadPromise?: Promise<RemoteSerializedAttachment>;
  uploadToken?: string | null;
  adopted?: boolean;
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

function isTaskActivelyExecuting(state: UploadTask['state']): boolean {
  return state === 'preparing' || state === 'uploading';
}

function isDirectPrepareCandidate(candidate: MobileLocalAttachmentUploadCandidate): boolean {
  return candidate.kind !== 'image' || (candidate.skipPreprocess === true && !candidate.resolve);
}

function attachTokenRejectionGuard(token: string | Promise<string | null>): void {
  if (typeof token !== 'string') {
    void token.catch(() => undefined);
  }
}

export function createMobileLocalAttachmentUploadController(
  deps: MobileLocalAttachmentUploadDeps,
): MobileLocalAttachmentUploadController {
  const tasks = new Map<string, UploadTask>();
  let seq = 0;
  let preparingCount = 0;
  let directPreparingCount = 0;
  let uploadingSmallCount = 0;
  let uploadingLargeCount = 0;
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
        progress: task.state === 'uploading' && task.progress ? { ...task.progress } : undefined,
        uploaded: task.state === 'uploading' && task.uploaded ? true : undefined,
      });
    }
    deps.onPendingChange(pending);
  }

  function pump(): void {
    if (disposed) return;
    if (
      preparingCount < MAX_CONCURRENT_PREPARES
      || directPreparingCount < MAX_CONCURRENT_DIRECT_PREPARES
    ) {
      for (const task of tasks.values()) {
        if (task.state !== 'queued' || task.discarded) continue;
        const isDirect = isDirectPrepareCandidate(task.candidate);
        if (isDirect) {
          if (directPreparingCount >= MAX_CONCURRENT_DIRECT_PREPARES) continue;
          directPreparingCount += 1;
        } else {
          if (preparingCount >= MAX_CONCURRENT_PREPARES) continue;
          preparingCount += 1;
        }
        task.state = 'preparing';
        void runPrepare(task, isDirect);
        if (
          preparingCount >= MAX_CONCURRENT_PREPARES
          && directPreparingCount >= MAX_CONCURRENT_DIRECT_PREPARES
        ) {
          break;
        }
      }
    }
    if (
      uploadingSmallCount < MAX_CONCURRENT_SMALL_UPLOADS
      || uploadingLargeCount < MAX_CONCURRENT_LARGE_UPLOADS
    ) {
      for (const task of tasks.values()) {
        if (task.state !== 'prepared' || task.discarded || !task.readyToUpload) continue;
        const isLarge = task.readyToUpload.size > MOBILE_LARGE_ATTACHMENT_UPLOAD_THRESHOLD_BYTES;
        if (isLarge) {
          if (uploadingLargeCount >= MAX_CONCURRENT_LARGE_UPLOADS) continue;
          uploadingLargeCount += 1;
        } else {
          if (uploadingSmallCount >= MAX_CONCURRENT_SMALL_UPLOADS) continue;
          uploadingSmallCount += 1;
        }
        task.state = 'uploading';
        void runUpload(task, isLarge);
        if (
          uploadingSmallCount >= MAX_CONCURRENT_SMALL_UPLOADS
          && uploadingLargeCount >= MAX_CONCURRENT_LARGE_UPLOADS
        ) {
          break;
        }
      }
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
    if (!isTaskActivelyExecuting(task.state)) {
      task.readyToUpload = undefined;
      tasks.delete(task.localId);
      cleanupTaskLocalUris(task, false);
    }
    if (!task.handoff || task.state === 'uploading') task.abort.abort();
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
    timeout.catch(() => undefined);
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
        let source = task.candidate;
        if (source.resolve) {
          const resolved = await step(source.resolve(signal));
          source = {
            ...source,
            ...resolved,
            alreadySnapshotted: resolved.alreadySnapshotted ?? (
              resolved.uri && resolved.uri !== source.uri ? undefined : source.alreadySnapshotted
            ),
          };
        }
        task.resolvedSource = source;
        task.localUris.add(source.uri);
        if (!disposed && !task.discarded && source.uri !== task.candidate.uri) notifyPending();
        const sourceSize = source.size > 0
          ? source.size
          : await step(deps.statSize(source.uri));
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
        const alreadySnapshotted = prepared.uri !== source.uri || source.alreadySnapshotted === true;
        return {
          ...source,
          ...prepared,
          size,
          ...(alreadySnapshotted ? { alreadySnapshotted: true } : {}),
          resolve: undefined,
          skipPreprocess: true,
        };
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
    preparation.catch(() => undefined);
    task.prepared = preparation;
    return preparation;
  }

  async function runPrepare(task: UploadTask, isDirect: boolean): Promise<void> {
    await Promise.resolve();
    let succeeded = false;
    let outcome: TaskOutcome = 'failed';
    const signal = task.abort.signal;
    let rejectWait!: (error: Error) => void;
    let timedOut = false;
    const interrupted = new Promise<never>((_resolve, reject) => { rejectWait = reject; });
    interrupted.catch(() => undefined);
    const onAbort = () => rejectWait(new Error(i18n.t(timedOut ? 'composer.upload.timeout' : 'composer.upload.cancelled')));
    signal.addEventListener('abort', onAbort);
    const timer = setTimeout(() => {
      timedOut = true;
      task.abort.abort();
    }, 180_000);
    const step = <T>(value: T | Promise<T>): Promise<T> => Promise.race([
      Promise.resolve(value),
      interrupted,
    ]);
    try {
      if (task.discarded || disposed) {
        outcome = 'discarded';
        return;
      }
      if (signal.aborted) onAbort();
      const token = await step(task.token);
      if (!token) {
        throw new Error(task.candidate.kind === 'image'
          ? i18n.t('composer.upload.sessionExpiredImage')
          : i18n.t('composer.upload.sessionExpiredFile'));
      }
      if (task.discarded || disposed) {
        outcome = 'discarded';
        return;
      }
      const prepared = await step(prepareTaskSource(task));
      const source = task.resolvedSource ?? prepared;
      const size = prepared.size;
      if (task.discarded || disposed) {
        outcome = 'discarded';
        return;
      }
      task.readyToUpload = { token, prepared, source, size };
      succeeded = true;
    } catch (err) {
      if (task.handoff) await task.handoff.promise;
      if (task.discarded || disposed) {
        outcome = 'discarded';
      } else {
        task.retryableFailure = deps.isRetryableError?.(err) === true;
        deps.onFailed(err, task.localId, task.candidate);
        outcome = 'failed';
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (isDirect) directPreparingCount -= 1;
      else preparingCount -= 1;
      if (succeeded) {
        if (task.discarded || disposed) {
          if (task.handoff) await task.handoff.promise;
          task.readyToUpload = undefined;
          cleanupTaskLocalUris(task, false);
          tasks.delete(task.localId);
          task.resolveOutcome('discarded');
        } else {
          task.state = 'prepared';
        }
      } else {
        if (task.handoff) await task.handoff.promise;
        task.readyToUpload = undefined;
        if (outcome === 'failed' && !disposed) {
          cleanupTaskLocalUris(task, true);
          task.state = 'failed';
        } else {
          cleanupTaskLocalUris(task, false);
          tasks.delete(task.localId);
        }
        task.resolveOutcome(outcome);
        if (!disposed && !task.discarded) notifyPending();
      }
      pump();
    }
  }

  async function runUpload(task: UploadTask, isLarge: boolean): Promise<void> {
    await Promise.resolve();
    let outcome: TaskOutcome = 'failed';
    const signal = task.abort.signal;
    let rejectWait!: (error: Error) => void;
    let timedOut = false;
    const interrupted = new Promise<never>((_resolve, reject) => { rejectWait = reject; });
    interrupted.catch(() => undefined);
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
    const step = <T>(value: T | Promise<T>, late?: (result: T) => void): Promise<T> => Promise.race([
      Promise.resolve(value).then((result) => {
        if (signal.aborted) late?.(result);
        return result;
      }),
      interrupted,
    ]);
    const ready = task.readyToUpload;
    let uploadedAttachment: RemoteSerializedAttachment | undefined;
    const uploadToken = ready?.token ?? null;
    let reportingProgress = false;
    let progressSegment = 0;
    const progressReporter = (segment: number) => (loaded: number, total: number) => {
      if (segment !== progressSegment || !reportingProgress || disposed || task.discarded || signal.aborted) return;
      const next = { loaded: Math.min(loaded, total), total };
      const percent = pendingUploadProgressPercent(next);
      if (percent === pendingUploadProgressPercent(task.progress)) return;
      task.progress = percent === null ? undefined : next;
      if (!task.claimed) notifyPending();
    };
    const restartProgress = () => {
      progressSegment += 1;
      if (reportingProgress && task.progress) {
        task.progress = undefined;
        if (!disposed && !task.discarded && !task.claimed) notifyPending();
      }
      return progressReporter(progressSegment);
    };
    task.progress = undefined;
    task.uploaded = false;
    try {
      if (!ready || task.discarded || disposed) {
        outcome = 'discarded';
        return;
      }
      if (signal.aborted) onAbort();
      const { token, prepared, source, size } = ready;
      clearTimeout(timer);
      reportingProgress = true;
      const uploadOpts = {
        token,
        signal,
        isAdopted: () => task.adopted === true,
        onProgress: progressReporter(progressSegment),
        restartProgress,
        ...(prepared.alreadySnapshotted ? { alreadySnapshotted: true } : {}),
      };
      const uploadPromise = deps.upload(
        {
          name: prepared.name,
          size,
          mimeType: prepared.mimeType || undefined,
          ...(source.sharedTaskId ? { sharedTaskId: source.sharedTaskId } : {}),
          ...(source.deviceId ? { deviceId: source.deviceId } : {}),
        },
        prepared.uri,
        uploadOpts,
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
      if (!disposed && !task.discarded && !task.claimed && pendingUploadProgressPercent(task.progress) !== 100) notifyPending();
      if (task.handoff) await task.handoff.promise;
      if (task.adopted) {
        uploadedAttachment = undefined;
        outcome = 'discarded';
        return;
      }
      task.delivering = true;
      if (task.discarded || disposed) {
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
      reportingProgress = false;
      task.progress = undefined;
      if (!task.adopted && uploadedAttachment) deps.discard(uploadedAttachment, uploadToken);
      if (task.handoff) await task.handoff.promise;
      if (task.discarded || disposed || task.adopted) {
        outcome = 'discarded';
      } else {
        task.retryableFailure = deps.isRetryableError?.(err) === true;
        deps.onFailed(err, task.localId, task.candidate);
        outcome = 'failed';
      }
    } finally {
      reportingProgress = false;
      task.progress = undefined;
      task.uploaded = false;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (task.handoff) await task.handoff.promise;
      task.delivering = false;
      task.readyToUpload = undefined;
      if (outcome === 'failed' && !disposed) {
        cleanupTaskLocalUris(task, true);
        task.state = 'failed';
      } else {
        if (outcome !== 'uploaded' && !task.adopted) cleanupTaskLocalUris(task, false);
        tasks.delete(task.localId);
      }
      if (isLarge) uploadingLargeCount -= 1;
      else uploadingSmallCount -= 1;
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
            const target = task.uploadPromise && !task.discarded && task.state === 'uploading'
              ? options?.adopt?.(task.localId) ?? null
              : null;
            if (target && task.uploadPromise) {
              adoptedUpload = true;
              task.adopted = true;
              task.discarded = true;
              const uploadPromise = task.uploadPromise;
              const token = task.uploadToken;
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
              if (!isTaskActivelyExecuting(task.state)) {
                task.readyToUpload = undefined;
                tasks.delete(task.localId);
                task.resolveOutcome('discarded');
              }
            }
          } else if (task.discarded && task.state !== 'uploading') {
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
          await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_PREPARES, captured.length) }, prepareNext));
          return result;
        },
        async finishPickerUploads(onSettled) {
          release(false);
          await Promise.all(captured.map(async (task) => onSettled(task.localId, await task.outcome)));
        },
      };
    },
    enqueue(candidates, opts) {
      attachTokenRejectionGuard(opts.token);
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
      attachTokenRejectionGuard(opts.token);
      const task = tasks.get(localId);
      if (!task || task.discarded || task.state !== 'failed') return;
      const renewed = createOutcome();
      task.state = 'queued';
      task.retryableFailure = false;
      task.delivering = false;
      task.readyToUpload = undefined;
      task.uploadPromise = undefined;
      task.uploadToken = undefined;
      task.adopted = false;
      task.token = opts.token;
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
