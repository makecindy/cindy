import { isFeishuAppId } from '../../shared/feishuAppId.js';
import { DEFAULT_FEISHU_GROUP_SETTINGS, feishuGroupListKey, parseFeishuGroupSettings, type FeishuMentionedGroup } from '../../shared/feishuGroupSettings.js';
import type { NeutralHookProvider, SlackHookView } from '../../shared/hookControlIpc.js';
import { requireNullableString, requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import type { HookControlManager } from './manager.js';
import {
  HookConnectionValidationError,
  OFFICIAL_COMPANION_PROVIDERS,
  type OfficialCompanionProvider,
  type SlackHookStore,
} from './store.js';

export type OfficialSettingsManager = Pick<
  HookControlManager,
  | 'snapshot'
  | 'armAutoBind'
  | 'revokeAndDisconnect'
  | 'setProviderEnabled'
  | 'providerBindRevoke'
  | 'addBinding'
  | 'rebindTeam'
  | 'revokeTeam'
  | 'refreshHello'
  | 'sync'
> & Partial<Pick<HookControlManager, 'syncFeishuGroupSettings' | 'validateFeishuGroups'>>;
export type OfficialSettingsStore = Pick<
  SlackHookStore,
  'get' | 'setProviderDefaultWorkspace' | 'setCompanionBotId' | 'setXCompanionBotId' | 'setFeishuGroupSettings' | 'removeFeishuMentionedGroups'
>;

const NEUTRAL_PROVIDER_DISPLAY_NAMES: Record<NeutralHookProvider, string> = {
  telegram: 'Telegram',
  x: 'X',
  feishu: 'Feishu',
  discord: 'Discord',
  wecom: 'WeCom',
  dingtalk: 'DingTalk',
  taptap: 'TapTap',
};

export function requireNeutralProvider(payload: unknown): NeutralHookProvider {
  const p = requireObject(payload);
  if (
    typeof p.provider !== 'string' ||
    !Object.prototype.hasOwnProperty.call(NEUTRAL_PROVIDER_DISPLAY_NAMES, p.provider)
  ) {
    throwIpcError('INVALID_PARAMS', 'provider must be telegram, x, feishu, discord, wecom, dingtalk or taptap');
  }
  return p.provider as NeutralHookProvider;
}

export function providerDisplayName(provider: NeutralHookProvider): string {
  return NEUTRAL_PROVIDER_DISPLAY_NAMES[provider];
}

export function translateValidation<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof HookConnectionValidationError) {
      throwIpcError('INVALID_PARAMS', err.message);
    }
    throw err;
  }
}

