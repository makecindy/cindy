export const NETWORK_FILE_KEY_PARAM = 'network-key';
export const NETWORK_FILE_KEY_ARGUMENT = '--cindy-network-file-key=';

export function readNetworkFileKeyFromArgv(argv: readonly string[]): string {
  return argv.findLast((arg) => arg.startsWith(NETWORK_FILE_KEY_ARGUMENT))?.slice(NETWORK_FILE_KEY_ARGUMENT.length) ?? '';
}

const ENCODED_KEY_PARAM_RE = new RegExp(`(?:&(?:amp;)*|%(?:25)*26)${NETWORK_FILE_KEY_PARAM}(?:=|%(?:25)*3D)$`, 'i');

export function withoutNetworkFileKey(text: string, issuedKey: string | undefined): string {
  if (!issuedKey) return text;
  const parts = text.split(issuedKey);
  const last = parts.pop() ?? '';
  return parts.map((part) => part.replace(ENCODED_KEY_PARAM_RE, '')).join('') + last;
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
  let depth = 0;
  for (const part of parts.slice(2)) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (depth === 0) return UNKNOWN_SHARE;
      depth--;
    } else {
      depth++;
    }
  }
  return `${host}\\${share}`.toLowerCase();
}

export function isOutsideWorkingShare(value: string, workingDir: string): boolean {
  const share = windowsNetworkShare(value);
  return share !== null && (share === UNKNOWN_SHARE || share !== windowsNetworkShare(workingDir));
}
