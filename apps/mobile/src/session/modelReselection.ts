export function modelNeedsReselection(
  visibility: Readonly<Record<string, boolean>> | null | undefined,
  agent: string,
  model: string,
  providerId: string | null | undefined,
): boolean {
  if (!visibility || !model) return false;
  if (providerId) return visibility[`${agent}:${providerId}:${model}`] === false;
  const offerings = Object.entries(visibility).filter(([key]) =>
    key.startsWith(`${agent}:`) && key.endsWith(`:${model}`));
  return offerings.length > 0 && offerings.every(([, visible]) => !visible);
}
