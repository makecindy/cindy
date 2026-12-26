export function piUpstreamStatus(error: string | undefined): number | undefined {
  if (!error) return undefined;
  const match = /\b([45]\d{2})\s+status code\b/i.exec(error);
  if (!match) return undefined;
  const status = Number(match[1]);
  return Number.isInteger(status) ? status : undefined;
}

export const PI_REQUEST_BODY_LIMIT_400 =
  /^(?:400(?:[:\s]|$)|[\w -]+ API error \(400\):)[\s\S]*(?:\bdecoded body exceeds [0-9]+ bytes\b|Failed to buffer the request body:\s*length limit exceeded|BadRequest\.TooLarge|Exceeded limit on max bytes to request body)/i;
