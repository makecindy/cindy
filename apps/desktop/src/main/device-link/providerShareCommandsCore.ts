import { PROVIDER_SHARE_NEUTRAL_DEVICE_NAME, isProviderAccessDeniedError, providerShareFavoriteSource,
  scrubSharedProviderCatalog, type InvokeResultPayload, type ProviderShareFavoriteSource,
  type ProviderShareReceived, type ProviderShareReceivedCatalog } from '@cindy/device-link';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { normalizeProviderShareMemberNote, PROVIDER_SHARE_MEMBER_NOTE_MAX_LENGTH } from '../../shared/providerShareMemberNote.js';
import { throwIpcError } from '../utils/ipcValidate.js';

function receivedFavoriteSource(share: ProviderShareReceived): ProviderShareFavoriteSource | undefined {
  const favoriteSource: ProviderShareFavoriteSource = {
    shareId: share.shareId,
    memberId: share.memberId,
    providerId: share.providerId,
    owner: { region: share.owner.region },
  };
  try {
    providerShareFavoriteSource(favoriteSource);
    return favoriteSource;
  } catch {
    return undefined;
  }
}

const CATALOG_READ_TIMEOUT_MS = 10_000;

const DENIED_PROVIDER_CATALOG = { providers: [], providerContinuity: { stale: true, remainingMs: 0 } };

function isProviderCatalogDenial(error: unknown): boolean {
  const row = error && typeof error === 'object'
    ? error as { code?: unknown; message?: unknown } : {};
  const code = typeof row.code === 'string' && row.code !== 'IPC_ERROR' ? row.code
    : typeof row.message === 'string' && row.message.startsWith('[PROVIDER_SHARE_CROSS_REGION_DISABLED]')
      ? 'PROVIDER_SHARE_CROSS_REGION_DISABLED'
      : undefined;
  if (code === 'PROVIDER_SHARE_CROSS_REGION_DISABLED') return false;
  return isProviderAccessDeniedError(error);
}

export type CatalogInvoke = (peer: string, channel: string, args: unknown[], options?: { preSend?: () => void }) => Promise<InvokeResultPayload>;

export async function receivedProviderCatalogs(args: unknown[], ports: {
  running: boolean; ready: boolean; shares: readonly ProviderShareReceived[]; invoke: CatalogInvoke | null;
  registerReplyCheck?(check: () => void): void;
  assertOwner(): void; epoch(id: string): number; find(id: string): ProviderShareReceived | undefined | null;
}): Promise<{ ready: boolean; shares: ProviderShareReceivedCatalog[] }> {
  if (!ports.running) return { ready: false, shares: [] };
  const invoke = ports.invoke;
  const listArgs = Array.isArray(args) ? args.slice(0, 1) : [];
  const includeCatalog = !(
    listArgs[0] && typeof listArgs[0] === 'object' && !Array.isArray(listArgs[0])
    && (listArgs[0] as { includeCatalog?: unknown }).includeCatalog === false
  );
  ports.assertOwner();
  const shares = ports.shares;
  const checks = shares.map(share => {
    const epoch = ports.epoch(share.shareId);
    const { memberId, hostDeviceId, providerId, status, owner: { region } } = share;
    return () => {
      ports.assertOwner();
      const current = ports.find(share.shareId);
      if (!current || ports.epoch(share.shareId) !== epoch || current.memberId !== memberId
        || current.hostDeviceId !== hostDeviceId || current.providerId !== providerId || current.status !== status || current.owner.region !== region)
        throwIpcError('PERMISSION_DENIED', 'Provider share changed');
    };
  });
  const rows = await Promise.all(shares.map(async (share, index): Promise<ProviderShareReceivedCatalog> => {
      const preSend = checks[index]!;
      preSend();
      const agentDeviceId = `share:${share.shareId}`;
      const favoriteSource = receivedFavoriteSource(share);
      let catalog: unknown = null;
      if (includeCatalog && invoke && share.status === 'active' && !pluginEngineKeyFromProviderId(share.providerId)) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let active = true;
        try {
          const result = await Promise.race([
            invoke(agentDeviceId, 'maker:provider:list', listArgs, { preSend() {
              if (!active) throwIpcError('PERMISSION_DENIED', 'Provider share query retired');
              preSend();
            } }),
            new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), CATALOG_READ_TIMEOUT_MS); }),
          ]);
          if (result?.ok) catalog = scrubSharedProviderCatalog(result.result);
          else if (result && isProviderCatalogDenial(result.error)) catalog = DENIED_PROVIDER_CATALOG;
        } catch (error) {
          catalog = isProviderCatalogDenial(error) ? DENIED_PROVIDER_CATALOG : null;
        } finally {
          active = false;
          if (timer) clearTimeout(timer);
        }
      }
      return {
        agentDeviceId,
        shareId: share.shareId,
        providerId: share.providerId,
        providerLabel: share.providerLabel,
        deviceName: PROVIDER_SHARE_NEUTRAL_DEVICE_NAME,
        owner: { displayName: share.owner.displayName, avatarUrl: share.owner.avatarUrl },
        status: share.status,
        hostOnline: share.hostOnline,
        ...(favoriteSource ? { favoriteSource } : {}),
        catalog,
      };
    }));
  ports.assertOwner();
  const checkShares = () => { ports.assertOwner(); for (const check of checks) check(); };
  checkShares();
  ports.registerReplyCheck?.(checkShares);
  return { ready: ports.ready, shares: rows };
}

export async function setReceivedShareNote(id: string, raw: unknown, guard: () => void,
  write: (id: string, note: string, guard: () => void) => Promise<unknown>, notify: () => void) {
  guard();
  if (typeof raw !== 'string' || raw.length > PROVIDER_SHARE_MEMBER_NOTE_MAX_LENGTH)
    throwIpcError('INVALID_PARAMS', 'Invalid note');
  await write(id, normalizeProviderShareMemberNote(raw), guard);
  guard();
  notify();
}


export async function admitProviderShareCommand(action: string, membershipFresh: boolean, assertCurrent: () => void,
  requireRunning: () => void, captureOwner: () => () => void, refresh: () => Promise<unknown>, requireComplete: () => void) {
  assertCurrent();
  if (action !== 'approve' && action !== 'reject' && action !== 'set-member') return;
  requireRunning();
  if (!membershipFresh) {
    const assertOwner = captureOwner();
    await refresh();
    assertOwner();
    assertCurrent();
  }
  requireComplete();
}
