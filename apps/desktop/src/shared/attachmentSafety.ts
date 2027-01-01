const DANGEROUS_ATTACHMENT_EXTS = new Set([
  '.exe',
  '.msi',
  '.msp',
  '.msu',
  '.msix',
  '.msixbundle',
  '.appx',
  '.appxbundle',
  '.com',
  '.scr',
  '.cpl',
  '.pif',
  '.hta',
  '.js',
  '.jse',
  '.vbs',
  '.vbe',
  '.wsf',
  '.wsh',
  '.reg',
  '.application',
  '.appref-ms',
  '.gadget',
  '.dmg',
  '.pkg',
  '.app',
  '.command',
  '.bat',
  '.cmd',
  '.ps1',
  '.psm1',
  '.py',
  '.pyw',
  '.pl',
  '.rb',
  '.sh',
  '.bash',
  '.zsh',
  '.fish',
  '.run',
  '.appimage',
  '.deb',
  '.rpm',
  '.apk',
  '.jar',
  '.jnlp',
  '.lnk',
  '.scf',
  '.desktop',
  '.url',
]);

export function attachmentExtension(value: string): string {
  const base = value.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

export function isDangerousAttachmentName(name: string): boolean {
  return DANGEROUS_ATTACHMENT_EXTS.has(attachmentExtension(name));
}

export function safeAttachmentDisplayName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.trim();
  return name.length > 0 && name.length <= 120 && !/[/:\\\p{Cc}\p{Cf}]/u.test(name)
    ? name
    : undefined;
}

const SOURCE_UNAVAILABLE_TRANSFER = 'Attachment transfer failed (source_unavailable)';

const LOCAL_SOURCE_MISSING = /^Attachment transfer failed \(source_missing:(\d+(?:,\d+)*)\)$/;

export function localSourceMissingMessage(indexes: readonly number[]): string {
  return `Attachment transfer failed (source_missing:${indexes.join(',')})`;
}

export function withoutLocalSourceMissing(message: string): string {
  return message.replaceAll('(source_missing:', '(remote_source_missing:');
}

export function parseLocalSourceMissing(
  ipcError: { code: string; message: string } | null | undefined,
): number[] | null {
  if (ipcError?.code !== 'DEVICE_LINK_MEDIA_TRANSFER_FAILED') return null;
  return LOCAL_SOURCE_MISSING.exec(ipcError.message.trim())?.[1]?.split(',').map(Number) ?? null;
}

export function parseAttachmentSourceUnavailable(
  ipcError: { code: string; message: string } | null | undefined,
): { name?: string } | null {
  if (ipcError?.code === 'ATTACHMENT_SOURCE_UNAVAILABLE') {
    const name = safeAttachmentDisplayName(ipcError.message);
    return name ? { name } : {};
  }
  return ipcError?.code === 'DEVICE_LINK_MEDIA_TRANSFER_FAILED'
    && (ipcError.message.trim() === SOURCE_UNAVAILABLE_TRANSFER || parseLocalSourceMissing(ipcError)) ? {} : null;
}

export const __attachmentSafetyTesting = { DANGEROUS_ATTACHMENT_EXTS };
