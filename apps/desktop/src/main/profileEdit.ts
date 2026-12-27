import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { AuthState } from './authManager';
import { throwIpcError } from './utils/ipcValidate';

export const AVATAR_MAX_BYTES = 5 * 1024 * 1024;
export const AVATAR_SOURCE_MAX_BYTES = 20 * 1024 * 1024;
export const NAME_MAX_LENGTH = 40;

const AVATAR_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const COMPANION_AVATAR_MIME_BY_EXT: Record<string, string> = {
  ...AVATAR_MIME_BY_EXT,
  '.gif': 'image/gif',
};

export const AVATAR_FILE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp'];
export const COMPANION_AVATAR_FILE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif'];

const AVATAR_UPLOAD_SIGNATURES: Record<string, readonly number[]> = {
  'image/png': [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  'image/jpeg': [0xff, 0xd8, 0xff],
};

export const AVATAR_UPLOAD_MAX_EDGE_PX = 512;

export interface ProfileEditDeps {
  getCurrentUserId(): string | null;
  getAccountScopeKey(): string;
  getServerProfile(): { name: string; avatar: string | null } | null;
  showAvatarOpenDialog(): Promise<string | null>;
  readFile(filePath: string): Promise<Buffer>;
  toSdrAvatar(image: { buffer: Buffer; mimeType: string }): Promise<{ buffer: Buffer; mimeType: string }>;
  decodeAvatarImage(params: { buffer: Uint8Array; mimeType: string }): {
    width: number;
    height: number;
  } | null;
  uploadAvatar(params: { buffer: Uint8Array; mimeType: string }): Promise<
    | { ok: true; publicUrl: string }
    | { ok: false; stage: 'presign' | 'put'; status: number; code?: string }
  >;
  patchProfile(patch: { displayName?: string; avatarUrl?: string | null }): Promise<
    { ok: true } | { ok: false; status: number; code?: string }
  >;
  logWarn(message: string, err?: unknown): void;
}

export interface ProfileEditState {
  name: string;
  avatarUrl: string | null;
}

export interface ChooseAvatarResult {
  canceled: boolean;
  previewDataUrl?: string;
}

export type AvatarAction =
  | { type: 'keep' }
  | { type: 'set'; data: Uint8Array; mimeType: string }
  | { type: 'reset' };

export interface UpdateProfileParams {
  name: string | null;
  avatar: AvatarAction;
}

function avatarMimeForPath(
  filePath: string,
  mimeByExt: Record<string, string> = AVATAR_MIME_BY_EXT,
): string | null {
  const dot = filePath.lastIndexOf('.');
  if (dot < 0) return null;
  return mimeByExt[filePath.slice(dot).toLowerCase()] ?? null;
}

function requireUserId(deps: Pick<ProfileEditDeps, 'getCurrentUserId'>): string {
  const userId = deps.getCurrentUserId();
  if (!userId) throwIpcError('PRECONDITION_FAILED', 'not logged in');
  return userId;
}

function requireSameAccount(deps: Pick<ProfileEditDeps, 'getAccountScopeKey'>, accountScope: string): void {
  if (deps.getAccountScopeKey() !== accountScope) {
    throwIpcError('PRECONDITION_FAILED', 'account changed while saving profile');
  }
}

function parseAvatarAction(value: unknown): AvatarAction | null {
  if (value === null || typeof value !== 'object') return null;
  const action = value as { type?: unknown; data?: unknown; mimeType?: unknown };
  if (action.type === 'keep') return { type: 'keep' };
  if (action.type === 'reset') return { type: 'reset' };
  if (
    action.type === 'set' &&
    action.data instanceof Uint8Array &&
    typeof action.mimeType === 'string'
  ) {
    return { type: 'set', data: action.data, mimeType: action.mimeType };
  }
  return null;
}

function avatarBytesMatchMime(data: Uint8Array, mimeType: string): boolean {
  const signature = AVATAR_UPLOAD_SIGNATURES[mimeType];
  if (!signature || data.byteLength < signature.length) return false;
  return signature.every((byte, index) => data[index] === byte);
}

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

export function readAvatarDimensions(
  data: Uint8Array,
  mimeType: string,
): { width: number; height: number } | null {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (mimeType === 'image/png') {
    if (data.byteLength < 24) return null;
    const type = String.fromCharCode(data[12], data[13], data[14], data[15]);
    if (type !== 'IHDR') return null;
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (mimeType === 'image/jpeg') {
    let offset = 2;
    while (offset + 4 <= data.byteLength) {
      if (data[offset] !== 0xff) return null;
      const marker = data[offset + 1];
      if (marker === 0xff) {
        offset += 1;
        continue;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        offset += 2;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) return null;
      const length = view.getUint16(offset + 2);
      if (length < 2) return null;
      if (JPEG_SOF_MARKERS.has(marker)) {
        if (offset + 9 > data.byteLength) return null;
        return { width: view.getUint16(offset + 7), height: view.getUint16(offset + 5) };
      }
      offset += 2 + length;
    }
  }
  return null;
}

export function getProfileEditState(deps: ProfileEditDeps): ProfileEditState {
  requireUserId(deps);
  const profile = deps.getServerProfile();
  if (!profile) throwIpcError('PRECONDITION_FAILED', 'not logged in');
  return { name: profile.name, avatarUrl: profile.avatar };
}

type DelegatedAvatarPicker = {
  requestedOwner: unknown;
  readAuth(): Pick<AuthState, 'isAuthenticated' | 'canEnterApp' | 'ownerBoundaryPending' | 'dataOwnerId' | 'ownerGeneration' | 'user'>;
  isBoundaryPending(): boolean;
  assertTrustedSender(): void;
};

export async function chooseAvatarFile(
  deps: Pick<ProfileEditDeps, 'getCurrentUserId' | 'showAvatarOpenDialog' | 'readFile' | 'toSdrAvatar'>,
  delegated?: DelegatedAvatarPicker,
): Promise<ChooseAvatarResult> {
  if (!delegated) {
    requireUserId(deps);
    return chooseAvatarSource(deps);
  }
  delegated.assertTrustedSender();
  const readOwner = () => {
    const auth = delegated.readAuth();
    if (!auth.isAuthenticated || !auth.canEnterApp || auth.ownerBoundaryPending || delegated.isBoundaryPending()
      || !auth.dataOwnerId || auth.user?.id !== auth.dataOwnerId) return null;
    return { dataOwnerId: auth.dataOwnerId, ownerGeneration: auth.ownerGeneration };
  };
  const owner = readOwner();
  if (!owner) throwIpcError('PRECONDITION_FAILED', 'not logged in');
  if (!matchesHostIpcOwnerStamp(delegated.requestedOwner, owner)) {
    throwIpcError('OWNER_CHANGED', 'Avatar picker account changed');
  }
  return chooseAvatarSource(deps, () => {
    delegated.assertTrustedSender();
    const current = readOwner();
    if (!current || !matchesHostIpcOwnerStamp(owner, current)) {
      throwIpcError('OWNER_CHANGED', 'Avatar picker account changed');
    }
  });
}

export async function chooseAvatarSource(
  deps: Pick<ProfileEditDeps, 'showAvatarOpenDialog' | 'readFile' | 'toSdrAvatar'>,
  assertCurrent?: () => void,
  options?: { allowGif?: boolean },
): Promise<ChooseAvatarResult> {
  const filePath = await deps.showAvatarOpenDialog();
  assertCurrent?.();
  if (!filePath) return { canceled: true };
  const mime = avatarMimeForPath(filePath, options?.allowGif ? COMPANION_AVATAR_MIME_BY_EXT : AVATAR_MIME_BY_EXT);
  if (!mime) {
    throwIpcError('INVALID_PARAMS', `unsupported avatar file type: ${filePath}`);
  }
  let buffer: Buffer;
  try {
    buffer = await deps.readFile(filePath);
  } catch {
    throwIpcError('INVALID_PARAMS', 'avatar file is not readable');
  }
  if (buffer.byteLength === 0 || buffer.byteLength > AVATAR_SOURCE_MAX_BYTES) {
    throwIpcError('INVALID_PARAMS', `avatar file size out of range: ${buffer.byteLength}`);
  }
  assertCurrent?.();
  const preview = await deps.toSdrAvatar({ buffer, mimeType: mime });
  assertCurrent?.();
  if (preview.buffer.byteLength > AVATAR_SOURCE_MAX_BYTES) {
    throwIpcError('INVALID_PARAMS', `avatar file size out of range: ${preview.buffer.byteLength}`);
  }
  return {
    canceled: false,
    previewDataUrl: `data:${preview.mimeType};base64,${preview.buffer.toString('base64')}`,
  };
}

function inspectAvatarUpload(
  { data, mimeType }: Extract<AvatarAction, { type: 'set' }>,
): { width: number; height: number } {
  if (data.byteLength === 0 || data.byteLength > AVATAR_MAX_BYTES) {
    throwIpcError('INVALID_PARAMS', `avatar data size out of range: ${data.byteLength}`);
  }
  if (!avatarBytesMatchMime(data, mimeType)) {
    throwIpcError('INVALID_PARAMS', `avatar data does not match type: ${mimeType}`);
  }
  const declared = readAvatarDimensions(data, mimeType);
  if (
    !declared ||
    declared.width < 1 ||
    declared.height < 1 ||
    declared.width > AVATAR_UPLOAD_MAX_EDGE_PX ||
    declared.height > AVATAR_UPLOAD_MAX_EDGE_PX
  ) {
    throwIpcError(
      'INVALID_PARAMS',
      `avatar dimensions out of range: ${declared ? `${declared.width}x${declared.height}` : '<unreadable>'}`,
    );
  }
  return declared;
}

function requireAvatarDimensions(
  declared: { width: number; height: number },
  decoded: ReturnType<ProfileEditDeps['decodeAvatarImage']>,
): void {
  if (!decoded || decoded.width !== declared.width || decoded.height !== declared.height) {
    throwIpcError('INVALID_PARAMS', 'avatar data failed to decode');
  }
}

export function validateAvatarUpload(
  avatar: Extract<AvatarAction, { type: 'set' }>,
  decodeAvatarImage: ProfileEditDeps['decodeAvatarImage'],
): void {
  const declared = inspectAvatarUpload(avatar);
  requireAvatarDimensions(declared, decodeAvatarImage({ buffer: avatar.data, mimeType: avatar.mimeType }));
}

export type SaveProfileDeps = Pick<ProfileEditDeps,
  'getCurrentUserId' | 'getAccountScopeKey' | 'getServerProfile' | 'uploadAvatar' | 'patchProfile'> & {
    decodeAvatarImage(input: Parameters<ProfileEditDeps['decodeAvatarImage']>[0]):
      ReturnType<ProfileEditDeps['decodeAvatarImage']> | Promise<ReturnType<ProfileEditDeps['decodeAvatarImage']>>;
  };

export async function updateProfile(
  deps: SaveProfileDeps,
  rawParams: unknown,
  { forcePatch = false }: { forcePatch?: boolean } = {},
): Promise<{ ok: true }> {
  requireUserId(deps);
  const accountScope = deps.getAccountScopeKey();
  const profile = deps.getServerProfile();
  if (!profile) throwIpcError('PRECONDITION_FAILED', 'not logged in');

  if (rawParams === null || typeof rawParams !== 'object') {
    throwIpcError('INVALID_PARAMS', 'profile update payload must be an object');
  }
  const params = rawParams as { name?: unknown; avatar?: unknown };
  if (params.name !== null && typeof params.name !== 'string') {
    throwIpcError('INVALID_PARAMS', 'name must be a string or null');
  }
  const avatarAction = parseAvatarAction(params.avatar);
  if (!avatarAction) {
    throwIpcError('INVALID_PARAMS', 'avatar action is malformed');
  }

  const trimmedName = typeof params.name === 'string' ? params.name.trim() : '';
  if ([...trimmedName].length > NAME_MAX_LENGTH) {
    throwIpcError('INVALID_PARAMS', `name exceeds ${NAME_MAX_LENGTH} characters`);
  }
  const nextDisplayName =
    trimmedName !== '' && (forcePatch || trimmedName !== profile.name) ? trimmedName : undefined;

  let nextAvatarUrl: string | null | undefined;
  if (avatarAction.type === 'set') {
    const { data, mimeType } = avatarAction;
    const declared = inspectAvatarUpload(avatarAction);
    const decoded = deps.decodeAvatarImage({ buffer: data, mimeType });
    requireAvatarDimensions(declared, decoded instanceof Promise ? await decoded : decoded);
    requireSameAccount(deps, accountScope);
    const uploaded = await deps.uploadAvatar({ buffer: data, mimeType });
    if (!uploaded.ok) {
      throwIpcError(
        'PROFILE_AVATAR_UPLOAD_FAILED',
        `avatar upload failed stage=${uploaded.stage} status=${uploaded.status} code=${uploaded.code ?? '<none>'}`,
      );
    }
    nextAvatarUrl = uploaded.publicUrl;
  } else if (avatarAction.type === 'reset') {
    nextAvatarUrl = null;
  }

  if (nextDisplayName === undefined && nextAvatarUrl === undefined) {
    return { ok: true };
  }
  requireSameAccount(deps, accountScope);
  const patched = await deps.patchProfile({
    ...(nextDisplayName !== undefined ? { displayName: nextDisplayName } : {}),
    ...(nextAvatarUrl !== undefined ? { avatarUrl: nextAvatarUrl } : {}),
  });
  if (!patched.ok) {
    throwIpcError(
      'PROFILE_UPDATE_FAILED',
      `profile patch failed status=${patched.status} code=${patched.code ?? '<none>'}`,
    );
  }
  return { ok: true };
}

export interface LegacyOverrideCleanupDeps {
  readOverrideFile(): string | null;
  writeOverrideFile(content: string): void;
  deleteOverrideFile(): void;
  removeRefs(params: { refKind: 'profile-avatar'; refId: string }): Promise<number>;
  logInfo(message: string): void;
  logWarn(message: string, err?: unknown): void;
}

export async function cleanupLegacyProfileOverride(
  deps: LegacyOverrideCleanupDeps,
  userId: string,
): Promise<void> {
  const raw = deps.readOverrideFile();
  if (raw === null) return;
  let store: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      store = parsed as Record<string, unknown>;
    }
  } catch {
  }
  if (store === null || Object.keys(store).length === 0) {
    try {
      deps.deleteOverrideFile();
    } catch (err) {
      deps.logWarn('legacy profile override file delete failed', err);
    }
    return;
  }
  if (!(userId in store)) return;

  try {
    const removed = await deps.removeRefs({ refKind: 'profile-avatar', refId: userId });
    deps.logInfo(
      `legacy profile override retired: removed ${removed} avatar media ref(s) for current user`,
    );
  } catch (err) {
    deps.logWarn('legacy profile avatar ref cleanup failed (will retry next login)', err);
    return;
  }
  delete store[userId];
  try {
    if (Object.keys(store).length === 0) {
      deps.deleteOverrideFile();
    } else {
      deps.writeOverrideFile(JSON.stringify(store, null, 2));
    }
  } catch (err) {
    deps.logWarn('legacy profile override file update failed (harmless, retried next login)', err);
  }
}
