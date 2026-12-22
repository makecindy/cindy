import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { ModelRouteSelector } from '@/components/new-chat/ModelRouteSelector';
import { useProviders } from '@/hooks/useProviders';
import { useModelPickerAgents } from '@/hooks/useAvailableAgents';
import { useModelRouteDevices } from '@/hooks/useModelRouteDevices';
import { modelCatalogKey } from '../../../../shared/controlledModelCatalog';
import { isTerraStreamRoute } from '../../../../shared/cindyTest';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  encodeCatalogModelPin,
  type CatalogModelPinRoute,
} from '../../../../shared/catalogModelPin';
import type {
  CindyTestApi,
  CindyTestCase,
  CindyTestLibrary,
  CindyTestDevice,
  CindyTestInput,
  CindyTestResult,
  CindyTestWindowOptions,
} from '../../../../shared/cindyTest';

const targets = ['game', 'web', 'bug', 'site', 'window', 'android', 'vm'] as const;
type Target = CindyTestInput['target'];
type RunAttempt = { submitted: boolean; stopped?: Promise<boolean> };

export default function CindyTestPane() {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  return <TestPanel key={JSON.stringify([owner.dataOwnerId, owner.generation])} owner={owner} />;
}

function TestPanel({ owner }: { owner: DataOwnerGeneration }) {
  const { t } = useTranslation();
  const { confirm, confirmWithCheckboxes } = useConfirmDialog();
  const api = window.electronAPI.cindyTest;
  const [library, setLibrary] = useState<CindyTestLibrary>();
  const [editor, setEditor] = useState<CindyTestCase>();
  const [writing, setWriting] = useState(false);
  const [refreshCases, setRefreshCases] = useState(0);
  const [lastCase, setLastCase] = useState<CindyTestCase>();
  const [windowRunOptions, setWindowRunOptions] = useState(false);
  const [gamepadEnabled, setGamepadEnabled] = useState(false);
  const [terraEnabled, setTerraEnabled] = useState(false);
  const [terraFor, setTerraFor] = useState<string>();
  const folders = useMemo(() => {
    const grouped = new Map<string, CindyTestCase[]>();
    for (const entry of library?.cases ?? []) {
      const list = grouped.get(entry.folder) ?? [];
      list.push(entry);
      grouped.set(entry.folder, list);
    }
    return Array.from(grouped).sort(([a], [b]) => a.localeCompare(b));
  }, [library]);

  const [liveChoices, setLiveChoices] = useState<Array<CatalogModelPinRoute & { name: string }>>(
    [],
  );
  const [modelRefresh, setModelRefresh] = useState(0);
  const [modelLoading, setModelLoading] = useState(true);
  const execution = library?.defaults.execution;
  const live = execution?.model.startsWith('cindy-live:') ? execution : undefined;
  const liveChoice =
    live && liveChoices.find((item) => encodeCatalogModelPin(item) === encodeCatalogModelPin(live));
  const liveUnavailable = !!live && !liveChoice;
  const { refetch } = useProviders();
  const agentDeviceId = execution?.agentDeviceId ?? null;
  const availableAgents = useModelPickerAgents(
    execution?.agentKind ?? 'codex',
    modelCatalogKey(agentDeviceId ?? undefined),
  );
  const locations = useModelRouteDevices({
    controlledDeviceId: null,
    leadAgentDeviceId: agentDeviceId,
  });
  const agentDevice = agentDeviceId
    ? {
        deviceId: agentDeviceId,
        name: locations.devices?.find((device) => device.deviceId === agentDeviceId)?.name ?? null,
      }
    : null;
  const executionPin = execution && encodeCatalogModelPin(execution);
  const canUseGamepad = windowRunOptions && gamepadEnabled &&
    (isTerraStreamRoute(execution) || (!!terraFor && terraFor === executionPin));
  const ready = (entry: CindyTestCase) => !!execution && !liveUnavailable &&
    (entry.input.control !== 'gamepad' || canUseGamepad);
  const [phase, setPhase] = useState<'restoring' | 'idle' | 'running' | 'stopping'>('restoring');
  const activeRun = useRef<RunAttempt | null>(null);
  const [result, setResult] = useState<CindyTestResult>();
  const [error, setError] = useState(false);
  const locked = phase !== 'idle' || writing || !library;
  useEffect(() => {
    let closed = false;
    void api
      .library()
      .then((data) => {
        if (!closed) setLibrary(data);
      })
      .catch(() => {
        if (!closed) setError(true);
      });
    return () => {
      closed = true;
    };
  }, [api, refreshCases]);
  useEffect(() => {
    let closed = false;
    setModelLoading(true);

    setLiveChoices([]);
    const liveRequest = api.liveChoices?.().then((items) => {
      if (!closed) setLiveChoices(items.filter((item) => item.model.startsWith('cindy-live:')));
    });
    void Promise.allSettled([modelRefresh ? refetch() : undefined, liveRequest]).then(
      (results) => {
        if (closed) return;
        setModelLoading(false);
        if (results[0]?.status === 'rejected') setError(true);
      },
    );
    return () => {
      closed = true;
    };
  }, [api, modelRefresh, refetch]);

  useEffect(() => {
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function restore() {
      try {
        const snapshot = await api.status();
        if (closed) return;
        setWindowRunOptions(snapshot.windowRunOptions === true && !!api.runWindowCase);
        setGamepadEnabled(snapshot.gamepad === true);
        setTerraEnabled(snapshot.sharedTerraOnce === true && !!api.terraChoice);
        if (snapshot.running) {
          setPhase((current) => (current === 'stopping' ? current : 'running'));
          timer = setTimeout(restore, 1000);
        } else {
          setPhase('idle');
          setResult(snapshot.result);
        }
      } catch {
        if (!closed) {
          setError(true);
          setPhase('idle');
        }
      }
    }
    void restore();
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, [api]);

  useEffect(() => {
    let closed = false;
    setTerraFor(undefined);
    if (terraEnabled && executionPin && agentDeviceId && api.terraChoice) {
      void api.terraChoice().then(pin => {
        if (!closed && pin === executionPin) setTerraFor(pin);
      }).catch(() => {});
    }
    return () => { closed = true; };
  }, [api, terraEnabled, executionPin, agentDeviceId, modelRefresh]);

  async function write(operation: () => Promise<CindyTestLibrary>) {
    if (locked || !isDataOwnerGenerationCurrent(owner)) return false;
    setWriting(true);
    setError(false);
    try {
      const next = await operation();
      if (!isDataOwnerGenerationCurrent(owner)) return false;
      setLibrary(next);
      return true;
    } catch {
      setError(true);
      return false;
    } finally {
      setWriting(false);
    }
  }
  function selectModel(route?: CatalogModelPinRoute) {
    if (!library) return false;
    return write(() => api.defaults({ ...library.defaults, execution: route }));
  }
  async function run(entry: CindyTestCase) {
    if (locked || (entry.input.goal && !ready(entry)) || !isDataOwnerGenerationCurrent(owner)) return;
    const privacy = entry.input.goal && agentDevice
      ? t('scheduler.cindyTest.remotePrivacy', { name: agentDevice.name || execution?.model || '' })
      : undefined;
    let options: CindyTestWindowOptions | undefined;
    if (entry.input.control === 'gamepad') {
      if (!canUseGamepad || entry.input.target !== 'window') return;
      const agreed = await confirm({
        title: t('scheduler.cindyTest.gamepad'),
        subject: entry.input.windowTitle || entry.name,
        description: [t('scheduler.cindyTest.sharedTerraOnce'), t('scheduler.cindyTest.foregroundHint'), privacy]
          .filter(Boolean).join('\n\n'),
        confirmText: t('scheduler.cindyTest.runForeground'),
        cancelText: t('scheduler.confirm.delete.cancel'),
      });
      if (!agreed || !isDataOwnerGenerationCurrent(owner)) return;
      options = { foreground: true, executionOnly: true, ...(!isTerraStreamRoute(execution) ? { terraFor } : {}) };
    } else if (entry.input.target === 'window' && windowRunOptions) {
      const offerTerra = terraFor && terraFor === executionPin;
      const description = (hint: string) => [
        hint, privacy,
      ].filter(Boolean).join('\n\n');
      const choice = await confirmWithCheckboxes({
        title: t('scheduler.cindyTest.start'),
        subject: entry.input.windowTitle || entry.name,
        description: description(t('scheduler.cindyTest.windowBackground')),
        checkboxes: [
          { id: 'foreground', label: t('scheduler.cindyTest.foregroundOnce') },
          ...(offerTerra ? [{ id: 'sharedTerra', label: t('scheduler.cindyTest.sharedTerraOnce') }] : []),
        ],
        confirmText: t('scheduler.cindyTest.runBackground'),
        cancelText: t('scheduler.confirm.delete.cancel'),
        resolveCheckedOverrides: (ids) => ids.has('foreground') ? {
          description: description(t('scheduler.cindyTest.foregroundHint')),
          confirmText: t('scheduler.cindyTest.runForeground'),
        } : undefined,
      });
      if (!choice.ok || !isDataOwnerGenerationCurrent(owner)) return;
      const useTerra = offerTerra && choice.checkedIds.includes('sharedTerra');
      options = {
        ...(choice.checkedIds.includes('foreground') ? { foreground: true } : {}),
        executionOnly: true,
        ...(useTerra ? { terraFor } : {}),
      };
    } else if (privacy) {
      const agreed = await confirm({
        title: t('scheduler.cindyTest.start'),
        description: privacy,
        confirmText: t('scheduler.cindyTest.start'),
        cancelText: t('scheduler.confirm.delete.cancel'),
      });
      if (!agreed || !isDataOwnerGenerationCurrent(owner)) return;
    }
    const attempt: RunAttempt = { submitted: false };
    activeRun.current = attempt;
    setPhase('running');
    setError(false);
    setResult(undefined);
    setLastCase(entry);
    try {
      if (options) {
        const status = await api.status();
        if (activeRun.current !== attempt) return;
        if (!api.runWindowCase || !status.windowRunOptions || (options.terraFor && !status.sharedTerraOnce) ||
            (entry.input.control === 'gamepad' && !status.gamepad) ||
            !isDataOwnerGenerationCurrent(owner)) {
          setError(true);
          return;
        }
        attempt.submitted = true;
        setResult(await api.runWindowCase(entry.id, options));
      } else {
        attempt.submitted = true;
        setResult(await api.runCase(entry.id));
      }
    } catch (error) {
      if (activeRun.current !== attempt) return;
      const cancelled = error instanceof Error && /\bCINDY_TEST_REQUEST_FAILED\b/.test(error.message) &&
        await attempt.stopped;
      if (!cancelled) setError(true);
    } finally {
      if (activeRun.current === attempt) {
        activeRun.current = null;
        setPhase('idle');
      }
    }
  }
  async function stop() {
    const attempt = activeRun.current;
    if (attempt && !attempt.submitted) {
      activeRun.current = null;
      setPhase('idle');
      return;
    }
    setPhase('stopping');
    try {
      const stopping = api.stop();
      if (attempt) attempt.stopped = stopping.then(() => true, () => false);
      await stopping;
    } catch {
      if (activeRun.current !== attempt) return;
      setPhase((current) => (current === 'stopping' ? 'running' : current));
      setError(true);
    }
  }

  const hint = 'text-12 leading-relaxed text-[var(--text-secondary)]';
  return (
    <div role="tabpanel" aria-label="CindyTest" className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-[720px] flex-col gap-5 px-6 py-7 text-13 text-[var(--text-primary)]">
        {error && (
          <p role="alert" className="text-[var(--text-danger)]">
            {t('scheduler.cindyTest.failed')}
          </p>
        )}
        {editor ? (
          <CaseEditor
            initial={editor}
            locked={locked}
            windowRunOptions={windowRunOptions}
            cancel={() => {
              setEditor(undefined);
              setError(false);
            }}
            save={async (entry) => {
              if (await write(() => api.save(entry))) setEditor(undefined);
            }}
          />
        ) : (
          <>
            <section className="flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="font-medium">{t('scheduler.cindyTest.defaults')}</h2>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={phase !== 'idle' || writing || modelLoading}
                  loading={modelLoading}
                  onClick={() => {
                    setError(false);
                    setModelRefresh((value) => value + 1);
                    if (!library) setRefreshCases((n) => n + 1);
                  }}
                >
                  {t('newChat.modelSelector.retryRemoteModels')}
                </Button>
              </div>
              <div className="flex min-w-0 flex-col gap-1.5">
                <div className="flex flex-wrap items-center justify-between gap-x-2">
                  {t('scheduler.cindyTest.execution')}
                  {liveChoices.length > 0 && (
                    <Select
                      size="inline"
                      label={t('scheduler.cindyTest.liveModels')}
                      value=""
                      disabled={locked}
                      options={liveChoices.map((item) => ({
                        value: encodeCatalogModelPin(item),
                        label: item.name,
                      }))}
                      onValueChange={(value) => {
                        const choice = liveChoices.find(
                          (item) => encodeCatalogModelPin(item) === value,
                        );
                        if (!choice) return;
                        const { model, agentKind, providerId, agentDeviceId } = choice;
                        void selectModel({
                          model,
                          agentKind,
                          providerId,
                          ...(agentDeviceId ? { agentDeviceId } : {}),
                        });
                      }}
                    />
                  )}
                </div>
                <ModelRouteSelector
                  purpose="chat"
                  agentDeviceId={agentDeviceId}
                  agentDevice={agentDevice}
                  triggerVariant="field"
                  ariaContext={t('scheduler.cindyTest.execution')}
                  placeholder={t('settings.providers.wizard.stepModels')}
                  disabled={locked}
                  modelId={execution?.model ?? ''}
                  resolvedTriggerSource={
                    live
                      ? {
                          modelName: liveChoice?.name ?? live.model.slice('cindy-live:'.length),
                          sourceName: t('scheduler.cindyTest.liveModels'),
                        }
                      : undefined
                  }
                  currentProviderId={execution?.providerId ?? null}
                  vendorKey={execution?.agentKind === 'claude-code' ? 'cc' : execution?.agentKind}
                  unifiedAgents={availableAgents}
                  effort=""
                  onModelChange={() => false}
                  onEffortChange={() => false}
                  fallbackOption={{
                    active: !execution,
                    label: t('settings.providers.wizard.stepModels'),
                    onSelect: () => selectModel(),
                  }}
                  onUnifiedSelect={({ engine, modelId, providerId, agentDevice }) =>
                    !modelId.startsWith('cindy-live:') &&
                    selectModel({
                      ...(agentDevice?.deviceId ? { agentDeviceId: agentDevice.deviceId } : {}),
                      agentKind: engine === 'cc' ? 'claude-code' : engine,
                      model: modelId,
                      providerId,
                    })
                  }
                />
              </div>
              {liveUnavailable && !modelLoading && (
                <p className={hint} role="status">
                  {t('scheduler.cindyTest.liveUnavailable')}
                </p>
              )}
              <p className={hint}>
                {live ? t('scheduler.cindyTest.livePrivacy') : t('scheduler.cindyTest.privacy')}
              </p>
              {isTerraStreamRoute(execution) && (
                <p className={hint}>{t('scheduler.cindyTest.terraHint')}</p>
              )}
            </section>
            <section className="flex flex-col gap-3 border-t border-[var(--border-default)] pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-medium">{t('scheduler.cindyTest.cases')}</h2>
                <div className="flex gap-2">
                  <Button
                    variant="secondary"
                    disabled={phase !== 'idle' || writing}
                    onClick={() => {
                      setLibrary(undefined);
                      setError(false);
                      setRefreshCases((n) => n + 1);
                    }}
                  >
                    {t('settings.devices.refresh')}
                  </Button>
                  <Button
                    variant="primary"
                    disabled={locked}
                    onClick={() => {
                      setError(false);
                      setEditor({
                        id: '',
                        name: '',
                        folder: '',
                        input: { target: 'game', count: 20 },
                      });
                    }}
                  >
                    {t('scheduler.cindyTest.newCase')}
                  </Button>
                </div>
              </div>
              {!execution && library?.cases.some((item) => item.input.goal) && (
                <p className={hint}>{t('scheduler.cindyTest.pickModels')}</p>
              )}
              {(phase === 'running' || phase === 'stopping') && (
                <div role="status" className="flex items-center justify-between gap-2">
                  <span>
                    {t('menubar.ui.running')} {lastCase?.name}
                  </span>
                  <Button tone="danger" loading={phase === 'stopping'} onClick={() => void stop()}>
                    {t('settings.providers.custom.test.stop')}
                  </Button>
                </div>
              )}
              {folders.map(([folder, entries]) => (
                <section key={folder}>
                  <h3 className={hint}>{folder || '/'}</h3>
                  {entries.map((entry) => (
                    <div
                      key={entry.id}
                      className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] py-2"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-medium" title={entry.name}>
                          {entry.name}
                        </p>
                        <p className={hint}>
                          {entry.input.control === 'gamepad' ? t('scheduler.cindyTest.gamepad')
                            : t(`scheduler.cindyTest.${entry.input.target}` as const)}
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-1">
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={locked || (!!entry.input.goal && !ready(entry))}
                          onClick={() => void run(entry)}
                        >
                          {t('scheduler.cindyTest.start')}
                        </Button>
                        <Button
                          size="sm"
                          tone="quiet"
                          disabled={locked}
                          onClick={() => {
                            setError(false);
                            setEditor(entry);
                          }}
                        >
                          {t('scheduler.button.edit')}
                        </Button>
                        <Button
                          size="sm"
                          tone="danger"
                          disabled={locked}
                          onClick={async () => {
                            if (
                              await confirm({
                                title: t('scheduler.cindyTest.deleteCase', { name: entry.name }),
                                confirmText: t('scheduler.button.delete'),
                                cancelText: t('scheduler.confirm.delete.cancel'),
                                confirmVariant: 'destructive',
                              })
                            )
                              await write(() => api.delete(entry.id));
                          }}
                        >
                          {t('scheduler.button.delete')}
                        </Button>
                      </div>
                    </div>
                  ))}
                </section>
              ))}
            </section>
            {result && (
              <section
                aria-live="polite"
                className="flex flex-col gap-3 border-t border-[var(--border-default)] pt-4"
              >
                <h2 className="font-medium">
                  {t('scheduler.cindyTest.latest')} {lastCase?.name}
                </h2>
                <p>{result.reason}</p>
                {windowRunOptions && !result.ok && result.suggestForeground && (
                  <p className={hint}>
                    {t('scheduler.cindyTest.tryForeground', { option: t('scheduler.cindyTest.foregroundOnce') })}
                  </p>
                )}
                <p className={hint}>
                  {t('scheduler.cindyTest.metrics', {
                    clicks: result.steps.length,
                    seconds: (result.durationMs / 1000).toFixed(2),
                    latency: result.p95Ms,
                  })}
                </p>
                {result.realtime?.terra && (
                  <p className={hint}>
                    {t('scheduler.cindyTest.terraMetrics', result.realtime.terra)}
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  {result.report && (
                    <Button
                      variant="secondary"
                      onClick={() => void api.openReport(result.report).catch(() => setError(true))}
                    >
                      {t('scheduler.cindyTest.report')}
                    </Button>
                  )}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function CaseEditor({
  initial,
  save,
  cancel,
  locked,
  windowRunOptions,
}: {
  initial: CindyTestCase;
  save: (entry: Parameters<CindyTestApi['save']>[0]) => Promise<void>;
  cancel: () => void;
  locked: boolean;
  windowRunOptions: boolean;
}) {
  const { t } = useTranslation();
  const api = window.electronAPI.cindyTest;
  const [input, setInput] = useState(initial.input);
  const [draft, setDraft] = useState(
    initial.input.rules ?? { actWhen: '', stopWhen: '', passWhen: '' },
  );
  const rules = {
    actWhen: draft.actWhen.trim(),
    stopWhen: draft.stopWhen.trim(),
    passWhen: draft.passWhen.trim(),
  };
  const hasRules = Object.values(rules).some(Boolean);
  const validRules =
    !hasRules || Object.values(rules).every((value) => value.length > 0 && value.length <= 800);
  const [name, setName] = useState(initial.name);
  const [folder, setFolder] = useState(initial.folder);
  const [error, setError] = useState(false);
  const [devices, setDevices] = useState<Array<{ id: string; title: string }>>([]);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(false);
  const { target } = input;
  const bound: CindyTestDevice | undefined =
    target === 'window' || target === 'android' || target === 'vm' ? target : undefined;
  const canSave =
    !locked &&
    validRules &&
    (input.control !== 'gamepad' || hasRules) &&
    !!name.trim() &&
    (!bound || (target === 'window' ? !!input.windowTitle?.trim() : !!input.id)) &&
    (target !== 'site' || !!input.url?.trim()) &&
    !!input.goal?.trim();
  useEffect(() => {
    setDevices([]);
    setLoading(!!bound);
    if (!bound) return;
    let closed = false;
    void api
      .list(bound)
      .then((items) => {
        if (!closed) setDevices(items);
      })
      .catch(() => {
        if (!closed) setError(true);
      })
      .finally(() => {
        if (!closed) setLoading(false);
      });
    return () => {
      closed = true;
    };
  }, [api, bound, refresh]);

  function change(patch: Partial<CindyTestInput>) {
    setError(false);
    setInput((prev) => ({ ...prev, ...patch }));
  }

  const targetLabel = t('scheduler.cindyTest.target');
  const hint = 'text-12 leading-relaxed text-[var(--text-secondary)]';
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canSave) return;
        void save({
          ...(initial.id ? { id: initial.id } : {}),
          name: name.trim(),
          folder: folder.trim(),
          input: {
            target,
            count: input.count,
            ...(target === 'window' && input.control
              ? { control: input.control, ...(input.tracking ? { tracking: input.tracking } : {}) }
              : {}),
            ...(target === 'window'
              ? { windowTitle: input.windowTitle }
              : bound
                ? { id: input.id }
                : {}),
            ...(target === 'site' ? { url: input.url?.trim() } : {}),
            goal: input.goal?.trim(),
            ...(hasRules ? { rules } : {}),
          },
        });
      }}
    >
      <h2 className="font-medium">
        {initial.id ? t('scheduler.button.edit') : t('scheduler.cindyTest.newCase')}
      </h2>
      <label>
        {t('scheduler.cindyTest.name')}
        <Input required value={name} disabled={locked} maxLength={160} onChange={setName} />
      </label>
      <label>
        {t('scheduler.cindyTest.folder')}
        <Input
          value={folder}
          disabled={locked}
          placeholder="/"
          maxLength={256}
          onChange={setFolder}
        />
      </label>
      {error && (
        <p role="alert" className="text-[var(--text-danger)]">
          {t('scheduler.cindyTest.failed')}
        </p>
      )}
      <div className="flex flex-col gap-1.5">
        <span>{targetLabel}</span>
        <Select
          width="full"
          label={targetLabel}
          value={target}
          disabled={locked}
          options={targets.map((value) => ({
            value,
            label: t(`scheduler.cindyTest.${value}` as const),
          }))}
          onValueChange={(value) => {
            const next = value as Target;

            setError(false);
            setInput({
              target: next,
              goal: input.goal,
              count: ['game', 'web', 'bug'].includes(next) ? 20 : 5,
            });
          }}
        />
        {target === 'window' && (
          <p className={hint}>
            {input.control === 'gamepad' ? t('scheduler.cindyTest.gamepad')
              : windowRunOptions ? t('scheduler.cindyTest.windowBackground') : t('scheduler.cindyTest.background')}
          </p>
        )}
      </div>
      {bound && (
        <div className="flex items-center gap-2">
          <Select
            width="full"
            label={t('scheduler.cindyTest.choose')}
            value={input.id ?? ''}
            placeholder={loading ? t('menubar.ui.running') : t('scheduler.cindyTest.choose')}
            disabled={locked || loading || !devices.length}
            options={devices.map((item) => ({ value: item.id, label: item.title }))}
            onValueChange={(id) =>
              change({ id, windowTitle: devices.find((item) => item.id === id)?.title })
            }
          />
          <Button
            type="button"
            variant="secondary"
            disabled={locked || loading}
            onClick={() => {
              change({ id: undefined });
              setRefresh((value) => value + 1);
            }}
          >
            {t('settings.devices.refresh')}
          </Button>
        </div>
      )}
      {target === 'window' && (
        <Input
          aria-label={t('scheduler.cindyTest.window')}
          value={input.windowTitle ?? ''}
          disabled={locked}
          onChange={(windowTitle) => change({ windowTitle, id: undefined })}
        />
      )}
      {bound && !loading && !devices.length && (
        <p className={hint}>{t('scheduler.cindyTest.empty')}</p>
      )}
      {target === 'site' && (
        <Input
          type="url"
          aria-label={t('scheduler.cindyTest.site')}
          required
          disabled={locked}
          placeholder="https://"
          value={input.url ?? ''}
          onChange={(url) => change({ url })}
        />
      )}
      <Textarea
        required
        aria-label={t('scheduler.cindyTest.goal')}
        placeholder={t('scheduler.cindyTest.goal')}
        value={input.goal ?? ''}
        maxLength={1500}
        disabled={locked}
        onChange={(goal) => change({ goal })}
      />
      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className={hint}>{t('scheduler.cindyTest.rulesHint')}</legend>
        {(['actWhen', 'stopWhen', 'passWhen'] as const).map((key) => (
          <label key={key} className="flex flex-col gap-1">
            {t(`scheduler.cindyTest.${key}` as const)}
            <Textarea
              rows={2}
              required={hasRules}
              maxLength={800}
              value={draft[key]}
              disabled={locked}
              onChange={(value) => setDraft((prev) => ({ ...prev, [key]: value }))}
            />
          </label>
        ))}
      </fieldset>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-center gap-2">
          {t('scheduler.cindyTest.limit')}
          <Input
            className="w-20"
            type="number"
            min={target === 'bug' ? 6 : 1}
            max={100}
            required
            value={input.count ? String(input.count) : ''}
            disabled={locked}
            onChange={(value) => change({ count: Number(value) })}
          />
        </label>
        <div className="flex gap-2">
          <Button type="button" variant="secondary" disabled={locked} onClick={cancel}>
            {t('scheduler.confirm.delete.cancel')}
          </Button>
          <Button type="submit" variant="primary" disabled={!canSave}>
            {t('common.save')}
          </Button>
        </div>
      </div>
    </form>
  );
}
