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
>;
export type OfficialSettingsStore = Pick<
  SlackHookStore,
  'get' | 'setProviderDefaultWorkspace' | 'setCompanionBotId' | 'setXCompanionBotId'
>;

const NEUTRAL_PROVIDER_DISPLAY_NAMES: Record<NeutralHookProvider, string> = {
  telegram: 'Telegram',
  x: 'X',
  feishu: 'Feishu',
  discord: 'Discord',
  wecom: 'WeCom',
  dingtalk: 'DingTalk',
};

export function requireNeutralProvider(payload: unknown): NeutralHookProvider {
  const p = requireObject(payload);
  if (
    typeof p.provider !== 'string' ||
    !Object.prototype.hasOwnProperty.call(NEUTRAL_PROVIDER_DISPLAY_NAMES, p.provider)
  ) {
    throwIpcError('INVALID_PARAMS', 'provider must be telegram, x, feishu, discord, wecom or dingtalk');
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
  syncWorkspaces(): Promise<void>;
  isOwnerCurrent(): boolean;
  view(): SlackHookView;
}

export async function addOfficialProject(deps: OfficialProjectDeps, payload: unknown): Promise<{ hook: SlackHookView }> {
  const directory = requireString(requireObject(payload).directory, 'directory');
  const registered = await deps.register(directory);
  if (!registered.ok) throwIpcError('INVALID_PARAMS', registered.message);
  await deps.syncWorkspaces();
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
