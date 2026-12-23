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

export const __attachmentSafetyTesting = { DANGEROUS_ATTACHMENT_EXTS };
