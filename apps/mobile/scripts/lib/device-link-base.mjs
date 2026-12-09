export function deriveDeviceLinkApiBase(baseUrl) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    return baseUrl;
  }
  if (url.port === '3333') {
    url.port = '3335';
    return url.toString();
  }
  return baseUrl;
}
