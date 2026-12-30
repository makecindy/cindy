import { selectFirstValidImageQrCode } from './protocol.generated';
import { managementText } from './homeManagement';

const scans = new Map();

export function cachedImageQr(source, owner) {
  return source.length <= 65536 ? scans.get(JSON.stringify([owner, source])) : undefined;
}

export function resolveImageQr(source, owner, values) {
  const resolved = selectFirstValidImageQrCode(values, 'mobile');
  const result = resolved ? { ...resolved, owner } : null;
  if (source.length <= 65536) {
    scans.set(JSON.stringify([owner, source]), result);
    if (scans.size > 64) scans.delete(scans.keys().next().value);
  }
  return result;
}

export function imageQrOpenLabel(locale, qr) {
  const link = qr.openLink;
  return link ? managementText(locale, link.web ? 'qr.open' : 'qr.openApp', { site: link.site }) : '';
}

export function imageQrCopyLabel(locale, qr) {
  return managementText(locale, qr.copyKind === 'link' ? 'qr.copyLink' : 'qr.copyText');
}
