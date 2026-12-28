export const HOST_REMOTE_TARGET_KINDS = ['device', 'share', 'share-cross-region', 'ssh'] as const;
export type HostRemoteTargetKind = (typeof HOST_REMOTE_TARGET_KINDS)[number];

const UNAVAILABLE_PATTERN = /Remote target unavailable \((device|share-cross-region|share|ssh)\)/;

const I18N_SUFFIX: Record<HostRemoteTargetKind, string> = {
  device: 'device',
  share: 'share',
  'share-cross-region': 'shareCrossRegion',
  ssh: 'ssh',
};

export function hostRemoteTargetCapability(kind: HostRemoteTargetKind): string {
  return `remote-target:${kind}`;
}

export const HOST_PROVIDER_GROUPS_CAPABILITY = 'provider-groups';

export function hostClientUiCapabilities(capabilities: Iterable<string>): string[] {
  const known = new Set([...HOST_REMOTE_TARGET_KINDS.map(hostRemoteTargetCapability), HOST_PROVIDER_GROUPS_CAPABILITY]);
  return [...new Set(capabilities)].filter(capability => known.has(capability)).sort();
}

export function hostRemoteTargetAllowed(
  clientMode: boolean,
  capabilities: readonly string[] | null | undefined,
  kind: HostRemoteTargetKind,
): boolean {
  return !clientMode || (capabilities?.includes(hostRemoteTargetCapability(kind)) ?? false);
}

export function hostProviderGroupsAllowed(clientMode: boolean, capabilities: readonly string[] | null | undefined): boolean {
  return !clientMode || (capabilities?.includes(HOST_PROVIDER_GROUPS_CAPABILITY) ?? false);
}

export function remoteTargetUnavailableMessage(kind: HostRemoteTargetKind, detail: string): string {
  return `Remote target unavailable (${kind}): ${detail}`;
}

export function parseRemoteTargetUnavailable(message: unknown): HostRemoteTargetKind | null {
  if (typeof message !== 'string') return null;
  const match = UNAVAILABLE_PATTERN.exec(message);
  return match ? (match[1] as HostRemoteTargetKind) : null;
}

export function hostRemoteTargetI18nKey(kind: HostRemoteTargetKind): string {
  return `hostClient.remoteTarget.${I18N_SUFFIX[kind]}`;
}

export function hostRemoteTargetErrorI18nKey(error: unknown): string | null {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : null;
  const kind = parseRemoteTargetUnavailable(message);
  return kind ? hostRemoteTargetI18nKey(kind) : null;
}
