import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight } from 'lucide-react';

import type { ProviderView } from '@cindy/model-providers';

import type {
  ProviderUseChoiceInput,
  ProviderUseView,
  ProviderUseViewCell,
  ProviderUseViewDevice,
  ProviderUseViewEntry,
} from '../../../shared/providerUseView';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Select, type SelectOption } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { SettingsRow } from '@/components/ui/settings-rows';
import {
  useDeviceLinkDeviceList,
  useDeviceLinkDeviceListAuthoritative,
} from '@/features/device-link/useDeviceLinkDeviceList';
import {
  providerUseActive,
  setProviderSyncEnabled,
  setProviderUseCell,
  useProviderUseView,
} from '@/hooks/useProviderUseView';
import { toast } from '@/lib/toast';
import { additionalSettings } from './AdditionalSettings.settings-search';
import { ProviderKeyEntryRow } from './ProviderKeyEntryRow';
import { useSettingDefinition } from './useSettingDefinition';

type Translate = ReturnType<typeof useTranslation>['t'];

interface ShownDevice extends ProviderUseViewDevice {
  online: boolean;
  needsUpdate?: true;
}

function isMobilePlatform(platform: string | null | undefined): boolean {
  const value = (platform ?? '').trim().toLowerCase();
  return value === 'ios' || value === 'android';
}

export function useShownProviderUseDevices(view: ProviderUseView | null): ShownDevice[] {
  const list = useDeviceLinkDeviceList();
  const authoritative = useDeviceLinkDeviceListAuthoritative();
  return useMemo(() => {
    if (!view) return [];
    const known = new Map((list ?? []).map((device) => [device.deviceId, device]));
    const seenIds = new Set<string>();
    const registered: ShownDevice[] = view.devices.flatMap((device) => {
      const seen = known.get(device.deviceId);
      if (!device.self && authoritative && list && !seen) return [];
      seenIds.add(device.deviceId);
      return [{ ...device, online: device.self || seen?.online === true }];
    });
    const outdated: ShownDevice[] = [];
    for (const device of list ?? []) {
      if (device.isSelf || seenIds.has(device.deviceId)) continue;
      if (isProviderShareAgentDeviceId(device.deviceId) || isMobilePlatform(device.platform)) continue;
      outdated.push({
        deviceId: device.deviceId,
        name: device.name,
        platform: device.platform ?? 'unknown',
        self: false,
        addedAt: Number.MAX_SAFE_INTEGER,
        online: device.online,
        needsUpdate: true,
      });
    }
    return [...registered, ...outdated];
  }, [view, list, authoritative]);
}

function nameOf(devices: readonly ShownDevice[], deviceId: string, t: Translate): string {
  return devices.find((device) => device.deviceId === deviceId)?.name ?? t('settings.providers.use.unknownComputer');
}

export function providerUseSummary(entry: ProviderUseViewEntry, devices: readonly ShownDevice[], t: Translate): string {
  const directDevices: ShownDevice[] = [];
  let off = 0;
  const via = new Map<string, number>();
  for (const device of devices) {
    if (device.needsUpdate) continue;
    const cell = entry.cells[device.deviceId];
    if (!cell) continue;
    if (cell.mode === 'direct') directDevices.push(device);
    else if (cell.mode === 'off') off += 1;
    else {
      const through = cell.via[0];
      if (through) via.set(through, (via.get(through) ?? 0) + 1);
      else off += 1;
    }
  }
  const parts: string[] = [];
  if (directDevices.length === 1) {
    parts.push(t('settings.providers.use.summaryDirectOne', { device: directDevices[0]!.name }));
  } else if (directDevices.length > 1) {
    parts.push(t('settings.providers.use.summaryDirect', { count: directDevices.length }));
  }
  for (const [deviceId, count] of via) {
    parts.push(t('settings.providers.use.summaryVia', { count, device: nameOf(devices, deviceId, t) }));
  }
  if (off) parts.push(t('settings.providers.use.summaryOff', { count: off }));
  return parts.join(' · ');
}

