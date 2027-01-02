const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function decodeStrictUtf8(raw: Buffer): string | null {
  if (raw.includes(0)) return null;
  try {
    const decoded = STRICT_UTF8_DECODER.decode(raw);
    return Buffer.from(decoded, 'utf8').equals(raw) ? decoded : null;
  } catch {
    return null;
  }
}

export function gitPathOutput(stdout: string): string {
  return stdout.replace(process.platform === 'win32' ? /\r?\n$/ : /\n$/, '');
}
