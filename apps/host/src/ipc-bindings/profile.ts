import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { membershipSchema, type AuthMembership } from '@cindy/auth-client';
import { AVATAR_MAX_BYTES, AVATAR_UPLOAD_MAX_EDGE_PX, updateProfile } from '../../../desktop/src/main/profileEdit.js';
import { uploadPublicAsset } from '../../../desktop/src/main/ossPublicUpload.js';
import { mapMembershipToAuthUser } from '../../../desktop/src/shared/authUser.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { getSharp } from '../../../desktop/src/main/utils/lazySharp.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import { limitHostApiResponse } from '../server-api.js';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields } from './index.js';

type Account = {
  authEpoch: number;
  id: string;
  name: string;
  avatar: string | null;
  token: string;
  authBaseUrl: string;
  ossBaseUrl?: string;
};

type Profile = Pick<Account, 'name' | 'avatar'>;
type SaveWindow = { opened: number; baseline: Profile; closed?: number; receipt?: Profile; latest?: Profile };

const profileOf = ({ name, avatar }: Profile): Profile => ({ name, avatar });

export function settleSavedProfile(
  { baseline, receipt }: { baseline: Profile; receipt: Profile }, latest?: Profile,
): { profile: Profile; confirmed: boolean } {
  if (!latest) return { profile: receipt, confirmed: true };
  const keepsReceipt = (key: keyof Profile) => latest[key] === baseline[key] && receipt[key] !== baseline[key];
  return {
    profile: {
      name: keepsReceipt('name') ? receipt.name : latest.name,
      avatar: keepsReceipt('avatar') ? receipt.avatar : latest.avatar,
    },
    confirmed: !keepsReceipt('name') && !keepsReceipt('avatar'),
  };
}

export interface HostProfilePorts extends HostTaskWriteAdmissionDeps {
  account(): Account | null;
  fetch(url: string, init: RequestInit, beforeDispatch: () => void): Promise<Response>;
  applyProfile(profile: Pick<Account, 'id' | 'name' | 'avatar'>): void;
  invalidateAccount(): void;
}

export const PROFILE_RESULT_FIELDS = {
  'profile:update': { result: { ok: 'required' } },
} as const satisfies HostIpcResultFields;

type WireInput = {
  name: string | null;
  avatar: { type: 'keep' | 'reset' } | { type: 'set'; data: string; mimeType: string };
};

function decodeProfileInput(input: WireInput) {
  const { avatar } = input;
  if (avatar.type !== 'set') return input;
  const data = Buffer.from(avatar.data, 'base64');
  if (data.byteLength > AVATAR_MAX_BYTES || data.toString('base64') !== avatar.data) {
    throwIpcError('INVALID_PARAMS', 'Invalid avatar byte encoding');
  }
  return { ...input, avatar: { ...avatar, data } };
}

async function decodeAvatar({ buffer }: { buffer: Uint8Array }) {
  try {
    const { info } = await getSharp()(buffer, {
      limitInputPixels: AVATAR_UPLOAD_MAX_EDGE_PX ** 2, failOn: 'warning',
    }).raw().toBuffer({ resolveWithObject: true });
    return { width: info.width, height: info.height };
  } catch {
    return null;
  }
}

