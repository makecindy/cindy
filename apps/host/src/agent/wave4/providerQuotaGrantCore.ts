import { createHmac, randomUUID } from 'node:crypto';
import { storedCustomProviderId } from '@cindy/model-providers';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveCatalog } from '../../../../desktop/src/main/maker-host/active-catalog.js';
import { readScopedProviderUsage, resolveProviderAccountUsage } from '../../../../desktop/src/main/maker-host/provider-account-usage.js';
import { getProviderRouteCredentialRevision, isProviderRouteMutationInProgress } from '../../../../desktop/src/main/maker-host/provider-route.js';
import { noteUserTokenRequest } from '../../../../desktop/src/main/maker-host/tokenRefreshBackoff.js';
import { providerQuotaRoute } from '../../../../desktop/src/main/host-window-adapters/providerQuotaWindowCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { isBailianCodingUsageRoute, isDedicatedBailianCodingUsageConnection } from '../../../../desktop/src/shared/bailianCodingUsage.js';
import { isKimiCodingProvider } from '../../../../desktop/src/shared/kimiCodingUsage.js';
import { PROVIDER_ACCOUNT_USAGE_AGENTS, type ProviderAccountUsageRequest } from '../../../../desktop/src/shared/providerAccountUsage.js';
import { requireHostWindowBinding } from '../../ipc/document-lifetime.js';
import { hostOutbound } from '../../outbound.mjs';
import type { Wave4ModelProvidersServices } from '../../assembly/wiring/wave4-model-providers.js';
import type { ProviderAuthority } from '../m7/providerAccountFlows.js';
import { createProviderQuotaBoundary } from './providerQuotaSessions.js';

type Command = 'usage' | 'bailian' | 'qianfan';
type Input = ProviderAccountUsageRequest & { action?: 'connect' | 'confirm' | 'disconnect'; confirmationId?: string };
type Target = { sender: number; receipt?: string };

function denied(): never {
  throwIpcError('PRECONDITION_FAILED', 'Quota window or provider changed');
}

