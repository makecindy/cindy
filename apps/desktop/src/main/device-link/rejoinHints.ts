import { isCindyApp } from '@cindy/maker-shared/device-list';
import { isCloudDeviceId, isProviderSharePeer, parseSharedTaskPeer } from '@cindy/device-link';
import type { DeviceLinkDeviceView, DeviceRejoinHints } from '../../shared/deviceLinkIpc.js';

type Row = Pick<DeviceLinkDeviceView, 'deviceId' | 'isSelf' | 'name' | 'online' | 'app' | 'platform'>;

const desktop = new Set(['darwin', 'win32', 'linux']);
const mobile = new Set(['ios', 'android']);
const normalize = (value: string) => value.trim().normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');

export function deviceRejoinHints(source: Row[], rows: Row[]): DeviceRejoinHints | undefined {
  const self = rows.filter(row => row.isSelf === true);
  if (self.length !== 1 || isCloudDeviceId(self[0].deviceId) || !desktop.has(self[0].platform ?? '') || !isCindyApp(self[0].app)) return;
  const ids = new Set<string>();
  const labels = new Map<string, number>();
  const hidden = new Set<string>();
  for (const row of rows) {
    const id = row.deviceId;
    if (typeof id !== 'string' || !id.trim() || ids.has(id) || isProviderSharePeer(id) || parseSharedTaskPeer(id)) return;
    ids.add(id);
    hidden.add(normalize(id));
    hidden.add(normalize(id.slice(0, 8)));
    const label = normalize(row.name);
    labels.set(label, (labels.get(label) ?? 0) + 1);
  }

  const hints: DeviceRejoinHints = { phones: [], computers: [], uncertain: false };
  for (const [index, row] of rows.entries()) {
    const raw = source[index];
    if (raw?.deviceId !== row.deviceId) return;
    const name = row.name.trim();
    const label = normalize(name);
    const readable = raw.name.trim() === name
      && name.length > 0 && name.length <= 64 && !hidden.has(label)
      && !/^(unknown|no|[a-f\d]{8}|[a-f\d-]{32,36})$/iu.test(label)
      && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}{}「」“”«»]/u.test(name)
      && labels.get(label) === 1;
    if (row.isSelf) {
      if (readable) hints.target = name;
      continue;
    }
    if (isCloudDeviceId(row.deviceId) || !isCindyApp(row.app) || (raw.online === false && row.online === false)) continue;
    const platform = row.platform ?? '';
    if (!readable || row.isSelf !== false || raw.online !== true || row.online !== true
      || (!desktop.has(platform) && !mobile.has(platform))) {
      hints.uncertain = true;
      continue;
    }
    (mobile.has(platform) ? hints.phones : hints.computers).push(name);
  }
  return hints;
}
