import { parse } from 'tldts';

// Keep in sync with plugin-server's BYOK bridge upload rule. This is lexical
// admission only; the downloader still pins and checks the resolved IPs.
export function publicByokDownloadHost(value: string): boolean {
  const trimmed = value.trim();
  if (!/^[a-zA-Z0-9.-]+$/.test(trimmed)) return false;
  const host = trimmed.toLowerCase();
  if (host.length > 253 || !host.includes('.') || host.endsWith('.arpa') ||
    !host.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) return false;
  try {
    if (new URL(`https://${host}`).hostname !== host) return false;
  } catch { return false; }
  const { domain, isIcann, publicSuffix } = parse(host, { allowPrivateDomains: false });
  // Only ICANN delegation matters. A concrete host under a private suffix
  // (e.g. sample.github.io) is still a normal public DNS destination.
  return isIcann === true && domain !== null && publicSuffix !== 'onion';
}

export function validByokDownloadHosts(hosts: readonly string[]): boolean {
  return hosts.length >= 1 && hosts.length <= 8 && hosts.every(publicByokDownloadHost)
    && new Set(hosts.map(value => value.trim().toLowerCase())).size === hosts.length;
}
