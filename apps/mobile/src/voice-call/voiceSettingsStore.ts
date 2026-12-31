import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import {
  DL_VOICE_CALL_CHANNEL,
  type RemoteVoiceCallSettingsResult,
  type RemoteVoiceCallSpeechProtocol,
  type RemoteVoiceCallVoiceOption,
} from '@cindy/device-link';
import { useAuth } from '@/auth/AuthContext';
import { subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import type { DeviceLinkActionsValue } from '@/device-link/deviceLinkActions';
import { subscribeSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import {
  beginMobileVoiceInteractionSoundRead,
  getMobileVoiceInteractionSoundScopeEpoch,
  readCachedMobileVoiceInteractionSound,
  setMobileVoiceInteractionSound,
} from '@/session/mobileVoiceInteractionSoundStore';
import {
  applyVoiceSettingsChange,
  classifyRemoteVoiceSettingsError,
  isRemoteVoiceSettingsV2,
  parseRemoteVoiceSettingsResult,
  parseRemoteVoiceVoicesResult,
  type CompanionVoicePatch,
  type RemoteVoiceSettingsPatch,
  type VoiceSettingsChange,
} from './mobileVoiceSettingsModel';

type Transport = Pick<DeviceLinkActionsValue, 'invoke' | 'openLink'>;
type VoiceSettingsError = ReturnType<typeof classifyRemoteVoiceSettingsError>;

interface Target {
  key: string;
  deviceId: string;
  botId?: string;
  transport: Transport;
}

interface Entry {
  confirmed: RemoteVoiceCallSettingsResult | null;
  pending: readonly VoiceSettingsChange[];
  loading: boolean;
  error: VoiceSettingsError | null;
  saveFailed: boolean;
  revision: number;
  loads: number;
}

const EMPTY_ENTRY: Entry = {
  confirmed: null,
  pending: [],
  loading: false,
  error: null,
  saveFailed: false,
  revision: 0,
  loads: 0,
};

const entries = new Map<string, Entry>();
const voiceCatalogs = new Map<string, readonly RemoteVoiceCallVoiceOption[]>();
const listeners = new Set<() => void>();
let epoch = 0;

function emit(): void {
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function readEntry(key: string): Entry {
  return entries.get(key) ?? EMPTY_ENTRY;
}

function updateEntry(key: string, patch: Partial<Entry>): void {
  entries.set(key, { ...readEntry(key), ...patch });
  emit();
}

export function resetVoiceSettingsStore(): void {
  epoch += 1;
  entries.clear();
  voiceCatalogs.clear();
  emit();
}

subscribeMobileAuthOwner(resetVoiceSettingsStore);
subscribeSelfHostedRelayRoute(resetVoiceSettingsStore);

function captureScope(): () => boolean {
  const startedEpoch = epoch;
  const soundEpoch = getMobileVoiceInteractionSoundScopeEpoch();
  return () =>
    startedEpoch === epoch && soundEpoch === getMobileVoiceInteractionSoundScopeEpoch();
}

function withCachedSound(
  settings: RemoteVoiceCallSettingsResult,
  deviceId: string,
): RemoteVoiceCallSettingsResult {
  const cached = readCachedMobileVoiceInteractionSound(deviceId);
  return typeof settings.playInteractionSound === 'boolean' && cached !== undefined
    ? { ...settings, playInteractionSound: cached }
    : settings;
}

function isSupported(settings: RemoteVoiceCallSettingsResult | null, botId: string | undefined) {
  return settings !== null && (botId !== undefined || isRemoteVoiceSettingsV2(settings));
}

async function loadSettings({ key, deviceId, botId, transport }: Target): Promise<void> {
  const inScope = captureScope();
  const before = readEntry(key);
  const turn = before.loads + 1;
  const isLatest = () => inScope() && readEntry(key).loads === turn;
  const acceptSound = beginMobileVoiceInteractionSoundRead(deviceId);
  updateEntry(key, { loads: turn, loading: true });
  try {
    await transport.openLink(deviceId);
    if (!isLatest()) return;
    const raw = await transport.invoke(deviceId, DL_VOICE_CALL_CHANNEL, [
      { op: 'get-settings', ...(botId ? { botId } : {}) },
    ]);
    if (!inScope()) return;
    const parsed = parseRemoteVoiceSettingsResult(raw);
    if (typeof parsed?.playInteractionSound === 'boolean') acceptSound(parsed.playInteractionSound);
    if (!isLatest()) return;
    if (!parsed || !isSupported(parsed, botId)) {
      updateEntry(key, { confirmed: null, error: 'unsupported_host' });
      return;
    }
    const now = readEntry(key);
    const superseded = now.revision !== before.revision || now.pending.length > 0;
    updateEntry(key, {
      error: null,
      ...(superseded ? {} : { confirmed: withCachedSound(parsed, deviceId) }),
    });
  } catch (cause) {
    if (isLatest()) updateEntry(key, { error: classifyRemoteVoiceSettingsError(cause) });
  } finally {
    if (isLatest()) updateEntry(key, { loading: false });
  }
}

async function drainSaves(target: Target): Promise<void> {
  const { key, deviceId, botId, transport } = target;
  const inScope = captureScope();
  for (let change = readEntry(key).pending[0]; change; change = readEntry(key).pending[0]) {
    try {
      await transport.openLink(deviceId);
      if (!inScope()) return;
      const raw = await transport.invoke(deviceId, DL_VOICE_CALL_CHANNEL, [
        { op: 'set-settings', ...change },
      ]);
      if (!inScope()) return;
      const parsed = parseRemoteVoiceSettingsResult(raw);
      if (typeof parsed?.playInteractionSound === 'boolean') {
        void setMobileVoiceInteractionSound(deviceId, parsed.playInteractionSound);
      }
      if (!parsed || !isSupported(parsed, botId)) throw new Error('invalid_voice_settings');
      const now = readEntry(key);
      updateEntry(key, {
        confirmed: parsed,
        pending: now.pending.slice(1),
        revision: now.revision + 1,
        error: null,
      });
    } catch (cause) {
      if (!inScope()) return;
      const unsupported = classifyRemoteVoiceSettingsError(cause) === 'unsupported_host';
      updateEntry(key, {
        pending: [],
        revision: readEntry(key).revision + 1,
        ...(unsupported ? { error: 'unsupported_host' } : { saveFailed: true }),
      });
      if (!unsupported) void loadSettings(target);
      return;
    }
  }
}

function saveSettings(target: Target, change: VoiceSettingsChange): void {
  const { confirmed, pending } = readEntry(target.key);
  if (!confirmed) return;
  updateEntry(target.key, { pending: [...pending, change], saveFailed: false });
  if (pending.length === 0) void drainSaves(target);
}

function useVoiceSettings<Patch>({ active, botId, deviceId, online, toChange }: {
  active: boolean;
  botId?: string;
  deviceId: string | undefined;
  online: boolean;
  toChange(patch: Patch, botId: string | undefined): VoiceSettingsChange;
}) {
  const { accountGeneration } = useAuth();
  const { invoke, openLink } = useDeviceLinkActions();
  const transport = useRef<Transport>({ invoke, openLink });
  transport.current = { invoke, openLink };
  const key = deviceId ? JSON.stringify([accountGeneration, deviceId, botId ?? null]) : '';
  const entry = useSyncExternalStore(subscribe, () => readEntry(key));
  const scope = useSyncExternalStore(subscribe, () => epoch);

  const reload = useCallback(() => {
    if (active && deviceId && online) {
      void loadSettings({ key, deviceId, botId, transport: transport.current });
    }
  }, [active, botId, deviceId, key, online]);
  const save = useCallback(
    (patch: Patch) => {
      if (!deviceId || !online) return;
      saveSettings({ key, deviceId, botId, transport: transport.current }, toChange(patch, botId));
    },
    [botId, deviceId, key, online, toChange],
  );

  useEffect(reload, [reload, scope]);
  useEffect(() => {
    const foreground = AppState.addEventListener('change', (state) => {
      if (state === 'active') reload();
    });
    return () => foreground.remove();
  }, [reload]);
  useEffect(
    () => () => {
      if (readEntry(key).saveFailed) updateEntry(key, { saveFailed: false });
    },
    [active, key],
  );

  const settings = useMemo(
    () => entry.confirmed && entry.pending.reduce(applyVoiceSettingsChange, entry.confirmed),
    [entry.confirmed, entry.pending],
  );
  return {
    error: entry.error,
    loading: entry.loading,
    reload,
    save,
    saveFailed: entry.saveFailed,
    settings,
  };
}

const globalChange = (patch: RemoteVoiceSettingsPatch): VoiceSettingsChange => ({ scope: 'global', ...patch });
const companionChange = (patch: CompanionVoicePatch, botId = ''): VoiceSettingsChange => ({ botId, ...patch });

export function useGlobalVoiceSettings(deviceId: string | undefined, online: boolean) {
  return useVoiceSettings({ active: true, deviceId, online, toChange: globalChange });
}

export function useCompanionVoiceSettings({ active, botId, deviceId, online }: {
  active: boolean;
  botId: string;
  deviceId: string;
  online: boolean;
}) {
  return useVoiceSettings({ active, botId, deviceId, online, toChange: companionChange });
}

export interface SpeechVoiceCatalogRequest {
  providerId?: string;
  agent?: string;
  modelId: string;
  protocol: RemoteVoiceCallSpeechProtocol;
}

export function useSpeechVoiceCatalog(
  deviceId: string | undefined,
  request: SpeechVoiceCatalogRequest | null,
  active: boolean,
): { voices: readonly RemoteVoiceCallVoiceOption[] | undefined; settled: boolean } {
  const { accountGeneration } = useAuth();
  const { invoke, openLink } = useDeviceLinkActions();
  const transport = useRef<Transport>({ invoke, openLink });
  transport.current = { invoke, openLink };
  const key = deviceId && request
    ? JSON.stringify([
        accountGeneration, deviceId, request.providerId, request.agent, request.modelId, request.protocol,
      ])
    : '';
  const voices = useSyncExternalStore(subscribe, () => voiceCatalogs.get(key));
  const latestRequest = useRef(request);
  latestRequest.current = request;

  useEffect(() => {
    const wanted = latestRequest.current;
    if (!active || !key || !deviceId || !wanted) return;
    const inScope = captureScope();
    const finish = (listed: readonly RemoteVoiceCallVoiceOption[]) => {
      if (!inScope() || (listed.length === 0 && voiceCatalogs.get(key)?.length)) return;
      voiceCatalogs.set(key, listed);
      emit();
    };
    void transport.current.openLink(deviceId)
      .then(() => transport.current.invoke(deviceId, DL_VOICE_CALL_CHANNEL, [
        {
          op: 'get-voices',
          ...(wanted.providerId ? { providerId: wanted.providerId } : {}),
          ...(wanted.agent ? { agent: wanted.agent } : {}),
          modelId: wanted.modelId,
          protocol: wanted.protocol,
        },
      ]))
      .then((raw) => finish(parseRemoteVoiceVoicesResult(raw)?.voices ?? []))
      .catch(() => finish([]));
  }, [active, deviceId, key]);

  return { voices, settled: voices !== undefined };
}
