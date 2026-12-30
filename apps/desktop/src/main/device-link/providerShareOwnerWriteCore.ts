import { PROVIDER_SHARE_NEUTRAL_DEVICE_NAME, scrubProviderShareLabel, scrubSharedPluginEngineLabel } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import type { ProviderShareCommand, ProviderShareLinkCreated } from '../../shared/providerShare.js';
import { normalizeProviderShareMemberNote, PROVIDER_SHARE_MEMBER_NOTE_MAX_LENGTH } from '../../shared/providerShareMemberNote.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { supportsRemoteProviderInvocation } from '../../shared/piGoogleAiUltra.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { ProviderShareMemberCommit } from './providerShareListAuthority.js';
import { requiredText } from './providerShareManagementRuntimeCore.js';

export const PROVIDER_SHARE_OWNER_WRITE_ACTIONS = ['create-link', 'revoke-link', 'approve', 'reject', 'set-member', 'set-member-note'] as const;

export type ProviderShareOwnerWriteCommand = Extract<ProviderShareCommand, { action: typeof PROVIDER_SHARE_OWNER_WRITE_ACTIONS[number] }>;

export type ProviderShareMemberStatus = 'active' | 'paused' | 'removed';

export function isProviderShareOwnerWriteAction(action: unknown): action is ProviderShareOwnerWriteCommand['action'] {
  return (PROVIDER_SHARE_OWNER_WRITE_ACTIONS as readonly unknown[]).includes(action);
}

export function parseProviderShareOwnerWriteCommand(value: Readonly<Record<string, unknown>>): ProviderShareOwnerWriteCommand {
  switch (value.action) {
    case 'create-link':
      return { action: 'create-link', providerId: requiredText(value.providerId, 'providerId') };
    case 'revoke-link': {
      const linkId = requiredText(value.linkId, 'linkId', 64);
      if (!/^[a-f0-9]{64}$/.test(linkId)) throwIpcError('INVALID_PARAMS', 'Invalid linkId');
      return { action: 'revoke-link', linkId };
    }
    case 'approve':
    case 'reject':
      return { action: value.action, requestId: requiredText(value.requestId, 'requestId', 128) };
    case 'set-member': {
      const status = value.status;
      if (status !== 'pause' && status !== 'resume' && status !== 'remove') throwIpcError('INVALID_PARAMS', 'Invalid status');
      return { action: 'set-member', memberId: requiredText(value.memberId, 'memberId', 128), status };
    }
    case 'set-member-note': {
      if (typeof value.note !== 'string' || value.note.length > PROVIDER_SHARE_MEMBER_NOTE_MAX_LENGTH) {
        throwIpcError('INVALID_PARAMS', 'Invalid member note');
      }
      return { action: 'set-member-note', memberId: requiredText(value.memberId, 'memberId', 128), note: normalizeProviderShareMemberNote(value.note) };
    }
    default:
      throwIpcError('INVALID_PARAMS', 'Unknown command');
  }
}

export interface ProviderSharePluginEngineView {
  name: string;
  key?: string;
  accountProviderOf?: string;
  declaredName?: string;
  availability: { state: string };
  remoteUse?: { shareSupported?: boolean };
}

export interface ProviderShareHostReadinessPorts {
  requireRunning(): void;
  remoteControlEnabled(): boolean;
  remoteInvocationAllowed(providerId: string): boolean;
  pluginEngineOffered(providerId: string): boolean;
  pluginEngineView(providerId: string): ProviderSharePluginEngineView | undefined;
  pluginEngineIdentities?(providerId: string): readonly (string | undefined)[];
  listProviders(): Promise<readonly ProviderView[]>;
  deviceId(): string | null | undefined;
}

export interface ProviderShareHostReadinessResult {
  providerId: string;
  providerLabel: string;
  deviceId: string;
}

export async function assertProviderShareHostReady(
  providerId: string,
  ports: ProviderShareHostReadinessPorts,
  assertCurrent: () => void = () => undefined,
): Promise<ProviderShareHostReadinessResult> {
  assertCurrent();
  ports.requireRunning();
  if (!ports.remoteControlEnabled()) throwIpcError('PRECONDITION_FAILED', 'Remote control is off');
  if (!supportsRemoteProviderInvocation(providerId)) {
    throwIpcError('PRECONDITION_FAILED', 'This provider cannot be shared remotely');
  }
  if (!ports.remoteInvocationAllowed(providerId)) throwIpcError('PRECONDITION_FAILED', 'Remote invocation is off for this provider');
  let providerLabel: string;
  if (pluginEngineKeyFromProviderId(providerId)) {
    if (!ports.pluginEngineOffered(providerId)) {
      throwIpcError('PRECONDITION_FAILED', 'Plugin engine is not available for sharing');
    }
    const engine = ports.pluginEngineView(providerId);
    if (!engine || engine.availability.state === 'unavailable' || engine.remoteUse?.shareSupported !== true) {
      throwIpcError('PRECONDITION_FAILED', 'Plugin engine is not available for sharing');
    }
    providerLabel = scrubSharedPluginEngineLabel(
      engine.name,
      ports.pluginEngineIdentities?.(providerId) ?? [],
      providerId,
      Boolean(engine.accountProviderOf || engine.key?.includes('~')),
      Boolean(engine.declaredName),
    );
  } else {
    const providers = await ports.listProviders();
    assertCurrent();
    const provider = providers.find((item) => item.id === providerId);
    if (!provider || !provider.connected || provider.agents.length === 0) throwIpcError('PRECONDITION_FAILED', 'Provider is not available');
    providerLabel = scrubProviderShareLabel(provider.name, [provider.subscriptionAccount?.identity, provider.openAiAccount?.identity], provider.id);
  }
  const deviceId = ports.deviceId();
  if (!deviceId) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Device is not registered');
  assertCurrent();
  return { providerId, providerLabel, deviceId };
}