function baseStatusText(
  entry: ProviderUseViewEntry,
  cell: ProviderUseViewCell | undefined,
  device: ShownDevice,
  devices: readonly ShownDevice[],
  t: Translate,
): string | null {
  if (device.needsUpdate) return t('settings.providers.use.status.needsUpdate');
  if (cell?.mode === 'via' && cell.via[0]) {
    const targetId = cell.via[0];
    const target = devices.find((other) => other.deviceId === targetId);
    const targetName = target?.name ?? t('settings.providers.use.unknownComputer');
    if (target && !target.online) return t('settings.providers.use.status.viaOffline', { device: targetName });
    if (entry.cells[targetId]?.status === 'serving-closed') {
      return t('settings.providers.use.status.viaNotOpen', { device: targetName });
    }
    if (cell.issue === 'via-unavailable') return t('settings.providers.use.status.viaUnavailable');
    return null;
  }
  if (cell?.issue === 'via-unavailable') return t('settings.providers.use.status.viaUnavailable');
  switch (cell?.status) {
    case 'ready': return t('settings.providers.use.status.ready');
    case 'needs-login': return t('settings.providers.use.status.needsLogin');
    case 'needs-key': return t('settings.providers.use.status.needsKey');
    case 'not-installed': return t('settings.providers.use.status.notInstalled');
    case 'unreachable': return t('settings.providers.use.status.unreachable');
    case 'serving-closed': {
      const hasViaDependent = devices.some((other) => !other.needsUpdate
        && other.deviceId !== device.deviceId
        && entry.cells[other.deviceId]?.mode === 'via'
        && entry.cells[other.deviceId]?.via.includes(device.deviceId));
      return t(hasViaDependent ? 'settings.providers.use.status.servingClosed' : 'settings.providers.use.status.ready');
    }
    default: return null;
  }
}

function statusText(
  entry: ProviderUseViewEntry,
  cell: ProviderUseViewCell | undefined,
  device: ShownDevice,
  devices: readonly ShownDevice[],
  t: Translate,
): string | null {
  const base = baseStatusText(entry, cell, device, devices, t);
  if (!device.online) {
    return base ? `${t('settings.providers.use.status.offline')} · ${base}` : t('settings.providers.use.status.offline');
  }
  return base;
}

function cannotDirectReason(entry: ProviderUseViewEntry, devices: readonly ShownDevice[], t: Translate): string {
  if (entry.kind === 'local-model' && entry.homeDeviceId) {
    return t('settings.providers.use.cannotDirect.localModel', { device: nameOf(devices, entry.homeDeviceId, t) });
  }
  if (entry.kind === 'plugin-engine') return t('settings.providers.use.cannotDirect.engine');
  if (entry.kind === 'subscription') return t('settings.providers.use.cannotDirect.subscription');
  return t('settings.providers.use.cannotDirect.api');
}

function choiceValue(cell: ProviderUseViewCell | undefined): string {
  if (!cell || cell.mode === 'off') return 'off';
  if (cell.mode === 'direct') return 'direct';
  return cell.via[0] ? `via:${cell.via[0]}` : 'off';
}

function parseChoice(value: string): ProviderUseChoiceInput {
  if (value === 'direct') return { mode: 'direct' };
  if (value.startsWith('via:')) return { mode: 'via', via: value.slice(4) };
  return { mode: 'off' };
}

function useChooseCell(entry: ProviderUseViewEntry, devices: readonly ShownDevice[]) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [busy, setBusy] = useState<string | null>(null);
  const choose = async (deviceId: string, value: string) => {
    if (busy) return;
    const choice = parseChoice(value);
    setBusy(deviceId);
    try {
      let result = await setProviderUseCell({ entryKey: entry.key, deviceId, choice });
      if (result.status === 'confirm') {
        const dependents = result.dependents;
        const agreed = await confirm({
          title: t('settings.providers.use.confirm.title', { device: nameOf(devices, deviceId, t) }),
          description: t('settings.providers.use.confirm.description', {
            devices: dependents.map((id) => nameOf(devices, id, t)).join(t('settings.providers.use.listSeparator')),
          }),
          confirmText: t('settings.providers.use.confirm.alsoOff'),
          cancelText: t('settings.providers.button.cancel'),
        });
        if (!agreed) return;
        result = await setProviderUseCell({ entryKey: entry.key, deviceId, choice, alsoOff: dependents });
      }
      if (result.status === 'refused') toast.error(t(`settings.providers.use.refused.${result.reason}`));
    } catch {
      toast.error(t('settings.providers.use.refused.rejected'));
    } finally {
      setBusy(null);
    }
  };
  return { busy, choose };
}

