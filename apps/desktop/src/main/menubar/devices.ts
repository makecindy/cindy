import { isProviderSharePeer, isSharedTaskPeer } from '@cindy/device-link';
import { deviceDisplayName, isMobilePlatform } from '@cindy/maker-shared/device-list';
import type { DeviceLinkDeviceView } from '../../shared/deviceLinkIpc.js';
import type { MenubarDevice } from '../../shared/menubarQuota.js';
import type { MenubarTranslate } from './snapshot.js';

/** A computer connected to this one and controlling it (`getActiveControllers`). */
export interface MenubarDeviceController {
  deviceId: string;
  name: string;
}

export interface MenubarDeviceInput {
  /**
   * The account's device directory as the quota overview last read it, or null when it has not been
   * read (signed out, no device link, or the read failed). Never read just for this list.
   */
  directory: readonly DeviceLinkDeviceView[] | null;
  controllers: readonly MenubarDeviceController[];
  /** This computer's own name, for when the directory has not listed it. */
  selfName: string;
  privacy: boolean;
  t: MenubarTranslate;
}

const SYSTEMS: Record<string, string> = {
  darwin: 'macOS', macos: 'macOS', win32: 'Windows', windows: 'Windows', linux: 'Linux', android: 'Android',
};

/**
 * The devices the panel header counts and its devices page lists. Shares and shared-task guests are
 * other people's devices, not the account's, unless one is controlling this computer. A controller the
 * directory has not listed yet still gets its row: the orange state has to name who is in control.
 */
export function buildMenubarDevices(input: MenubarDeviceInput): MenubarDevice[] {
  const controlling = new Map(input.controllers.map((controller) => [controller.deviceId, controller.name]));
  const listed = (input.directory ?? []).filter((device) =>
    device.isSelf || controlling.has(device.deviceId)
    || (!isProviderSharePeer(device.deviceId) && !isSharedTaskPeer(device.deviceId)));
  if (!listed.length && !controlling.size) return [];
  const rows = listed.map((device): MenubarDevice => {
    const kind = kindOf(device.platform, device.deviceInfo?.modelLabel);
    return {
      id: device.deviceId,
      name: controlling.get(device.deviceId) ?? device.name,
      kind,
      system: kind === 'tablet' ? 'iPadOS' : device.platform === 'ios' ? 'iOS' : SYSTEMS[device.platform ?? ''] ?? '',
      // A controller is reachable by definition, whatever an older directory snapshot says.
      online: device.isSelf || device.online || controlling.has(device.deviceId),
      busy: device.busy,
      isSelf: device.isSelf,
      controlling: controlling.has(device.deviceId),
      lastSeenAtMs: parseTime(device.lastSeenAt),
    };
  });
  for (const [deviceId, name] of controlling) {
    if (rows.some((row) => row.id === deviceId)) continue;
    rows.push({ id: deviceId, name, kind: 'computer', system: '', online: true, busy: false, isSelf: false, controlling: true, lastSeenAtMs: null });
  }
  if (!rows.some((row) => row.isSelf)) {
    rows.push({ id: 'self', name: input.selfName, kind: 'computer', system: '', online: true, busy: false, isSelf: true, controlling: false, lastSeenAtMs: null });
  }
  const ordered = rows.sort(compareRows);
  const generic = (row: MenubarDevice) => row.isSelf
    ? input.t('ui.deviceThisComputer')
    : input.t(row.kind === 'phone' ? 'ui.devicePhone' : row.kind === 'tablet' ? 'ui.deviceTablet' : 'ui.deviceComputer');
  // Same names get a stable "(1)", "(2)" so two "MacBook Pro" rows can be told apart.
  const named = ordered.map((row) => ({ deviceId: row.id, name: input.privacy ? generic(row) : row.name }));
  return ordered.map((row, index) => ({
    ...row,
    name: deviceDisplayName(row.id, named[index]!.name, row.id.slice(0, 8), named),
  }));
}

/** This computer, then whoever controls it, then online devices by name, then offline ones most recently seen first. */
function compareRows(a: MenubarDevice, b: MenubarDevice): number {
  return Number(b.isSelf) - Number(a.isSelf)
    || Number(b.controlling) - Number(a.controlling)
    || Number(b.online) - Number(a.online)
    || (a.online ? 0 : (b.lastSeenAtMs ?? 0) - (a.lastSeenAtMs ?? 0))
    || a.name.localeCompare(b.name)
    || a.id.localeCompare(b.id);
}

function kindOf(platform: string | null, model: string | undefined): MenubarDevice['kind'] {
  if (isMobilePlatform(platform)) return /ipad|tablet|\btab\b/i.test(model ?? '') ? 'tablet' : 'phone';
  return /book|laptop|notebook|thinkpad|surface laptop/i.test(model ?? '') ? 'laptop' : 'computer';
}

function parseTime(value: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}
