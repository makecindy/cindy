import { parseAgentNetSharingInvitation } from '@cindy/agent-net';
import {
  createProviderShareApi,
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
import { rethrowProviderShareError } from '../../../../desktop/src/main/device-link/providerShareListAuthority.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import type { HostReceivedShareAccess } from './providerShareAccessCore.js';

type Region = 'cn' | 'global';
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

export interface ProviderShareGuestLocalPrefs {
  forget(shareId: string, guard: () => void): Promise<void>;
  setCredentialConsent(shareId: string, region: Region, skip: boolean, guard: () => void): Promise<void>;
  credentialConsentSkipped(shareId: string): boolean;
}

export interface ProviderShareGuestLocalSources {
  receivedShares(): HostReceivedShareAccess | null;
  network?(): ProviderShareGuestLocalNetwork | null;
  prefs?: ProviderShareGuestLocalPrefs;
  sha256Hex(value: string): string;
  assertCurrent(): void;
  pollMs?: number;
  warn?(message: string, meta: Record<string, unknown>): void;
}

const NETWORK_ACTIONS = new Set<string>(['preview', 'send-request', 'get-request', 'withdraw', 'leave']);
const PREFS_ACTIONS = new Set<string>(['leave', 'set-credential-consent']);
const READ_ACTIONS = new Set<string>(['preview', 'get-request']);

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
    if (network?.encryptedSharing()) unsupported('Encrypted provider sharing is not available on this computer yet');
    return { received, requests, network, prefs };
  }

  function guestSources(
    received: HostReceivedShareAccess,
    requests: GuestRequests,
    network: ProviderShareGuestLocalNetwork | null,
    prefs: ProviderShareGuestLocalPrefs | null,
    guard: () => void,
  ): ProviderShareGuestRequestSources {
    const scoped = () => {
      if (received.requests() !== requests) unavailable('Provider share scope changed');
    };
    const runtime = () => {
      scoped();
      if (network && sources.network?.() !== network) unavailable('Provider share scope changed');
    };
    const requireNetwork = () => network ?? unavailable('Provider sharing service is unavailable on this computer');
    const liveNetwork = () => sources.network?.() ?? unavailable('Provider sharing service is unavailable on this computer');
    const requirePrefs = () => prefs ?? unavailable('Provider share preferences are unavailable on this computer');
    const api = (target: () => ProviderShareGuestLocalNetwork, beforeDispatch: () => void) => createProviderShareApi({
      captureScope: () => ({ isCurrent: () => { scoped(); return true; } }),
      request: (path, options) => target().request(path, {
        method: options.method, ...(options.body !== undefined ? { body: options.body } : {}),
        beforeDispatch: () => { beforeDispatch(); if (!options.isCurrent()) unavailable('Provider share scope changed'); },
      }).catch(failed),
    });
    const command = api(requireNetwork, () => { runtime(); guard(); });
    const background = api(liveNetwork, scoped);
    return {
      session: () => { runtime(); return requests.session(); },
      async resolveLink(link: string | ProviderShareInvitationIntent) {
        const net = requireNetwork();
        if (typeof link !== 'string') unsupported('Provider share invitations must be opened from a link on this computer');
        const intent = parseProviderShareInvitationIntent(link) ?? parseProviderShareLink(link);
        if (!intent) {
          if (parseAgentNetSharingInvitation(link, 'provider-share')) unsupported('Encrypted provider sharing is not available on this computer yet');
          throwIpcError('INVALID_PARAMS', 'Invalid provider share link');
        }
        if (providerShareLinkRegion(intent, { local: net.endpoint() }) !== 'local') notCrossRegion();
        return { invitation: intent.invitation, region: null };
      },
      api: {
        preview: invitation => command.preview(invitation),
        sendRequest: (invitation, card) => command.sendRequest(invitation, card),
        getRequest: requestId => background.getRequest(requestId),
        withdraw: requestId => command.withdraw(requestId),
        leave: memberId => command.leave(memberId),
      },
      async identityCard(invitation) {
        const card = await requireNetwork().identityCard(sources.sha256Hex(invitation), () => { runtime(); guard(); })
          .catch(failed);
        if (typeof card !== 'string' || !card || card.length > 8192) throwIpcError('PROVIDER_SHARE_IDENTITY_INVALID', 'Identity card unavailable');
        return card;
      },
      crossRegion: {
        preview: () => notCrossRegion(),
        sendRequest: () => notCrossRegion(),
        getRequest: () => notCrossRegion(),
        withdraw: () => notCrossRegion(),
        leave: async () => false,
        refresh: () => notCrossRegion(),
        waitForReceived: async () => true,
      },
      refreshReceived: reason => requests.refresh(reason),
      refreshReceivedAfterCurrent: reason => requests.refreshAfterCurrent(reason),
      prefs: {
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
        const { received, requests, network, prefs } = requirements(command);
        if (READ_ACTIONS.has(command.action)) {
          const read = () => scope.assertCurrent();
          const result = await createProviderShareGuestRequests(guestSources(received, requests, network, prefs, read)).execute(command, read);
          scope.assertCurrent();
          return { result };
        }
        return {
          async commit(check) {
            check();
            return createProviderShareGuestRequests(guestSources(received, requests, network, prefs, check)).execute(command, check);
          },
        };
      },
    };
  };
}
