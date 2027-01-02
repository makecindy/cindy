import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';

import {
  MemoryEntriesView,
  type MemoryEntriesSource,
  type MemoryEntriesTexts,
} from '@/components/memory/MemoryEntriesView';
import { Button } from '@/components/ui/button';
import { Select, type SelectOption } from '@/components/ui/select';
import { SettingsPageHeader, SettingsPageScope } from '@/components/ui/settings-rows';
import { useMemorySettings } from '@/hooks/useMemorySettings';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { createOwnerScopedLruCache } from '@/lib/ownerScopedCache';
import { extractIpcError } from '@/utils/ipcError';
import type {
  MakerMemoryScopeSummary,
  MakerMemoryTaskLocation,
} from '../../../shared/makerMemoryEntries';

const api = () => window.electronAPI.maker.memoryEntries;

const scopeLocation = (scope: MakerMemoryScopeSummary) =>
  scope.host ? `${scope.host} · ${scope.path ?? ''}` : (scope.path ?? '');

const memoryScopesCache = createOwnerScopedLruCache<string, MakerMemoryScopeSummary[]>(4);
const MEMORY_SCOPES_CACHE_KEY = 'scopes';

export function MemoryEntriesPanel({
  initialTask,
  initialEntry,
  onBack,
  backRef,
  leaveRef,
}: {
  initialTask?: MakerMemoryTaskLocation | null;
  initialEntry?: string | null;
  onBack: () => void;
  backRef: MutableRefObject<(() => Promise<boolean>) | null>;
  leaveRef: MutableRefObject<(() => Promise<boolean>) | null>;
}) {
  const { t } = useTranslation();
  const { makerEnabled } = useMemorySettings();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const cachedScopes = !initialTask ? memoryScopesCache.get(MEMORY_SCOPES_CACHE_KEY, owner) : undefined;
  const [scopesState, setScopesState] = useState<{
    owner: DataOwnerGeneration;
    scopes: MakerMemoryScopeSummary[];
  } | null>(() => (cachedScopes ? { owner, scopes: cachedScopes } : null));
  const scopes = scopesState?.owner === owner ? scopesState.scopes : (cachedScopes ?? null);
  const [failed, setFailed] = useState(false);
  const [scopeKey, setScopeKey] = useState<string | null>(() => cachedScopes?.[0]?.scopeKey ?? null);
  const [initialFilename, setInitialFilename] = useState<string | null>(() => (cachedScopes?.[0] ? (initialEntry ?? null) : null));
  const selectedRef = useRef(scopeKey);
  selectedRef.current = scopeKey;
  const taskRef = useRef(initialTask ?? null);
  const entryRef = useRef(initialEntry ?? null);

  const loadScopes = useCallback(async () => {
    const reqOwner = getDataOwnerGeneration();
    try {
      const requestedTask = taskRef.current;
      const requestedEntry = entryRef.current;
      const { scopes: next, taskScopeKey } = await api().scopes(requestedTask ?? undefined);
      if (!isDataOwnerGenerationCurrent(reqOwner)) return;
      if (!requestedTask) {
        memoryScopesCache.set(MEMORY_SCOPES_CACHE_KEY, next, reqOwner);
      }
      taskRef.current = null;
      entryRef.current = null;
      setScopesState((previous) => {
        const sameOwner = previous?.owner === reqOwner ? previous.scopes : undefined;
        const kept = sameOwner?.find((scope) => scope.scopeKey === selectedRef.current);
        return {
          owner: reqOwner,
          scopes: kept && !next.some((scope) => scope.scopeKey === kept.scopeKey)
            ? [...next, { ...kept, count: 0 }]
            : next,
        };
      });
      if (requestedEntry && !selectedRef.current) {
        const targetMatched = requestedTask ? Boolean(taskScopeKey) : Boolean(next[0]);
        if (targetMatched) setInitialFilename(requestedEntry);
      }
      setScopeKey((current) => current ?? taskScopeKey ?? next[0]?.scopeKey ?? null);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  const loadedOwnerRef = useRef(owner);
  useEffect(() => {
    if (loadedOwnerRef.current !== owner) {
      loadedOwnerRef.current = owner;
      selectedRef.current = null;
      setScopeKey(null);
      setInitialFilename(null);
      setFailed(false);
    }
    void loadScopes();
  }, [loadScopes, owner]);

  const selected = scopes?.find((scope) => scope.scopeKey === scopeKey) ?? null;
  const accountSelected = selected?.kind === 'user';
  const [sharing, setSharing] = useState<{ owner: DataOwnerGeneration; approved: ReadonlySet<string> } | null>(null);
  const applySharing = useCallback((approved: readonly string[], reqOwner: DataOwnerGeneration) => {
    if (isDataOwnerGenerationCurrent(reqOwner)) setSharing({ owner: reqOwner, approved: new Set(approved) });
  }, []);
  const loadSharing = useCallback(async () => {
    const reqOwner = getDataOwnerGeneration();
    try {
      applySharing((await api().sharing()).approved, reqOwner);
    } catch {
      if (isDataOwnerGenerationCurrent(reqOwner)) setSharing(null);
    }
  }, [applySharing]);
  useEffect(() => {
    if (accountSelected) void loadSharing();
  }, [accountSelected, loadSharing, owner]);
  const approved = accountSelected && sharing?.owner === owner ? sharing.approved : null;
  const scopeName = useCallback(
    (scope: MakerMemoryScopeSummary) =>
      scope.kind === 'user' ? t('settings.memory.entries.userScope') : (scope.name ?? scope.scopeKey),
    [t],
  );

  const source = useMemo<MemoryEntriesSource | null>(
    () =>
      scopeKey
        ? {
            key: scopeKey,
            list: async (query) => {
              try {
                return await api().list(scopeKey, query);
              } catch (error) {
                if (extractIpcError(error)?.code === 'NOT_FOUND') return [];
                throw error;
              }
            },
            read: (filename) => api().read(scopeKey, filename),
            update: async (input) => {
              const saved = await api().update({ scopeKey, ...input });
              if (approved?.has(input.filename)) void loadSharing();
              return saved;
            },
            delete: (input) => api().delete({ scopeKey, ...input }),
            ...(approved
              ? {
                  sharing: {
                    approved,
                    refresh: loadSharing,
                    set: async (input) => {
                      const reqOwner = getDataOwnerGeneration();
                      applySharing((await api().setSharing(input)).approved, reqOwner);
                    },
                  },
                }
              : {}),
          }
        : null,
    [applySharing, approved, loadSharing, scopeKey],
  );
  const texts = useMemo<MemoryEntriesTexts>(
    () => ({
      deleteDescription: (title) => t('settings.memory.entries.deleteConfirm', { title }),
      changed: t('settings.memory.entries.changed'),
    }),
    [t],
  );
  const options = useMemo<SelectOption[]>(
    () =>
      (scopes ?? []).map((scope) => ({
        value: scope.scopeKey,
        label: scopeName(scope),
        title: scope.kind === 'user' ? undefined : scopeLocation(scope),
        endAdornment: (
          <>
            {scope.kind === 'project' ? (
              <span className="max-w-[320px] truncate text-12 text-[var(--text-tertiary)]">
                {scopeLocation(scope)}
              </span>
            ) : null}
            <span className="min-w-4 text-right text-12 tabular-nums text-[var(--text-tertiary)]">
              {scope.count}
            </span>
          </>
        ),
      })),
    [scopeName, scopes],
  );

  return (
    <SettingsPageScope>
      <section
        className="flex min-w-0 max-w-[720px] flex-col"
        aria-label={t('settings.memory.entries.title')}
      >
        <SettingsPageHeader
          title={t('settings.memory.entries.title')}
          description={t('settings.memory.entries.description')}
          onBack={onBack}
          backLabel={t('settings.back')}
          backProps={{ 'data-settings-search-action': 'Return from the saved memories subpage' }}
        />
        <div className="mt-6 min-w-0">
          {failed && !scopes ? (
            <div
              className="flex flex-col items-center gap-3 py-10 text-13 text-[var(--text-secondary)]"
              role="alert"
            >
              {t('bots.memory.loadFailed')}
              <Button
                data-settings-search-action="Retry loading the saved memories"
                variant="secondary"
                size="md"
                onClick={() => void loadScopes()}
              >
                {t('commonUi.retry')}
              </Button>
            </div>
          ) : source && selected ? (
            <MemoryEntriesView
              source={source}
              texts={texts}
              dimmed={!makerEnabled}
              initialFilename={initialFilename}
              onDeleted={() => void loadScopes()}
              backRef={backRef}
              leaveRef={leaveRef}
              listHeader={
                <>
                  {!makerEnabled ? (
                    <p
                      className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-3 text-12 leading-[1.5] text-[var(--text-secondary)]"
                      role="status"
                    >
                      {t('settings.memory.entries.disabledNotice')}
                    </p>
                  ) : null}
                  <div className="flex min-w-0 flex-col gap-1.5">
                    <Select
                      data-settings-search-action="Choose which saved memories to show"
                      label={t('settings.memory.entries.scope')}
                      value={selected.scopeKey}
                      options={options}
                      onValueChange={setScopeKey}
                      truncateOptions
                      width="full"
                      triggerAdornment={
                        <span className="text-12 tabular-nums text-[var(--text-tertiary)]">
                          {selected.count}
                        </span>
                      }
                    />
                    <p
                      className="truncate px-1 text-12 leading-[1.5] text-[var(--text-secondary)]"
                      title={selected.kind === 'project' ? scopeLocation(selected) : undefined}
                    >
                      {selected.kind === 'user'
                        ? t('settings.memory.entries.userScopeNote')
                        : scopeLocation(selected)}
                    </p>
                  </div>
                </>
              }
            />
          ) : null}
        </div>
      </section>
    </SettingsPageScope>
  );
}
