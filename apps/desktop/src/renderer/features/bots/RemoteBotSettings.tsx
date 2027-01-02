import { serializeModelRoutes } from '@cindy/maker-shared/model-route';
import { normalizeSchedulerEvent } from '@cindy/maker-shared/schedule-events';
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { ArrowLeft, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  resolveRemoteText,
  parseRemoteResourceChangedPayload,
  type RemoteActionInvokeResponse,
} from '@cindy/device-link';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { Select } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { createCoalescedRefresh } from '@/lib/coalescedRefresh';
import { extractIpcError } from '@/utils/ipcError';
import { cn } from '@/lib/utils';
import { BotModelChainEditor } from './BotModelChainEditor';
import { BotPortraitPicker } from './BotPortraitPicker';
import { BotAvatar } from './BotAvatar';
import { isManagedBotAvatarUrl, isSupportedBotAvatarValue } from '../../../shared/botAvatarValue';
import { rewriteToRemoteMediaOrigin } from '../../../shared/remoteMediaUrl';
import type { RemoteBot } from './remoteBotRoster';
import { useCompanionCloud } from './companionCloudStore';
import { cloudCompanionAt } from './companionCloudPresentation';
import { BotHomeComputerSetting } from './BotHomeComputerSetting';
import { prepareRemoteCompanionWallpaperCleanup } from './companionWallpaperKey';
import {
  readRemoteBotSettings,
  readRemoteBotModelChain,
  settingsChanges,
  settingsClient,
  type RemoteBotSettingsData,
  type SettingsPanel,
  type SettingsValues,
} from './remoteBotSettingsData';

const PROJECT_AUTOMATION_REFRESH_MS = 400;

