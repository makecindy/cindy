import { parseAgentNetSharingInvitation } from '@cindy/agent-net';
import {
  createProviderShareApi,
  ProviderShareScopeChangedError,
  parseProviderShareInvitationIntent,
  parseProviderShareLink,
  providerShareLinkRegion,
  type ProviderShareInvitationIntent,
} from '@cindy/device-link';
import {
  createProviderShareGuestRequests,
  isProviderShareGuestRequestAction,
  parseProviderShareGuestRequestCommand,
  type ProviderShareGuestRequestCommand,
  type ProviderShareGuestRequestSources,
} from '../../../../desktop/src/main/device-link/providerShareGuestRequestCore.js';
import {
  addProviderShareAlias,
  createProviderShareAliasApi,
  PRIVATE_PROVIDER_SHARE_IDENTITY_CARD,
  type ProviderShareAliasPorts,
} from '../../../../desktop/src/main/device-link/providerShareAliasApiCore.js';
import { rethrowProviderShareError } from '../../../../desktop/src/main/device-link/providerShareListAuthority.js';
import { isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { AgentNetSharingRoute } from '../../../../desktop/src/main/device-link/agentNetSharing.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import type { createHostAgentNetShareRoutes } from './agentNetShareRoutesCore.js';
import type { HostReceivedShareAccess } from './providerShareAccessCore.js';

type Region = 'cn' | 'global';
type Crossing = ProviderShareGuestRequestSources['crossRegion'];
type Prepared = { result: unknown } | { commit(check: () => void): Promise<unknown> };
type GuestRequests = ReturnType<HostReceivedShareAccess['requests']>;

export interface ProviderShareGuestLocalPort {
  readonly registration: DocumentRegistration;
  assertCurrent(): void;
  prepare(raw: Readonly<Record<string, unknown>>, scope: RequestDocumentScope): Promise<Prepared>;
}

export type ProviderShareGuestLocal = (registration: DocumentRegistration, action: string) => ProviderShareGuestLocalPort | undefined;

export interface ProviderShareGuestLocalNetwork {
  endpoint(): string;
  encryptedSharing(): boolean;
  request(path: string, init: { method: 'GET' | 'POST'; body?: unknown; beforeDispatch(): void }): Promise<unknown>;
  identityCard(nonce: string, beforeDispatch: () => void): Promise<unknown>;
}

type HostAgentNetShareRoutes = ReturnType<typeof createHostAgentNetShareRoutes>;

export interface ProviderShareGuestLocalAgentNet {
  allowLegacy(): boolean;
  routes(check: () => void): Pick<HostAgentNetShareRoutes, 'invitationRoute' | 'providerShareAliasPorts' | 'request'>;
  forgetMember?(memberId: string, route: AgentNetSharingRoute | null): void;
}

export interface ProviderShareGuestLocalPrefs {
  withLeave?(shareId: string, leave: () => Promise<void>): Promise<void>;
  forget(shareId: string, guard: () => void): Promise<void>;
  setCredentialConsent(shareId: string, region: Region, skip: boolean, guard: () => void): Promise<void>;
  credentialConsentSkipped(shareId: string): boolean;
}

export interface ProviderShareGuestLocalCrossRegion {
  resolve(intent: ProviderShareInvitationIntent): Promise<Region>;
  requests(guard: () => void, background: () => void): Crossing;
}

export interface ProviderShareGuestLocalSources {
  receivedShares(): HostReceivedShareAccess | null;
  network?(): ProviderShareGuestLocalNetwork | null;
  crossRegion?(): ProviderShareGuestLocalCrossRegion | null;
  agentNet?(): ProviderShareGuestLocalAgentNet | null;
  prefs?: ProviderShareGuestLocalPrefs;
  sha256Hex(value: string): string;
  assertCurrent(): void;
  pollMs?: number;
  warn?(message: string, meta: Record<string, unknown>): void;
}

const NETWORK_ACTIONS = new Set<string>(['preview', 'send-request', 'get-request', 'withdraw', 'leave']);
const PREFS_ACTIONS = new Set<string>(['leave', 'set-credential-consent']);
const READ_ACTIONS = new Set<string>(['preview', 'get-request']);

const NO_CROSS_REGION: Crossing = {
  preview: () => notCrossRegion(),
  sendRequest: () => notCrossRegion(),
  getRequest: () => notCrossRegion(),
  withdraw: () => notCrossRegion(),
  leave: async () => false,
  refresh: () => notCrossRegion(),
  waitForReceived: async () => true,
};

function previewWrites(link: string, network: ProviderShareGuestLocalNetwork): boolean {
  if (parseAgentNetSharingInvitation(link, 'provider-share')) return true;
  const intent = parseProviderShareInvitationIntent(link) ?? parseProviderShareLink(link);
  return !!intent && providerShareLinkRegion(intent, { local: network.endpoint() }) !== 'local';
}

function unavailable(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

function unsupported(message: string): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', message);
}

function failed(error: unknown): never {
  const notSent = (error as { code?: unknown; cause?: unknown } | null)?.code === 'REQUEST_NOT_SENT'
    ? (error as { cause?: unknown }).cause : undefined;
  rethrowProviderShareError(notSent ?? error);
}

function noLinks(): never {
  unsupported('Provider share links are not created by a guest');
}

function notCrossRegion(): never {
  unsupported('Provider shares from another Cindy region are not available on this computer yet');
}

export function createProviderShareGuestLocal(sources: ProviderShareGuestLocalSources): ProviderShareGuestLocal {
  function requirements(command: ProviderShareGuestRequestCommand) {
    const received = sources.receivedShares() ?? unavailable('Received provider shares are unavailable on this computer');
    const requests = received.requests();
    const network = NETWORK_ACTIONS.has(command.action)
      ? sources.network?.() ?? unavailable('Provider sharing service is unavailable on this computer')
      : null;
    const prefs = PREFS_ACTIONS.has(command.action)
      ? sources.prefs ?? unavailable('Provider share preferences are unavailable on this computer')
      : null;
    if (command.action === 'send-request' && !requests.notifies()) {
      unavailable('Share request updates are unavailable on this computer');
    }
    const agentNet = network ? sources.agentNet?.() ?? null : null;
    if (network?.encryptedSharing() && !agentNet) unsupported('Encrypted provider sharing is not available on this computer yet');
    const cross = network ? sources.crossRegion?.() ?? null : null;
    return { received, requests, network, agentNet, prefs, cross };
  }

  function guestSources(
    received: HostReceivedShareAccess,
    requests: GuestRequests,
    network: ProviderShareGuestLocalNetwork | null,
    agentNet: ProviderShareGuestLocalAgentNet | null,
    prefs: ProviderShareGuestLocalPrefs | null,
    cross: ProviderShareGuestLocalCrossRegion | null,
    guard: () => void,
  ): ProviderShareGuestRequestSources {
    const scoped = () => {
      if (received.requests() !== requests) unavailable('Provider share scope changed');
    };
    const runtime = () => {
      scoped();
      if (network && sources.network?.() !== network) unavailable('Provider share scope changed');
      if (cross && sources.crossRegion?.() !== cross) unavailable('Provider share scope changed');
    };
    const requireNetwork = () => network ?? unavailable('Provider sharing service is unavailable on this computer');
    const liveNetwork = () => sources.network?.() ?? unavailable('Provider sharing service is unavailable on this computer');
    const requirePrefs = () => prefs ?? unavailable('Provider share preferences are unavailable on this computer');
    const liveAgentNet = () => sources.agentNet?.() ?? null;
    const legacyAllowed = (routes: ProviderShareGuestLocalAgentNet | null) => {
      if (routes && !routes.allowLegacy()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Encrypted sharing route required');
    };
    const api = (
      target: () => ProviderShareGuestLocalNetwork,
      routes: () => ProviderShareGuestLocalAgentNet | null,
      beforeDispatch: () => void,
    ) => createProviderShareApi({
      captureScope: () => ({ isCurrent: () => { scoped(); return true; } }),
      request: (path, options) => target().request(path, {
        method: options.method, ...(options.body !== undefined ? { body: options.body } : {}),
        beforeDispatch: () => { beforeDispatch(); legacyAllowed(routes()); if (!options.isCurrent()) unavailable('Provider share scope changed'); },
      }).catch(failed),
    });
    const command = api(requireNetwork, () => agentNet, () => { runtime(); guard(); });
    const background = api(liveNetwork, liveAgentNet, scoped);
    function aliasPorts(
      source: ProviderShareGuestLocalAgentNet | null,
      vaultCheck: () => void,
      beforeDispatch: () => void,
      legacy: ReturnType<typeof api>,
    ) {
      if (!source) return null;
      const routes = source.routes(vaultCheck);
      const ports = routes.providerShareAliasPorts(legacy, { identityCard: async () => noLinks(), failed, forgetMember: source.forgetMember });
      const relay = (route: Parameters<ProviderShareAliasPorts['scoped']>[0]) => createProviderShareApi({
        captureScope: ports.captureScope,
        async request(path, options) {
          if (!options.isCurrent()) throw new ProviderShareScopeChangedError();
          beforeDispatch();
          try { return await routes.request(route, path, options, beforeDispatch); } catch (error) { failed(error); }
        },
      });
      return { routes, ports: { ...ports, scoped: relay } satisfies ProviderShareAliasPorts };
    }
    const commandRoutes = () => aliasPorts(agentNet, runtime, () => { runtime(); guard(); }, command);
    const backgroundRoutes = () => aliasPorts(liveAgentNet(), scoped, scoped, background);
    const commandApi = () => {
      const opened = commandRoutes();
      return opened ? createProviderShareAliasApi(opened.ports) : command;
    };
    const backgroundApi = () => {
      const opened = backgroundRoutes();
      return opened ? createProviderShareAliasApi(opened.ports) : background;
    };
    function encryptedLink(link: string) {
      const opened = commandRoutes();
      if (!opened) {
        if (parseAgentNetSharingInvitation(link, 'provider-share')) unsupported('Encrypted provider sharing is not available on this computer yet');
        return null;
      }
      const parsed = opened.routes.invitationRoute(link, 'provider-share');
      if (!parsed) return null;
      const { ports } = opened;
      const relay = ports.scoped(parsed.route);
      const remember = (invitation: string) => {
        const route = ports.rememberGuest(parsed.route);
        addProviderShareAlias(ports, route, 'invitations', ports.sha256Hex(invitation));
      };
      return {
        invitation: parsed.invitation,
        region: null,
        ...(parsed.route.v === 3 ? { identityCard: PRIVATE_PROVIDER_SHARE_IDENTITY_CARD } : {}),
        api: {
          async preview(invitation: string) {
            const result = await relay.preview(invitation).catch((error: unknown) => {
              if (isIpcError(error) && error.code === 'PROVIDER_SHARE_ALREADY_MEMBER') {
                try { ports.rememberGuest(parsed.route); } catch { }
              }
              throw error;
            });
            if (result.shareId !== parsed.route.resourceId) throw new Error('AGENT_NET_SHARING_ROUTE_CONFLICT');
            remember(invitation);
            return result;
          },
          async sendRequest(invitation: string, card: string) {
            await this.preview(invitation);
            return createProviderShareAliasApi(ports).sendRequest(invitation, card);
          },
        },
      };
    }
    return {
      session: () => { runtime(); return requests.session(); },
      async resolveLink(link: string | ProviderShareInvitationIntent) {
        const net = requireNetwork();
        if (typeof link !== 'string') unsupported('Provider share invitations must be opened from a link on this computer');
        const encrypted = encryptedLink(link);
        if (encrypted) return encrypted;
        const intent = parseProviderShareInvitationIntent(link) ?? parseProviderShareLink(link);
        if (!intent) throwIpcError('INVALID_PARAMS', 'Invalid provider share link');
        if (providerShareLinkRegion(intent, { local: net.endpoint() }) === 'local') return { invitation: intent.invitation, region: null };
        if (!cross) notCrossRegion();
        const region = await cross.resolve(intent);
        runtime();
        return { invitation: intent.invitation, region };
      },
      api: {
        preview: invitation => commandApi().preview(invitation),
        sendRequest: (invitation, card) => commandApi().sendRequest(invitation, card),
        getRequest: requestId => backgroundApi().getRequest(requestId),
        withdraw: requestId => commandApi().withdraw(requestId),
        leave: memberId => commandApi().leave(memberId),
      },
      async identityCard(invitation) {
        const card = await requireNetwork().identityCard(sources.sha256Hex(invitation), () => { runtime(); guard(); })
          .catch(failed);
        if (typeof card !== 'string' || !card || card.length > 8192) throwIpcError('PROVIDER_SHARE_IDENTITY_INVALID', 'Identity card unavailable');
        return card;
      },
      crossRegion: cross ? cross.requests(() => { runtime(); guard(); }, scoped) : NO_CROSS_REGION,
      refreshReceived: reason => requests.refresh(reason),
      refreshReceivedAfterCurrent: reason => requests.refreshAfterCurrent(reason),
      prefs: {
        ...(prefs?.withLeave ? { withLeave: prefs.withLeave } : {}),
        forget: (shareId, write) => requirePrefs().forget(shareId, () => { runtime(); write(); }),
        setCredentialConsent: (shareId, region, skip, write) =>
          requirePrefs().setCredentialConsent(shareId, region, skip, () => { runtime(); write(); }),
        credentialConsentSkipped: shareId => requirePrefs().credentialConsentSkipped(shareId),
      },
      findReceivedShare: shareId => { runtime(); return requests.find(shareId); },
      directoryRegion: share => requests.directoryRegion(share),
      ...(sources.pollMs !== undefined ? { pollMs: sources.pollMs } : {}),
      ...(sources.warn ? { warn: sources.warn } : {}),
    };
  }

  return (registration, action) => {
    if (!isProviderShareGuestRequestAction(action)) return undefined;
    return {
      registration,
      assertCurrent: () => sources.assertCurrent(),
      async prepare(raw, scope): Promise<Prepared> {
        if (raw.action !== action) throwIpcError('INVALID_PARAMS', 'Unknown command');
        scope.assertCurrent();
        const command = parseProviderShareGuestRequestCommand(raw);
        const { received, requests, network, agentNet, prefs, cross } = requirements(command);
        const writes = command.action === 'preview' && !!network && previewWrites(command.link, network);
        if (READ_ACTIONS.has(command.action) && !writes) {
          const read = () => scope.assertCurrent();
          const result = await createProviderShareGuestRequests(guestSources(received, requests, network, agentNet, prefs, cross, read)).execute(command, read);
          scope.assertCurrent();
          return { result };
        }
        return {
          async commit(check) {
            check();
            return createProviderShareGuestRequests(guestSources(received, requests, network, agentNet, prefs, cross, check)).execute(command, check);
          },
        };
      },
    };
  };
}