function ProviderUseDeviceRow({ entry, device, devices, busy, onChoose }: {
  entry: ProviderUseViewEntry;
  device: ShownDevice;
  devices: readonly ShownDevice[];
  busy: boolean;
  onChoose(value: string): void;
}) {
  const { t } = useTranslation();
  const cell = entry.cells[device.deviceId];
  const status = statusText(entry, cell, device, devices, t);
  if (device.needsUpdate) {
    return (
      <div
        data-testid="provider-use-device"
        data-device-id={device.deviceId}
        data-needs-update="true"
        className="flex min-h-10 items-center gap-3 py-1.5"
      >
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-13 text-[var(--text-primary)]">{device.name}</span>
          {status ? <span className="truncate text-12 text-[var(--text-tertiary)]">{status}</span> : null}
        </div>
        <span className="shrink-0 text-12 text-[var(--text-tertiary)]">
          {t('settings.providers.use.status.needsUpdate')}
        </span>
      </div>
    );
  }
  const value = choiceValue(cell);
  const viaOptions: SelectOption[] = devices
    .filter((other) => !other.needsUpdate && other.deviceId !== device.deviceId && entry.cells[other.deviceId]?.mode === 'direct')
    .map((other) => ({
      value: `via:${other.deviceId}`,
      label: t('settings.providers.use.choice.via', { device: other.name }),
      title: other.name,
      ...(other.online ? {} : {
        endAdornment: <span className="text-12 text-[var(--text-tertiary)]">{t('settings.providers.use.status.offline')}</span>,
      }),
    }));
  if (value.startsWith('via:') && !viaOptions.some((option) => option.value === value)) {
    const through = value.slice(4);
    viaOptions.push({
      value,
      label: t('settings.providers.use.choice.via', { device: nameOf(devices, through, t) }),
      disabled: true,
      endAdornment: <span className="text-12 text-[var(--text-tertiary)]">{t('settings.providers.use.status.viaUnavailable')}</span>,
    });
  }
  const directOption: SelectOption = cell?.canDirect === false
    ? {
        value: 'direct',
        label: t('settings.providers.use.choice.direct'),
        disabled: true,
        description: cannotDirectReason(entry, devices, t),
      }
    : { value: 'direct', label: t('settings.providers.use.choice.direct') };
  return (
    <div
      data-testid="provider-use-device"
      data-device-id={device.deviceId}
      className="flex min-h-10 items-center gap-3 py-1.5"
    >
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-13 text-[var(--text-primary)]">
          {device.name}
          {device.self ? (
            <span className="ml-1.5 text-12 text-[var(--text-tertiary)]">{t('settings.providers.use.thisComputer')}</span>
          ) : null}
        </span>
        {status ? <span className="truncate text-12 text-[var(--text-tertiary)]">{status}</span> : null}
      </div>
      <Select
        data-settings-search-action="Choose how this computer uses the provider"
        label={t('settings.providers.use.choiceLabel', { device: device.name })}
        value={value}
        size="compact"
        truncateOptions
        disabled={busy}
        className="w-[180px] shrink-0"
        contentClassName="w-72 max-w-[var(--radix-select-content-available-width)]"
        options={[
          directOption,
          ...viaOptions,
          { value: 'off', label: t('settings.providers.use.choice.off') },
        ]}
        onValueChange={(next) => {
          if (next !== value) onChoose(next);
        }}
      />
    </div>
  );
}

