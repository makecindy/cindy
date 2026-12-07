import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { membershipSchema, type AuthMembership } from '@cindy/auth-client';
import { AVATAR_MAX_BYTES, AVATAR_UPLOAD_MAX_EDGE_PX, updateProfile } from '../../../desktop/src/main/profileEdit.js';
import { uploadPublicAsset } from '../../../desktop/src/main/ossPublicUpload.js';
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

export interface HostProfilePorts extends HostTaskWriteAdmissionDeps {
  account(): Account | null;
  fetch(url: string, init: RequestInit, beforeDispatch: () => void): Promise<Response>;
  applyMembership(membership: AuthMembership): void;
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
  const tails = new Map<string, Promise<unknown>>();
  const pendingReadback = new Set<string>();

  async function serialize<T>(id: string, run: () => Promise<T>): Promise<T> {
    const result = (tails.get(id) ?? Promise.resolve()).catch(() => undefined).then(run);
    tails.set(id, result);
    try {
      return await result;
    } finally {
      if (tails.get(id) === result) tails.delete(id);
    }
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
    if (!pendingReadback.has(account.id)) return current();
    registerReplyCheck?.(() => { current(); return true; });
    return serialize(account.id, async () => {
      const latest = current();
      signal.throwIfAborted();
      if (!pendingReadback.has(account.id)) return latest;
      const check = () => { signal.throwIfAborted(); current(); };
      let membership: AuthMembership | undefined;
      try {
        const response = await ports.fetch(latest.authBaseUrl + '/api/me', {
          method: 'GET',
          headers: { Authorization: 'Bearer ' + latest.token },
          signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
          cache: 'no-store',
        }, check);
        if (response.ok) {
          const body = await (await limitHostApiResponse(response, 256 * 1024)).json();
          const parsed = membershipSchema.safeParse(body?.membership);
          if (parsed.success && parsed.data.id === latest.id) membership = parsed.data;
        }
      } catch {
        check();
      }
      check();
      if (!membership) throwIpcError('RESULT_UNKNOWN', 'The current profile could not be verified');
      ports.applyMembership(membership);
      pendingReadback.delete(account.id);
      return current();
    });
  }

  async function update(input: unknown, { owner, signal }: HostIpcHandlerContext) {
    const { account: ingress, current: currentAccount } = accountFor(owner);
    const assertWritable = captureHostTaskWriteAdmission(ports, { owner, signal });
    return serialize(ingress.id, async () => {
      const account = currentAccount();
      assertWritable();
      if (pendingReadback.has(account.id)) {
        throwIpcError('RESULT_UNKNOWN', 'Read the current profile before saving again');
      }
      let accepted = false;
      const beforeDispatch = () => {
        currentAccount();
        if (!accepted) assertWritable();
      };
      beforeDispatch();
      return updateProfile({
        getCurrentUserId: () => account.id,
        getAccountScopeKey: () => { currentAccount(); return account.id; },
        getServerProfile: () => account,
        decodeAvatarImage: decodeAvatar,
        async uploadAvatar({ buffer, mimeType }) {
          if (!account.ossBaseUrl) return { ok: false, stage: 'presign', status: 0 };
          let denied: unknown;
          const result = await uploadPublicAsset({
            getBaseUrl: () => account.ossBaseUrl!,
            getToken: () => currentAccount().token,
            fetchImpl: (url, init) => ports.fetch(url, init ?? {}, () => {
              try { beforeDispatch(); }
              catch (error) { denied = error; throw error; }
              if (init?.method === 'PUT') accepted = true;
            }),
          }, { scene: 'avatar', contentType: mimeType, body: buffer });
          if (denied) throw denied;
          currentAccount();
          if (!result.ok && result.status === 401 && result.code === 'ACCOUNT_UNAVAILABLE') {
            ports.invalidateAccount();
          }
          return result;
        },
        async patchProfile(patch) {
          const { token } = currentAccount();
          let dispatched = false;
          try {
            const response = await ports.fetch(account.authBaseUrl + '/api/me/profile', {
              method: 'PATCH',
              headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
              body: JSON.stringify(patch),
              signal: AbortSignal.timeout(15_000),
            }, () => {
              beforeDispatch();
              accepted = true;
              dispatched = true;
            });
            const limited = await limitHostApiResponse(response, 256 * 1024);
            const body = await limited.json().catch(() => null);
            currentAccount();
            if (response.status >= 500) throwIpcError('RESULT_UNKNOWN', 'The profile save reply could not be verified');
            if (!response.ok) {
              const code = body?.error?.code;
              if (response.status === 401 && code === 'ACCOUNT_UNAVAILABLE') ports.invalidateAccount();
              return { ok: false, status: response.status,
                ...(typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? { code } : {}) };
            }
            const parsed = membershipSchema.safeParse(body?.membership);
            if (!parsed.success || parsed.data.id !== account.id) {
              throwIpcError('RESULT_UNKNOWN', 'Profile changed without a verifiable receipt');
            }
            ports.applyMembership(parsed.data);
            return { ok: true };
          } catch (error) {
            if (dispatched) pendingReadback.add(account.id);
            currentAccount();
            if (isIpcError(error)) throw error;
            if (dispatched) throwIpcError('RESULT_UNKNOWN', 'The profile save reply did not arrive');
            return { ok: false, status: 0 };
          }
        },
      }, decodeProfileInput(input as WireInput));
    });
  }

  return {
    readAccount,
    bindings: { 'profile:update': ([input], ctx) => update(input, ctx) } satisfies Record<string, HostIpcBinding>,
    captureReplyScope() {
      const epoch = ports.account()?.authEpoch;
      return () => epoch === ports.account()?.authEpoch;
    },
  };
}
