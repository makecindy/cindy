export const NETWORK_FILE_KEY_PARAM = 'network-key';
export const NETWORK_FILE_KEY_ARGUMENT = '--cindy-network-file-key=';

export function readNetworkFileKeyFromArgv(argv: readonly string[]): string {
  return argv.findLast((arg) => arg.startsWith(NETWORK_FILE_KEY_ARGUMENT))?.slice(NETWORK_FILE_KEY_ARGUMENT.length) ?? '';
}

const NETWORK_FILE_KEY_RE = new RegExp(`&(?:amp;)?${NETWORK_FILE_KEY_PARAM}=[^&#"<>\\s]*`, 'g');

export function withoutNetworkFileKey(text: string): string {
  return text.replace(NETWORK_FILE_KEY_RE, '');
}

export const NETWORK_PREFIX_RE = /^(?:[\\/]{2}|[\\/]\?\?[\\/])/;
const UNKNOWN_SHARE = '';

export function windowsNetworkShare(value: string): string | null {
  if (!NETWORK_PREFIX_RE.test(value)) return null;
  let parts = value.replace(/^[\\/]\?\?[\\/]/, '//?/').split(/[\\/]+/).slice(1);
  if (parts[0] === '?' || parts[0] === '.') {
    if (/^[a-z]:$/i.test(parts[1] ?? '')) return null;
    if (!/^unc$/i.test(parts[1] ?? '') || parts.includes('..')) return UNKNOWN_SHARE;
    parts = parts.slice(2);
  }
  const [host, share] = parts;
  if (!host || !share || [host, share].some((part) => /^(?:\.{1,2}|\?)$/.test(part))) return UNKNOWN_SHARE;
  return `${host}\\${share}`.toLowerCase();
}

export function isOutsideWorkingShare(value: string, workingDir: string): boolean {
  const share = windowsNetworkShare(value);
  return share !== null && (share === UNKNOWN_SHARE || share !== windowsNetworkShare(workingDir));
}
