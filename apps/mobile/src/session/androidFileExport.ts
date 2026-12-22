export type AndroidFileExportStatus = 'downloading' | 'ready' | 'sharing' | 'interrupted' | 'failed';

type TransferStage = 'remote' | 'local';

type ExportSource = {
  deviceId: string;
  key: string;
  name: string;
};

type DownloadedFile = {
  uri: string;
  mime: string;
  discard: () => void;
};

export type AndroidFileExportRequest = ExportSource & {
  unversioned?: boolean;
  prepare: (signal: AbortSignal, reportProgress: (stage: TransferStage, loaded: number, total: number) => void) => Promise<DownloadedFile | null>;
};

type ExportSnapshot = Pick<ExportSource, 'name'> & {
  id: number;
  status: AndroidFileExportStatus;
  stage: TransferStage;
  percent: number | null;
  shareFailed?: boolean;
};

type ExportScope = {
  isCurrent: () => boolean;
  subscribe: (invalidate: () => void) => () => void;
};

type Job = {
  sourceKey: string;
  snapshot: ExportSnapshot;
  scope: ExportScope;
  controller: AbortController;
  unsubscribe?: () => void;
  file?: DownloadedFile;
  handedToSystem?: boolean;
  shareAttempt?: symbol;
};

export function createAndroidFileExport({
  captureScope,
  isForeground,
  loadShare,
}: {
  captureScope: (deviceId: string) => ExportScope;
  isForeground: () => boolean;
  loadShare: () => Promise<(file: DownloadedFile) => Promise<unknown>>;
}) {
  const listeners = new Set<() => void>();
  let job: Job | null = null;
  let nextId = 0;

  const publish = () => { for (const listener of listeners) listener(); };
  const update = (target: Job, patch: Partial<ExportSnapshot>) => {
    if (job !== target) return;
    target.snapshot = { ...target.snapshot, ...patch };
    publish();
  };
  const clear = (target: Job) => {
    if (job !== target) return;
    job = null;
    target.controller.abort();
    target.unsubscribe?.();
    if (!target.handedToSystem) target.file?.discard();
    publish();
  };
  const isCurrent = (target: Job) => job === target && target.scope.isCurrent();
  const invalidate = (target: Job) => { if (!target.scope.isCurrent()) clear(target); };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => job?.snapshot ?? null,
    start(request: AndroidFileExportRequest): 'started' | 'same' | 'busy' | 'blocked' {
      if (!isForeground() || !request.deviceId) return 'blocked';
      const scope = captureScope(request.deviceId);
      if (!scope.isCurrent()) return 'blocked';
      if (job) {
        if (!isCurrent(job) || job.snapshot.status === 'interrupted' || job.snapshot.status === 'failed'
          || (job.sourceKey === request.key && job.snapshot.status === 'ready' && request.unversioned)) {
          clear(job);
        } else {
          return job.sourceKey === request.key ? 'same' : 'busy';
        }
      }
      const target: Job = {
        sourceKey: request.key,
        snapshot: { id: ++nextId, name: request.name, status: 'downloading', stage: 'remote', percent: null },
        scope,
        controller: new AbortController(),
      };
      job = target;
      target.unsubscribe = scope.subscribe(() => invalidate(target));
      publish();
      void (async () => {
        try {
          const file = await request.prepare(target.controller.signal, (stage, loaded, total) => {
            if (!isCurrent(target) || target.controller.signal.aborted || target.snapshot.status !== 'downloading'
              || (target.snapshot.stage === 'local' && stage === 'remote')) return;
            const percent = total > 0 && Number.isFinite(loaded) ? Math.max(0, Math.min(99, Math.floor(loaded / total * 100))) : null;
            if (stage !== target.snapshot.stage || percent !== target.snapshot.percent) update(target, { stage, percent });
          });
          if (!isCurrent(target) || target.controller.signal.aborted || !isForeground()) {
            file?.discard();
            if (isCurrent(target) && !target.controller.signal.aborted) {
              target.controller.abort();
              update(target, { status: 'interrupted', percent: null });
            }
            return;
          }
          if (!file) {
            update(target, { status: 'failed' });
            return;
          }
          target.file = file;
          update(target, { status: 'ready', percent: null });
        } catch {
          if (isCurrent(target) && !target.controller.signal.aborted) update(target, { status: 'failed' });
        }
      })();
      return 'started';
    },
    inBackground() {
      const target = job;
      if (!target) return;
      if (target.snapshot.status === 'sharing' && !target.handedToSystem) {
        target.shareAttempt = undefined;
        update(target, { status: 'ready' });
      }
      if (target.snapshot.status === 'downloading') {
        target.controller.abort();
        update(target, { status: 'interrupted', percent: null });
      }
    },
    dismiss(id: number) {
      if (job?.snapshot.id === id && job.snapshot.status !== 'sharing') clear(job);
    },
    async share(id: number) {
      const target = job;
      if (!target || target.snapshot.id !== id || target.snapshot.status !== 'ready'
        || !target.file || !isCurrent(target) || !isForeground()) return;
      const attempt = Symbol();
      target.shareAttempt = attempt;
      update(target, { status: 'sharing', shareFailed: false });
      try {
        const shareFile = await loadShare();
        if (!isCurrent(target) || target.shareAttempt !== attempt) return;
        if (!isForeground()) {
          target.shareAttempt = undefined;
          update(target, { status: 'ready' });
          return;
        }
        target.handedToSystem = true;
        await shareFile(target.file);
        clear(target);
      } catch {
        if (target.shareAttempt !== attempt) return;
        target.shareAttempt = undefined;
        target.handedToSystem = false;
        if (isCurrent(target)) update(target, { status: 'ready', shareFailed: true });
        else target.file.discard();
      }
    },
    clear() { if (job) clear(job); },
  };
}

export type AndroidFileExport = ReturnType<typeof createAndroidFileExport>;