interface Props {
  initialPage?: 'home' | 'memory' | 'capabilities';
  bot: RemoteBot;
  beforeCloseRef: MutableRefObject<(() => Promise<boolean>) | null>;
  onDeleted(): void;
  wallpaperEntry?: ReactNode;
}
export function RemoteBotSettings(props: Props) {
  const owner = getDataOwnerGeneration();
  return (
    <RemoteBotSettingsContent
      key={`${owner.dataOwnerId}:${owner.generation}:${props.bot.deviceId}:${props.bot.id}`}
      {...props}
    />
  );
}
function RemoteBotSettingsContent({ bot, beforeCloseRef, onDeleted, initialPage = 'home', wallpaperEntry }: Props) {
  const { t, i18n } = useTranslation();
  const homeActor = cloudCompanionAt(useCompanionCloud(), bot.deviceId, bot.id);
  const { confirm, confirmWithCheckbox } = useConfirmDialog();
  const [data, setData] = useState<RemoteBotSettingsData | null>(null);
  const [resourceId, setResourceId] = useState(initialPage === 'memory' ? `settings:${bot.id}/memory` : initialPage === 'capabilities' ? `settings:${bot.id}/connections` : bot.id);
  const [page, setPage] = useState<string | null>(null);
  const [draft, setDraft] = useState<SettingsValues>({});
  const [busy, setBusy] = useState(false);
  const [convertingPortrait, setConvertingPortrait] = useState(false);
  const portraitPending = useRef(false);
  const portraitPreparing = useRef(false);
  const [preparingPortrait, setPreparingPortrait] = useState(false);
  const [loading, setLoading] = useState(true);
  const [revisionPending, renderRevisionPending] = useState(false);
  const revisionPendingRef = useRef(false);
  const setRevisionPending = useCallback((pending: boolean) => {
    revisionPendingRef.current = pending;
    renderRevisionPending(pending);
  }, []);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
  const mounted = useRef(false);
  const sequence = useRef(0);
  const inFlight = useRef(false);
  const scope = useRef(getDataOwnerGeneration());
  const online = useRef(bot.online);
  online.current = bot.online;
  const abort = useRef<AbortController | null>(null);
  useEffect(() => {
    mounted.current = true;
    abort.current = new AbortController();
    return () => {
      mounted.current = false;
      sequence.current++;
      abort.current?.abort();
    };
  }, []);
  const current = () => mounted.current && isDataOwnerGenerationCurrent(scope.current);
  const label = (text: SettingsPanel['title']) => resolveRemoteText(text, i18n.language);
  const editorScope = useRef('');
  const portraitRequest = useRef(0);
  editorScope.current = `${resourceId}:${page}`;
  const hostAvatar = data?.resource.display.avatar;
  const hostAvatarPreview =
    hostAvatar && isManagedBotAvatarUrl(hostAvatar.value)
      ? rewriteToRemoteMediaOrigin(hostAvatar.value, { kind: 'device', deviceId: bot.deviceId })
      : undefined;
  const panel = data?.panels.find((item) => item.id === page);
  const changes = panel ? settingsChanges(panel, draft) : {};
  const dirty = Object.keys(changes).length > 0;
  const latest = useRef({ data, panel, dirty });
  latest.current = { data, panel, dirty };
  const read = useCallback(
    (id: string) => readRemoteBotSettings(bot.deviceId, id, i18n.language),
    [bot.deviceId, i18n.language],
  );
  const coalesce = useMemo(() => createCoalescedRefresh<void>(), [read, resourceId]);
  const load = useCallback((background = false) => {
    const token = ++sequence.current;
    return coalesce(async () => {
      if (!current() || token !== sequence.current) return;
      if (
        !online.current ||
        inFlight.current ||
        portraitPending.current ||
        portraitPreparing.current
      ) {
        setLoading(false);
        return;
      }
      setLoading(true);
      try {
        const next = await read(resourceId);
        if (
          !current() ||
          token !== sequence.current ||
          portraitPending.current ||
          portraitPreparing.current
        )
          return;
        if (
          latest.current.dirty &&
          latest.current.data?.resource.revision !== next.resource.revision
        ) {
          setError('conflict');
          return;
        }
        setData(next);
        setRevisionPending(false);
        setError(null);
        if (!latest.current.dirty)
          setDraft(next.panels.find((item) => item.id === latest.current.panel?.id)?.values ?? {});
      } catch {
        if (current() && token === sequence.current && (!background || !latest.current.data)) setError('loadFailed');
      } finally {
        if (current() && token === sequence.current) setLoading(false);
      }
    });
  }, [coalesce, read, resourceId, setRevisionPending]);
  useEffect(() => {
    void load();
    return () => {
      sequence.current++;
    };
  }, [load, bot.online]);
  useEffect(() => {
    const showingPlans = bot.online && resourceId === bot.id && (page === null || page === 'project-automations');
    let disposed = false;
    let pending = false;
    let reading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const queue = () => {
      if (disposed || !pending || reading || timer !== undefined || document.hidden) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (document.hidden) return;
        pending = false;
        reading = true;
        void load(true).finally(() => {
          reading = false;
          queue();
        });
      }, PROJECT_AUTOMATION_REFRESH_MS);
    };
    const unsubscribe = window.electronAPI.deviceLink.onRemotePush((push, stamp) => {
      if (push.deviceId !== bot.deviceId) return;
      if (push.channel === REMOTE_RESOURCE_CHANGED_CHANNEL) {
        const payload = parseRemoteResourceChangedPayload(push.payload);
        if (payload?.collectionId === 'teammates' &&
          (!payload.resourceRefs?.length || payload.resourceRefs.some(ref => ref.kind === 'bot' &&
            (ref.id === bot.id || ref.id === resourceId || ref.id.startsWith(`${resourceId}/`)))) &&
          isDeviceLinkRemotePushCurrent(push, stamp) &&
          !latest.current.dirty && !portraitPending.current && !portraitPreparing.current) void load();
        return;
      }
      if (!showingPlans || push.channel !== 'maker:schedule:event' || !isDeviceLinkRemotePushCurrent(push, stamp)) return;
      const event = normalizeSchedulerEvent(push.payload);
      const matches = event.type === 'changed' && (event.projectTeammateIds === null || event.projectTeammateIds?.includes(bot.id));
      const lostChanges = event.type === 'ready' || (event.type === 'unknown' && event.rawType === 'resync');
      if (!matches && !lostChanges) return;
      pending = true;
      queue();
    });
    if (showingPlans) document.addEventListener('visibilitychange', queue);
    return () => {
      disposed = true;
      clearTimeout(timer);
      unsubscribe();
      document.removeEventListener('visibilitychange', queue);
    };
  }, [bot.deviceId, bot.id, bot.online, load, page, resourceId]);

  const submit = async (
    target: SettingsPanel,
    values: SettingsValues,
    mutation: boolean,
  ): Promise<boolean> => {
    if (
      !data ||
      !target.action ||
      target.action.disabled ||
      !online.current ||
      inFlight.current ||
      portraitPending.current ||
      portraitPreparing.current ||
      revisionPendingRef.current ||
      !current()
    )
      return false;
    inFlight.current = true;
    sequence.current++;
    setBusy(true);
    setReceipt(null);
    try {
      const confirmation = target.action.confirmation;
      const supportsKeepLocalProject = target.id === 'delete'
        && Boolean(target.action.fields?.some((field) => field.id === 'keepLocalProject'));
      let keepLocalProject = false;
      if (confirmation) {
        if (supportsKeepLocalProject) {
          const companionName = label(data.resource.display.title);
          const result = await confirmWithCheckbox({
            title: t('bots.lifecycle.deleteNamedTitle', { name: companionName }),
            description: t('bots.lifecycle.deleteDescription', { name: companionName }),
            confirmText: confirmation.confirmLabel ? label(confirmation.confirmLabel) : t('bots.lifecycle.delete'),
            confirmVariant: 'destructive',
            checkboxLabel: t('bots.lifecycle.keepLocalProject'),
            checkboxDefaultChecked: false,
            checkedOverrides: {
              description: t('bots.lifecycle.deleteDescriptionKeepProject', { name: companionName }),
              confirmText: confirmation.confirmLabel ? label(confirmation.confirmLabel) : t('bots.lifecycle.delete'),
              confirmVariant: 'destructive',
            },
          });
          if (!result.ok) return false;
          keepLocalProject = result.checked;
        } else if (
          !(await confirm(
            {
              title: target.id === 'delete'
                ? t('bots.lifecycle.deleteNamedTitle', { name: label(data.resource.display.title) })
                : label(confirmation.title),
              description: target.id === 'delete'
                ? t('bots.lifecycle.deleteDescription', { name: label(data.resource.display.title) })
                : confirmation.body
                  ? label(confirmation.body)
                  : undefined,
              confirmText: confirmation.confirmLabel ? label(confirmation.confirmLabel) : undefined,
              confirmVariant: target.action.tone === 'destructive' ? 'destructive' : 'default',
            },
            abort.current?.signal,
          ))
        ) {
          return false;
        }
      }
      if (!current() || !online.current) return false;
      const fresh = await read(resourceId);
      if (!current() || !online.current) return false;
      if (fresh.resource.revision !== data.resource.revision) {
        setError('conflict');
        return false;
      }
      const action = fresh.panels.find((item) => item.id === target.id)?.action;
      if (!action || action.disabled) {
        setError('unsupported');
        return false;
      }
      const cleanWallpaper = target.id === 'delete' && mutation
        ? prepareRemoteCompanionWallpaperCleanup(bot.deviceId, bot.id)
        : undefined;
      const freshSupportsKeepProject = Boolean(action.fields?.some((field) => field.id === 'keepLocalProject'));
      const response = (await window.electronAPI.deviceLink.invoke(
        bot.deviceId,
        REMOTE_RESOURCE_INVOKE_CHANNEL,
        [
          {
            client: settingsClient(i18n.language),
            collectionId: 'teammates',
            resourceRef: fresh.resource.ref,
            actionId: action.id,
            input:
              target.id === 'delete'
                ? freshSupportsKeepProject
                  ? { keepLocalProject }
                  : { confirmName: label(fresh.resource.display.title) }
                : values,
          },
        ],
      )) as RemoteActionInvokeResponse;
      if (cleanWallpaper) await cleanWallpaper();
      if (!current()) return false;
      setError(null);
      setDraft({ ...target.values, ...values });
      const updated = {
        ...data,
        panels: data.panels.map((item) =>
          item.id === target.id ? { ...item, values: { ...item.values, ...values } } : item,
        ),
      };
      setData(updated);
      latest.current = {
        data: updated,
        panel: updated.panels.find((item) => item.id === page),
        dirty: false,
      };
      const toast = response.effects?.find((effect) => effect.kind === 'toast');
      setReceipt(toast?.kind === 'toast' ? label(toast.message) : t('bots.autosave.saved'));
      if (target.id === 'delete' && mutation) {
        onDeleted();
        return true;
      }
      if (target.id === 'remove' && mutation) {
        setData(null);
        setDraft({});
        setPage(null);
        setResourceId(resourceId.slice(0, resourceId.lastIndexOf('/')));
        return true;
      }
      setRevisionPending(true);
      try {
        const next = await read(resourceId);
        if (!current()) return false;
        setData(next);
        setDraft(next.panels.find((item) => item.id === target.id)?.values ?? {});
        setRevisionPending(false);
      } catch {
        if (current()) setError('loadFailed');
      }
      return true;
    } catch (failure) {
      if (current())
        setError(
          extractIpcError(failure)?.code === 'PRECONDITION_FAILED' ? 'conflict' : 'saveFailed',
        );
      return false;
    } finally {
      inFlight.current = false;
      if (current()) {
        setBusy(false);
        setLoading(false);
      }
    }
  };
  const save = () => {
    if (portraitPending.current || portraitPreparing.current) return Promise.resolve(false);
    return panel?.action && dirty
      ? submit(panel, changes, false)
      : Promise.resolve(!inFlight.current);
  };
  const leave = async () => {
    if (inFlight.current || portraitPending.current || portraitPreparing.current) return false;
    if (!latest.current.dirty) return true;
    const discard = await confirm(
      {
        title: t('bots.memory.unsavedTitle'),
        description: t('bots.remoteSettings.leaveDescription'),
        confirmText: t('bots.memory.discard'),
        cancelText: t('bots.memory.continueEditing'),
      },
      abort.current?.signal,
    );
    if (!discard || !current()) return false;
    latest.current.dirty = false;
    setDraft(latest.current.panel?.values ?? {});
    return true;
  };
  useEffect(() => {
    beforeCloseRef.current = leave;
    return () => {
      beforeCloseRef.current = null;
    };
  });
  const open = async (id: string | null, resource = resourceId) => {
    if (!(await leave()) || !current()) return;
    setReceipt(null);
    if (!revisionPendingRef.current || resource !== resourceId) setError(null);
    if (resource !== resourceId) {
      setRevisionPending(false);
      setData(null);
      setResourceId(resource);
      setDraft({});
    } else setDraft(data?.panels.find((item) => item.id === id)?.values ?? {});
    setPage(id);
    if (id === 'project-automations' && resource === resourceId) void load(true);
  };
  const reload = async () => {
    if (inFlight.current || portraitPending.current || portraitPreparing.current) return;
    if (
      dirty &&
      !(await confirm(
        {
          title: t('bots.memory.unsavedTitle'),
          description: t('bots.remoteSettings.discardDescription'),
          confirmText: t('bots.memory.discard'),
        },
        abort.current?.signal,
      ))
    )
      return;
    if (!current()) return;
    latest.current.dirty = false;
    setDraft(panel?.values ?? {});
    await load();
  };
  const unavailable =
    busy ||
    loading ||
    revisionPending ||
    !bot.online ||
    error === 'conflict' ||
    !!panel?.action?.disabled;
  const disabled = unavailable || convertingPortrait || preparingPortrait;
  const row = (id: string, title: string, action: () => void, danger = false) => (
    <button
      key={id}
      type="button"
      disabled={busy || convertingPortrait || preparingPortrait || loading || revisionPending}
      onClick={action}
      className={cn(
        'flex min-h-10 w-full items-center justify-between gap-3 rounded-full px-3 py-2 text-left text-13 disabled:opacity-50',
        danger
          ? 'text-[var(--text-danger)] hover:bg-[color-mix(in_srgb,var(--text-danger)_8%,transparent)]'
          : 'hover:bg-[var(--surface-hover)]',
      )}
    >
      <span>{title}</span>
      <ChevronRight size={16} />
    </button>
  );
  const fields = (item: SettingsPanel) =>
    item.action?.fields?.map((field) => {
      const id = `remote-bot-${field.id}`;
      if (['modelChain', 'taskModel', 'taskFollowsPrimary', 'confirmName', 'keepLocalProject'].includes(field.id)) return null;
      const change = (value: string | boolean) => {
        if (!disabled && !revisionPendingRef.current)
          setDraft((valueBefore) => ({ ...valueBefore, [field.id]: value }));
      };
      return (
        <label
          key={field.id}
          htmlFor={id}
          className={cn(
            'flex gap-2 text-13 text-[var(--text-secondary)]',
            field.kind === 'toggle' ? 'flex-row-reverse items-center justify-end' : 'flex-col',
          )}
        >
          <span>{label(field.label)}</span>
          {field.kind === 'toggle' ? (
            <Checkbox
              id={id}
              checked={draft[field.id] === true}
              disabled={disabled}
              onChange={(event) => change(event.target.checked)}
            />
          ) : field.kind === 'select' ? (
            <Select
              id={id}
              label={label(field.label)}
              value={String(draft[field.id] ?? '')}
              disabled={disabled}
              options={(field.options ?? []).map((option) => ({
                value: option.value,
                label: label(option.label),
              }))}
              onValueChange={change}
            />
          ) : field.kind === 'multiline' ? (
            <Textarea
              id={id}
              value={String(draft[field.id] ?? '')}
              rows={8}
              disabled={disabled}
              required={field.required}
              onChange={change}
              className="min-h-24 resize-none [field-sizing:content]"
            />
          ) : (
            <Input
              id={id}
              value={String(draft[field.id] ?? '')}
              disabled={disabled}
              required={field.required}
              onChange={change}
            />
          )}
        </label>
      );
    });
  const editor = (item: SettingsPanel) => (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      {(item.id === 'follow-up' || item.id === 'project') ? <p className="text-12 leading-5 text-[var(--text-secondary)]">{item.text}</p> : null}
      {item.id === 'avatar' ? (
        <BotPortraitPicker
          disabled={disabled}
          onPreparingChange={(pending) => {
            portraitPreparing.current = pending;
            if (current()) setPreparingPortrait(pending);
          }}
          fallback={
            hostAvatar && isSupportedBotAvatarValue(hostAvatar.value) ? (
              <BotAvatar
                bot={{
                  ...bot,
                  avatar: hostAvatar.value,
                  avatarColor: hostAvatar.color ?? bot.avatarColor,
                }}
                size="xl"
                className="h-full w-full"
              />
            ) : undefined
          }
          value={
            typeof draft.avatarImageBase64 === 'string' && draft.avatarImageBase64
              ? `data:image/jpeg;base64,${draft.avatarImageBase64}`
              : hostAvatarPreview
          }
          onChange={(value) => {
            if (
              unavailable ||
              revisionPendingRef.current ||
              !current() ||
              inFlight.current ||
              portraitPending.current
            )
              return;
            const selectedScope = editorScope.current;
            const request = ++portraitRequest.current;
            portraitPending.current = true;
            setConvertingPortrait(true);
            setError(null);
            void (async () => {
              try {
                const image = new Image();
                image.src = value;
                await image.decode();
                if (
                  !current() ||
                  request !== portraitRequest.current ||
                  selectedScope !== editorScope.current
                )
                  return;
                const canvas = document.createElement('canvas');
                canvas.width = canvas.height = 128;
                const context = canvas.getContext('2d');
                if (!context) throw new Error('Image unavailable');
                context.drawImage(image, 0, 0, 128, 128);
                setDraft({ avatarImageBase64: canvas.toDataURL('image/jpeg', 0.85).split(',')[1] });
                latest.current.dirty = true;
              } catch {
                if (
                  current() &&
                  request === portraitRequest.current &&
                  selectedScope === editorScope.current
                )
                  setError('saveFailed');
              } finally {
                if (request === portraitRequest.current) {
                  portraitPending.current = false;
                  if (current()) setConvertingPortrait(false);
                }
              }
            })();
          }}
        />
      ) : (
        fields(item)
      )}
      {item.id === 'models' ? (
        <><BotModelChainEditor
          label={t('bots.model.primary')}
          deviceId={bot.deviceId}
          {...(item.modelGroups ? { hostModelGroups: item.modelGroups } : {})}
          value={readRemoteBotModelChain(draft.modelChain)}
          disabled={disabled || draft.followsDefault === true}
          onChange={(chain) => {
            if (!disabled && !revisionPendingRef.current)
              setDraft((previous) => ({
                ...previous,
                modelChain: serializeModelRoutes(chain),
                followsDefault: false,
              }));
          }}
        />
        </>
      ) : null}
      <Button
        type="submit"
        variant="cta"
        disabled={disabled || !dirty}
        loading={busy || convertingPortrait || preparingPortrait}
      >
        {t('bots.save')}
      </Button>
    </form>
  );
  const panels = data?.panels ?? [];
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-5 text-[var(--text-primary)]">
      {homeActor ? (
        <BotHomeComputerSetting bot={{ id: bot.id, name: bot.name }} className="mb-4" />
      ) : (
        <p className="mb-4 truncate text-12 text-[var(--text-tertiary)]">{bot.deviceName}</p>
      )}
      {page || resourceId !== bot.id ? (
        <Button
          variant="secondary"
          tone="quiet"
          compact
          className="mb-4"
          disabled={busy || convertingPortrait || preparingPortrait}
          onClick={() =>
            void open(
              null,
              resourceId === bot.id
                ? bot.id
                : resourceId.includes('/connections/') ||
                    resourceId.includes('/projects/') ||
                    resourceId.includes('/skills/') ||
                    resourceId.includes('/memory/')
                  ? resourceId.slice(0, resourceId.lastIndexOf('/'))
                  : bot.id,
            )
          }
        >
          <ArrowLeft size={16} />
          {t('bots.settingsBack')}
        </Button>
      ) : null}
      {!page && resourceId === bot.id ? wallpaperEntry : null}
      {!bot.online ? (
        <p role="status" className="mb-4 text-13">
          {t('bots.remote.offlineDescription', { name: bot.name, device: bot.deviceName })}
        </p>
      ) : null}
      {error ? (
        <div role="alert" className="mb-4 space-y-2 text-13">
          <p>{t(`bots.remoteSettings.${error}`)}</p>
          <Button
            variant="secondary"
            compact
            disabled={busy || convertingPortrait || preparingPortrait || !bot.online}
            onClick={() => void reload()}
          >
            {t('bots.memory.useLatest')}
          </Button>
        </div>
      ) : null}
      {receipt ? (
        <p role="status" className="mb-4 text-12 text-[var(--text-secondary)]">
          {receipt}
        </p>
      ) : null}
      {loading && !data ? <Spinner size={18} /> : null}
      {page && panel ? (
        <>
          <h2 className="mb-4 text-15 font-medium">{label(panel.title)}</h2>
          {panel.action ? (
            editor(panel)
          ) : (
            <p className="whitespace-pre-wrap text-13">{panel.text}</p>
          )}
        </>
      ) : !page && data ? (
        <div className="space-y-1">
          {resourceId !== bot.id ? (
            <h2 className="mb-4 text-15 font-medium">{label(data.resource.display.title)}</h2>
          ) : null}
          {[...panels]
            .sort((a, b) => Number(b.id === 'models') - Number(a.id === 'models'))
            .map((item) =>
              item.entries.length ? (
                <div key={item.id}>
                  {item.id === 'projects' && item.text.trim() ? (
                    <p className="mb-2 text-12 leading-[1.667] text-[var(--text-secondary)]">{item.text}</p>
                  ) : null}
                  {item.entries.map((entry) =>
                    row(entry.id, label(entry.title), () => void open(null, entry.resourceId)),
                  )}
                </div>
              ) : item.action && ['restart', 'resume', 'delete', 'remove'].includes(item.id) ? (
                row(item.id, label(item.action.label), () => void submit(item, {}, true), item.id === 'delete' || item.id === 'remove')
              ) : item.action || item.text ? (
                row(item.id, label(item.title), () => void open(item.id))
              ) : null,
            )}
          {!panels.some((item) => item.action || item.entries.length || item.id === 'project-automations') ? (
            <p className="py-3 text-13 text-[var(--text-secondary)]">
              {t(
                resourceId === bot.id
                  ? 'bots.remoteSettings.unsupported'
                  : 'bots.remoteSettings.empty',
              )}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
