import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  Briefcase,
  Feather,
  Gamepad2,
  MessageSquare,
  Send,
  Zap,
  type LucideIcon,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { FeishuBotQrConfig } from '@/components/settings/FeishuBotQrConfig';
import { imEntrancePluginName } from '@/components/settings/ImPluginEntrances';
import { WecomBotQrConfig } from '@/components/settings/WecomBotQrConfig';
import { GhostPluginIcon } from '@/features/plugin/GhostPluginIcon';
import type { FeishuBotRegistrationTransport } from '@/hooks/useFeishuBotRegistration';
import type { WecomBotRegistrationTransport } from '@/hooks/useWecomBotRegistration';
import { cn } from '@/lib/utils';
import { extractIpcError } from '@/utils/ipcError';
import type { InstalledGhost } from '../../../shared/ghost';
import {
  BOT_IM_CONNECT_TIMEOUT_REASON,
  type BotImAdoptablePersonalBot,
  type BotImChannel,
  type BotImConnectionAddInput,
  type BotImConnectionListPayload,
  type BotImFeishuService,
} from '../../../shared/botImConnection';
import { useBotTranslation } from './botPronounContext';
import type { BotProfile } from './botStore';
import {
  addBotImConnection,
  adoptPersonalBot,
  listAdoptablePersonalBots,
  maskBotImContextId,
  type BotImConnectionApi,
} from './botImConnectionClient';

const BOT_TOKEN_PATTERN = /^\d+:[A-Za-z0-9_-]{20,}$/;
const OWNER_USER_ID_PATTERN = /^\d{4,20}$/;
const DISCORD_OWNER_ID_PATTERN = /^\d{17,20}$/;

const PLATFORMS: ReadonlyArray<BotImChannel> = [
  'telegram',
  'feishu',
  'wecom',
  'dingtalk',
  'discord',
  'imessage',
];

const CHANNEL_ICON: Record<BotImChannel, LucideIcon> = {
  telegram: Send,
  feishu: Feather,
  wecom: Briefcase,
  dingtalk: Zap,
  discord: Gamepad2,
  imessage: MessageSquare,
};

function ChannelIcon({ channel }: { channel: BotImChannel }) {
  const Icon = CHANNEL_ICON[channel] ?? MessageSquare;
  return <Icon size={16} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />;
}

function adoptableIdentity(item: BotImAdoptablePersonalBot): string | undefined {
  if (!item.identity) return undefined;
  if (item.channel === 'telegram' || item.channel === 'discord') return item.identity;
  return maskBotImContextId(item.identity);
}