export function ProviderUseSection({ entry, view }: { entry: ProviderUseViewEntry; view: ProviderUseView }) {
  const { t } = useTranslation();
  const devices = useShownProviderUseDevices(view);
  const [open, setOpen] = useState(false);
  const { busy, choose } = useChooseCell(entry, devices);
  const summary = providerUseSummary(entry, devices, t);
  return (
    <div
      data-testid="provider-use"
      className="flex shrink-0 flex-col border-t px-5 py-3"
      style={{ borderColor: 'var(--settings-theme-card-border)' }}
    >
      <button
        type="button"
        data-settings-search-action="Show which of your computers use this provider"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex min-w-0 items-center gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      >
        <span className="text-13 font-medium text-[var(--text-primary)]">{t('settings.providers.use.title')}</span>
        <span title={summary} className="min-w-0 flex-1 truncate text-12 text-[var(--text-tertiary)]">{summary}</span>
        {open ? <ChevronDown size={14} className="shrink-0 text-[var(--text-tertiary)]" />
          : <ChevronRight size={14} className="shrink-0 text-[var(--text-tertiary)]" />}
      </button>
      {open ? (
        <div className="mt-2 flex flex-col">
          <ProviderKeyEntryRow entry={entry} view={view} />
          {devices.map((device) => (
            <ProviderUseDeviceRow
              key={device.deviceId}
              entry={entry}
              device={device}
              devices={devices}
              busy={busy !== null}
              onChoose={(value) => void choose(device.deviceId, value)}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function ProviderUseViaNote({ provider, entry, view, signIn }: {
  provider: ProviderView;
  entry: ProviderUseViewEntry;
  view: ProviderUseView;
  signIn?: () => void;
}) {
  const { t } = useTranslation();
  const devices = useShownProviderUseDevices(view);
  const self = view.selfDeviceId ? entry.cells[view.selfDeviceId] : undefined;
  const waiting = useRef(false);
  const prevConnected = useRef(provider.connected);
  useEffect(() => {
    const justConnected = !prevConnected.current && provider.connected;
    prevConnected.current = provider.connected;
    if (!view.selfDeviceId || !provider.connected) return;
    if (!waiting.current && !(justConnected && self?.mode === 'via')) return;
    waiting.current = false;
    void setProviderUseCell({ entryKey: entry.key, deviceId: view.selfDeviceId, choice: { mode: 'direct' } })
      .catch(() => undefined);
  }, [provider.connected, entry.key, view.selfDeviceId, self?.mode]);
  if (!self || self.mode !== 'via' || !self.via[0]) return null;
  const device = nameOf(devices, self.via[0], t);
  const canSignIn = entry.kind === 'builtin' && !provider.connected && signIn;
  return (
    <div
      data-testid="provider-use-via-note"
      className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 px-5 pb-3"
    >
      <span className="min-w-0 flex-1 text-12 leading-[1.5] text-[var(--text-secondary)]">
        {t(canSignIn ? 'settings.providers.use.viaNoteSignIn' : 'settings.providers.use.viaNote', { device })}
      </span>
      {canSignIn ? (
        <Button
          data-settings-search-action="Sign in to this provider on this computer"
          variant="secondary"
          size="md"
          onClick={() => {
            waiting.current = true;
            signIn();
          }}
        >
          {t('settings.providers.use.signInHere')}
        </Button>
      ) : null}
    </div>
  );
}

export function ProviderUseAutoOpenedNote({ entry, view }: { entry: ProviderUseViewEntry; view: ProviderUseView }) {
  const { t } = useTranslation();
  const devices = useShownProviderUseDevices(view);
  const self = view.selfDeviceId;
  if (!entry.autoOpened || !self) return null;
  const users = devices.filter((device) => {
    const cell = entry.cells[device.deviceId];
    return cell?.source === 'cell' && cell.mode === 'via' && cell.via.includes(self);
  });
  if (users.length === 0) return null;
  return (
    <span data-testid="provider-use-auto-opened" className="text-12 leading-[1.4] text-[var(--text-tertiary)]">
      {t('settings.providers.use.autoOpened', {
        devices: users.map((device) => device.name).join(t('settings.providers.use.listSeparator')),
      })}
    </span>
  );
}

export function ProviderUseElsewhereGroup({ view, selectedKey, onOpen }: {
  view: ProviderUseView;
  selectedKey: string | null;
  onOpen(entry: ProviderUseViewEntry): void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const devices = useShownProviderUseDevices(view);
  const shownIds = new Set(devices.filter((device) => !device.needsUpdate).map((device) => device.deviceId));
  const self = view.selfDeviceId;
  const elsewhere = view.entries.filter((entry) => !entry.localProviderId
    && (!self || entry.cells[self]?.mode !== 'via')
    && Object.entries(entry.cells).some(([deviceId, cell]) => shownIds.has(deviceId)
      && (cell.mode !== 'off' || cell.status !== undefined)));
  const holdsSelection = selectedKey !== null && elsewhere.some((entry) => entry.key === selectedKey);
  useEffect(() => {
    if (holdsSelection) setOpen(true);
  }, [holdsSelection]);
  if (elsewhere.length === 0) return null;
  return (
    <div data-testid="provider-use-elsewhere" className="mt-2 flex flex-col">
      <button
        type="button"
        data-settings-search-action="Show providers that are only on your other computers"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-12 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      >
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        {t('settings.providers.use.elsewhere', { count: elsewhere.length })}
      </button>
      {open ? elsewhere.map((entry) => (
        <button
          key={entry.key}
          type="button"
          data-settings-search-action="Open a provider that is only on your other computers"
          aria-current={entry.key === selectedKey ? 'true' : undefined}
          onClick={() => onOpen(entry)}
          className={`flex min-w-0 flex-col rounded-lg px-2 py-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] ${
            entry.key === selectedKey ? 'bg-[var(--settings-menu-bg-selected)]' : 'hover:bg-[var(--settings-menu-bg-hover)]'
          }`}
        >
          <span className="truncate text-13 text-[var(--text-primary)]">{entry.name}</span>
          <span className="truncate text-12 text-[var(--text-tertiary)]">{providerUseSummary(entry, devices, t)}</span>
        </button>
      )) : null}
    </div>
  );
}

export function ProviderUseElsewhereDetail({ entry, view }: { entry: ProviderUseViewEntry; view: ProviderUseView }) {
  const { t } = useTranslation();
  return (
    <div data-testid="provider-use-elsewhere-detail" className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-col gap-1 px-5 py-4">
        <span className="text-15 font-medium text-[var(--text-primary)]">{entry.name}</span>
        <span className="text-12 text-[var(--text-tertiary)]">{t('settings.providers.use.elsewhereNote')}</span>
      </div>
      <ProviderUseSection key={entry.key} entry={entry} view={view} />
    </div>
  );
}

export function ProviderSyncSwitchCell() {
  const { t } = useTranslation();
  const setting = useSettingDefinition(additionalSettings.providerSync);
  const view = useProviderUseView();
  const [busy, setBusy] = useState(false);
  const forced = view?.forced ?? null;
  const checked = view?.enabled === true;
  const hint = !view || view.signedIn
    ? forced
      ? t('settings.providers.use.switch.forced')
      : setting.description
    : t('settings.providers.use.switch.signedOut');
  return (
    <SettingsRow
      {...setting.anchorProps}
      title={setting.title}
      hint={hint}
      trailing={
        <Switch
          {...setting.controlProps}
          data-testid="provider-sync-switch"
          checked={checked}
          disabled={busy || !view || !view.signedIn || forced !== null || (!view.known && !checked)}
          aria-label={setting.title}
          onCheckedChange={(next) => {
            setBusy(true);
            void setProviderSyncEnabled(next)
              .catch(() => toast.error(t('settings.providers.use.switch.writeFailed')))
              .finally(() => setBusy(false));
          }}
        />
      }
    />
  );
}

export { providerUseActive };
