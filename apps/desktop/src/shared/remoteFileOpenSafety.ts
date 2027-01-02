import { attachmentExtension, isDangerousAttachmentName } from './attachmentSafety';

const REMOTE_OPEN_BLOCKED_EXTS = new Set([
  '.terminal',
  '.tool',
  '.workflow',
  '.scpt',
  '.inetloc',
  '.fileloc',
  '.webloc',
  '.mobileconfig',
  '.msc',
  '.chm',
  '.ws',
  '.wsc',
  '.vb',
  '.xll',
  '.diagcab',
  '.settingcontent-ms',
  '.library-ms',
  '.search-ms',
  '.iso',
  '.vhd',
  '.vhdx',
]);

export function isRemoteFileOpenBlocked(nameOrPath: string): boolean {
  const base = nameOrPath.split(/[\\/]/).pop() ?? '';
  const name = `_${base.replace(/[. ]+$/, '')}`;
  return isDangerousAttachmentName(name) || REMOTE_OPEN_BLOCKED_EXTS.has(attachmentExtension(name));
}