function requireEnabledFlag(payload: unknown): boolean {
  const p = requireObject(payload);
  if (typeof p.enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled must be boolean');
  return p.enabled;
}

export function setSlackHookEnabled(m: OfficialSettingsManager, payload: unknown): { hook: SlackHookView } {
  const enabled = requireEnabledFlag(payload);
  if (enabled) {
    m.armAutoBind();
  } else {
    m.revokeAndDisconnect();
  }
  m.setProviderEnabled('slack', enabled);
  return { hook: m.snapshot() };
}

export function setOfficialProviderEnabled(m: OfficialSettingsManager, payload: unknown): { hook: SlackHookView } {
  const provider = requireNeutralProvider(payload);
  m.setProviderEnabled(provider, requireEnabledFlag(payload));
  return { hook: m.snapshot() };
}

export function revokeOfficialProviderBinding(m: OfficialSettingsManager, payload: unknown): { hook: SlackHookView } {
  const provider = requireNeutralProvider(payload);
  const request = requireObject(payload);
  const bindingId = request.bindingId === undefined ? undefined : requireString(request.bindingId, 'bindingId');
  if (!m.providerBindRevoke(provider, bindingId)) {
    throwIpcError('HOOK_NOT_CONNECTED', `${providerDisplayName(provider)} binding is not connected`);
  }
  return { hook: m.snapshot() };
}

export function setOfficialProviderDefaultWorkspace(
  s: OfficialSettingsStore,
  m: OfficialSettingsManager,
  payload: unknown,
): { hook: SlackHookView } {
  const p = requireObject(payload);
  const provider = requireNeutralProvider(payload);
  const alias = requireNullableString(p.alias, 'alias');
  translateValidation(() => s.setProviderDefaultWorkspace(provider, alias));
  if (!m.refreshHello()) m.sync();
  return { hook: m.snapshot() };
}

function requireMultiTeam(m: OfficialSettingsManager): void {
  if (!m.snapshot().serverMultiTeam) {
    throwIpcError('HOOK_MULTI_TEAM_UNSUPPORTED', 'hook server does not support multi-team binding');
  }
}

function requireSlackConnected(done: boolean): void {
  if (!done) throwIpcError('HOOK_NOT_CONNECTED', 'slack hook is not connected');
}

export function addOfficialBinding(m: OfficialSettingsManager): { hook: SlackHookView } {
  requireMultiTeam(m);
  requireSlackConnected(m.addBinding());
  return { hook: m.snapshot() };
}

export function requireTeamId(payload: unknown): string {
  return requireString(requireObject(payload).teamId, 'teamId');
}

export function rebindOfficialTeam(m: OfficialSettingsManager, teamId: string): { hook: SlackHookView } {
  requireMultiTeam(m);
  requireSlackConnected(m.rebindTeam(teamId));
  return { hook: m.snapshot() };
}

export async function revokeOfficialTeam(
  m: OfficialSettingsManager, teamId: string, assertCurrent?: () => void,
): Promise<{ hook: SlackHookView }> {
  requireSlackConnected(await m.revokeTeam(teamId, assertCurrent));
  return { hook: m.snapshot() };
}

export interface OfficialProjectDeps {
  register(directory: string): Promise<{ ok: true } | { ok: false; message: string }>;
  syncWorkspaces(directory: string): Promise<void>;
  isOwnerCurrent(): boolean;
  view(): SlackHookView;
}

export interface OfficialProjectRemovalDeps {
  removeFromIm(directory: string): Promise<void>;
  isOwnerCurrent(): boolean;
  view(): SlackHookView;
}

export async function addOfficialProject(deps: OfficialProjectDeps, payload: unknown): Promise<{ hook: SlackHookView }> {
  const directory = requireString(requireObject(payload).directory, 'directory');
  const registered = await deps.register(directory);
  if (!registered.ok) throwIpcError('INVALID_PARAMS', registered.message);
  await deps.syncWorkspaces(directory);
  if (!deps.isOwnerCurrent()) throwIpcError('PERMISSION_DENIED', 'IM project owner changed');
  return { hook: deps.view() };
}

export async function removeOfficialProject(
  deps: OfficialProjectRemovalDeps, payload: unknown,
): Promise<{ hook: SlackHookView }> {
  const directory = requireString(requireObject(payload).directory, 'directory');
  await deps.removeFromIm(directory);
  if (!deps.isOwnerCurrent()) throwIpcError('PERMISSION_DENIED', 'IM project owner changed');
  return { hook: deps.view() };
}

export interface ProviderCompanionChange {
  provider: OfficialCompanionProvider;
  botId: string | null;
  expectedBotId: string | null;
}

export function parseProviderCompanionChange(payload: unknown): ProviderCompanionChange {
  const p = requireObject(payload);
  if (typeof p.provider !== 'string' || !(OFFICIAL_COMPANION_PROVIDERS as readonly string[]).includes(p.provider)) {
    throwIpcError('INVALID_PARAMS', 'provider is invalid');
  }
  return {
    provider: p.provider as OfficialCompanionProvider,
    botId: requireNullableString(p.botId, 'botId'),
    expectedBotId: requireNullableString(p.expectedBotId, 'expectedBotId'),
  };
}

export interface CompanionBindingDeps {
  requireAvailable(): void;
  captureAccount(): () => void;
  instances(): { store: OfficialSettingsStore; manager: OfficialSettingsManager };
  requireCompanion(botId: string): Promise<unknown>;
  broadcast(view: SlackHookView): void;
}

export async function changeCompanionBinding(
  deps: CompanionBindingDeps,
  change: ProviderCompanionChange,
): Promise<SlackHookView> {
  const { provider, botId, expectedBotId } = change;
  deps.requireAvailable();
  const assertAccount = deps.captureAccount();
  const { store: s, manager: m } = deps.instances();
  if (botId !== null) await deps.requireCompanion(botId);
  assertAccount();
  const current = provider === 'x' ? s.get().xCompanionBotId : s.get().companionBotIds?.[provider];
  if ((current ?? null) !== expectedBotId) {
    throwIpcError('PRECONDITION_FAILED', provider === 'x' ? 'X companion assignment changed' : 'Companion assignment changed');
  }
  translateValidation(() => (provider === 'x' ? s.setXCompanionBotId(botId) : s.setCompanionBotId(provider, botId)));
  const hook = m.snapshot();
  deps.broadcast(hook);
  return hook;
}

function requireFeishuGroupApp(manager: OfficialSettingsManager, payload: unknown): string {
  const appId = requireObject(payload).appId;
  const view = manager.snapshot().feishu;
  if (!isFeishuAppId(appId)) return throwIpcError('INVALID_PARAMS', 'Invalid Feishu app ID');
  if (!view.feishuGroupSettingsAvailable) {
    return throwIpcError('UNSUPPORTED_CAPABILITY', 'Feishu group settings were not negotiated');
  }
  if (!([view.binding, ...(view.bindings ?? [])].some(row => row?.scopeId === appId && row.state === 'confirmed'))) {
    return throwIpcError('HOOK_NOT_CONNECTED', 'Feishu app is not bound to this device');
  }
  return appId;
}

const feishuSettingsWrites = new WeakMap<OfficialSettingsStore, Promise<void>>();

function writeFeishuSettings<T>(store: OfficialSettingsStore, action: () => Promise<T>): Promise<T> {
  const write = (feishuSettingsWrites.get(store) ?? Promise.resolve()).then(action);
  feishuSettingsWrites.set(store, write.then(() => {}, () => {}));
  return write;
}

function feishuBindings(manager: OfficialSettingsManager, appId: string) {
  const view = manager.snapshot().feishu;
  const seen = new Set<string>();
  return [view.binding, ...(view.bindings ?? [])].filter(
    (row): row is NonNullable<typeof row> & { principalId: string } => {
      if (row?.scopeId !== appId || row.state !== 'confirmed' || !row.principalId || seen.has(row.principalId)) {
        return false;
      }
      seen.add(row.principalId);
      return true;
    },
  );
}

function mergedFeishuGroups(
  store: OfficialSettingsStore,
  scopeId: string,
  principalIds: readonly string[],
): FeishuMentionedGroup[] {
  const byKey = store.get().feishuMentionedGroups;
  const indexByChatId = new Map<string, number>();
  const groups: FeishuMentionedGroup[] = [];
  for (const principalId of principalIds) {
    for (const group of byKey?.[feishuGroupListKey(scopeId, principalId)] ?? []) {
      const existingIndex = indexByChatId.get(group.chatId);
      if (existingIndex === undefined) {
        indexByChatId.set(group.chatId, groups.length);
        groups.push(group);
      } else if (groups[existingIndex].name === group.chatId && group.name !== group.chatId) {
        groups[existingIndex] = group;
      }
    }
  }
  return groups;
}

export async function listOfficialFeishuGroups(
  store: OfficialSettingsStore, manager: OfficialSettingsManager, payload: unknown,
  assertCurrent: () => void,
): Promise<{ groups: FeishuMentionedGroup[]; hook?: SlackHookView }> {
  assertCurrent();
  const scopeId = requireFeishuGroupApp(manager, payload);
  const bindings = feishuBindings(manager, scopeId);
  if (bindings.length === 0) return { groups: [] };
  const principalIds = bindings.map(binding => binding.principalId);
  const groups = () => mergedFeishuGroups(store, scopeId, principalIds);
  const targets = principalIds
    .map(principalId => ({
      principalId,
      chatIds: (store.get().feishuMentionedGroups?.[feishuGroupListKey(scopeId, principalId)] ?? [])
        .map(group => group.chatId),
    }))
    .filter(target => target.chatIds.length > 0);
  if (targets.length === 0 || !manager.validateFeishuGroups || !store.removeFeishuMentionedGroups) {
    return { groups: groups() };
  }
  const removedByPrincipal = (await Promise.all(targets.map(async ({ principalId, chatIds }) => ({
    principalId,
    removed: await manager.validateFeishuGroups!(scopeId, principalId, chatIds).catch(() => [] as readonly string[]),
  })))).filter(entry => entry.removed.length > 0);
  const signature = (rows: ReadonlyArray<{ principalId: string; bindingId?: string | null }>) =>
    rows.map(row => `${row.principalId}:${row.bindingId ?? ''}`).join(',');
  const initialSignature = signature(bindings);
  const assertBindings = () => {
    assertCurrent();
    if (signature(feishuBindings(manager, scopeId)) !== initialSignature) {
      throwIpcError('PRECONDITION_FAILED', 'Feishu binding changed');
    }
  };
  assertBindings();
  if (removedByPrincipal.length === 0) return { groups: groups() };
  return writeFeishuSettings(store, async () => {
    assertBindings();
    let changed = false;
    for (const { principalId, removed } of removedByPrincipal) {
      if (store.removeFeishuMentionedGroups!(scopeId, principalId, removed, principalIds)) {
        changed = true;
      }
    }
    if (changed) await manager.syncFeishuGroupSettings?.(scopeId).catch(() => undefined);
    assertBindings();
    return { groups: groups(), ...(changed ? { hook: manager.snapshot() } : {}) };
  });
}

export async function setOfficialFeishuGroupSettings(
  store: OfficialSettingsStore,
  manager: OfficialSettingsManager,
  payload: unknown,
  assertCurrent: () => void,
): Promise<{ hook: SlackHookView }> {
  const scopeId = requireFeishuGroupApp(manager, payload);
  const settings = parseFeishuGroupSettings(requireObject(payload).settings);
  if (!settings) return throwIpcError('INVALID_PARAMS', 'Invalid Feishu group settings');
  const { setFeishuGroupSettings } = store;
  const { syncFeishuGroupSettings } = manager;
  if (!setFeishuGroupSettings || !syncFeishuGroupSettings) {
    return throwIpcError('UNSUPPORTED_CAPABILITY', 'Feishu group settings are unavailable');
  }
  return writeFeishuSettings(store, async () => {
    assertCurrent();
    requireFeishuGroupApp(manager, payload);
    const previous = store.get().feishuGroupSettings?.[scopeId] ?? DEFAULT_FEISHU_GROUP_SETTINGS;
    setFeishuGroupSettings.call(store, scopeId, settings);
    const response = await syncFeishuGroupSettings.call(manager, scopeId).catch((error: unknown) => {
      assertCurrent();
      setFeishuGroupSettings.call(store, scopeId, previous);
      throw error;
    });
    assertCurrent();
    if (response.ok) return { hook: manager.snapshot() };
    setFeishuGroupSettings.call(store, scopeId, previous);
    if (response.error.code === 'DELIVERY_UNKNOWN') {
      void syncFeishuGroupSettings.call(manager, scopeId).catch(() => undefined);
    }
    return throwIpcError('HOOK_NOT_CONNECTED', response.error.message);
  });
}
