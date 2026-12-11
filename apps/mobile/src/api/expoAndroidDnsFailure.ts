export function isExpoAndroidDnsFailure(message: string): boolean {
  return /^fetch failed: java\.net\.UnknownHostException: Unable to resolve host "[^"\r\n]+": No address associated with hostname$/.test(message);
}