export interface ProviderShareCreateLinkPorts extends ProviderShareHostReadinessPorts {
  forceV1ForProvider?(providerId: string, assertCurrent: () => void): boolean | Promise<boolean>;
  createLink(input: { providerId: string; providerLabel: string; deviceName: string; forceLegacy?: boolean }, assertCurrent: () => void):
    Promise<{ invitation: string; expiresAt: string; linkId?: string }>;
  markActive(): void;
  refresh(reason: string): Promise<void>;
  linkFor(invitation: string): string;
}

export async function createProviderShareLink(
  providerId: string,
  ports: ProviderShareCreateLinkPorts,
  assertCurrent: () => void = () => undefined,
  requireLinkId = false,
): Promise<ProviderShareLinkCreated> {
  const ready = await assertProviderShareHostReady(providerId, ports, assertCurrent);
  const forceLegacy = (await ports.forceV1ForProvider?.(providerId, assertCurrent)) === true;
  assertCurrent();
  let created: Awaited<ReturnType<ProviderShareCreateLinkPorts['createLink']>>;
  try {
    created = await ports.createLink({
      providerId: ready.providerId,
      providerLabel: ready.providerLabel,
      deviceName: PROVIDER_SHARE_NEUTRAL_DEVICE_NAME,
      ...(forceLegacy ? { forceLegacy: true } : {}),
    }, assertCurrent);
  } catch (error) {
    assertCurrent();
    throw error;
  }
  assertCurrent();
  if (requireLinkId && !created.linkId) {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Remote share links require an update to the provider share server');
  }
  ports.markActive();
  void ports.refresh('link');
  const link = ports.linkFor(created.invitation);
  return { link, expiresAt: created.expiresAt, ...(created.linkId ? { linkId: created.linkId } : {}) };
}

export interface ProviderShareOwnerWritePorts {
  requireRunning(): void;
  createLink(providerId: string, assertCurrent: () => void): Promise<ProviderShareLinkCreated>;
  clearRequestQuiet(providerId: string): Promise<void>;
  issued(link: string, expiresAt: string): void;
  revokeLink(linkId: string): Promise<unknown>;
  approve(requestId: string): Promise<unknown>;
  reject(requestId: string): Promise<unknown>;
  setMember(memberId: string, status: 'pause' | 'resume' | 'remove'): Promise<{ status: ProviderShareMemberStatus; authorityCommit?: ProviderShareMemberCommit }>;
  applyLinkRevocation(linkId: string): void;
  applyRequestDecision(requestId: string): void;
  applyMemberChange(memberId: string, status: ProviderShareMemberStatus, proof?: ProviderShareMemberCommit): void;
  refresh(reason: string): Promise<void>;
  captureOwner(): () => void;
  captureMemberWrite(memberId: string): () => void;
  setMemberNote(memberId: string, note: string, assertCurrent: () => void): Promise<void>;
  ownedChanged(): void;
}

export async function executeProviderShareOwnerWriteCommand(
  command: ProviderShareOwnerWriteCommand,
  ports: ProviderShareOwnerWritePorts,
  assertCurrent: () => void,
): Promise<unknown> {
  switch (command.action) {
    case 'create-link': {
      const created = await ports.createLink(command.providerId, assertCurrent);
      await ports.clearRequestQuiet(command.providerId);
      assertCurrent();
      ports.issued(created.link, created.expiresAt);
      return created;
    }
    case 'revoke-link':
      ports.requireRunning();
      await ports.revokeLink(command.linkId);
      assertCurrent();
      ports.applyLinkRevocation(command.linkId);
      void ports.refresh('revoke-link');
      return { ok: true };
    case 'approve':
    case 'reject':
      ports.requireRunning();
      if (command.action === 'approve') await ports.approve(command.requestId);
      else await ports.reject(command.requestId);
      assertCurrent();
      ports.applyRequestDecision(command.requestId);
      void ports.refresh(command.action);
      return { ok: true };
    case 'set-member': {
      ports.requireRunning();
      const result = await ports.setMember(command.memberId, command.status);
      assertCurrent();
      ports.applyMemberChange(command.memberId, result.status, result.authorityCommit);
      void ports.refresh('member');
      return { ok: true };
    }
    case 'set-member-note': {
      const assertOwner = ports.captureOwner();
      ports.requireRunning();
      await ports.refresh('management');
      assertCurrent();
      assertOwner();
      const assertMember = ports.captureMemberWrite(command.memberId);
      await ports.setMemberNote(command.memberId, command.note, () => { assertCurrent(); assertOwner(); assertMember(); });
      ports.ownedChanged();
      return { ok: true };
    }
  }
}
