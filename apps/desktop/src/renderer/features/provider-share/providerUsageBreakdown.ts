export function deviceIdOfMemberKey(memberKey: string): string | null {
  if (!memberKey.startsWith('device:')) return null;
  const rest = memberKey.slice('device:'.length);
  const end = rest.indexOf(':');
  return end > 0 ? rest.slice(0, end) : null;
}

export function shareAgentDeviceIdOfMemberKey(memberKey: string): string | null {
  if (!memberKey.startsWith('share:')) return null;
  const rest = memberKey.slice('share:'.length);
  const end = rest.indexOf(':');
  return end > 0 ? `share:${rest.slice(0, end)}` : null;
}
