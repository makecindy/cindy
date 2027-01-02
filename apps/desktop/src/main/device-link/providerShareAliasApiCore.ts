import { ProviderShareScopeChangedError, type ProviderShareApi } from '@cindy/device-link';

import { throwIpcError } from '../utils/ipcValidate.js';
import type { AgentNetSharingRoute, ProviderShareMemberCommit } from './agentNetSharing.js';

export const PRIVATE_PROVIDER_SHARE_IDENTITY_CARD = 'private-device';

export type ProviderShareAliasCategory = 'members' | 'requests' | 'invitations';
type MemberStatus = 'active' | 'paused' | 'removed';
type Aliases = NonNullable<AgentNetSharingRoute['aliases']>;

export interface ProviderShareAliasPorts {
  legacy: ProviderShareApi;
  scoped(route: AgentNetSharingRoute): ProviderShareApi;
  active(): boolean;
  allowsLegacy(): boolean;
  selectedRoute(): AgentNetSharingRoute | null;
  alias(category: ProviderShareAliasCategory, id: string): AgentNetSharingRoute | null;
  route(resourceId: string): AgentNetSharingRoute | null;
  rememberService(route: AgentNetSharingRoute): void;
  rememberHost(resourceId: string, route: AgentNetSharingRoute): void;
  rememberAliases(route: AgentNetSharingRoute, aliases: Aliases): void;
  rememberGuest(route: AgentNetSharingRoute, memberId?: string): AgentNetSharingRoute;
  retireGuest(resourceId: string): void;
  forgetMember(memberId: string, route: AgentNetSharingRoute | null): void;
  captureMemberCommit(memberId: string, route: AgentNetSharingRoute | null): (status: MemberStatus) => ProviderShareMemberCommit;
  identityCard(purpose: 'share-link', nonce: string): Promise<string>;
  deviceId(): string;
  sha256Hex(value: string): string;
  captureScope(): { isCurrent(): boolean };
  forceLegacyProvider?(providerId: string): boolean;
}

type CreateLink = ProviderShareApi['createLink'];
type SetMember = ProviderShareApi['setMember'];
type CreateLinkInput = Omit<Parameters<CreateLink>[0], 'identityCard'> & { identityCard?: string; forceLegacy?: boolean };

export type ProviderShareAliasApi = Omit<ProviderShareApi, 'createLink' | 'setMember'> & {
  createLink(input: CreateLinkInput, assertCurrent?: () => void): ReturnType<CreateLink>;
  setMember(...input: Parameters<SetMember>): Promise<Awaited<ReturnType<SetMember>> & { authorityCommit: ProviderShareMemberCommit }>;
};

function isSharingVaultUnreadable(error: unknown): boolean {
  return error instanceof Error
    && (error.message === 'AGENT_NET_SHARING_VAULT_UNREADABLE'
      || error.message === 'AGENT_NET_SHARING_VAULT_UNAVAILABLE');
}

export function addProviderShareAlias(
  ports: Pick<ProviderShareAliasPorts, 'route' | 'rememberAliases'>,
  route: AgentNetSharingRoute,
  category: ProviderShareAliasCategory,
  id: string,
): void {
  const latest = ports.route(route.resourceId) ?? route;
  ports.rememberAliases(latest, { [category]: [...new Set([...(latest.aliases?.[category] ?? []), id])] });
}

