import { parseAuthorizationUserCode } from '@cindy/device-link';

export function copyPrivateDeviceCode(
  clipboard: { writeText(value: string): void; readText(): string; clear(): void },
  code: string,
): () => void {
  parseAuthorizationUserCode(code);
  clipboard.writeText(code);
  return () => {
    try {
      if (clipboard.readText() === code) clipboard.clear();
    } catch {
    }
  };
}
