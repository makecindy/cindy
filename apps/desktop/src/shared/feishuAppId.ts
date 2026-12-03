/** Match the App ID format accepted by @larksuiteoapi/node-sdk 1.71.1 WSClient.start. */
export function isFeishuAppId(value: unknown): value is string {
  return typeof value === 'string' && /^cli_[0-9a-fA-F]{16}$/.test(value);
}