export function createProviderShareAliasApi(ports: ProviderShareAliasPorts): ProviderShareAliasApi {
  function aliasApi(
    category: ProviderShareAliasCategory,
    id: string,
    options: { allowLegacyOnUnreadableVault?: boolean } = {},
  ) {
    let route: AgentNetSharingRoute | null = null;
    try {
      route = ports.alias(category, id);
    } catch (error) {
      if (!options.allowLegacyOnUnreadableVault || !ports.allowsLegacy() || !isSharingVaultUnreadable(error)) {
        throw error;
      }
    }
    return { route, api: route ? ports.scoped(route) : ports.legacy };
  }
  const addAlias = (route: AgentNetSharingRoute, category: ProviderShareAliasCategory, id: string) =>
    addProviderShareAlias(ports, route, category, id);
  function admitted(route: AgentNetSharingRoute, result: { shareId?: string; memberId?: string }) {
    if (result.shareId !== route.resourceId || !result.memberId) throw new Error('INVALID_AGENT_NET_SHARING_ADMISSION');
    const next = route.hostDeviceId !== ports.deviceId() ? ports.rememberGuest(route, result.memberId) : route;
    addAlias(next, 'members', result.memberId);
  }

  return {
    ...ports.legacy,
    async createLink(input, assertCurrent) {
      const scope = ports.captureScope();
      const { forceLegacy, ...linkInput } = input;
      const forceV1 = forceLegacy === true || ports.forceLegacyProvider?.(linkInput.providerId) === true;
      if (forceV1 && !ports.allowsLegacy()) {
        throwIpcError('REMOTE_AGENT_SHARE_LEGACY_DISABLED', 'PROVIDER_SHARE_CUSTODY_LEGACY_DISABLED');
      }
      const route = forceV1 ? null : ports.selectedRoute();
      if (!forceV1 && !route && ports.active()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Agent-Net is not ready');
      const identityCard = route?.v === 3 ? PRIVATE_PROVIDER_SHARE_IDENTITY_CARD
        : linkInput.identityCard ?? await ports.identityCard('share-link', ports.sha256Hex(`${ports.deviceId()}:${linkInput.providerId}`));
      if (!scope.isCurrent()) throw new ProviderShareScopeChangedError();
      assertCurrent?.();
      const payload = { ...linkInput, identityCard };
      if (!route) return ports.legacy.createLink(payload);
      ports.rememberService(route);
      const result = await ports.scoped(route).createLink(payload);
      ports.rememberHost(result.shareId, route);
      addAlias({ ...route, resourceId: result.shareId }, 'invitations', ports.sha256Hex(result.invitation));
      return result;
    },
    revokeLink: id => aliasApi('invitations', id).api.revokeLink(id),
    preview: invitation => aliasApi('invitations', ports.sha256Hex(invitation), { allowLegacyOnUnreadableVault: true }).api.preview(invitation),
    async sendRequest(invitation, card) {
      const { route, api } = aliasApi('invitations', ports.sha256Hex(invitation), { allowLegacyOnUnreadableVault: true });
      const result = await api.sendRequest(invitation, route?.v === 3 ? PRIVATE_PROVIDER_SHARE_IDENTITY_CARD : card);
      if (route) {
        addAlias(route, 'requests', result.requestId);
        if (result.status === 'approved') admitted(route, result);
      }
      return result;
    },
    async getRequest(id) {
      const { route, api } = aliasApi('requests', id, { allowLegacyOnUnreadableVault: true }), result = await api.getRequest(id);
      if (route && result.status === 'approved') admitted(route, result);
      return result;
    },
    async approve(id) {
      const { route, api } = aliasApi('requests', id), result = await api.approve(id);
      if (route) {
        if (result.shareId !== route.resourceId) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
        addAlias(route, 'members', result.memberId);
      }
      return result;
    },
    reject: id => aliasApi('requests', id).api.reject(id),
    withdraw: id => aliasApi('requests', id, { allowLegacyOnUnreadableVault: true }).api.withdraw(id),
    async setMember(id, action) {
      const scope = ports.captureScope();
      const { route, api } = aliasApi('members', id);
      const commit = ports.captureMemberCommit(id, route);
      const result = await api.setMember(id, action);
      if (!scope.isCurrent()) throw new ProviderShareScopeChangedError();
      const proof = commit(result.status);
      return { ...result, authorityCommit: { ...proof,
        isCurrent: () => scope.isCurrent() && proof.isCurrent(), allowsResume: () => scope.isCurrent() && proof.allowsResume() } };
    },
    async acceptInvitation(id) {
      return aliasApi('members', id, { allowLegacyOnUnreadableVault: true }).api.acceptInvitation(id);
    },
    async leave(id) {
      const { route, api } = aliasApi('members', id, { allowLegacyOnUnreadableVault: true });
      await api.leave(id);
      ports.forgetMember(id, route);
      if (route) ports.retireGuest(route.resourceId);
    },
  };
}