export function createQuotaGrantCore(ports: Wave4ModelProvidersServices, life: AbortSignal, lease: ProviderAuthority['lease']) {
  const config = ports.providerConfig ?? denied();
  const partition = {};
  const key = randomUUID();
  const receipts = new Map<string, { expires: number; stamp: string }>();
  function open(req: HostIpcHandlerContext, senderId: number) {
    const captured = ports.captureWave4(req)?.scope ?? denied();
    const bindingGeneration = requireHostWindowBinding(req).connectionGeneration;
    const document = captured.registration;
    const { dataOwnerId: owner, ownerGeneration } = document.owner;
    if (!owner || !Number.isSafeInteger(senderId) || senderId <= 0) denied();
    const boundary = createProviderQuotaBoundary({
      scope: caller => ports.captureWave4(caller)?.scope ?? null,
      binding: registration => registration === document ? { senderId, signal: life } : null,
      current: id => id !== senderId || life.aborted ? null : {
        profile: lease.profile, document, senderId, partition, bindingGeneration, owner, ownerGeneration,
        lease, held: !!ports.hostWriteRefusal(), holdGeneration: ports.taskWriteAdmission.profileHoldGeneration(),
      },
    });
    life.addEventListener('abort', () => { boundary.close(); receipts.clear(); }, { once: true });
    return { boundary, senderId };
  }
  let window: ReturnType<typeof open> | undefined;
  return async (req: HostIpcHandlerContext, command: Command, args: readonly unknown[]) => {
    const input = args[0] as Input;
    const { sender, receipt } = args[1] as Target;
    if (input.action === 'confirm' ? command !== 'bailian' || !input.confirmationId || !/^[0-9a-f-]{36}$/.test(input.confirmationId) : input.confirmationId !== undefined)
      throwIpcError('INVALID_PARAMS', 'Invalid confirmation');
    requireHostWindowBinding(req);
    const original = window ??= open(req, sender);
    if (sender !== original.senderId) denied();
    const scope = original.boundary.capture(req);
    const { providerId, agent } = input;
    const provider = () => getActiveCatalog().providers.find(p => p.id === providerId);
    const current = provider();
    if (!current) {
      if (command !== 'usage' || receipt) denied();
      return { kind: 'usage', value: { status: 'unsupported' } };
    }
    const route = providerQuotaRoute(current, agent);
    if (command !== 'usage' && command !== route) denied();
    const routes = PROVIDER_ACCOUNT_USAGE_AGENTS.filter(a => isBailianCodingUsageRoute(current.routing[a]));
    const plan = route === 'bailian' && isDedicatedBailianCodingUsageConnection(Object.values(current.routing)) ? 'coding' : route;
    if (input.action === 'confirm' && plan !== 'coding') denied();
    const id = storedCustomProviderId(providerId);
    const readers: NonNullable<Parameters<typeof resolveProviderAccountUsage>[2]> = {
      providerReader: provider, keyReader: config.readKey,
      copilotCredentialReader: p => p.auth.oauth ? config.oauth.readCopilotUsageCredential(id, p.auth.oauth) : null,
      oauthReader: () => config.oauth.readCachedGenericOAuthAccessToken(id, current.auth.oauth),
    };
    const oauth = current.auth.method === 'oauth' ? current.auth.oauth : undefined;
    const credentialRevision = getProviderRouteCredentialRevision(providerId);
    const assertRouteCurrent = () => {
      if (provider() !== current || isProviderRouteMutationInProgress(providerId)
        || getProviderRouteCredentialRevision(providerId) !== credentialRevision) denied();
    };
    if (route === 'credential') {
      if (receipt) denied();
      if (oauth && isKimiCodingProvider(current, agent)) {
        scope.assertCurrent();
        assertRouteCurrent();
        if (input.userInitiated) noteUserTokenRequest();
        try {
          await config.oauth.refreshGenericOAuthIfNeeded(id, oauth);
        } catch {
          scope.assertCurrent();
          assertRouteCurrent();
          return { kind: 'usage', value: { status: 'unavailable', error: 'auth' } };
        }
        scope.assertCurrent();
        assertRouteCurrent();
      }
    }
    const revision = () => {
      assertRouteCurrent();
      const keys = plan === 'coding' ? routes.map(a => config.readKey(providerId, a))
        : route === 'credential' ? [resolveProviderAccountUsage(providerId, agent, readers)]
        : current.auth.method === 'apiKey' ? PROVIDER_ACCOUNT_USAGE_AGENTS.map(a => config.readKey(providerId, a)) : [];
      if (plan === 'coding' && (!keys[0] || new Set<typeof keys[number]>(keys).size !== 1)) denied();
      return createHmac('sha256', key).update(JSON.stringify([current, credentialRevision, keys])).digest('hex');
    };
    const binding = revision();
    const check = () => {
      scope.assertCurrent();
      if (revision() !== binding) denied();
    };
    req.registerReplyCheck!(() => {
      try { scope.assertDelivery(); return revision() === binding; } catch { return false; }
    });
    if (route === 'credential') {
      const value = await readScopedProviderUsage(input, readers, {
        identity: binding, current: check,
        outbound: (url, init) => {
          check();
          return hostOutbound.outboundFetch(url, { ...init, redirect: 'error',
            signal: init?.signal ? AbortSignal.any([scope.signal, init.signal]) : scope.signal }, check);
        },
      });
      return { kind: 'usage', value };
    }
    const stamp = JSON.stringify([command, input, binding, scope.holdGeneration]);
    const now = Date.now();
    for (const [id, row] of receipts) if (row.expires <= now) receipts.delete(id);
    check();
    if (receipt) {
      if (receipts.get(receipt)?.stamp !== stamp) denied();
      receipts.delete(receipt);
      return { kind: 'accepted' };
    }
    if (receipts.size >= 64) receipts.delete(receipts.keys().next().value!);
    const ticket = randomUUID();
    receipts.set(ticket, { expires: now + 360_000, stamp });
    return { kind: 'native', plan, ticket, binding, generation: scope.holdGeneration };
  };
}