function SourceOption({
  checked,
  disabled,
  title,
  detail,
  onSelect,
}: {
  checked: boolean;
  disabled: boolean;
  title: string;
  detail?: string;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      disabled={disabled}
      onClick={onSelect}
      className={cn(
        'flex min-h-11 w-full min-w-0 flex-col items-start justify-center gap-0.5 rounded-xl border px-3 py-2 text-left outline-none transition-colors',
        'focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]',
        'disabled:cursor-not-allowed',
        checked
          ? 'border-[var(--accent-cta-bg-pure)] bg-[var(--model-item-hover)]'
          : 'border-[var(--border-default)] enabled:hover:bg-[var(--model-item-hover)]',
      )}
    >
      <span className={cn('text-13 leading-[1.5]', checked ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]')}>
        {title}
      </span>
      {detail ? (
        <span className="max-w-full truncate text-12 leading-[1.5] text-[var(--text-secondary)]">
          {detail}
        </span>
      ) : null}
    </button>
  );
}

export function BotChannelAddDialog({
  bot,
  api,
  canAddBuiltIn = true,
  candidates,
  onChoosePlugin,
  onApplied,
  onOpenChange,
}: {
  bot: BotProfile;
  api: BotImConnectionApi | null;
  canAddBuiltIn?: boolean;
  candidates?: readonly { id: string; plugin: InstalledGhost }[];
  onChoosePlugin?: (id: string, name: string) => void;
  onApplied: (next: BotImConnectionListPayload) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useBotTranslation();
  const [channel, setChannel] = useState<BotImChannel>('telegram');
  const [token, setToken] = useState('');
  const [ownerUserId, setOwnerUserId] = useState('');
  const [service, setService] = useState<BotImFeishuService>('feishu');
  const [wecomBotId, setWecomBotId] = useState('');
  const [wecomSecret, setWecomSecret] = useState('');
  const [wecomManual, setWecomManual] = useState(false);
  const [dingtalkAppKey, setDingtalkAppKey] = useState('');
  const [dingtalkAppSecret, setDingtalkAppSecret] = useState('');
  const [discordToken, setDiscordToken] = useState('');
  const [discordOwnerUserId, setDiscordOwnerUserId] = useState('');
  const [imessage, setIMessage] = useState({
    serverUrl: '',
    password: '',
    ownerAddress: '',
    chatGuids: '',
    listenHost: '',
    listenPort: '18747',
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const firstOptionRef = useRef<HTMLButtonElement>(null);
  const [adoptable, setAdoptable] = useState<BotImAdoptablePersonalBot[]>([]);
  const [source, setSource] = useState<'existing' | 'manual'>('manual');
  const existing = canAddBuiltIn ? (adoptable.find((item) => item.channel === channel) ?? null) : null;
  const useExisting = existing !== null && source === 'existing';
  const manualFeishu = canAddBuiltIn && channel === 'feishu' && !useExisting;
  const serviceName = t(`bots.channels.platform.${service}`);

  const apiRef = useRef(api);
  apiRef.current = api;
  const translateRef = useRef(t);
  translateRef.current = t;

  const feishuTransport = useMemo<FeishuBotRegistrationTransport | undefined>(() => {
    if (
      !api ||
      typeof api.feishuRegistrationBegin !== 'function' ||
      typeof api.feishuRegistrationCancel !== 'function' ||
      typeof api.onFeishuRegistrationStatus !== 'function'
    ) {
      return undefined;
    }
    return {
      begin: async (next) => {
        try {
          return await api.feishuRegistrationBegin({ botId: bot.id, service: next });
        } catch (failure) {
          const ipc = extractIpcError(failure);
          if (ipc?.code === 'NOT_FOUND' || (ipc?.message ?? '').includes('BOT_INACTIVE')) {
            throw new Error(
              translateRef.current('bots.channels.add.errors.botUnavailable', { name: bot.name }),
            );
          }
          throw failure;
        }
      },
      cancel: (runId) => api.feishuRegistrationCancel(runId),
      onStatus: (callback) => api.onFeishuRegistrationStatus(callback),
    };
  }, [api, bot.id, bot.name]);

  const wecomTransport = useMemo<WecomBotRegistrationTransport | undefined>(() => {
    const begin = api?.wecomRegistrationBegin;
    const cancel = api?.wecomRegistrationCancel;
    const onStatus = api?.onWecomRegistrationStatus;
    if (
      typeof begin !== 'function' ||
      typeof cancel !== 'function' ||
      typeof onStatus !== 'function'
    ) {
      return undefined;
    }
    return {
      begin: async () => {
        try {
          return await begin({ botId: bot.id });
        } catch (failure) {
          const ipc = extractIpcError(failure);
          if (ipc?.code === 'NOT_FOUND' || (ipc?.message ?? '').includes('BOT_INACTIVE')) {
            throw new Error(
              translateRef.current('bots.channels.add.errors.botUnavailable', { name: bot.name }),
            );
          }
          throw failure;
        }
      },
      cancel: (runId) => cancel(runId),
      onStatus: (callback) => onStatus(callback),
    };
  }, [api, bot.id, bot.name]);

  const wecomQrMode =
    canAddBuiltIn &&
    channel === 'wecom' &&
    !useExisting &&
    !wecomManual &&
    Boolean(wecomTransport);

  const handleQrConnected = useCallback(() => {
    const current = apiRef.current;
    if (!current) return;
    void current
      .list()
      .then((next) => onApplied(next))
      .catch(() => undefined)
      .finally(() => onOpenChange(false));
  }, [onApplied, onOpenChange]);

  const refreshAdoptable = useCallback(() => {
    if (!canAddBuiltIn) {
      setAdoptable([]);
      return;
    }
    void listAdoptablePersonalBots(apiRef.current)
      .then((next) => setAdoptable(next.bots))
      .catch(() => setAdoptable([]));
  }, [canAddBuiltIn]);

  useEffect(() => {
    refreshAdoptable();
  }, [refreshAdoptable]);

  useEffect(() => {
    setError(null);
    setSource('manual');
    setWecomManual(false);
  }, [channel]);

  const filled = (...values: string[]) => values.every((value) => value.trim().length > 0);
  const canSubmit = !canAddBuiltIn
    ? false
    : useExisting
      ? true
      : channel === 'imessage'
        ? filled(
            imessage.serverUrl,
            imessage.password,
            imessage.ownerAddress,
            imessage.chatGuids,
            imessage.listenHost,
            imessage.listenPort,
          )
        : channel === 'telegram'
          ? filled(token, ownerUserId)
          : channel === 'feishu'
            ? false
            : channel === 'wecom'
              ? filled(wecomBotId, wecomSecret)
              : channel === 'dingtalk'
                ? filled(dingtalkAppKey, dingtalkAppSecret)
                : filled(discordToken, discordOwnerUserId);

  const buildInput = (): BotImConnectionAddInput | string => {
    switch (channel) {
      case 'imessage':
        return {
          botId: bot.id,
          channel,
          ...imessage,
          groupAliases: [bot.name],
          chatGuids: imessage.chatGuids
            .split(/[,\n]/)
            .map((value) => value.trim())
            .filter(Boolean),
          listenPort: Number(imessage.listenPort),
        };
      case 'telegram': {
        const trimmedToken = token.trim();
        const trimmedOwner = ownerUserId.trim();
        if (!BOT_TOKEN_PATTERN.test(trimmedToken)) return t('bots.channels.add.errors.invalidToken');
        if (!OWNER_USER_ID_PATTERN.test(trimmedOwner)) return t('bots.channels.add.errors.invalidOwner');
        return { botId: bot.id, channel: 'telegram', token: trimmedToken, ownerUserId: trimmedOwner };
      }
      case 'feishu':
        return t('bots.channels.add.errors.invalidFeishu');
      case 'wecom': {
        const trimmedBotId = wecomBotId.trim();
        const trimmedSecret = wecomSecret.trim();
        if (!trimmedBotId || !trimmedSecret) return t('bots.channels.add.errors.invalidWecom');
        return { botId: bot.id, channel: 'wecom', wecomBotId: trimmedBotId, secret: trimmedSecret };
      }
      case 'dingtalk': {
        const trimmedKey = dingtalkAppKey.trim();
        const trimmedSecret = dingtalkAppSecret.trim();
        if (!trimmedKey || !trimmedSecret) return t('bots.channels.add.errors.invalidDingtalk');
        return { botId: bot.id, channel: 'dingtalk', appKey: trimmedKey, appSecret: trimmedSecret };
      }
      case 'discord': {
        const trimmedToken = discordToken.trim();
        const trimmedOwner = discordOwnerUserId.trim();
        if (!trimmedToken || /\s/.test(trimmedToken)) {
          return t('bots.channels.add.errors.invalidDiscordToken');
        }
        if (!DISCORD_OWNER_ID_PATTERN.test(trimmedOwner)) {
          return t('bots.channels.add.errors.invalidDiscordOwner');
        }
        return { botId: bot.id, channel: 'discord', token: trimmedToken, ownerUserId: trimmedOwner };
      }
    }
  };

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!canSubmit || busyRef.current) return;
    const input = useExisting ? null : buildInput();
    if (typeof input === 'string') {
      setError(input);
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = input
        ? await addBotImConnection(apiRef.current, input)
        : await adoptPersonalBot(apiRef.current, { botId: bot.id, channel });
      onApplied(next);
      onOpenChange(false);
    } catch (failure) {
      const ipc = extractIpcError(failure);
      const message = ipc?.message ?? '';
      if (message.includes('PERSONAL_BOT_NOT_CONFIGURED')) {
        refreshAdoptable();
        setSource('manual');
        setError(t('bots.channels.add.errors.personalBotGone'));
      } else if (message.includes('TOKEN_IN_USE') || message.includes('APP_IN_USE')) {
        setError(t('bots.channels.add.errors.conflict'));
      } else if (ipc?.code === 'NOT_FOUND' || message.includes('BOT_INACTIVE')) {
        setError(t('bots.channels.add.errors.botUnavailable', { name: bot.name }));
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
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const showSubmit = canAddBuiltIn && !manualFeishu && !wecomQrMode;

  return (
    <Dialog.Root open onOpenChange={(open) => !busyRef.current && onOpenChange(open)}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          onPointerDownOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (busyRef.current) event.preventDefault();
          }}
          onOpenAutoFocus={(event) => {
            if (!firstOptionRef.current) return;
            event.preventDefault();
            firstOptionRef.current.focus();
          }}
          className="modal-panel fixed inset-0 z-modal-raised m-auto flex h-fit max-h-[85vh] w-[min(480px,calc(100vw-32px))] flex-col p-4 outline-none"
        >
          <form className="flex min-h-0 flex-col" onSubmit={(event) => void submit(event)}>
            <Dialog.Title className="text-18 font-medium text-[var(--confirm-title)]">
              {t('bots.channels.add.title', { name: bot.name })}
            </Dialog.Title>
            <Dialog.Description className="mt-2 text-13 leading-[1.5] text-[var(--confirm-desc)]">
              {manualFeishu
                ? t('bots.channels.add.feishu.description', { service: serviceName, name: bot.name })
                : t('bots.channels.add.description')}
            </Dialog.Description>

            {canAddBuiltIn ? (
              <div
                role="radiogroup"
                aria-label={t('bots.channels.add.platformLabel')}
                className="mt-4 grid grid-cols-2 gap-2 min-[400px]:grid-cols-3"
              >
                {PLATFORMS.map((item, index) => {
                  const checked = item === channel;
                  return (
                    <button
                      key={item}
                      ref={index === 0 ? firstOptionRef : undefined}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      disabled={busy}
                      onClick={() => setChannel(item)}
                      className={cn(
                        'flex min-h-9 min-w-0 items-center justify-center gap-2 rounded-full border px-3 text-13 outline-none transition-colors',
                        'focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]',
                        'disabled:cursor-not-allowed',
                        checked
                          ? 'border-[var(--accent-cta-bg-pure)] bg-[var(--model-item-hover)] text-[var(--text-primary)]'
                          : 'border-[var(--border-default)] text-[var(--text-secondary)] enabled:hover:bg-[var(--model-item-hover)]',
                      )}
                    >
                      <ChannelIcon channel={item} />
                      <span className="truncate">{t(`bots.channels.platform.${item}`)}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}

            <div className="-mx-1 -mb-1 mt-3 flex min-h-48 flex-col gap-3 overflow-x-hidden overflow-y-auto px-1 pb-1 pt-1">
              {candidates?.length && onChoosePlugin ? (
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

              {canAddBuiltIn ? (
                <>
                  {existing ? (
                    <div
                      role="radiogroup"
                      aria-label={t('bots.channels.add.source.label')}
                      className="flex flex-col gap-2"
                    >
                      <SourceOption
                        checked={!useExisting}
                        disabled={busy}
                        title={
                          channel === 'feishu'
                            ? t('bots.channels.add.source.manualFeishu')
                            : t('bots.channels.add.source.manual')
                        }
                        onSelect={() => setSource('manual')}
                      />
                      <SourceOption
                        checked={useExisting}
                        disabled={busy}
                        title={t('bots.channels.add.source.existing')}
                        detail={adoptableIdentity(existing)}
                        onSelect={() => setSource('existing')}
                      />
                    </div>
                  ) : null}

                  {useExisting ? (
                    <p className="px-1 text-12 leading-[1.5] text-[var(--text-secondary)]">
                      {t('bots.channels.add.source.moveNote', { name: bot.name })}
                    </p>
                  ) : channel === 'imessage' ? (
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
                              placeholder={t(`bots.channels.add.imessage.${key}Placeholder`)}
                              autoComplete="off"
                              spellCheck={false}
                              disabled={busy}
                            />
                          )}
                        </FormField>
                      ))}
                    </>
                  ) : channel === 'telegram' ? (
                    <>
                      <FormField label={t('bots.channels.add.telegram.tokenLabel')}>
                        {(control) => (
                          <Input
                            {...control}
                            secret
                            mono
                            value={token}
                            onChange={setToken}
                            placeholder={t('bots.channels.add.telegram.tokenPlaceholder')}
                            autoComplete="off"
                            spellCheck={false}
                            disabled={busy}
                          />
                        )}
                      </FormField>
                      <FormField
                        label={t('bots.channels.add.telegram.ownerLabel')}
                        hint={t('bots.channels.add.telegram.ownerHint', { name: bot.name })}
                      >
                        {(control) => (
                          <Input
                            {...control}
                            mono
                            value={ownerUserId}
                            onChange={setOwnerUserId}
                            placeholder={t('bots.channels.add.telegram.ownerPlaceholder')}
                            autoComplete="off"
                            spellCheck={false}
                            disabled={busy}
                          />
                        )}
                      </FormField>
                    </>
                  ) : channel === 'feishu' ? (
                    feishuTransport ? (
                      <FeishuBotQrConfig
                        service={service}
                        setService={setService}
                        transport={feishuTransport}
                        onConnected={handleQrConnected}
                      />
                    ) : (
                      <p role="alert" className="text-12 text-[var(--error-fg)]">
                        {t('bots.channels.add.errors.failed')}
                      </p>
                    )
                  ) : channel === 'wecom' ? (
                    wecomQrMode ? (
                      <WecomBotQrConfig
                        transport={wecomTransport}
                        onConnected={handleQrConnected}
                        onSwitchToManual={() => setWecomManual(true)}
                      />
                    ) : (
                      <>
                        <FormField label={t('bots.channels.add.wecom.botIdLabel')}>
                          {(control) => (
                            <Input
                              {...control}
                              mono
                              value={wecomBotId}
                              onChange={setWecomBotId}
                              placeholder={t('bots.channels.add.wecom.botIdPlaceholder')}
                              autoComplete="off"
                              spellCheck={false}
                              disabled={busy}
                            />
                          )}
                        </FormField>
                        <FormField
                          label={t('bots.channels.add.wecom.secretLabel')}
                          hint={t('bots.channels.add.wecom.ownerHint', { name: bot.name })}
                        >
                          {(control) => (
                            <Input
                              {...control}
                              secret
                              mono
                              value={wecomSecret}
                              onChange={setWecomSecret}
                              placeholder={t('bots.channels.add.wecom.secretPlaceholder')}
                              autoComplete="off"
                              spellCheck={false}
                              disabled={busy}
                            />
                          )}
                        </FormField>
                        {wecomTransport ? (
                          <div className="flex justify-center pt-1">
                            <button
                              type="button"
                              onClick={() => setWecomManual(false)}
                              className="cursor-pointer bg-transparent p-0 text-12 font-medium text-[var(--settings-source-link)] underline decoration-[var(--settings-source-link)] decoration-1 underline-offset-2"
                            >
                              {t('settings.wecomBot.qr.switchToQr')}
                            </button>
                          </div>
                        ) : null}
                      </>
                    )
                  ) : channel === 'dingtalk' ? (
                    <>
                      <FormField label={t('bots.channels.add.dingtalk.appKeyLabel')}>
                        {(control) => (
                          <Input
                            {...control}
                            mono
                            value={dingtalkAppKey}
                            onChange={setDingtalkAppKey}
                            placeholder={t('bots.channels.add.dingtalk.appKeyPlaceholder')}
                            autoComplete="off"
                            spellCheck={false}
                            disabled={busy}
                          />
                        )}
                      </FormField>
                      <FormField
                        label={t('bots.channels.add.dingtalk.appSecretLabel')}
                        hint={t('bots.channels.add.dingtalk.ownerHint', { name: bot.name })}
                      >
                        {(control) => (
                          <Input
                            {...control}
                            secret
                            mono
                            value={dingtalkAppSecret}
                            onChange={setDingtalkAppSecret}
                            placeholder={t('bots.channels.add.dingtalk.appSecretPlaceholder')}
                            autoComplete="off"
                            spellCheck={false}
                            disabled={busy}
                          />
                        )}
                      </FormField>
                    </>
                  ) : (
                    <>
                      <FormField label={t('bots.channels.add.discord.tokenLabel')}>
                        {(control) => (
                          <Input
                            {...control}
                            secret
                            mono
                            value={discordToken}
                            onChange={setDiscordToken}
                            placeholder={t('bots.channels.add.discord.tokenPlaceholder')}
                            autoComplete="off"
                            spellCheck={false}
                            disabled={busy}
                          />
                        )}
                      </FormField>
                      <FormField
                        label={t('bots.channels.add.discord.ownerLabel')}
                        hint={t('bots.channels.add.discord.ownerHint', { name: bot.name })}
                      >
                        {(control) => (
                          <Input
                            {...control}
                            mono
                            value={discordOwnerUserId}
                            onChange={setDiscordOwnerUserId}
                            placeholder={t('bots.channels.add.discord.ownerPlaceholder')}
                            autoComplete="off"
                            spellCheck={false}
                            disabled={busy}
                          />
                        )}
                      </FormField>
                    </>
                  )}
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
              {showSubmit ? (
                <Button
                  type="submit"
                  variant="cta"
                  palette="confirmation"
                  size="lg"
                  loading={busy}
                  disabled={!canSubmit || busy}
                >
                  {busy ? t('bots.channels.add.connecting') : t('bots.channels.add.confirm')}
                </Button>
              ) : null}
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
