import type { SessionRemoteModelDisplay } from '@cindy/maker-shared';
import { MobileModelIconMark } from './MobileProviderMark';

export function SharedRemoteModelMark({
  display,
  providerId,
  remote,
}: {
  display: SessionRemoteModelDisplay | null | undefined;
  providerId?: string | null;
  remote?: boolean;
}) {
  const modelName = display?.modelName?.trim();
  if (!display || !modelName) return null;
  return (
    <MobileModelIconMark
      icon={display.modelIcon}
      name={modelName}
      providerId={providerId?.trim() || undefined}
      logoKind={display.providerLogoKind}
      remote={remote}
    />
  );
}
