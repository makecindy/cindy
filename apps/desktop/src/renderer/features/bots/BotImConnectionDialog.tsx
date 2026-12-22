import { standardSessionRoute } from '@/lib/orcaSessionIdentity';

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Archive, ChevronRight, ChevronUp, X } from 'lucide-react';
import { useInRouterContext, useNavigate } from 'react-router-dom';

import { ChromeIconButton } from '@/components/title-bar/ChromeIconButton';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SettingsBlock, SettingsCard, SettingsRow } from '@/components/ui/settings-rows';
import { Spinner } from '@/components/ui/spinner';
import { DiscordChannelAccessSection } from '@/components/settings/DiscordChannelAccessSection';
import { FeishuCardSetupLinks } from '@/components/settings/FeishuCardSetupLinks';
import { FeishuReplyRows } from '@/components/settings/FeishuReplySettings';
import { imEntrancePluginName } from '@/components/settings/ImPluginEntrances';
import { GhostPluginIcon } from '@/features/plugin/GhostPluginIcon';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import { formatRelative } from '@/hooks/useRelativeTime';
import type { InstalledGhost } from '../../../shared/ghost';
import {
  BOT_IM_CONNECT_TIMEOUT_REASON,
  type BotIMessageConfig,
  type BotImConnectionGroup,
  type BotImConnectionLane,
  type BotImConnectionListPayload,
  type BotImConnectionView,
  type BotImGroupActivationMode,
} from '../../../shared/botImConnection';
import { useBotTranslation } from './botPronounContext';
import {
  addBotImConnection,
  archiveBotImConnectionLane,
  botImConnectionDiscordChannelsSupported,
  botImConnectionFeishuReplySupported,
  botImConnectionGroupsSupported,
  botImConnectionLaneArchiveSupported,
  botImConnectionLanesSupported,
  discordChannelAccessSourceFor,
  listBotImConnectionGroups,
  listBotImConnectionLanes,
  maskBotImContextId,
  removeBotImConnection,
  resetBotImConnectionLane,
  setBotImConnectionGroupActivation,
  type BotImConnectionApi,
} from './botImConnectionClient';

export type StatusTone = 'connected' | 'pending' | 'off' | 'error';

export interface ChannelRowStatus {
  labelKey: string;
  tone: StatusTone;
  detail?: string;
}

export function statusPresentation(view: BotImConnectionView): { key: string; tone: StatusTone; detail?: string } {
  switch (view.status.kind) {
    case 'connected':
      return { key: 'connected', tone: 'connected' };
    case 'connecting':
      return { key: 'connecting', tone: 'pending' };
    case 'offline':
      return { key: 'offline', tone: 'off' };
    case 'conflict':
      return { key: 'conflict', tone: 'error' };
    case 'error':
      return { key: 'error', tone: 'error', detail: view.status.reason };
    default:
      return { key: 'idle', tone: 'off' };
  }
}

export const STATUS_DOT: Record<StatusTone, string> = {
  connected: 'var(--settings-badge-connected)',
  pending: 'var(--settings-badge-needs-config)',
  off: 'var(--settings-badge-needs-config)',
  error: 'var(--error-fg)',
};

export const STATUS_TEXT: Record<StatusTone, string> = {
  connected: 'var(--settings-badge-connected-text)',
  pending: 'var(--text-tertiary)',
  off: 'var(--text-tertiary)',
  error: 'var(--error-fg)',
};

export function ChannelStatusValue({ status }: { status: ChannelRowStatus }) {
  const { t } = useBotTranslation();
  const label = `${t(status.labelKey)}${status.detail ? ` · ${status.detail}` : ''}`;
  return (
    <span
      className="inline-flex min-w-0 items-center gap-1.5"
      style={{ color: STATUS_TEXT[status.tone] }}
      title={status.detail}
    >
      <span
        aria-hidden
        className="h-1.5 w-1.5 shrink-0 rounded-full"
        style={{ backgroundColor: STATUS_DOT[status.tone] }}
      />
      <span className="truncate">{label}</span>
    </span>
  );
}

export function botImIdentityLabel(view: BotImConnectionView): string {
  if (view.channel === 'telegram') {
    return view.identity.username ? `@${view.identity.username}` : (view.botContextId ?? '');
  }
  if (view.channel === 'discord' && view.identity.username) return view.identity.username;
  return view.botContextId ? maskBotImContextId(view.botContextId) : '';
}

