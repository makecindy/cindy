import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseAuthSessionRecord, serializeAuthSessionRecord } from '@cindy/auth-client';
import { WRITER_ADMISSION_MARKER_FILE } from '@cindy/maker-core/handover-gate';

const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const MAX_ADOPTION_MARKER_BYTES = 16 * 1024;
export function hasAdoptedDesktopProfileMarker(profile) {
  let root;
  try { root = fs.realpathSync(profile); }
  catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
  const file = path.join(root, WRITER_ADMISSION_MARKER_FILE);
  let stat;
  try { stat = fs.lstatSync(file, { bigint: true }); }
  catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
  if (!stat.isFile() || stat.nlink !== 1n || stat.size === 0n || stat.size > BigInt(MAX_ADOPTION_MARKER_BYTES)) {
    throw new Error('Invalid adopted profile marker; cannot determine device identity safely.');
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size === 0n || opened.size > BigInt(MAX_ADOPTION_MARKER_BYTES)) {
      throw new Error('Invalid adopted profile marker; cannot determine device identity safely.');
    }
    const parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.version !== 1 || parsed.profile !== root) {
      throw new Error('Invalid adopted profile marker; cannot determine device identity safely.');
    }
    return true;
  } finally {
    fs.closeSync(fd);
  }
}
export function readSessionDeviceId(raw) {
  if (!parseAuthSessionRecord(raw)) return null;
  const value = JSON.parse(raw).hostDeviceId;
  if (value === undefined) return null;
  if (!validId(value)) throw new Error('Invalid Host session device identity; sign in again.');
  return value;
}
export function serializeHostSession(realm, refreshToken, deviceId) {
  if (!validId(deviceId)) throw new Error('Invalid Host device identity');
  return JSON.stringify({ ...JSON.parse(serializeAuthSessionRecord(realm, refreshToken)), hostDeviceId: deviceId });
}
export function resolveSessionDevice(
  raw,
  physicalDeviceId,
  override = process.env.XDT_DEVICE_ID_OVERRIDE,
  options = {},
) {
  const bound = readSessionDeviceId(raw);
  const explicit = override?.trim();
  if (explicit && !validId(explicit)) throw new Error('Invalid XDT_DEVICE_ID_OVERRIDE');
  if (options?.adopted === true) {
    return explicit || physicalDeviceId();
  }
  if (bound && explicit && bound !== explicit) throw new Error('Host device identity changed; use the original profile or sign in again.');
  return bound ?? (explicit || physicalDeviceId());
}
export function canRegisterHostDevice(
  raw,
  physicalDeviceId,
  override = process.env.XDT_DEVICE_ID_OVERRIDE,
  options = {},
) {
  const bound = readSessionDeviceId(raw);
  const explicit = override?.trim();
  if (explicit && !validId(explicit)) throw new Error('Invalid XDT_DEVICE_ID_OVERRIDE');
  if (options?.adopted === true) {
    const expected = explicit || physicalDeviceId();
    return parseAuthSessionRecord(raw) !== null && (!bound || bound === expected);
  }
  const id = resolveSessionDevice(raw, physicalDeviceId, override);
  const physical = physicalDeviceId();
  return Boolean(bound || explicit) && id !== physical;
}
export function resolveAdoptedOrHostDeviceId(
  profile,
  physicalDeviceId,
  adopted,
  override = process.env.XDT_DEVICE_ID_OVERRIDE,
) {
  const explicit = override?.trim();
  if (explicit) {
    if (!validId(explicit)) throw new Error('Invalid XDT_DEVICE_ID_OVERRIDE');
    return explicit;
  }
  if (adopted === true) {
    const id = physicalDeviceId();
    if (!validId(id)) throw new Error('Invalid Desktop device identity');
    return id;
  }
  return getOrCreateHostDeviceId(profile, override);
}
export function getOrCreateHostDeviceId(profile, override = process.env.XDT_DEVICE_ID_OVERRIDE) {
  const explicit = override?.trim();
  if (explicit) {
    if (!validId(explicit)) throw new Error('Invalid XDT_DEVICE_ID_OVERRIDE');
    return explicit;
  }
  const file = path.join(profile, 'host-device.json');
  const read = () => {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (value.version !== 1 || !validId(value.deviceId)) throw new Error('Invalid Host device identity file');
    return value.deviceId;
  };
  try { return read(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  const deviceId = randomUUID();
  try { fs.writeFileSync(file, JSON.stringify({ version: 1, deviceId }), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code === 'EEXIST') return read(); throw error; }
  return deviceId;
}
