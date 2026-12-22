export function piUpstreamStatus(error: string | undefined): number | undefined {
  if (!error) return undefined;
  const match = /\b([45]\d{2})\s+status code\b/i.exec(error);
  if (!match) return undefined;
  const status = Number(match[1]);
  return Number.isInteger(status) ? status : undefined;
}