export function BotImConnectionDialog({
  connection,
  api,
  botName,
  title,
  deviceId,
  canEnterCredentials = false,
  open,
  onOpenChange,
  onApplied,
  onOpenBot,
}: {
  connection: BotImConnectionView;
  api: BotImConnectionApi | null;
  botName: string;
  title?: string;
  deviceId?: string;
  canEnterCredentials?: boolean;
  open: boolean;
  onOpenChange?: (open: boolean) => void;
  onApplied?: (next: BotImConnectionListPayload) => void;
  onOpenBot?: () => void;
}) {
  const { t } = useBotTranslation();
  const { confirm } = useConfirmDialog();
  const [removing, setRemoving] = useState(false);
  const [editing, setEditing] = useState<{ id: string; config: BotIMessageConfig } | null>(null);
  const [loadingEdit, setLoadingEdit] = useState(false);
  const [groupVersion, setGroupVersion] = useState(0);

  const platform =
    connection.channel === 'feishu'
      ? t(connection.service === 'lark' ? 'bots.channels.platform.lark' : 'bots.channels.platform.feishu')
      : t(`bots.channels.platform.${connection.channel}`);
  const status = statusPresentation(connection);
  const identity = botImIdentityLabel(connection);
  const heading = title ?? platform;
  const subtitleIdentity =
    heading === identity
      ? platform
      : heading === platform
        ? identity
        : [platform, identity].filter(Boolean).join(' · ');

  const edit = async () => {
    if (!api?.getIMessageConfig || loadingEdit || removing) return;
    setLoadingEdit(true);
    try {
      setEditing({ id: connection.id, config: await api.getIMessageConfig({ id: connection.id }) });
    } catch {
      toast.error(t('bots.channels.edit.loadFailed'));
    } finally {
      setLoadingEdit(false);
    }
  };

  const remove = async () => {
    if (removing) return;
    const ok = await confirm({
      layer: 'modal-nested',
      title: t('bots.channels.removeConfirm.title', { platform }),
      description: t('bots.channels.removeConfirm.description', { name: botName }),
      confirmText: t('bots.channels.removeConfirm.confirm'),
      cancelText: t('bots.channels.removeConfirm.cancel'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    setRemoving(true);
    try {
      const next = await removeBotImConnection(api, connection.id);
      onApplied?.(next);
      onOpenChange?.(false);
    } catch {
      await confirm({
        layer: 'modal-nested',
        title: t('bots.channels.removeConfirm.failed'),
        confirmText: t('bots.channels.removeConfirm.ok'),
        showCancel: false,
      });
    } finally {
      setRemoving(false);
    }
  };

  const showFeishuReply = connection.channel === 'feishu' && !deviceId && botImConnectionFeishuReplySupported(api);
  const showFeishuSetup = connection.channel === 'feishu' && Boolean(connection.service);
  const uncertainCount = connection.health
    ? connection.health.uncertainInputs + connection.health.uncertainSends
    : 0;
  const showIMessageHealth = Boolean(connection.health?.automationDenied) || uncertainCount > 0;
  const canEditIMessage =
    connection.channel === 'imessage' &&
    canEnterCredentials &&
    Boolean(api?.getIMessageConfig && api.updateIMessageConfig);
  const canRemove = Boolean(api && typeof api.remove === 'function');

  return (
    <>
      <Dialog.Root open={open && !editing} onOpenChange={(next) => { if (!removing) onOpenChange?.(next); }}>
        <Dialog.Portal>
          <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
          <Dialog.Content
            aria-describedby={undefined}
            onPointerDownOutside={(event) => event.preventDefault()}
            onEscapeKeyDown={(event) => {
              if (removing) event.preventDefault();
            }}
            className="modal-panel fixed inset-0 z-modal-raised m-auto flex h-fit max-h-[85vh] w-[min(460px,calc(100vw-32px))] flex-col gap-3 p-4 outline-none"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <Dialog.Title className="min-w-0 break-words text-16 font-medium text-[var(--confirm-title)]">
                  {heading}
                </Dialog.Title>
                <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5 text-12 text-[var(--text-secondary)]">
                  {subtitleIdentity ? (
                    <>
                      <span className="min-w-0 truncate">{subtitleIdentity}</span>
                      <span aria-hidden className="text-[var(--text-tertiary)]">
                        ·
                      </span>
                    </>
                  ) : null}
                  <ChannelStatusValue
                    status={{
                      labelKey: `bots.channels.status.${status.key}`,
                      tone: status.tone,
                      detail: status.detail,
                    }}
                  />
                </div>
              </div>
              <Dialog.Close
                aria-label={t('bots.close')}
                className="-my-1 -mr-1 flex size-8 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <X size={16} aria-hidden />
              </Dialog.Close>
            </div>
            <SettingsCard className="min-h-0 overflow-y-auto">
              {showFeishuReply ? <FeishuReplyRows id={connection.id} /> : null}
              {showFeishuSetup && connection.service ? (
                <SettingsBlock className="py-3">
                  <FeishuCardSetupLinks
                    service={connection.service}
                    appId={connection.status.kind === 'connected' ? connection.status.appId : connection.botContextId}
                  />
                </SettingsBlock>
              ) : null}
              {showIMessageHealth ? (
                <SettingsBlock className="flex flex-col gap-1.5 py-3">
                  {connection.health?.automationDenied ? (
                    <p className="text-12 leading-[1.5] text-[var(--text-secondary)]">
                      {t('bots.channels.add.imessage.automationDenied')}
                    </p>
                  ) : null}
                  {uncertainCount > 0 ? (
                    <p className="text-12 leading-[1.5] text-[var(--text-secondary)]">
                      {t('bots.channels.add.imessage.uncertain', { count: uncertainCount })}
                    </p>
                  ) : null}
                </SettingsBlock>
              ) : null}
              {(connection.channel === 'telegram' || connection.channel === 'imessage') &&
              connection.botContextId &&
              botImConnectionGroupsSupported(api) ? (
                <ConnectionGroups
                  api={api}
                  connectionId={connection.id}
                  botName={botName}
                  refreshVersion={groupVersion}
                />
              ) : null}
              {connection.channel === 'discord' && api && botImConnectionDiscordChannelsSupported(api) ? (
                <SettingsBlock className="py-3">
                  <ConnectionDiscordChannels
                    api={api}
                    connectionId={connection.id}
                    botName={botName}
                    deviceId={deviceId}
                  />
                </SettingsBlock>
              ) : null}
              {connection.botContextId && botImConnectionLanesSupported(api) ? (
                <ConnectionLanes
                  api={api}
                  connectionId={connection.id}
                  botName={botName}
                  platform={platform}
                  deviceId={deviceId}
                />
              ) : null}
              {canEditIMessage ? (
                <SettingsRow
                  title={t('bots.channels.edit.button')}
                  disabled={loadingEdit || removing}
                  chevron
                  onClick={() => void edit()}
                />
              ) : null}
              {onOpenBot ? (
                <SettingsRow
                  title={t('settings.imBot.replyTarget.openCompanion', { name: botName })}
                  chevron
                  onClick={() => {
                    onOpenChange?.(false);
                    onOpenBot();
                  }}
                />
              ) : null}
              {canRemove ? (
                <SettingsRow
                  danger
                  title={t('bots.channels.remove')}
                  aria-label={t('bots.channels.removeAria', { platform })}
                  disabled={removing}
                  onClick={() => void remove()}
                />
              ) : null}
            </SettingsCard>
            <p className="px-1 text-12 leading-[1.5] text-[var(--text-tertiary)]">
              {t('bots.channels.externalNote', { name: botName })}
            </p>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      {editing ? (
        <BotIMessageFormDialog
          botName={botName}
          api={api}
          editing={editing}
          onApplied={(next) => {
            onApplied?.(next);
            setGroupVersion((version) => version + 1);
          }}
          onOpenChange={(next) => { if (!next) setEditing(null); }}
        />
      ) : null}
    </>
  );
}

function ConnectionGroups({
  api,
  connectionId,
  botName,
  refreshVersion,
}: {
  api: BotImConnectionApi | null;
  connectionId: string;
  botName: string;
  refreshVersion: number;
}) {
  const { t } = useBotTranslation();
  const [groups, setGroups] = useState<BotImConnectionGroup[] | null>(null);
  const [error, setError] = useState<'load' | 'save' | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const latest = useRef(0);
  const apiRef = useRef(api);
  apiRef.current = api;

  useEffect(() => {
    let cancelled = false;
    setError(null);
    void listBotImConnectionGroups(apiRef.current, connectionId)
      .then((payload) => {
        if (!cancelled) setGroups(payload.groups);
      })
      .catch(() => {
        if (!cancelled) setError('load');
      });
    return () => {
      cancelled = true;
    };
  }, [connectionId, reloadToken, refreshVersion]);

  const setMode = useCallback(
    (chatId: string, mode: BotImGroupActivationMode) => {
      const revision = ++latest.current;
      setGroups((current) =>
        current ? current.map((g) => (g.chatId === chatId ? { ...g, activation: mode } : g)) : current,
      );
      setError(null);
      void setBotImConnectionGroupActivation(apiRef.current, connectionId, chatId, mode)
        .then((payload) => {
          if (revision === latest.current) setGroups(payload.groups);
        })
        .catch(() => {
          if (revision !== latest.current) return;
          setError('save');
          void listBotImConnectionGroups(apiRef.current, connectionId)
            .then((payload) => {
              if (revision === latest.current) setGroups(payload.groups);
            })
            .catch(() => undefined);
        });
    },
    [connectionId],
  );

  if (groups === null && error !== 'load') return null;
  if (groups !== null && groups.length === 0 && error === null) return null;
  return (
    <SettingsBlock className="flex flex-col gap-2 py-3">
      <div className="text-12 font-medium text-[var(--text-primary)]">{t('bots.channels.groups.title')}</div>
      <p className="text-11 leading-[1.5] text-[var(--text-tertiary)]">
        {t('bots.channels.groups.hint', { name: botName })}
      </p>
      {error !== null ? (
        <p className="flex items-center gap-2 text-12 text-[var(--text-danger)]">
          <span>{t(error === 'load' ? 'bots.channels.groups.loadFailed' : 'bots.channels.groups.saveFailed')}</span>
          <button
            type="button"
            className="underline-offset-2 hover:underline"
            onClick={() => setReloadToken((value) => value + 1)}
          >
            {t('bots.channels.groups.retry')}
          </button>
        </p>
      ) : null}
      {(groups ?? []).map((group) => (
        <div key={group.chatId} className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="truncate text-12 text-[var(--text-primary)]">{group.chatName || group.chatId}</div>
            <div className="text-11 text-[var(--text-tertiary)]">{group.chatId}</div>
          </div>
          <SegmentedControl
            aria-label={`${group.chatName || group.chatId} · ${t('bots.channels.groups.title')}`}
            value={group.activation}
            onValueChange={(mode) => setMode(group.chatId, mode)}
            optionClassName="text-11"
            options={(['mention', 'always'] as const).map((mode) => ({
              value: mode,
              label: t(`bots.channels.groups.mode.${mode}`),
            }))}
          />
        </div>
      ))}
    </SettingsBlock>
  );
}

function ConnectionDiscordChannels({
  api,
  connectionId,
  botName,
  deviceId,
}: {
  api: BotImConnectionApi;
  connectionId: string;
  botName: string;
  deviceId: string | null | undefined;
}) {
  const source = useMemo(() => discordChannelAccessSourceFor(api, connectionId), [api, connectionId]);
  return (
    <DiscordChannelAccessSection
      connected
      source={source}
      sourceKey={`${deviceId ?? 'local'}:${connectionId}`}
      members={{ botName }}
    />
  );
}

const LANES_REFRESH_MS = 20_000;

const LANE_KIND_KEY: Record<BotImConnectionLane['kind'], string> = {
  'owner-dm': 'ownerDm',
  group: 'group',
  topic: 'topic',
  'guest-dm': 'guestDm',
};

export function ConnectionLanes(props: {
  api: BotImConnectionApi | null;
  connectionId: string;
  botName: string;
  platform: string;
  deviceId?: string;
  pluginCanonicalSessionId?: string | null;
  defaultExpanded?: boolean;
}) {
  const inRouter = useInRouterContext();
  return inRouter ? <ConnectionLanesWithRouter {...props} /> : <ConnectionLanesBody {...props} />;
}

function ConnectionLanesWithRouter(props: {
  api: BotImConnectionApi | null;
  connectionId: string;
  botName: string;
  platform: string;
  deviceId?: string;
  pluginCanonicalSessionId?: string | null;
  defaultExpanded?: boolean;
}) {
  const navigate = useNavigate();
  return <ConnectionLanesBody {...props} onOpenSession={(route) => navigate(route)} />;
}

function ConnectionLanesBody({
  api,
  connectionId,
  botName,
  platform,
  deviceId,
  pluginCanonicalSessionId,
  defaultExpanded = false,
  onOpenSession,
}: {
  api: BotImConnectionApi | null;
  connectionId: string;
  botName: string;
  platform: string;
  deviceId?: string;
  pluginCanonicalSessionId?: string | null;
  defaultExpanded?: boolean;
  onOpenSession?: (route: string) => void;
}) {
  const { t } = useBotTranslation();
  const { confirm } = useConfirmDialog();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const contentId = useId();
  const [archivePendingId, setArchivePendingId] = useState<string | null>(null);
  const archiveConfirmRef = useRef<HTMLButtonElement>(null);
  const [lanes, setLanes] = useState<BotImConnectionLane[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [resettingId, setResettingId] = useState<string | null>(null);
  const [archivingId, setArchivingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'done' | 'failed'; text: string } | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const mutatingRef = useRef(false);
  const loadGeneration = useRef(0);
  const apiRef = useRef(api);
  apiRef.current = api;

  useEffect(() => {
    if (!expanded) return;
    let cancelled = false;
    const load = () => {
      const generation = loadGeneration.current;
      void listBotImConnectionLanes(apiRef.current, connectionId)
        .then((payload) => {
          if (cancelled || generation !== loadGeneration.current || mutatingRef.current) return;
          setLanes(payload.lanes);
          setLoadFailed(false);
          setNow(Date.now());
        })
        .catch(() => {
          if (!cancelled && generation === loadGeneration.current && !mutatingRef.current) setLoadFailed(true);
        });
    };
    load();
    const timer = setInterval(() => {
      if (!document.hidden && !mutatingRef.current) load();
    }, LANES_REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [connectionId, expanded, reloadToken]);

  useEffect(() => {
    if (!archivePendingId) return;
    if (!expanded) {
      setArchivePendingId(null);
      return;
    }
    const dismiss = () => setArchivePendingId(null);
    const timer = setTimeout(dismiss, 4000);
    const onMouseDown = (event: MouseEvent) => {
      if (event.target instanceof Node && archiveConfirmRef.current?.contains(event.target)) return;
      dismiss();
    };
    document.addEventListener('mousedown', onMouseDown, true);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('mousedown', onMouseDown, true);
    };
  }, [archivePendingId, expanded]);

  const laneName = (lane: BotImConnectionLane) =>
    lane.kind === 'owner-dm' ? t('bots.channels.lanes.ownerName') : lane.name || lane.chatId || '';

  const mutate = async (lane: BotImConnectionLane, action: 'reset' | 'archive') => {
    if (mutatingRef.current) return;
    mutatingRef.current = true;
    loadGeneration.current += 1;
    const name = laneName(lane);
    const previousLanes = lanes;
    try {
      if (action === 'reset') {
        const ok = await confirm({
          title: t('bots.channels.lanes.resetConfirm.title', { lane: name }),
          description: t(
            lane.kind === 'owner-dm' &&
              (pluginCanonicalSessionId === undefined || lane.sessionId === pluginCanonicalSessionId)
              ? 'bots.channels.lanes.resetConfirm.ownerDescription'
              : 'bots.channels.lanes.resetConfirm.description',
            { name: botName },
          ),
          confirmText: t('bots.channels.lanes.resetConfirm.confirm'),
          cancelText: t('bots.channels.lanes.resetConfirm.cancel'),
        });
        if (!ok) return;
      }
      if (action === 'reset') setResettingId(lane.sessionId);
      else {
        setArchivePendingId(null);
        setArchivingId(lane.sessionId);
        setLanes((current) => current?.filter((row) => row.sessionId !== lane.sessionId) ?? null);
      }
      setNotice(null);
      const payload = await (action === 'reset' ? resetBotImConnectionLane : archiveBotImConnectionLane)(
        apiRef.current,
        connectionId,
        lane.sessionId,
      );
      setLanes(payload.lanes);
      setNow(Date.now());
      if (action === 'reset') setNotice({ tone: 'done', text: t('bots.channels.lanes.resetDone', { lane: name }) });
    } catch {
      if (action === 'archive') {
        setLanes(previousLanes);
        toast.error(t('bots.channels.lanes.archiveFailed'));
      } else setNotice({ tone: 'failed', text: t('bots.channels.lanes.resetFailed') });
      setReloadToken((value) => value + 1);
    } finally {
      mutatingRef.current = false;
      setResettingId(null);
      setArchivingId(null);
    }
  };

  const others = (lanes ?? []).filter((lane) => lane.kind !== 'owner-dm');
  return (
    <SettingsBlock className="flex flex-col gap-2 py-3">
      <div className="flex items-center justify-between text-13 font-medium text-[var(--text-primary)]">
        <span>{t('bots.channels.lanes.title', { platform })}</span>
        <ChromeIconButton
          className="-my-[5px] shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          aria-label={t(expanded ? 'bots.channels.lanes.collapse' : 'bots.channels.lanes.expand', { platform })}
          aria-expanded={expanded}
          aria-controls={contentId}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? <ChevronUp size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
        </ChromeIconButton>
      </div>
      <Collapse open={expanded} id={contentId} inert={!expanded} innerClassName="flex flex-col gap-2">
        <p className="text-11 leading-[1.5] text-[var(--text-tertiary)]">
          {t('bots.channels.lanes.hint', { name: botName })}
        </p>
        {lanes === null && !loadFailed ? (
          <div className="flex justify-center py-2 text-[var(--text-tertiary)]">
            <Spinner size={14} />
          </div>
        ) : null}
        {loadFailed ? (
          <p className="flex items-center gap-2 text-12 text-[var(--text-danger)]">
            <span>{t('bots.channels.lanes.loadFailed')}</span>
            <button
              type="button"
              className="underline-offset-2 hover:underline"
              onClick={() => setReloadToken((value) => value + 1)}
            >
              {t('bots.channels.groups.retry')}
            </button>
          </p>
        ) : null}
        {(lanes ?? []).map((lane) => {
          const name = laneName(lane);
          const canonicalPluginLane = lane.sessionId === pluginCanonicalSessionId;
          const laneKind =
            lane.kind === 'owner-dm' && pluginCanonicalSessionId !== undefined && !canonicalPluginLane
              ? 'guest-dm'
              : lane.kind;
          const meta = [
            lane.kind === 'topic' && lane.threadId
              ? `${t('bots.channels.lanes.kind.topic')} ${lane.threadId.slice(-6)}`
              : t(`bots.channels.lanes.kind.${LANE_KIND_KEY[laneKind]}`),
            lane.state === 'running'
              ? t('bots.channels.lanes.state.running')
              : lane.state === 'failed'
                ? t('bots.channels.lanes.state.failed')
                : null,
            lane.lastActivityAt !== null
              ? formatRelative(lane.lastActivityAt, Math.max(now, lane.lastActivityAt), t)
              : t('bots.channels.lanes.noActivity'),
            lane.lastActivityAt !== null
              ? t('bots.channels.lanes.messageCount', { count: lane.contextMessageCount })
              : null,
          ].filter((part): part is string => !!part);
          return (
            <div key={lane.sessionId} className="flex items-center gap-3">
              <button
                type="button"
                disabled={!onOpenSession}
                onClick={() => onOpenSession?.(standardSessionRoute(lane.sessionId, deviceId))}
                className="min-w-0 flex-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="min-w-0 truncate text-12 text-[var(--text-primary)]" title={name}>
                    {name}
                  </span>
                  {lane.state === 'running' ? (
                    <Spinner size={12} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
                  ) : lane.state === 'failed' ? (
                    <AttentionDot tone="error" />
                  ) : null}
                </span>
                <span className="block text-11 leading-[1.5] text-[var(--text-tertiary)]">{meta.join(' · ')}</span>
              </button>
              {!canonicalPluginLane ? (
                <div className="flex shrink-0 items-center gap-1">
                  {botImConnectionLaneArchiveSupported(api) ? (
                    <div className="relative flex h-7 w-7 shrink-0 items-center justify-end">
                      {archivePendingId === lane.sessionId ? (
                        <Button
                          ref={archiveConfirmRef}
                          type="button"
                          variant="secondary"
                          tone="danger-surface"
                          size="xs"
                          compact
                          className="absolute right-0 top-1/2 w-max min-w-14 -translate-y-1/2 whitespace-nowrap"
                          aria-label={t('ccAgent.sidebar.sessionMenu.archived')}
                          disabled={archivingId !== null || resettingId !== null}
                          onClick={() => void mutate(lane, 'archive')}
                        >
                          {t('ccAgent.sidebar.sessionMenu.archived')}
                        </Button>
                      ) : (
                        <ChromeIconButton
                          className="shrink-0 text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                          aria-label={t('bots.channels.lanes.archiveAria', { lane: name })}
                          tooltip={t('ccAgent.sidebar.sessionMenu.archived')}
                          disabled={archivingId !== null || resettingId !== null}
                          onClick={() => setArchivePendingId(lane.sessionId)}
                        >
                          <Archive size={14} strokeWidth={2} aria-hidden />
                        </ChromeIconButton>
                      )}
                    </div>
                  ) : null}
                  <Button
                    type="button"
                    variant="secondary"
                    size="md"
                    compact
                    loading={resettingId === lane.sessionId}
                    disabled={archivingId !== null || (resettingId !== null && resettingId !== lane.sessionId)}
                    aria-label={t('bots.channels.lanes.resetAria', { lane: name })}
                    onClick={() => void mutate(lane, 'reset')}
                  >
                    {t('bots.channels.lanes.reset')}
                  </Button>
                </div>
              ) : null}
            </div>
          );
        })}
        {lanes !== null && others.length === 0 ? (
          <p className="text-11 leading-[1.5] text-[var(--text-tertiary)]">
            {t('bots.channels.lanes.empty', { name: botName })}
          </p>
        ) : null}
        {notice ? (
          <p
            role="status"
            className={cn(
              'text-12 leading-[1.5]',
              notice.tone === 'failed' ? 'text-[var(--text-danger)]' : 'text-[var(--text-secondary)]',
            )}
          >
            {notice.text}
          </p>
        ) : null}
      </Collapse>
    </SettingsBlock>
  );
}

export function BotIMessageFormDialog({
  botId,
  botName,
  api,
  editing,
  canAddIMessage = true,
  candidates,
  onChoosePlugin,
  onApplied,
  onOpenChange,
}: {
  botId?: string;
  botName: string;
  api: BotImConnectionApi | null;
  editing?: { id: string; config: BotIMessageConfig };
  canAddIMessage?: boolean;
  candidates?: readonly { id: string; plugin: InstalledGhost }[];
  onChoosePlugin?: (id: string, name: string) => void;
  onApplied: (next: BotImConnectionListPayload) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useBotTranslation();
  const showIMessageForm = Boolean(editing) || canAddIMessage;
  const [imessage, setIMessage] = useState({
    serverUrl: editing?.config.serverUrl ?? '',
    password: '',
    ownerAddress: editing?.config.ownerAddress ?? '',
    chatGuids: editing?.config.chatGuids.join(', ') ?? '',
    listenHost: editing?.config.listenHost ?? '',
    listenPort: String(editing?.config.listenPort ?? 18747),
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const apiRef = useRef(api);
  apiRef.current = api;

  const canSubmit =
    [
      imessage.serverUrl,
      imessage.ownerAddress,
      imessage.chatGuids,
      imessage.listenHost,
      imessage.listenPort,
    ].every((value) => value.trim().length > 0) &&
    (Boolean(editing) || imessage.password.trim().length > 0);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!canSubmit || busyRef.current) return;
    if (editing && !apiRef.current?.updateIMessageConfig) return;
    if (!editing && !botId) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const config = {
      ...imessage,
      groupAliases: [botName],
      chatGuids: imessage.chatGuids.split(/[,\n]/).map((value) => value.trim()).filter(Boolean),
      listenPort: Number(imessage.listenPort),
    };
    try {
      const next = editing
        ? await apiRef.current!.updateIMessageConfig!({ id: editing.id, config })
        : await addBotImConnection(apiRef.current, { botId: botId!, channel: 'imessage', ...config });
      onApplied(next);
      onOpenChange(false);
    } catch (failure) {
      if (editing) {
        setError(t('bots.channels.edit.failed'));
      } else {
        const ipc = extractIpcError(failure);
        const message = ipc?.message ?? '';
        if (message.includes('TOKEN_IN_USE') || message.includes('APP_IN_USE')) {
          setError(t('bots.channels.add.errors.conflict'));
        } else if (ipc?.code === 'NOT_FOUND' || message.includes('BOT_INACTIVE')) {
          setError(t('bots.channels.add.errors.botUnavailable', { name: botName }));
        } else if (message.includes('CONNECT_FAILED')) {
          const marker = 'CONNECT_FAILED: ';
          const reason = message.slice(message.indexOf(marker) + marker.length).trim();
          setError(
            reason === BOT_IM_CONNECT_TIMEOUT_REASON
              ? t('bots.channels.add.errors.connectTimedOut')
              : t('bots.channels.add.errors.connectFailed', { reason: reason || '…' }),
          );
        } else {
          setError(t('bots.channels.add.errors.failed'));
        }
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <Dialog.Root open onOpenChange={(open) => !busyRef.current && onOpenChange(open)}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          onPointerDownOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (busyRef.current) event.preventDefault();
          }}
          className="modal-panel fixed inset-0 z-modal-raised m-auto flex h-fit max-h-[85vh] w-[min(480px,calc(100vw-32px))] flex-col p-4 outline-none"
        >
          <form className="flex min-h-0 flex-col" onSubmit={(event) => void submit(event)}>
            <Dialog.Title className="text-18 font-medium text-[var(--confirm-title)]">
              {editing ? t('bots.channels.edit.title') : t('bots.channels.add.title', { name: botName })}
            </Dialog.Title>
            <Dialog.Description className="mt-2 text-13 leading-[1.5] text-[var(--confirm-desc)]">
              {editing ? t('bots.channels.edit.description') : t('bots.channels.add.description')}
            </Dialog.Description>
            <div className="-mx-1 -mb-1 mt-3 flex min-h-48 flex-col gap-3 overflow-x-hidden overflow-y-auto px-1 pb-1 pt-1">
              {!editing && candidates?.length && onChoosePlugin ? (
                <section aria-label={t('bots.channels.plugin.platforms')} className="flex flex-col gap-2">
                  <h3 className="text-12 font-medium text-[var(--text-secondary)]">
                    {t('bots.channels.plugin.platforms')}
                  </h3>
                  <div className="grid grid-cols-2 gap-2 min-[400px]:grid-cols-3">
                    {candidates.map(({ id, plugin }) => {
                      const name = imEntrancePluginName(plugin);
                      return (
                        <Button
                          key={id}
                          type="button"
                          variant="secondary"
                          size="sm"
                          disabled={busy}
                          className="min-w-0 justify-start"
                          onClick={() => onChoosePlugin(id, name)}
                        >
                          <GhostPluginIcon iconId={id} iconName={name} iconDataUrl={plugin.iconDataUrl} size="menu" />
                          <span className="truncate" title={name}>
                            {name}
                          </span>
                        </Button>
                      );
                    })}
                  </div>
                </section>
              ) : null}
              {showIMessageForm ? (
                <>
                  <p className="text-12 leading-[1.5] text-[var(--text-secondary)]">
                    {t('bots.channels.add.imessage.hint')}
                  </p>
                  {(Object.keys(imessage) as Array<keyof typeof imessage>).map((key) => (
                    <FormField key={key} label={t(`bots.channels.add.imessage.${key}Label`)}>
                      {(control) => (
                        <Input
                          {...control}
                          mono
                          secret={key === 'password'}
                          value={imessage[key]}
                          onChange={(value) => setIMessage((previous) => ({ ...previous, [key]: value }))}
                          placeholder={
                            key === 'password' && editing
                              ? t('bots.channels.edit.keepPassword')
                              : t(`bots.channels.add.imessage.${key}Placeholder`)
                          }
                          autoComplete="off"
                          spellCheck={false}
                          disabled={busy}
                        />
                      )}
                    </FormField>
                  ))}
                </>
              ) : null}
            </div>
            {error ? (
              <p role="alert" className="mt-3 text-12 text-[var(--error-fg)]">
                {error}
              </p>
            ) : null}
            <div className="mt-5 flex shrink-0 flex-wrap justify-end gap-2.5">
              <Dialog.Close asChild>
                <Button type="button" variant="secondary" palette="confirmation" size="lg" disabled={busy}>
                  {t('bots.cancel')}
                </Button>
              </Dialog.Close>
              {showIMessageForm ? (
                <Button
                  type="submit"
                  variant="cta"
                  palette="confirmation"
                  size="lg"
                  loading={busy}
                  disabled={!canSubmit || busy}
                >
                  {busy
                    ? t('bots.channels.add.connecting')
                    : editing
                      ? t('bots.channels.edit.save')
                      : t('bots.channels.add.confirm')}
                </Button>
              ) : null}
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