export function createHostProfile(ports: HostProfilePorts) {
  async function fetchProfile(
    url: string, init: RequestInit, signal: AbortSignal, beforeDispatch: () => void,
  ): Promise<Response> {
    const transport = new AbortController();
    const deadline = AbortSignal.timeout(init.method === 'PUT' ? 60_000 : 15_000);
    const signals = init.signal ? [signal, init.signal, deadline, transport.signal] : [signal, deadline, transport.signal];
    const requestSignal = AbortSignal.any(signals);
    try {
      const response = await ports.fetch(url, { ...init, signal: requestSignal }, () => {
        requestSignal.throwIfAborted();
        beforeDispatch();
      });
      return await limitHostApiResponse(response, 256 * 1024);
    } catch (error) {
      transport.abort();
      throw error;
    }
  }

  const tails = new Map<string, Promise<void>>();
  const pendingReadback = new Map<string, number>();
  const saveWindows = new Map<string, SaveWindow[]>();
  const unconfirmed = new Set<string>();
  let dispatched = 0;
  let adopted = { id: '', sequence: 0 };
  let adoptedAuth = 0;

  const dispatchProjection = () => ++dispatched;

  function markUnknown(id: string, completedThrough = dispatched): void {
    if (adopted.id !== id || adopted.sequence <= completedThrough) pendingReadback.set(id, completedThrough);
  }

  const needsReadback = (id: string) => pendingReadback.has(id) || unconfirmed.has(id);

  function windowAt(id: string, sequence: number) {
    return saveWindows.get(id)?.find(({ opened, closed }) => sequence > opened && (closed === undefined || sequence <= closed));
  }

  function forgetSettledWindows(id: string): void {
    const open = saveWindows.get(id)?.filter(({ closed }) => closed === undefined || closed > adopted.sequence);
    if (open?.length) saveWindows.set(id, open);
    else saveWindows.delete(id);
  }

  function settle(id: string, window: SaveWindow, receipt: Profile): Profile {
    const { profile, confirmed } = settleSavedProfile({ baseline: window.baseline, receipt }, window.latest);
    if (confirmed) unconfirmed.delete(id);
    else unconfirmed.add(id);
    return profile;
  }

  function adoptProjection(
    observed: Profile & { id: string }, sequence: number, publish: (profile: Profile | null) => void,
    source: 'profile' | 'auth' | 'session' = 'profile',
  ): boolean {
    const { id } = observed;
    let profile: Profile | null = null;
    if (sequence > adopted.sequence) {
      adopted = { id, sequence };
      profile = profileOf(observed);
      const window = windowAt(id, sequence);
      if (window) window.latest = profile;
      if (window?.receipt) profile = settle(id, window, window.receipt);
      else if (source !== 'session') unconfirmed.delete(id);
      forgetSettledWindows(id);
    }
    const authIsCurrent = source !== 'profile' && sequence > adoptedAuth;
    if (!profile && !authIsCurrent) return false;
    if (authIsCurrent) adoptedAuth = sequence;
    publish(profile);
    if (profile && source !== 'session' && sequence > (pendingReadback.get(id) ?? sequence)) {
      pendingReadback.delete(id);
    }
    return true;
  }

  function openSaveWindow(id: string, baseline: Profile): SaveWindow {
    const window = { opened: dispatchProjection(), baseline };
    saveWindows.set(id, [...(saveWindows.get(id) ?? []), window]);
    return window;
  }

  function dropSaveWindow(id: string, window: SaveWindow): void {
    const rest = saveWindows.get(id)?.filter(entry => entry !== window);
    if (rest?.length) saveWindows.set(id, rest);
    else saveWindows.delete(id);
  }

  function adoptReceipt(id: string, window: SaveWindow, receipt: Profile): void {
    Object.assign(window, { receipt, closed: dispatched });
    if (adopted.id !== id || adopted.sequence < window.opened) {
      adopted = { id, sequence: window.opened };
      window.latest = undefined;
    }
    const profile = settle(id, window, receipt);
    forgetSettledWindows(id);
    ports.applyProfile({ id, ...profile });
    if (window.opened > (pendingReadback.get(id) ?? window.opened)) pendingReadback.delete(id);
  }

  function serialize<T>(id: string, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const result = Promise.withResolvers<T>();
    let queued: (() => Promise<T>) | undefined = run;
    const onAbort = () => {
      queued = undefined;
      result.reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const tail = (tails.get(id) ?? Promise.resolve()).then(async () => {
      signal.removeEventListener('abort', onAbort);
      const start = queued;
      queued = undefined;
      if (!start) return;
      try {
        result.resolve(await start());
      } catch (error) {
        result.reject(error);
      }
    });
    tails.set(id, tail);
    void tail.then(() => { if (tails.get(id) === tail) tails.delete(id); });
    return result.promise;
  }

  function accountFor(owner: HostIpcOwnerStamp) {
    const account = ports.account();
    if (!account || account.id !== owner.dataOwnerId) {
      throwIpcError('PERMISSION_DENIED', 'Profile requires a Cindy account');
    }
    const current = () => {
      if (ports.isOwnerBoundaryPending() || !matchesHostIpcOwnerStamp(owner, ports.readOwnerStamp())) {
        throwIpcError('OWNER_CHANGED', 'Active profile account changed');
      }
      const latest = ports.account();
      if (!latest || latest.id !== account.id || latest.authEpoch !== account.authEpoch) {
        throwIpcError('OWNER_CHANGED', 'Profile authorization changed');
      }
      return latest;
    };
    return { account, current };
  }

  async function readAccount({ owner, signal, registerReplyCheck }: HostIpcHandlerContext) {
    const { account, current } = accountFor(owner);
    if (!needsReadback(account.id)) return current();
    registerReplyCheck?.(() => { current(); return true; });
    return serialize(account.id, signal, async () => {
      const latest = current();
      signal.throwIfAborted();
      if (!needsReadback(account.id)) return latest;
      let sequence = 0;
      let membership: AuthMembership | undefined;
      try {
        const response = await fetchProfile(latest.authBaseUrl + '/api/me', {
          method: 'GET',
          headers: { Authorization: 'Bearer ' + latest.token },
          cache: 'no-store',
        }, signal, () => {
          signal.throwIfAborted();
          current();
          sequence = dispatchProjection();
        });
        if (response.ok) {
          const body = await response.json();
          const parsed = membershipSchema.safeParse(body?.membership);
          if (parsed.success && parsed.data.id === latest.id) membership = parsed.data;
        }
      } catch {
      }
      signal.throwIfAborted();
      current();
      if (membership) {
        adoptProjection(mapMembershipToAuthUser(membership), sequence, profile => {
          if (profile) ports.applyProfile({ id: account.id, ...profile });
        });
      }
      return current();
    });
  }

  async function update(input: unknown, { owner, signal }: HostIpcHandlerContext) {
    const { account: ingress, current: currentAccount } = accountFor(owner);
    const assertWritable = captureHostTaskWriteAdmission(ports, { owner, signal });
    return serialize(ingress.id, signal, async () => {
      const account = currentAccount();
      assertWritable();
      let accepted = false;
      const beforeDispatch = () => {
        currentAccount();
        signal.throwIfAborted();
        if (!accepted) assertWritable();
      };
      return updateProfile({
        getCurrentUserId: () => account.id,
        getAccountScopeKey: () => { currentAccount(); return account.id; },
        getServerProfile: () => account,
        decodeAvatarImage: decodeAvatar,
        async uploadAvatar({ buffer, mimeType }) {
          if (!account.ossBaseUrl) return { ok: false, stage: 'presign', status: 0 };
          let denied: unknown;
          let putDispatched = false;
          const result = await uploadPublicAsset({
            getBaseUrl: () => account.ossBaseUrl!,
            getToken: () => currentAccount().token,
            fetchImpl: (url, init) => fetchProfile(url, init ?? {}, signal, () => {
              try { beforeDispatch(); }
              catch (error) { denied = error; throw error; }
              if (init?.method === 'PUT') {
                accepted = true;
                putDispatched = true;
              }
            }),
          }, { scene: 'avatar', contentType: mimeType, body: buffer });
          if (putDispatched && !result.ok && (result.status === 0 || result.status >= 500)) {
            markUnknown(account.id);
            currentAccount();
            throwIpcError('RESULT_UNKNOWN', 'The avatar upload reply could not be verified');
          }
          if (denied) throw denied;
          currentAccount();
          signal.throwIfAborted();
          if (!result.ok && result.status === 401 && result.code === 'ACCOUNT_UNAVAILABLE') {
            ports.invalidateAccount();
          }
          return result;
        },
        async patchProfile(patch) {
          const { token } = currentAccount();
          let window: SaveWindow | undefined;
          let completedThrough = 0;
          try {
            const response = await fetchProfile(account.authBaseUrl + '/api/me/profile', {
              method: 'PATCH',
              headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
              body: JSON.stringify(patch),
            }, signal, () => {
              beforeDispatch();
              accepted = true;
              window = openSaveWindow(account.id, profileOf(currentAccount()));
            }).finally(() => { completedThrough = dispatched; });
            const body = await response.json().catch(() => null);
            currentAccount();
            if (response.status >= 500) throwIpcError('RESULT_UNKNOWN', 'The profile save reply could not be verified');
            if (!response.ok) {
              dropSaveWindow(account.id, window!);
              const code = body?.error?.code;
              if (response.status === 401 && code === 'ACCOUNT_UNAVAILABLE') ports.invalidateAccount();
              return { ok: false, status: response.status,
                ...(typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? { code } : {}) };
            }
            const parsed = membershipSchema.safeParse(body?.membership);
            if (!parsed.success || parsed.data.id !== account.id) {
              throwIpcError('RESULT_UNKNOWN', 'Profile changed without a verifiable receipt');
            }
            adoptReceipt(account.id, window!, profileOf(mapMembershipToAuthUser(parsed.data)));
            return { ok: true };
          } catch (error) {
            if (window) {
              dropSaveWindow(account.id, window);
              markUnknown(account.id, completedThrough);
            }
            currentAccount();
            if (isIpcError(error)) throw error;
            if (window) throwIpcError('RESULT_UNKNOWN', 'The profile save reply did not arrive');
            return { ok: false, status: 0 };
          }
        },
      }, decodeProfileInput(input as WireInput), { forcePatch: true });
    });
  }

  return {
    readAccount,
    dispatchProjection,
    adoptProjection,
    bindings: { 'profile:update': ([input], ctx) => update(input, ctx) } satisfies Record<string, HostIpcBinding>,
    captureReplyScope() {
      const epoch = ports.account()?.authEpoch;
      return () => epoch === ports.account()?.authEpoch;
    },
  };
}
