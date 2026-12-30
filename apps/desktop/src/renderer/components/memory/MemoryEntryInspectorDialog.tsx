import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ExternalLink, X } from 'lucide-react';
import { useInRouterContext, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { useOptionalDataOwnerGeneration } from '@/contexts/AuthContext';
import { memoryEntriesRoute } from '@/components/settings/memoryEntriesRoute';
import { extractIpcError } from '@/utils/ipcError';
import type { MakerMemoryScopeSummary } from '../../../shared/makerMemoryEntries';
import {
  loadMakerMemoryEntry,
  MakerMemoryRemoteUnsupportedError,
  type LoadedMakerMemoryEntry,
} from './makerMemoryEntryClient';
import {
  MemoryEntryInspectorContext,
  type MakerMemoryEntryRequest,
  type MemoryEntryInspectorContextValue,
} from './memoryEntryInspectorContext';
import { MemoryEntryDetailPane, type MemoryEntriesTexts } from './MemoryEntriesView';

export { useMemoryEntryInspector, type MemoryEntryInspectorContextValue } from './memoryEntryInspectorContext';

export function MemoryEntryInspectorProvider({ children }: { children: ReactNode }) {
  const ownerGeneration = useOptionalDataOwnerGeneration();
  const [request, setRequest] = useState<MakerMemoryEntryRequest | null>(null);
  const requestRef = useRef<MakerMemoryEntryRequest | null>(null);
  requestRef.current = request;
  const flushRef = useRef<(() => Promise<boolean>) | null>(null);
  const pendingLeaveRef = useRef<Promise<boolean> | null>(null);

  useEffect(() => {
    setRequest(null);
  }, [ownerGeneration]);

  const flush = useCallback((): Promise<boolean> => {
    if (!pendingLeaveRef.current) {
      const run = Promise.resolve().then(() => flushRef.current?.() ?? true);
      pendingLeaveRef.current = run;
      const clear = () => {
        if (pendingLeaveRef.current === run) pendingLeaveRef.current = null;
      };
      void run.then(clear, clear);
    }
    return pendingLeaveRef.current;
  }, []);

  const open = useCallback((next: MakerMemoryEntryRequest) => {
    if (!requestRef.current || !flushRef.current) {
      setRequest(next);
      return;
    }
    void flush().then((allowed) => {
      if (allowed) setRequest(next);
    }, () => {});
  }, [flush]);

  const close = useCallback(() => {
    setRequest(null);
  }, []);

  const value = useMemo<MemoryEntryInspectorContextValue>(() => ({ open }), [open]);

  return (
    <MemoryEntryInspectorContext.Provider value={value}>
      {children}
      {request ? (
        <MemoryEntryInspectorDialog
          request={request}
          onClose={close}
          flush={flush}
          flushRef={flushRef}
        />
      ) : null}
    </MemoryEntryInspectorContext.Provider>
  );
}

function scopeSubtitle(scope: MakerMemoryScopeSummary | null): string | null {
  if (!scope || scope.kind === 'user') return null;
  return scope.host ? `${scope.host} · ${scope.path ?? ''}` : (scope.path ?? null);
}

function OpenInSettingsButton({
  task,
  filename,
  onBeforeNavigate,
}: {
  task: MakerMemoryEntryRequest['task'];
  filename: string | null;
  onBeforeNavigate: () => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  return (
    <Button
      variant="secondary"
      tone="quiet"
      size="sm"
      type="button"
      onClick={() => {
        void onBeforeNavigate().then((allowed) => {
          if (!allowed) return;
          navigate(memoryEntriesRoute(task, filename));
        });
      }}
    >
      <ExternalLink size={13} aria-hidden="true" />
      {t('settings.memory.entries.openInSettings')}
    </Button>
  );
}

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; entry: LoadedMakerMemoryEntry }
  | { status: 'missing' }
  | { status: 'unsupported' }
  | { status: 'error' };

export function MemoryEntryInspectorDialog({
  request,
  onClose,
  flush,
  flushRef,
}: {
  request: MakerMemoryEntryRequest;
  onClose: () => void;
  flush: () => Promise<boolean>;
  flushRef: MutableRefObject<(() => Promise<boolean>) | null>;
}) {
  const { t } = useTranslation();
  const inRouter = useInRouterContext();
  const closingRef = useRef(false);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<LoadState>({ status: 'loading' });

  const requestKey = `${request.deviceId ?? 'local'}\0${request.scope ?? ''}\0${request.task?.workingDir ?? ''}\0${request.task?.remoteHostId ?? ''}\0${request.filename}`;

  useEffect(() => {
    let cancelled = false;
    setState({ status: 'loading' });
    void loadMakerMemoryEntry(request)
      .then((entry) => {
        if (!cancelled) setState({ status: 'ready', entry });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof MakerMemoryRemoteUnsupportedError) {
          setState({ status: 'unsupported' });
          return;
        }
        const code = extractIpcError(error)?.code;
        if (code === 'NOT_FOUND' || code === 'INVALID_PARAMS') {
          setState({ status: 'missing' });
          return;
        }
        setState({ status: 'error' });
      });
    return () => {
      cancelled = true;
    };
  }, [requestKey, attempt]);

  const confirmAndClose = useCallback(async (): Promise<boolean> => {
    if (closingRef.current) return false;
    closingRef.current = true;
    try {
      const allowed = await flush();
      if (allowed) onClose();
      return allowed;
    } finally {
      closingRef.current = false;
    }
  }, [flush, onClose]);

  const texts = useMemo<MemoryEntriesTexts>(
    () => ({
      deleteDescription: (title) => t('settings.memory.entries.deleteConfirm', { title }),
      changed: t('settings.memory.entries.changed'),
    }),
    [t],
  );

  const loaded = state.status === 'ready' ? state.entry : null;
  const settingsScope = loaded ? (loaded.scope?.kind ?? 'project') : request.scope;
  const heading = loaded?.scope
    ? loaded.scope.kind === 'user'
      ? t('settings.memory.entries.userScope')
      : (loaded.scope.name ?? loaded.scope.scopeKey)
    : request.scope === 'user'
      ? t('settings.memory.entries.userScope')
      : request.scope === 'project'
        ? t('bots.learning.memoryScopeProject')
        : t('settings.memory.entries.title');
  const subtitle = [
    request.deviceId ? t('settings.memory.entries.remoteScopeNote') : null,
    scopeSubtitle(loaded?.scope ?? null),
  ].filter(Boolean).join(' · ');

  return (
    <Dialog.Root
      open
      onOpenChange={(next) => {
        if (!next) void confirmAndClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-modal modal-scrim" />
        <Dialog.Content
          aria-describedby={undefined}
          data-memory-entry-inspector
          onPointerDownOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            event.preventDefault();
            if (event.isComposing || event.keyCode === 229) return;
            void confirmAndClose();
          }}
          className="fixed left-1/2 top-1/2 z-modal flex max-h-[82vh] w-[min(640px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden outline-none modal-panel"
          style={WINDOW_NO_DRAG_STYLE}
        >
          <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-default)] px-5 py-3.5">
            <div className="min-w-0 flex-1">
              <Dialog.Title className="truncate text-15 font-medium text-[var(--text-primary)]">
                {heading}
              </Dialog.Title>
              {subtitle ? (
                <p className="mt-0.5 truncate text-12 text-[var(--text-secondary)]" title={subtitle}>
                  {subtitle}
                </p>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {inRouter && !request.deviceId ? (
                <OpenInSettingsButton
                  task={settingsScope === 'project' ? request.task : null}
                  filename={loaded ? loaded.detail.filename : null}
                  onBeforeNavigate={confirmAndClose}
                />
              ) : null}
              <Button
                variant="secondary"
                tone="quiet"
                size="sm"
                type="button"
                className="h-8 w-8 px-0"
                aria-label={t('bots.close')}
                onClick={() => void confirmAndClose()}
              >
                <X size={16} aria-hidden="true" />
              </Button>
            </div>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            {state.status === 'loading' ? (
              <div className="flex justify-center py-10">
                <Spinner size={16} />
              </div>
            ) : state.status === 'unsupported' ? (
              <p className="py-8 text-center text-13 leading-[1.6] text-[var(--text-secondary)]">
                {t('settings.memory.entries.remoteUnsupported')}
              </p>
            ) : state.status === 'missing' ? (
              <p className="py-8 text-center text-13 leading-[1.6] text-[var(--text-secondary)]">
                {t('settings.memory.entries.missing')}
              </p>
            ) : state.status === 'error' ? (
              <div
                className="flex flex-col items-center gap-3 py-8 text-13 text-[var(--text-secondary)]"
                role="alert"
              >
                {t('bots.memory.loadFailed')}
                <Button
                  variant="secondary"
                  size="md"
                  type="button"
                  onClick={() => setAttempt((value) => value + 1)}
                >
                  {t('commonUi.retry')}
                </Button>
              </div>
            ) : (
              <MemoryEntryDetailPane
                source={state.entry.source}
                texts={texts}
                filename={state.entry.detail.filename}
                initialDetail={state.entry.detail}
                flushRef={flushRef}
                onDeleted={onClose}
                onMissing={() => setState({ status: 'missing' })}
              />
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
