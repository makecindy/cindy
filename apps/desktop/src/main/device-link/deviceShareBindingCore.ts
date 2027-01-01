import path from 'node:path';
import { rmdirSync, unlinkSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { projectIdentityKey } from '../../shared/projectKeys.js';
import { z } from 'zod';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import { deviceSharePrepareSchema, deviceSharePreparedSchema, type DeviceSharePrepare } from '../../shared/deviceShare.js';

const metadata = deviceSharePreparedSchema.extend({
  shareId: deviceSharePrepareSchema.shape.shareId,
  clientId: deviceSharePrepareSchema.shape.clientId,
  permissionMode: deviceSharePrepareSchema.shape.permissionMode,
});
const folder = 'device-share-workspaces';
function fail(): never { throw new Error('DEVICE_SHARE_BINDING_UNAVAILABLE'); }
function location(profile: string, id: string) {
  const root = path.resolve(profile, folder);
  return { root, localDir: path.join(root, id), file: path.join(root, id + '.json') };
}

export async function releaseDeviceShareBinding(profile: string, id: string, invoke: (share: string, request: unknown) => Promise<unknown>, removeAlias?: (key: string) => Promise<void>) {
  if (!deviceSharePrepareSchema.shape.clientId.safeParse(id).success) return;
  const { localDir, file } = location(profile, id);
  if (!existsSync(file)) return;
  const binding = readDeviceShareBinding(profile, id, localDir);
  if (!binding) return;
  const alias = removeAlias?.(projectIdentityKey('local', localDir, null)).catch(() => undefined);
  if (binding.projectRoot) {
    const result = await invoke(binding.shareId, { op: 'release', workspaceId: binding.workspaceId });
    if (!z.object({ released: z.literal(true) }).safeParse(result).success) return;
  }
  await alias;
  const current = readDeviceShareBinding(profile, id, localDir);
  if (JSON.stringify(current) !== JSON.stringify(binding)) return;
  unlinkSync(file);
  for (const dir of [path.join(localDir, '.cindy-device-share'), localDir]) {
    try { rmdirSync(dir); } catch { continue; }
  }
}

export function prepareDeviceShareBinding(profile: string, raw: DeviceSharePrepare, remote: unknown) {
  const input = deviceSharePrepareSchema.parse(raw);
  const prepared = deviceSharePreparedSchema.parse(remote);
  const { shareId, clientId, permissionMode } = input;
  const { localDir, file, root } = location(profile, clientId);
  const value = metadata.parse({ ...prepared, clientId, shareId, permissionMode });
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (path.relative(path.join(realpathSync(profile), folder), realpathSync(root))) fail();
  if (existsSync(file)) {
    if (JSON.stringify(metadata.parse(JSON.parse(readFileSync(file, 'utf8')))) !== JSON.stringify(value)) fail();
  } else {
    if (existsSync(localDir)) fail();
    atomicWriteFileSync(file, JSON.stringify(value), { durable: true });
  }
  mkdirSync(localDir, { recursive: true, mode: 0o700 });
  if (path.relative(path.join(realpathSync(root), clientId), realpathSync(localDir))) fail();
  return { ...prepared, localDir };
}

export function sharedWorkspaceForGhost(profile: string, id: string, cwd: string) {
  try {
    const binding = readDeviceShareBinding(profile, id, cwd);
    if (binding?.projectRoot) {
      return { projectRoot: binding.projectRoot, workingDir: binding.workingDir, platform: binding.platform };
    }
  } catch { return; }
}

function isReservedWorkspace(profile: string, cwd?: string | null) {
  const parts = cwd ? path.resolve(cwd).split(path.sep) : [];
  return parts.some((part, index) => part.toLowerCase() === folder &&
    (deviceSharePrepareSchema.shape.clientId.safeParse(parts[index + 1]).success ||
      !path.relative(path.resolve(profile, folder), parts.slice(0, index + 1).join(path.sep))));
}

export function isDeviceShareStartDirectory(profile: string, cwd: string, sessionId?: string) {
  if (!isReservedWorkspace(profile, cwd)) return false;
  return Boolean(readDeviceShareBinding(profile, sessionId ?? path.basename(path.resolve(cwd)), cwd));
}

export function readDeviceShareBinding(profile: string, id: string, cwd?: string | null) {
  const reserved = isReservedWorkspace(profile, cwd);
  if (!deviceSharePrepareSchema.shape.clientId.safeParse(id).success) return reserved ? fail() : undefined;
  const { localDir, file } = location(profile, id);
  if (!existsSync(file)) return reserved ? fail() : undefined;
  if (!cwd || path.relative(localDir, cwd) || path.relative(path.join(realpathSync(profile), folder, id), realpathSync(cwd))) fail();
  const value = metadata.parse(JSON.parse(readFileSync(file, 'utf8')));
  if (value.clientId !== id) fail();
  return { ...value, localDir };
}
